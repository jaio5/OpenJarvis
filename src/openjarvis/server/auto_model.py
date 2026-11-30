"""Selección automática de modelo por tipo de tarea (fork de Javi).

Cuando la interfaz pide el modelo ``auto``, el servidor elige uno de los
modelos instalados según lo que se le pide:

* ``code``      → programar, depurar, scripts, comandos…
* ``reasoning`` → razonar, analizar, comparar, matemáticas, planificar…
* ``vision``    → la petición trae imágenes o pide mirar la pantalla
* ``fast``      → saludos y preguntas cortas
* ``general``   → todo lo demás

Los modelos de cada rol se leen de ``<config-dir>/model_roles.toml``
(por defecto ``~/.openjarvis/model_roles.toml``)::

    [roles]
    code = "qwen2.5-coder:14b"
    reasoning = "qwen3:14b"
    vision = "qwen2.5vl:7b"
    fast = "qwen3:4b"
    general = "qwen3:14b"

    [keywords]          # opcional: palabras extra por rol
    code = ["arduino", "esp32"]

El fichero se relee si cambia, así que se puede editar con la app abierta.
Si el modelo de un rol no está instalado se usa ``general`` y, si tampoco,
el modelo por defecto del servidor.

Nube para lo difícil (sección opcional ``[cloud]``; sin ella, nunca nube)::

    [cloud]
    enabled = true
    min_complexity = 0.35         # 0.0–1.0, ver ``cloud_complexity``
    # code = "opencode-go/kimi-k3"  # fijo por tipo (opcional)
    # reasoning = ""
    # agent = ""

    [cloud.prefer]                # se usa el primero disponible
    code = ["kimi-k3", "glm-5.3", "deepseek-v4-pro", "qwen3.8-max"]

Un id sin prefijo se entiende como OpenCode Go (``opencode-go/<id>``).
Va a la nube: código o razonamiento con complejidad >= ``min_complexity`` y
tareas del agente con herramientas largas o de varios pasos. Nunca va a la
nube si hay documentos adjuntos, imágenes o el proyecto es privado
(``decide``).
"""

from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterable, List, Optional

logger = logging.getLogger(__name__)

AUTO_MODEL_ID = "auto"

ROLES = ("code", "reasoning", "vision", "fast", "general")

_BASE_KEYWORDS: Dict[str, List[str]] = {
    "code": [
        r"c[oó]digo",
        r"program(a|ar|ación|ame)",
        r"script",
        r"funci[oó]n",
        r"clase",
        r"m[eé]todo",
        r"bug",
        r"depura",
        r"debug",
        r"compil",
        r"refactor",
        r"stack ?trace",
        r"excepci[oó]n",
        r"traceback",
        r"python",
        r"java\b",
        r"javascript",
        r"typescript",
        r"react",
        r"node",
        r"spring",
        r"kotlin",
        r"rust",
        r"golang",
        r"\bgo\b",
        r"c\+\+",
        r"c#",
        r"html",
        r"css",
        r"sql",
        r"api",
        r"endpoint",
        r"docker",
        r"git\b",
        r"commit",
        r"repo",
        r"npm",
        r"pip",
        r"regex",
        r"json",
        r"yaml",
        r"powershell",
        r"bash",
        r"terminal",
        r"lua",
        r"luau",
        r"unity",
        r"roblox",
        r"arduino",
        r"esp32",
        r"\bcode\b",
        r"coding",
        r"function",
        r"\bfix\b",
        r"error de",
        r"no compila",
        r"implementa",
    ],
    "reasoning": [
        r"razona",
        r"analiza",
        r"an[aá]lisis",
        r"compara",
        r"por qu[eé]",
        r"expl[ií]ca(me)? (por qu[eé]|c[oó]mo)",
        r"paso a paso",
        r"demuestra",
        r"calcula",
        r"matem[aá]tic",
        r"ecuaci[oó]n",
        r"probabilidad",
        r"estrategia",
        r"planifica",
        r"plan de",
        r"pros y contras",
        r"ventajas y desventajas",
        r"eval[uú]a",
        r"decide",
        r"piensa",
        r"abogado del diablo",
        r"reason",
        r"analy[sz]e",
        r"compare",
        r"step by step",
        r"prove",
        r"\bwhy\b",
        r"trade-?offs?",
    ],
    "vision": [
        r"(mi|la|en) pantalla",
        r"captura de pantalla",
        r"screenshot",
        r"(esta|esa|la) (imagen|foto)",
        r"qu[eé] (ves|hay en)",
        r"mira (esto|la pantalla)",
    ],
}

# Órdenes que usan herramientas (PC, navegador): mejor un modelo completo
# que el rápido, porque tiene que encadenar llamadas a herramientas.
_ACTION = re.compile(
    r"\b(abre|abrir|cierra|ejecuta|lanza|instala|busca|buscar|navega|entra en|"
    r"haz clic|pulsa|escribe en|mueve|descarga|pon|reproduce|sube|baja el|"
    r"apaga|reinicia|crea (una|un) (carpeta|archivo)|open|run|search|click)\b",
    re.IGNORECASE,
)

# Si el mensaje no pide guardar/crear/editar archivos, al modelo de código no se
# le ofrecen las herramientas de escribir (qwen2.5-coder tiende a guardar el
# código en un archivo aunque solo se le pida escribirlo).
_WANTS_FILE = re.compile(
    r"guard|archivo|fichero|\bfile\b|save|crea(r)? (un|el) |edita|modifica|"
    r"escrib\w* en (el|un) |\.\w{1,5}\b",
    re.IGNORECASE,
)
CODE_HIDDEN_TOOLS = frozenset({"file_write", "apply_patch"})


def is_action_request(query: str) -> bool:
    """True when the message asks to do something on the PC or the web."""
    return bool(_ACTION.search(query or ""))


def hidden_tools_for(role: str, query: str) -> frozenset:
    """Tools to hide from the model for this request."""
    if role == "code" and not _WANTS_FILE.search(query or ""):
        return CODE_HIDDEN_TOOLS
    return frozenset()


_GREETING = re.compile(
    r"^\s*(hola|buenas|hey|hi|hello|qu[eé] tal|gracias|ok|vale|adi[oó]s|"
    r"buenos d[ií]as|buenas (tardes|noches))\b",
    re.IGNORECASE,
)


CLOUD_KINDS = ("code", "reasoning", "agent")

# Fork de Javi: preferencia por defecto de modelos de OpenCode Go por tipo
# de tarea difícil. Se usa el primero que anuncie ``list_models()``.
DEFAULT_CLOUD_PREFER: Dict[str, List[str]] = {
    "code": ["kimi-k3", "glm-5.3", "deepseek-v4-pro", "qwen3.8-max"],
    "reasoning": ["deepseek-v4-pro", "kimi-k3", "glm-5.3", "qwen3.8-max"],
    "agent": ["kimi-k3", "glm-5.3", "qwen3.8-max", "deepseek-v4-pro"],
}
DEFAULT_MIN_COMPLEXITY = 0.35


@dataclass
class CloudConfig:
    """Sección ``[cloud]`` de ``model_roles.toml``."""

    enabled: bool = False
    min_complexity: float = DEFAULT_MIN_COMPLEXITY
    fixed: Dict[str, str] = field(default_factory=dict)
    prefer: Dict[str, List[str]] = field(
        default_factory=lambda: {k: list(v) for k, v in DEFAULT_CLOUD_PREFER.items()}
    )


def _parse_cloud(data: object) -> CloudConfig:
    if not isinstance(data, dict):
        return CloudConfig()
    cfg = CloudConfig(enabled=bool(data.get("enabled", True)))
    try:
        cfg.min_complexity = float(data.get("min_complexity", DEFAULT_MIN_COMPLEXITY))
    except (TypeError, ValueError):
        logger.warning("model_roles.toml: min_complexity no es un número")
    for kind in CLOUD_KINDS:
        value = data.get(kind)
        if isinstance(value, str) and value.strip():
            cfg.fixed[kind] = value.strip()
    prefer = data.get("prefer")
    if isinstance(prefer, dict):
        for kind in CLOUD_KINDS:
            items = prefer.get(kind)
            if isinstance(items, list):
                cfg.prefer[kind] = [str(i).strip() for i in items if str(i).strip()]
    return cfg


class _RoleConfig:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._path: Optional[Path] = None
        self._mtime: float = -1.0
        self.roles: Dict[str, str] = {}
        self.cloud = CloudConfig()
        self.patterns: Dict[str, re.Pattern[str]] = {}
        self._compile({})

    def _compile(self, extra: Dict[str, Iterable[str]]) -> None:
        patterns: Dict[str, re.Pattern[str]] = {}
        for role in ("code", "reasoning", "vision"):
            words = list(_BASE_KEYWORDS.get(role, []))
            words += [re.escape(str(w)) for w in extra.get(role, []) or []]
            patterns[role] = re.compile("|".join(words), re.IGNORECASE)
        self.patterns = patterns

    def path(self) -> Path:
        if self._path is None:
            try:
                from openjarvis.core.paths import get_config_dir

                self._path = Path(get_config_dir()) / "model_roles.toml"
            except Exception:  # pragma: no cover - config import failure
                self._path = Path.home() / ".openjarvis" / "model_roles.toml"
        return self._path

    def refresh(self) -> None:
        path = self.path()
        with self._lock:
            try:
                mtime = path.stat().st_mtime
            except OSError:
                if self._mtime != -2.0:
                    self.roles = {}
                    self.cloud = CloudConfig()
                    self._compile({})
                    self._mtime = -2.0
                return
            if mtime == self._mtime:
                return
            try:
                try:
                    import tomllib
                except ModuleNotFoundError:  # pragma: no cover - py<3.11
                    import tomli as tomllib  # type: ignore[no-redef]
                data = tomllib.loads(path.read_text(encoding="utf-8"))
            except Exception:
                logger.warning("No se pudo leer %s", path, exc_info=True)
                return
            roles = data.get("roles", {}) or {}
            self.roles = {
                k: str(v).strip() for k, v in roles.items() if k in ROLES and v
            }
            self._compile(data.get("keywords", {}) or {})
            self.cloud = _parse_cloud(data.get("cloud"))
            self._mtime = mtime


_CONFIG = _RoleConfig()


def is_enabled() -> bool:
    """True when a roles file with at least one role exists."""
    _CONFIG.refresh()
    return bool(_CONFIG.roles)


def classify(query: str, *, has_images: bool = False) -> str:
    """Return the role name that best fits *query*."""
    _CONFIG.refresh()
    text = query or ""
    # Solo imágenes adjuntas van al modelo de visión. "Mira mi pantalla" va
    # al modelo general, que sabe usar herramientas: desktop_screenshot ya
    # usa el modelo de visión por dentro para describir la captura.
    if has_images and "vision" in _CONFIG.roles:
        return "vision"
    if _CONFIG.patterns["vision"].search(text):
        return "general"
    try:
        from openjarvis.learning.routing.complexity import score_complexity

        signals = score_complexity(text).signals
    except Exception:
        signals = {}
    if signals.get("has_code") or _CONFIG.patterns["code"].search(text):
        return "code"
    if (
        signals.get("has_math")
        or signals.get("has_reasoning")
        or _CONFIG.patterns["reasoning"].search(text)
    ):
        return "reasoning"
    if _ACTION.search(text):
        return "general"
    if len(text) <= 60 and (_GREETING.search(text) or len(text.split()) <= 6):
        return "fast"
    return "general"


def _match_installed(wanted: str, installed: List[str]) -> Optional[str]:
    if not wanted:
        return None
    if wanted in installed:
        return wanted
    # "qwen3" debe casar con "qwen3:latest"; también ignora mayúsculas.
    lw = wanted.lower()
    for name in installed:
        n = name.lower()
        if n == lw or n == f"{lw}:latest" or n.split(":")[0] == lw:
            return name
    return None


def is_cloud_id(model: str) -> bool:
    """Fork de Javi: modelos de OpenCode Zen/Go (``opencode/…``, ``opencode-go/…``)."""
    return model.startswith(("opencode/", "opencode-go/"))


def local_fallback(installed: List[str], fallback: str = "") -> str:
    """Modelo local al que volver si el de la nube falla en modo auto."""
    local = [m for m in installed if not is_cloud_id(m)]
    for candidate_role in ("general", "fast"):
        wanted = _CONFIG.roles.get(candidate_role, "")
        if wanted and not is_cloud_id(wanted):
            found = _match_installed(wanted, local)
            if found:
                return found
    model, _ = pick_model("", local, fallback=fallback)
    return "" if is_cloud_id(model) else model


def pick_model(
    query: str,
    installed: List[str],
    *,
    fallback: str = "",
    has_images: bool = False,
) -> tuple[str, str]:
    """Return ``(model, role)`` for *query* among *installed* models."""
    role = classify(query, has_images=has_images)
    for candidate_role in (role, "general"):
        found = _match_installed(_CONFIG.roles.get(candidate_role, ""), installed)
        if found:
            return found, candidate_role
    # La reserva nunca salta a la nube: los modelos de OpenCode solo se usan
    # si un rol de model_roles.toml los nombra explícitamente.
    usable = [
        m
        for m in installed
        if m != AUTO_MODEL_ID and "embed" not in m.lower() and not is_cloud_id(m)
    ]
    if fallback and fallback != AUTO_MODEL_ID and (not usable or fallback in usable):
        return fallback, "default"
    # Nunca elegir un modelo que no está descargado: si ni el del rol ni el
    # general ni el de por defecto existen, usar uno instalado (mejor Qwen).
    for hint in ("qwen3", "qwen2.5", "qwen", "llama", "gemma"):
        for m in usable:
            if hint in m.lower() and "vl" not in m.lower() and "coder" not in m.lower():
                return m, "default"
    return (usable[0] if usable else fallback), "default"


# ---------------------------------------------------------------------------
# Fork de Javi: nube para lo difícil y regla de privacidad
# ---------------------------------------------------------------------------

# Señales de "varios pasos" en español (``score_complexity`` solo mira inglés).
_MULTI_STEP_ES = re.compile(
    r"paso a paso|step by step|y (luego|despu[eé]s)|"
    r"a continuaci[oó]n|por [uú]ltimo|\bfinalmente\b|\badem[aá]s\b|"
    r"\bprimero\b|\bthen\b|^\s*\d+[.)]\s|^\s*[-*]\s",
    re.IGNORECASE | re.MULTILINE,
)
_CREATIVE_ES = re.compile(
    r"\b(dise[ñn]a|redacta|genera|implementa|desarrolla|construye|prop[oó]n|"
    r"arquitectura|migra(ci[oó]n)?|optimiza)\w*",
    re.IGNORECASE,
)

_ROLE_LABELS = {
    "code": "código",
    "reasoning": "razonamiento",
    "vision": "visión",
    "fast": "petición rápida",
    "general": "general",
    "default": "modelo por defecto",
}
_CLOUD_LABELS = {
    "code": "código complejo",
    "reasoning": "razonamiento complejo",
    "agent": "tarea de varios pasos",
}


def _length_score(n: int) -> float:
    if n < 20:
        return 0.0
    if n < 100:
        return 0.3
    if n < 300:
        return 0.6
    if n < 800:
        return 0.8
    return 1.0


def cloud_complexity(query: str) -> float:
    """Complejidad 0.0–1.0 para decidir si merece la nube.

    Es el máximo entre ``score_complexity`` (pensado para inglés) y una
    versión con las mismas ponderaciones que entiende el español: longitud,
    palabras de código, razonamiento, varios pasos, sub-tareas y verbos de
    diseño/implementación.
    """
    _CONFIG.refresh()
    text = query or ""
    try:
        from openjarvis.learning.routing.complexity import score_complexity

        base = score_complexity(text)
        base_score, signals = float(base.score), dict(base.signals)
    except Exception:
        base_score, signals = 0.0, {}
    code_hits = {m.group(0).lower() for m in _CONFIG.patterns["code"].finditer(text)}
    domain = 0.0
    if code_hits:
        domain = 0.5 if len(code_hits) < 3 else 0.8
    if "```" in text or signals.get("has_code") or signals.get("has_math"):
        domain = max(domain, 0.8)
    if (signals.get("has_code") or "```" in text) and len(code_hits) >= 3:
        domain = 1.0
    has_reasoning = bool(_CONFIG.patterns["reasoning"].search(text))
    has_multi = bool(_MULTI_STEP_ES.search(text))
    reasoning = 0.0
    if has_reasoning:
        reasoning = 0.6
    if has_multi:
        reasoning = max(reasoning, 0.8)
    if has_reasoning and has_multi:
        reasoning = 1.0
    multi_part = float(signals.get("multi_part", 0.0) or 0.0)
    creative = 0.7 if _CREATIVE_ES.search(text) else 0.0
    score = (
        0.20 * _length_score(len(text))
        + 0.25 * domain
        + 0.25 * reasoning
        + 0.15 * multi_part
        + 0.15 * creative
    )
    return round(max(base_score, min(1.0, score)), 3)


def looks_multi_step(query: str) -> bool:
    """True si una orden para el agente parece larga o de varios pasos."""
    text = query or ""
    actions = {m.group(0).lower() for m in _ACTION.finditer(text)}
    if len(actions) >= 3:
        return True
    if actions and (_MULTI_STEP_ES.search(text) or len(text) >= 250):
        return True
    return False


def cloud_config() -> CloudConfig:
    _CONFIG.refresh()
    return _CONFIG.cloud


def _expand_cloud_id(model_id: str) -> str:
    # Sin prefijo se entiende OpenCode Go (suscripción, sin pago por uso).
    return model_id if is_cloud_id(model_id) else f"opencode-go/{model_id}"


def cloud_model_for(kind: str, installed: List[str]) -> Optional[str]:
    """Modelo de la nube para *kind* entre los anunciados, o ``None``."""
    cfg = cloud_config()
    available = {m for m in installed if is_cloud_id(m)}
    if not available:
        return None
    fixed = cfg.fixed.get(kind)
    if fixed:
        wanted = _expand_cloud_id(fixed)
        if wanted in available:
            return wanted
        logger.info("auto: %s no está disponible en la nube; uso la lista", wanted)
    for candidate in cfg.prefer.get(kind) or DEFAULT_CLOUD_PREFER.get(kind, []):
        wanted = _expand_cloud_id(candidate)
        if wanted in available:
            return wanted
    return None


@dataclass
class Routing:
    """Decisión de enrutado que se manda al cliente en el stream."""

    model: str
    where: str  # "local" | "nube"
    reason: str
    role: str = ""

    def as_dict(self) -> Dict[str, str]:
        return {
            "model": self.model,
            "where": self.where,
            "reason": self.reason,
            "role": self.role,
        }


def where_for(model: str) -> str:
    return "nube" if is_cloud_id(model) else "local"


def manual_routing(model: str) -> Routing:
    """Routing de un modelo elegido a mano (no ``auto``)."""
    return Routing(model=model, where=where_for(model), reason="elegido a mano")


def decide(
    query: str,
    installed: List[str],
    *,
    fallback: str = "",
    has_images: bool = False,
    has_documents: bool = False,
    has_attachments: bool = False,
    private_project: bool = False,
    to_agent: bool = False,
    cloud_unavailable_reason: str = "",
    last_has_images: Optional[bool] = None,
) -> Routing:
    """Elige modelo para ``auto`` aplicando la nube y la regla de privacidad.

    La privacidad manda: con documentos adjuntos, imágenes o un proyecto
    privado solo se consideran modelos locales (ni siquiera un rol de
    ``[roles]`` que nombre un modelo de la nube). ``has_images`` mira toda la
    conversación (privacidad); ``last_has_images``, solo el último mensaje
    (elige el modelo de visión). Si no se da, vale lo mismo que ``has_images``.

    Fork de Javi: ``has_attachments`` es el indicador que manda el cliente
    cuando algún mensaje del historial tuvo adjuntos. Hace falta porque el
    cliente solo reenvía las imágenes con su propio mensaje y el texto de los
    documentos puede haberse recortado de su caché: sin él, un turno posterior
    de un chat con adjuntos podría acabar en la nube. No sustituye a
    ``has_images``/``has_documents``, que el servidor sigue comprobando.
    """
    if last_has_images is None:
        last_has_images = has_images
    privacy = ""
    if has_documents:
        privacy = "documentos adjuntos"
    elif has_images:
        privacy = "imágenes adjuntas"
    elif has_attachments:
        privacy = "adjuntos en la conversación"
    elif private_project:
        privacy = "proyecto privado"
    local = [m for m in installed if not is_cloud_id(m)]
    if privacy:
        model, role = pick_model(
            query, local, fallback=fallback, has_images=last_has_images
        )
        if is_cloud_id(model):  # pragma: no cover - pick_model ya lo evita
            model = local_fallback(local, "")
        logger.info("auto: privado (%s) -> %s", privacy, model)
        return Routing(model, "local", f"privado: {privacy}", role)

    role = classify(query, has_images=last_has_images)
    cfg = cloud_config()
    kind: Optional[str] = None
    if cfg.enabled:
        score = cloud_complexity(query)
        if role in ("code", "reasoning") and score >= cfg.min_complexity:
            kind = role
        elif to_agent and role == "general" and (
            looks_multi_step(query) or score >= cfg.min_complexity
        ):
            kind = "agent"
    unavailable = ""
    if kind:
        cloud = cloud_model_for(kind, installed)
        if cloud:
            logger.info("auto: %s -> nube %s", _CLOUD_LABELS[kind], cloud)
            return Routing(cloud, "nube", f"{_CLOUD_LABELS[kind]} → nube", kind)
        unavailable = cloud_unavailable_reason or "ningún modelo de la lista disponible"
        logger.info(
            "auto: %s pero la nube no está disponible (%s); uso local",
            _CLOUD_LABELS[kind],
            unavailable,
        )

    model, picked_role = pick_model(
        query, installed, fallback=fallback, has_images=last_has_images
    )
    where = where_for(model)
    if unavailable and where == "local":
        reason = f"nube no disponible: {unavailable}"
    elif where == "nube":
        reason = f"{_ROLE_LABELS.get(picked_role, picked_role)}: model_roles.toml"
    else:
        reason = f"{_ROLE_LABELS.get(picked_role, picked_role)} → local"
    return Routing(model, where, reason, picked_role)


__all__ = [
    "AUTO_MODEL_ID",
    "CloudConfig",
    "Routing",
    "cloud_complexity",
    "cloud_model_for",
    "decide",
    "looks_multi_step",
    "manual_routing",
    "is_cloud_id",
    "local_fallback",
    "ROLES",
    "classify",
    "hidden_tools_for",
    "is_action_request",
    "is_enabled",
    "pick_model",
]

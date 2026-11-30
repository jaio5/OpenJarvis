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
"""

from __future__ import annotations

import logging
import re
import threading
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


class _RoleConfig:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._path: Optional[Path] = None
        self._mtime: float = -1.0
        self.roles: Dict[str, str] = {}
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


__all__ = [
    "AUTO_MODEL_ID",
    "is_cloud_id",
    "local_fallback",
    "ROLES",
    "classify",
    "hidden_tools_for",
    "is_action_request",
    "is_enabled",
    "pick_model",
]

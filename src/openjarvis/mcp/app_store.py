"""Conectores MCP configurados desde la app (fork de Javi).

Los servidores se guardan en ``<config_dir>/mcp.json`` como una lista JSON con
el mismo formato que acepta ``[mcp] servers`` (``name``, ``command``/``args``/
``env`` o ``url``/``token``), más ``enabled`` y ``auto_approve``. Así el
archivo también sirve si algún día se apunta a él desde ``config.toml``.

Si ``config.toml`` define ``[mcp] servers``, manda ``config.toml`` y
``mcp.json`` no se usa (ni al arrancar ni al recargar).

Las variables ``env`` y el ``token`` pueden ser secretos: hacia fuera se
devuelven enmascarados y nunca se escriben en logs.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shlex
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

MASK = "••••"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")

# Sobreescribibles en tests.
STORE_PATH: Optional[Path] = None
OPENCODE_CONFIG_PATH: Optional[Path] = None

_store_lock = threading.RLock()
_reload_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Rutas y lectura/escritura
# ---------------------------------------------------------------------------


def store_path() -> Path:
    if STORE_PATH is not None:
        return Path(STORE_PATH)
    from openjarvis.core.paths import get_config_dir

    return get_config_dir() / "mcp.json"


def opencode_config_path() -> Path:
    if OPENCODE_CONFIG_PATH is not None:
        return Path(OPENCODE_CONFIG_PATH)
    base = Path.home() / ".config" / "opencode"
    json_path = base / "opencode.json"
    if not json_path.exists() and (base / "opencode.jsonc").exists():
        return base / "opencode.jsonc"
    return json_path


def load_store() -> List[Dict[str, Any]]:
    """Lee ``mcp.json``. Un archivo ausente o roto equivale a lista vacía."""
    path = store_path()
    with _store_lock:
        if not path.is_file():
            return []
        try:
            data = json.loads(path.read_text(encoding="utf-8") or "[]")
        except (OSError, ValueError) as exc:
            logger.warning("mcp.json ilegible (%s); se ignora", type(exc).__name__)
            return []
    if isinstance(data, dict):
        # Aceptamos también {"servers": [...]}.
        data = data.get("servers", [])
    if not isinstance(data, list):
        return []
    return [s for s in data if isinstance(s, dict) and s.get("name")]


def save_store(servers: List[Dict[str, Any]]) -> None:
    path = store_path()
    with _store_lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(servers, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        os.replace(tmp, path)


# ---------------------------------------------------------------------------
# Validación, enmascarado y fusión
# ---------------------------------------------------------------------------


def server_type(server: Dict[str, Any]) -> str:
    return "http" if server.get("url") else "stdio"


def normalize(server: Dict[str, Any]) -> Dict[str, Any]:
    """Valida y deja solo los campos conocidos. Lanza ``ValueError``."""
    name = str(server.get("name") or "").strip()
    if not NAME_RE.match(name):
        raise ValueError(
            "Nombre no válido: usa letras, números, «-», «_» o «.» "
            "(máximo 64, sin espacios)"
        )
    url = str(server.get("url") or "").strip()
    command = str(server.get("command") or "").strip()
    if url and command:
        raise ValueError("Indica un comando o una URL, no ambos")
    if not url and not command:
        raise ValueError("Falta el comando (stdio) o la URL (HTTP)")

    out: Dict[str, Any] = {"name": name}
    if url:
        if not re.match(r"^https?://", url, re.IGNORECASE):
            raise ValueError("La URL debe empezar por http:// o https://")
        out["url"] = url
        token = server.get("token")
        if token and token != MASK:  # un valor enmascarado no es un token
            out["token"] = str(token)
    else:
        out["command"] = command
        args = server.get("args") or []
        if isinstance(args, str):
            args = shlex.split(args, posix=os.name != "nt")
        if not isinstance(args, list):
            raise ValueError("«args» debe ser una lista")
        out["args"] = [str(a) for a in args]
        env = server.get("env") or {}
        if not isinstance(env, dict):
            raise ValueError("«env» debe ser un objeto clave=valor")
        clean_env: Dict[str, str] = {}
        for key, value in env.items():
            key = str(key).strip()
            if not key:
                continue
            if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):
                raise ValueError(f"Nombre de variable no válido: {key}")
            clean_env[key] = "" if value is None else str(value)
        if clean_env:
            out["env"] = clean_env
    out["enabled"] = bool(server.get("enabled", True))
    out["auto_approve"] = bool(server.get("auto_approve", False))
    for key in ("include_tools", "exclude_tools"):
        value = server.get(key)
        if isinstance(value, list) and value:
            out[key] = [str(v) for v in value]
    return out


def public_view(server: Dict[str, Any]) -> Dict[str, Any]:
    """Copia para la API con ``env`` y ``token`` enmascarados."""
    view: Dict[str, Any] = {
        "name": server.get("name", ""),
        "type": server_type(server),
        "enabled": bool(server.get("enabled", True)),
        "auto_approve": bool(server.get("auto_approve", False)),
    }
    if server.get("url"):
        view["url"] = server["url"]
        view["token"] = MASK if server.get("token") else None
    else:
        view["command"] = server.get("command", "")
        view["args"] = list(server.get("args") or [])
        view["env"] = {k: MASK for k in (server.get("env") or {})}
    for key in ("include_tools", "exclude_tools"):
        if server.get(key):
            view[key] = list(server[key])
    return view


def merge_update(old: Dict[str, Any], patch: Dict[str, Any]) -> Dict[str, Any]:
    """Aplica un PUT parcial. Los valores enmascarados conservan el anterior."""
    merged = dict(old)
    patch = {k: v for k, v in patch.items() if v is not None or k == "token"}
    patch.pop("name", None)

    # Cambio de tipo: lo que no corresponde al nuevo tipo se descarta.
    if patch.get("url") and "command" not in patch:
        for key in ("command", "args", "env"):
            merged.pop(key, None)
    if patch.get("command") and "url" not in patch:
        for key in ("url", "token"):
            merged.pop(key, None)

    if "env" in patch:
        new_env = patch.pop("env") or {}
        old_env = old.get("env") or {}
        env: Dict[str, Any] = {}
        for key, value in new_env.items():
            if value == MASK:
                if key in old_env:
                    env[key] = old_env[key]
                # Una clave nueva con la máscara no tiene valor: se omite.
            else:
                env[key] = value
        merged["env"] = env
    if "token" in patch:
        token = patch.pop("token")
        if token == MASK:
            pass  # se conserva
        elif token:
            merged["token"] = token
        else:
            merged.pop("token", None)
    merged.update(patch)
    return normalize(merged)


# ---------------------------------------------------------------------------
# Importación desde OpenCode
# ---------------------------------------------------------------------------


def _strip_jsonc(text: str) -> str:
    """Quita comentarios ``//`` y ``/* */`` y comas finales (JSONC)."""
    out: List[str] = []
    i, n = 0, len(text)
    in_str = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
        elif text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end == -1 else end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
        else:
            out.append(ch)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def _safe_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(name)).strip("-.")
    cleaned = cleaned[:64] or "servidor"
    if not cleaned[0].isalnum():
        cleaned = "s" + cleaned[:63]
    return cleaned


def convert_opencode(mcp: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Convierte la clave ``mcp`` de ``opencode.json`` a nuestro formato."""
    servers: List[Dict[str, Any]] = []
    if not isinstance(mcp, dict):
        return servers
    for name, entry in mcp.items():
        if not isinstance(entry, dict):
            continue
        kind = entry.get("type")
        server: Dict[str, Any] = {
            "name": _safe_name(name),
            "enabled": entry.get("enabled", True) is not False,
        }
        if kind == "remote" or (kind is None and entry.get("url")):
            server["url"] = str(entry.get("url") or "")
            headers = entry.get("headers") or {}
            auth = ""
            if isinstance(headers, dict):
                for key, value in headers.items():
                    if str(key).lower() == "authorization":
                        auth = str(value)
            if auth.lower().startswith("bearer "):
                server["token"] = auth[7:].strip()
        else:
            command = entry.get("command")
            if isinstance(command, str):
                command = shlex.split(command, posix=os.name != "nt")
            if not isinstance(command, list) or not command:
                continue
            server["command"] = str(command[0])
            server["args"] = [str(a) for a in command[1:]]
            env = entry.get("environment") or entry.get("env") or {}
            if isinstance(env, dict) and env:
                server["env"] = {str(k): str(v) for k, v in env.items()}
        try:
            servers.append(normalize(server))
        except ValueError as exc:
            logger.info("Servidor MCP de OpenCode «%s» omitido: %s", name, exc)
    return servers


def read_opencode_servers() -> Tuple[Path, bool, List[Dict[str, Any]]]:
    """Devuelve ``(ruta, existe, servidores_convertidos)``."""
    path = opencode_config_path()
    if not path.is_file():
        return path, False, []
    text = path.read_text(encoding="utf-8")
    try:
        data = json.loads(text)
    except ValueError:
        data = json.loads(_strip_jsonc(text))
    mcp = data.get("mcp") if isinstance(data, dict) else None
    return path, True, convert_opencode(mcp or {})


# ---------------------------------------------------------------------------
# Carga de herramientas y recarga en caliente
# ---------------------------------------------------------------------------


def config_defines_servers(config: Any) -> bool:
    """``True`` si ``config.toml`` trae ``[mcp] servers`` (entonces manda)."""
    mcp = getattr(getattr(config, "tools", None), "mcp", None)
    return bool(str(getattr(mcp, "servers", "") or "").strip())


def mcp_enabled(config: Any) -> bool:
    mcp = getattr(getattr(config, "tools", None), "mcp", None)
    return bool(getattr(mcp, "enabled", True)) if mcp is not None else True


def load_store_tools() -> Tuple[List[Any], List[Any]]:
    """Conecta los servidores activos de ``mcp.json`` y descubre herramientas.

    Las herramientas piden confirmación (campana) salvo ``auto_approve``.
    """
    servers = [s for s in load_store() if s.get("enabled", True)]
    if not servers:
        return [], []
    from openjarvis.mcp.loader import load_mcp_tools_from_config

    return load_mcp_tools_from_config(
        SimpleNamespace(enabled=True, servers=servers),
        confirm_by_default=True,
    )


def _is_mcp_tool(tool: Any, old_ids: set[int]) -> bool:
    if id(tool) in old_ids:
        return True
    try:
        from openjarvis.tools.mcp_adapter import MCPToolAdapter

        return isinstance(tool, MCPToolAdapter)
    except Exception:
        return False


def _swap_agent_tools(
    agent: Any, old_tools: List[Any], new_tools: List[Any], new_clients: List[Any]
) -> bool:
    """Sustituye las herramientas MCP del agente sin tocar las nativas."""
    tools = getattr(agent, "_tools", None)
    if not isinstance(tools, list):
        return False
    old_ids = {id(t) for t in old_tools}
    kept = [t for t in tools if not _is_mcp_tool(t, old_ids)]
    names = {t.spec.name for t in kept}
    added = []
    for tool in new_tools:
        if tool.spec.name not in names:
            names.add(tool.spec.name)
            added.append(tool)
    # Listas y dicts nuevos asignados de golpe (no se mutan en sitio) para no
    # romper a un hilo que los esté recorriendo en ese momento.
    agent._tools = kept + added
    executor = getattr(agent, "_executor", None)
    ex_tools = getattr(executor, "_tools", None)
    if isinstance(ex_tools, dict):
        new_ex = {
            name: tool
            for name, tool in ex_tools.items()
            if not _is_mcp_tool(tool, old_ids)
        }
        for tool in added:
            new_ex.setdefault(tool.spec.name, tool)
        executor._tools = new_ex
    agent._mcp_clients = list(new_clients)
    return True


# Segundos antes de cerrar los clientes MCP sustituidos (0 = al momento).
CLOSE_DELAY = 60.0


def _close_all(clients: List[Any]) -> None:
    for client in clients:
        try:
            client.close()
        except Exception:
            logger.debug("No se pudo cerrar un cliente MCP antiguo", exc_info=True)


def reload_app_mcp(app_state: Any) -> Dict[str, Any]:
    """Reconecta las herramientas MCP del servidor tras guardar ``mcp.json``.

    Actualiza ``app.state.mcp_tools`` (agentes gestionados), invalida la
    caché de ``agent_manager_routes`` y cambia en caliente las herramientas
    MCP del agente del chat (``app.state.agent``). Bloqueante: llamar desde
    un hilo.
    """
    config = getattr(app_state, "config", None)
    if config is None:
        return {
            "reloaded": False,
            "restart_required": True,
            "detail": "El servidor no expone su configuración; reinicia Artemisa.",
        }
    if not mcp_enabled(config):
        return {
            "reloaded": False,
            "restart_required": False,
            "detail": "MCP está desactivado en config.toml ([tools.mcp] enabled).",
        }
    if config_defines_servers(config):
        return {
            "reloaded": False,
            "restart_required": False,
            "detail": (
                "config.toml define [tools.mcp] servers y tiene prioridad: "
                "mcp.json no se usa."
            ),
        }

    with _reload_lock:
        new_tools, new_clients = load_store_tools()

        discovery_lock = getattr(app_state, "_mcp_discovery_lock", None)
        clients_lock = getattr(app_state, "_mcp_clients_lock", None)
        old_tools = list(getattr(app_state, "mcp_tools", []) or [])

        if discovery_lock is not None:
            discovery_lock.acquire()
        try:
            app_state.mcp_tools = list(new_tools)
            app_state._mcp_tools_cache = None
            if clients_lock is not None:
                clients_lock.acquire()
            try:
                old_clients = list(getattr(app_state, "_mcp_clients", []) or [])
                app_state._mcp_clients = list(new_clients)
            finally:
                if clients_lock is not None:
                    clients_lock.release()
        finally:
            if discovery_lock is not None:
                discovery_lock.release()

        agent = getattr(app_state, "agent", None)
        swapped = agent is not None and _swap_agent_tools(
            agent, old_tools, new_tools, new_clients
        )
        # Cierre diferido: una llamada a herramienta en curso puede seguir
        # usando el cliente viejo unos segundos.
        stale = [c for c in old_clients if c not in new_clients]
        if stale and CLOSE_DELAY <= 0:
            _close_all(stale)
        elif stale:
            timer = threading.Timer(CLOSE_DELAY, _close_all, args=(stale,))
            timer.daemon = True
            timer.start()

    return {
        "reloaded": True,
        "restart_required": False,
        "tools": len(new_tools),
        "agent_updated": bool(swapped),
    }


__all__ = [
    "MASK",
    "config_defines_servers",
    "convert_opencode",
    "load_store",
    "load_store_tools",
    "merge_update",
    "normalize",
    "public_view",
    "read_opencode_servers",
    "reload_app_mcp",
    "save_store",
    "store_path",
]

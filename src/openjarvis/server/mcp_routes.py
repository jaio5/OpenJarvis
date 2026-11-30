"""Conectores MCP configurables desde la app (fork de Javi).

CRUD sobre ``<config_dir>/mcp.json``, prueba de conexión e importación desde
OpenCode. Solo acepta peticiones de este ordenador. Tras guardar o borrar se
recargan en caliente las herramientas MCP del servidor (ver
:func:`openjarvis.mcp.app_store.reload_app_mcp`).
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from openjarvis.mcp import app_store

logger = logging.getLogger(__name__)

TEST_TIMEOUT_SECONDS = 20.0


def _require_local(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status_code=403, detail="Solo desde este ordenador")


router = APIRouter(
    prefix="/v1/mcp", tags=["mcp"], dependencies=[Depends(_require_local)]
)


class ServerIn(BaseModel):
    name: str
    command: Optional[str] = None
    args: List[str] = Field(default_factory=list)
    env: Dict[str, str] = Field(default_factory=dict)
    url: Optional[str] = None
    token: Optional[str] = None
    enabled: bool = True
    auto_approve: bool = False
    include_tools: Optional[List[str]] = None
    exclude_tools: Optional[List[str]] = None


class ServerPatch(BaseModel):
    command: Optional[str] = None
    args: Optional[List[str]] = None
    env: Optional[Dict[str, str]] = None
    url: Optional[str] = None
    token: Optional[str] = None
    enabled: Optional[bool] = None
    auto_approve: Optional[bool] = None
    include_tools: Optional[List[str]] = None
    exclude_tools: Optional[List[str]] = None


class ImportRequest(BaseModel):
    names: List[str]


def _find(servers: List[Dict[str, Any]], name: str) -> int:
    for index, server in enumerate(servers):
        if server.get("name") == name:
            return index
    raise HTTPException(status_code=404, detail=f"No existe el conector «{name}»")


def _status(request: Request) -> Dict[str, Any]:
    config = getattr(request.app.state, "config", None)
    overridden = config is not None and app_store.config_defines_servers(config)
    return {
        "path": str(app_store.store_path()),
        "config_override": overridden,
        "mcp_enabled": app_store.mcp_enabled(config) if config is not None else True,
    }


async def _reload(request: Request) -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(app_store.reload_app_mcp, request.app.state)
    except Exception as exc:  # la configuración ya está guardada
        logger.warning("Recarga de MCP fallida: %s", type(exc).__name__)
        return {
            "reloaded": False,
            "restart_required": True,
            "detail": f"No se pudo recargar en caliente ({type(exc).__name__}).",
        }


@router.get("/servers")
async def list_servers(request: Request) -> Dict[str, Any]:
    servers = app_store.load_store()
    return {
        "servers": [app_store.public_view(s) for s in servers],
        **_status(request),
    }


@router.post("/servers", status_code=201)
async def add_server(body: ServerIn, request: Request) -> Dict[str, Any]:
    try:
        server = app_store.normalize(body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if any(app_store.MASK in v for v in (server.get("env") or {}).values()):
        raise HTTPException(status_code=400, detail="Falta el valor de una variable")
    servers = app_store.load_store()
    if any(s.get("name") == server["name"] for s in servers):
        raise HTTPException(
            status_code=409, detail=f"Ya existe un conector «{server['name']}»"
        )
    servers.append(server)
    app_store.save_store(servers)
    return {"server": app_store.public_view(server), "reload": await _reload(request)}


@router.put("/servers/{name}")
async def update_server(
    name: str, body: ServerPatch, request: Request
) -> Dict[str, Any]:
    servers = app_store.load_store()
    index = _find(servers, name)
    try:
        updated = app_store.merge_update(
            servers[index], body.model_dump(exclude_unset=True)
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    servers[index] = updated
    app_store.save_store(servers)
    return {"server": app_store.public_view(updated), "reload": await _reload(request)}


@router.delete("/servers/{name}")
async def delete_server(name: str, request: Request) -> Dict[str, Any]:
    servers = app_store.load_store()
    index = _find(servers, name)
    servers.pop(index)
    app_store.save_store(servers)
    return {"deleted": name, "reload": await _reload(request)}


def _make_client(server: Dict[str, Any], timeout: float) -> Any:
    """Crea (sin inicializar) un ``MCPClient`` para *server*. Simulable en tests."""
    from openjarvis.mcp.client import MCPClient
    from openjarvis.mcp.transport import StdioTransport, StreamableHTTPTransport

    if server.get("url"):
        transport = StreamableHTTPTransport(
            url=server["url"],
            token=server.get("token"),
            connect_timeout=timeout,
            request_timeout=timeout,
        )
    else:
        transport = StdioTransport(
            command=[server["command"], *(server.get("args") or [])],
            env=server.get("env") or None,
            response_timeout=timeout,
        )
    return MCPClient(transport)


def _readable_error(exc: BaseException, server: Dict[str, Any]) -> str:
    if isinstance(exc, FileNotFoundError):
        return f"No se encuentra el comando «{server.get('command', '')}»."
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return f"Sin respuesta en {int(TEST_TIMEOUT_SECONDS)} s."
    try:
        import httpx

        if isinstance(exc, httpx.ConnectError):
            return f"No se pudo conectar con {server.get('url', '')}."
        if isinstance(exc, httpx.TimeoutException):
            return f"Sin respuesta en {int(TEST_TIMEOUT_SECONDS)} s."
        if isinstance(exc, httpx.HTTPStatusError):
            return f"El servidor respondió HTTP {exc.response.status_code}."
    except ImportError:
        pass
    text = str(exc).strip() or type(exc).__name__
    # No repetir secretos si el mensaje de error los incluyera.
    for value in list((server.get("env") or {}).values()) + [server.get("token")]:
        if value and len(str(value)) >= 4:
            text = text.replace(str(value), app_store.MASK)
    return text[:500]


@router.post("/servers/{name}/test")
async def test_server(name: str) -> Dict[str, Any]:
    servers = app_store.load_store()
    server = servers[_find(servers, name)]
    holder: Dict[str, Any] = {}

    def _probe() -> List[Dict[str, str]]:
        client = _make_client(server, TEST_TIMEOUT_SECONDS)
        holder["client"] = client
        try:
            client.initialize()
            specs = client.list_tools()
            return [{"name": s.name, "description": s.description or ""} for s in specs]
        finally:
            try:
                client.close()
            except Exception:
                pass

    try:
        tools = await asyncio.wait_for(
            asyncio.to_thread(_probe), timeout=TEST_TIMEOUT_SECONDS + 5
        )
    except Exception as exc:  # noqa: BLE001 - se devuelve legible
        client = holder.get("client")
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
        return {"ok": False, "error": _readable_error(exc, server), "tools": []}
    return {"ok": True, "tools": tools}


@router.get("/import/opencode")
async def import_opencode() -> Dict[str, Any]:
    try:
        path, found, servers = app_store.read_opencode_servers()
    except (OSError, ValueError) as exc:
        return {
            "path": str(app_store.opencode_config_path()),
            "found": True,
            "error": f"No se pudo leer la configuración de OpenCode: {exc}",
            "servers": [],
        }
    existing = {s.get("name") for s in app_store.load_store()}
    return {
        "path": str(path),
        "found": found,
        "servers": [
            {**app_store.public_view(s), "already_added": s["name"] in existing}
            for s in servers
        ],
    }


@router.post("/import/opencode")
async def import_opencode_add(body: ImportRequest, request: Request) -> Dict[str, Any]:
    """Añade los servidores elegidos de OpenCode (con sus valores reales).

    Así los secretos de ``environment`` no viajan a la interfaz: la lista del
    GET va enmascarada y aquí se copian del archivo original.
    """
    try:
        _, _, found = app_store.read_opencode_servers()
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    by_name = {s["name"]: s for s in found}
    servers = app_store.load_store()
    existing = {s.get("name") for s in servers}
    added: List[str] = []
    for name in body.names:
        if name in by_name and name not in existing:
            servers.append(by_name[name])
            existing.add(name)
            added.append(name)
    if not added:
        return {"added": [], "reload": None}
    app_store.save_store(servers)
    return {"added": added, "reload": await _reload(request)}


__all__ = ["router"]

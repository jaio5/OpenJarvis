"""Fork de Javi: estado y uso de OpenCode Zen/Go.

* ``GET  /v1/opencode/status``  qué motores tienen clave, de dónde sale y si
  responden (nunca devuelve la clave).
* ``POST /v1/opencode/refresh`` vuelve a leer las claves y reconstruye los
  motores dentro del ``MultiEngine`` (también lo hace ``/v1/cloud/reload``).
* ``GET  /v1/opencode/usage``   consumo de la suscripción Go.

Las claves se guardan desde la app en el almacén seguro de Windows
(``save_cloud_key`` en Tauri), que las pasa al servidor por variables de
entorno; si no hay ninguna, se usa la sesión de OpenCode del PC.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request

from openjarvis.engine.opencode import OPENCODE_ENGINES, OpenCodeGoEngine

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/opencode", tags=["opencode"])


def _unwrap_multi(app: Any):
    """Devuelve el ``MultiEngine`` interior, o ``None``."""
    from openjarvis.engine.multi import MultiEngine
    from openjarvis.security.guardrails import GuardrailsEngine
    from openjarvis.telemetry.instrumented_engine import InstrumentedEngine

    current = getattr(app.state, "engine", None)
    while current is not None:
        if isinstance(current, MultiEngine):
            return current
        if isinstance(current, InstrumentedEngine):
            current = current._inner
        elif isinstance(current, GuardrailsEngine):
            current = current._engine
        else:
            return None
    return None


def _installed(app: Any) -> dict[str, Any]:
    multi = _unwrap_multi(app)
    if multi is None:
        return {}
    return {k: e for k, e in multi._engines if k in OPENCODE_ENGINES}


def refresh_opencode_engines(app: Any) -> dict[str, bool]:
    """Reconstruye los motores de OpenCode con las claves actuales.

    Se añade cada motor que tenga clave (aunque la clave falle, para que el
    estado muestre el error) y se quita el que ya no la tenga.
    """
    from openjarvis.engine.multi import MultiEngine

    fresh = {}
    for key, cls in OPENCODE_ENGINES.items():
        eng = cls()
        if eng.has_key:
            fresh[key] = eng
        else:
            eng.close()

    multi = _unwrap_multi(app)
    if multi is None:
        if not fresh:
            return {}
        # Un solo motor local: envolverlo como hace /v1/cloud/reload.
        outer = app.state.engine
        inner = getattr(outer, "_inner", outer)
        name = getattr(app.state, "engine_name", "local")
        multi = MultiEngine([(name, inner)])
        if hasattr(outer, "_inner"):
            outer._inner = multi
        else:
            app.state.engine = multi
        app.state.engine_name = "multi"

    old = [e for k, e in multi._engines if k in OPENCODE_ENGINES]
    # Lista nueva asignada de golpe: un chat en curso nunca ve un estado a
    # medias. Los motores viejos se cierran más tarde para no cortar un
    # stream que todavía esté usando su cliente HTTP.
    multi._engines = [
        (k, e) for k, e in multi._engines if k not in OPENCODE_ENGINES
    ] + list(fresh.items())
    multi._refresh_map()
    if old:
        timer = threading.Timer(_CLOSE_DELAY, _close_all, args=(old,))
        timer.daemon = True
        timer.start()
    return {k: bool(e.list_models()) for k, e in fresh.items()}


_CLOSE_DELAY = 600.0  # segundos


def _close_all(engines: list) -> None:
    for eng in engines:
        try:
            eng.close()
        except Exception:  # pragma: no cover - cierre best-effort
            pass


@router.get("/status")
async def status(request: Request) -> dict[str, Any]:
    installed = _installed(request.app)
    out = []
    for key, cls in OPENCODE_ENGINES.items():
        eng = installed.get(key)
        if eng is not None:
            out.append(await asyncio.to_thread(eng.status))
        else:
            probe = cls()
            try:
                out.append(await asyncio.to_thread(probe.status))
            finally:
                probe.close()
    return {"providers": out}


@router.post("/refresh")
async def refresh(request: Request) -> dict[str, Any]:
    result = await asyncio.to_thread(refresh_opencode_engines, request.app)
    return {"status": "ok", "engines": result}


@router.get("/usage")
async def usage(request: Request) -> dict[str, Any]:
    eng = _installed(request.app).get("opencode_go")
    owned = eng is None
    if owned:
        eng = OpenCodeGoEngine()
    try:
        if not eng.has_key:
            raise HTTPException(status_code=404, detail="Sin clave de OpenCode Go")
        try:
            return await asyncio.to_thread(eng.usage)
        except httpx.HTTPStatusError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"OpenCode Go respondió HTTP {exc.response.status_code}",
            ) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail="OpenCode Go no responde") from exc
    finally:
        if owned:
            eng.close()


__all__ = ["refresh_opencode_engines", "router"]

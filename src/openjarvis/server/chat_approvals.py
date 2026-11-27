"""Aprobaciones del chat en la campana de la app (fork de Javi).

Cuando el agente del chat quiere usar una herramienta marcada con
``requires_confirmation`` (comandos de PowerShell, clic, escribir, abrir
aplicaciones…), se crea una acción pendiente en la bandeja de aprobaciones
(la misma que muestra la campana de la app) y el agente espera a que Javi
pulse Aprobar o Denegar. Si nadie responde en ``JARVIS_APPROVAL_TIMEOUT``
segundos (120 por defecto), se deniega.
"""

from __future__ import annotations

import json
import logging
import os
import time
from typing import Any

logger = logging.getLogger(__name__)

_LABELS = {
    "shell_exec": "Ejecutar en PowerShell",
    "desktop_open": "Abrir",
    "desktop_click": "Hacer clic",
    "desktop_type": "Escribir",
    "desktop_keys": "Pulsar teclas",
    "file_write": "Escribir archivo",
    "apply_patch": "Modificar archivo",
}


def _describe(tool_name: str, params: Any) -> str:
    label = _LABELS.get(tool_name, f"Usar {tool_name}")
    if isinstance(params, dict):
        for key in ("command", "target", "text", "keys", "path", "element"):
            if params.get(key):
                value = str(params[key])
                if len(value) > 160:
                    value = value[:157] + "…"
                return f"{label}: {value}"
        if "x" in params and "y" in params:
            return f"{label} en ({params['x']}, {params['y']})"
    return label


def approval_queue_confirm(tool_name: str, params: Any, prompt: str) -> bool:
    """Block until the action is approved or denied in the app's bell."""
    from openjarvis.server.approval_routes import _get_store
    from openjarvis.tools.approval_store import (
        STATUS_APPROVED,
        STATUS_DENIED,
        STATUS_EXPIRED,
    )

    timeout = float(os.environ.get("JARVIS_APPROVAL_TIMEOUT", "120") or 120)
    # La misma conexión que usan los botones de la campana: una sola conexión
    # a approvals.db evita bloqueos de SQLite entre lectura y escritura.
    store = _get_store()
    try:
        safe_params = json.loads(json.dumps(params, default=str))
    except Exception:
        safe_params = {"raw": str(params)}
    action = store.queue_action(
        action_type=f"chat_tool:{tool_name}",
        description=_describe(tool_name, params),
        payload={"tool": tool_name, "params": safe_params, "prompt": prompt},
        permission_key=f"chat_tool:{tool_name}",
        tier="medium",
        ttl_hours=1,
    )
    logger.info("Aprobación pendiente %s: %s", action.id, action.description)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = store.get_action(action.id)
        status = current.status if current else STATUS_DENIED
        if status == STATUS_APPROVED:
            return True
        if status in (STATUS_DENIED, STATUS_EXPIRED):
            return False
        time.sleep(0.5)
    store.update_status(action.id, STATUS_EXPIRED)
    return False


def install() -> None:
    """Register the approval-queue confirmer for server-side tool executors."""
    from openjarvis.tools._stubs import set_default_confirm_callback

    set_default_confirm_callback(approval_queue_confirm)


__all__ = ["approval_queue_confirm", "install"]

"""Fork de Javi: aprobaciones del chat vía la bandeja de la app."""

from __future__ import annotations

import threading
import time

from openjarvis.core.types import ToolCall, ToolResult
from openjarvis.tools._stubs import (
    BaseTool,
    ToolExecutor,
    ToolSpec,
    set_default_confirm_callback,
)


class _Danger(BaseTool):
    tool_id = "danger"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(name="danger", description="x", requires_confirmation=True)

    def execute(self, **params):
        return ToolResult(tool_name="danger", content="hecho")


def test_default_confirm_callback_used_when_not_interactive():
    calls = []
    set_default_confirm_callback(
        lambda name, params, prompt: calls.append(name) or True
    )
    try:
        ex = ToolExecutor([_Danger()])
        res = ex.execute(ToolCall(id="1", name="danger", arguments="{}"))
        assert res.success and res.content == "hecho"
        assert calls == ["danger"]
    finally:
        set_default_confirm_callback(None)


def test_denied_by_default_callback():
    set_default_confirm_callback(lambda *a: False)
    try:
        res = ToolExecutor([_Danger()]).execute(
            ToolCall(id="1", name="danger", arguments="{}")
        )
        assert not res.success and "no ha autorizado" in res.content
    finally:
        set_default_confirm_callback(None)


def test_approval_queue_roundtrip(tmp_path, monkeypatch):
    from openjarvis.server import approval_routes, chat_approvals
    from openjarvis.tools import approval_store

    store = approval_store.ApprovalStore(str(tmp_path / "approvals.db"))
    monkeypatch.setattr(approval_routes, "_store", store)
    monkeypatch.setenv("JARVIS_APPROVAL_TIMEOUT", "10")

    def approver():
        for _ in range(50):
            pending = store.list_pending()
            if pending:
                assert pending[0].description == "Ejecutar en PowerShell: dir"
                store.update_status(pending[0].id, approval_store.STATUS_APPROVED)
                return
            time.sleep(0.1)

    t = threading.Thread(target=approver)
    t.start()
    ok = chat_approvals.approval_queue_confirm("shell_exec", {"command": "dir"}, "p")
    t.join()
    assert ok is True

"""Fork de Javi: regresiones de la revisión de QA."""

from __future__ import annotations

import json

import httpx
import pytest
import respx

from openjarvis.core.types import Message, Role
from openjarvis.engine import ollama as ollama_mod
from openjarvis.engine import opencode as oc
from openjarvis.engine._base import THINK_MODE, EngineConnectionError
from openjarvis.engine.multi import MultiEngine
from openjarvis.server.routes import strip_documents

HOST = "http://ollama.test"


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    ollama_mod._THINKING_CACHE.clear()
    monkeypatch.setattr(oc, "_OPENCODE_AUTH", tmp_path / "auth.json")
    monkeypatch.setattr(oc, "get_config_dir", lambda: tmp_path)
    for var in ("OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"):
        monkeypatch.delenv(var, raising=False)


def test_think_not_sent_to_models_without_thinking():
    eng = ollama_mod.OllamaEngine(host=HOST)
    with respx.mock:
        respx.post(f"{HOST}/api/show").mock(
            return_value=httpx.Response(200, json={"capabilities": ["completion", "vision"]})
        )
        chat = respx.post(f"{HOST}/api/chat").mock(
            return_value=httpx.Response(200, json={"message": {"content": "ok"}, "done": True})
        )
        token = THINK_MODE.set(True)
        try:
            eng.generate([Message(role=Role.USER, content="x")], model="qwen2.5vl:7b")
            eng.generate([Message(role=Role.USER, content="y")], model="qwen2.5vl:7b")
        finally:
            THINK_MODE.reset(token)
    body = json.loads(chat.calls.last.request.content)
    assert body["think"] is False
    assert ollama_mod._THINKING_CACHE[(HOST, "qwen2.5vl:7b")] is False


def test_think_sent_to_thinking_models():
    assert_caps = {"capabilities": ["completion", "thinking", "tools"]}
    with respx.mock:
        respx.post(f"{HOST}/api/show").mock(return_value=httpx.Response(200, json=assert_caps))
        assert ollama_mod.supports_thinking(HOST, "qwen3:14b") is True


def test_strip_documents():
    text = '<documento nombre="a.pdf" recortado="sí">\nmucho texto\n</documento>\n\n¿Qué dice?'
    assert strip_documents(text) == "¿Qué dice?"
    assert strip_documents("<documentos> no es un bloque") == "<documentos> no es un bloque"
    assert strip_documents(None) == ""


class _Local:
    engine_id = "ollama"
    is_cloud = False

    def list_models(self):
        return ["qwen3:14b"]

    def close(self):
        pass


def test_expired_opencode_key_gives_clear_error():
    cloud = oc.OpenCodeGoEngine(api_key="sk-caducada")
    multi = MultiEngine([("ollama", _Local())])
    multi._engines.append(("opencode_go", cloud))
    with respx.mock:
        respx.get("https://opencode.ai/inference/go/v1/models").mock(
            return_value=httpx.Response(401, json={"error": "Invalid credential"})
        )
        with pytest.raises(EngineConnectionError, match="caducada"):
            multi._engine_for("opencode-go/kimi-k3")


def test_opencode_without_engine_says_how_to_configure():
    multi = MultiEngine([("ollama", _Local())])
    with pytest.raises(EngineConnectionError, match="Ajustes"):
        multi._engine_for("opencode/kimi-k3")

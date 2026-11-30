"""Fork de Javi: motores OpenCode Zen y Go."""

from __future__ import annotations

import json
import logging

import httpx
import pytest
import respx

from openjarvis.core.types import Message, Role
from openjarvis.engine import opencode as oc
from openjarvis.engine.multi import CLOUD_FALLBACK_MODEL, MultiEngine

_MODELS = {
    "data": [
        {"id": "kimi-k3"},
        {"id": "claude-sonnet-5-5"},
        {"id": "big-pickle"},
        {"id": "deepseek-v4.1-flash-free"},
        {"id": "text-embedding-3-small"},
    ]
}
_CHAT = {
    "choices": [{"message": {"content": "hola"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 3, "completion_tokens": 1},
    "model": "kimi-k3",
}
_GO_CHAT = "https://opencode.ai/inference/go/openai/v1/chat/completions"


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    """Que los tests no lean la sesión real de OpenCode ni cloud-keys.env."""
    monkeypatch.setattr(oc, "_OPENCODE_AUTH", tmp_path / "auth.json")
    monkeypatch.setattr(oc, "get_config_dir", lambda: tmp_path)
    return tmp_path


class TestKeyResolution:
    def test_no_key(self):
        assert oc.resolve_key("OPENCODE_API_KEY", "opencode") == ("", "")
        eng = oc.OpenCodeZenEngine()
        assert not eng.has_key
        assert eng.list_models() == []
        assert not eng.health()

    def test_order_env_file_auth(self, isolated, monkeypatch):
        (isolated / "auth.json").write_text(
            json.dumps({"opencode-go": {"type": "api", "key": "sk-auth"}})
        )
        assert oc.resolve_key("OPENCODE_GO_API_KEY", "opencode-go") == (
            "sk-auth",
            "opencode",
        )
        (isolated / "cloud-keys.env").write_text('OPENCODE_GO_API_KEY="sk-file"\n')
        assert oc.resolve_key("OPENCODE_GO_API_KEY", "opencode-go") == (
            "sk-file",
            "archivo",
        )
        monkeypatch.setenv("OPENCODE_GO_API_KEY", "sk-env")
        assert oc.resolve_key("OPENCODE_GO_API_KEY", "opencode-go") == (
            "sk-env",
            "env",
        )

    def test_oauth_entries_ignored(self, isolated):
        (isolated / "auth.json").write_text(
            json.dumps({"opencode": {"type": "oauth", "access": "x"}})
        )
        assert oc.resolve_key("OPENCODE_API_KEY", "opencode") == ("", "")


class TestZen:
    def test_models_prefixed_and_filtered(self):
        eng = oc.OpenCodeZenEngine(api_key="sk-test")
        with respx.mock:
            route = respx.get("https://opencode.ai/inference/v1/models").mock(
                return_value=httpx.Response(200, json=_MODELS)
            )
            models = eng.list_models()
            eng.list_models()  # cacheado
        assert models == ["opencode/claude-sonnet-5-5", "opencode/kimi-k3"]
        assert route.call_count == 1
        assert route.calls.last.request.headers["Authorization"] == "Bearer sk-test"

    def test_generate_strips_prefix(self):
        eng = oc.OpenCodeZenEngine(api_key="sk-test")
        with respx.mock:
            route = respx.post(
                "https://opencode.ai/inference/openai/v1/chat/completions"
            ).mock(return_value=httpx.Response(200, json=_CHAT))
            out = eng.generate(
                [Message(role=Role.USER, content="hola")], model="opencode/kimi-k3"
            )
        assert out["content"] == "hola"
        assert json.loads(route.calls.last.request.content)["model"] == "kimi-k3"

    def test_bad_key_reports_error_without_leaking(self, caplog):
        eng = oc.OpenCodeZenEngine(api_key="sk-secret-123")
        with respx.mock, caplog.at_level(logging.DEBUG):
            respx.get("https://opencode.ai/inference/v1/models").mock(
                return_value=httpx.Response(401, json={"error": "Invalid credential"})
            )
            st = eng.status()
        assert st["ok"] is False
        assert "caducada" in st["error"]
        assert "sk-secret-123" not in caplog.text
        assert "sk-secret-123" not in json.dumps(st)


class TestGo:
    def test_go_paths(self):
        eng = oc.OpenCodeGoEngine(api_key="sk-go")
        with respx.mock:
            respx.get("https://opencode.ai/inference/go/v1/models").mock(
                return_value=httpx.Response(200, json={"data": [{"id": "kimi-k3"}]})
            )
            chat = respx.post(_GO_CHAT).mock(
                return_value=httpx.Response(200, json=_CHAT)
            )
            assert eng.list_models() == ["opencode-go/kimi-k3"]
            eng.generate(
                [Message(role=Role.USER, content="x")], model="opencode-go/kimi-k3"
            )
        assert chat.called


class _Local:
    engine_id = "ollama"
    is_cloud = False

    def __init__(self):
        self.calls = []

    def list_models(self):
        return ["qwen3:14b"]

    def generate(self, messages, *, model, **kw):
        self.calls.append(model)
        return {"content": "local", "model": model}

    def close(self):
        pass


class TestFallback:
    def _multi(self):
        cloud = oc.OpenCodeGoEngine(api_key="sk-go")
        cloud._models_cache = ["opencode-go/kimi-k3"]
        cloud._models_at = 1e18
        local = _Local()
        return MultiEngine([("ollama", local), ("opencode_go", cloud)]), local

    def test_falls_back_to_local_when_set(self):
        multi, local = self._multi()
        token = CLOUD_FALLBACK_MODEL.set("qwen3:14b")
        try:
            with respx.mock:
                respx.post(_GO_CHAT).mock(
                    return_value=httpx.Response(429, text="rate limited")
                )
                out = multi.generate(
                    [Message(role=Role.USER, content="x")],
                    model="opencode-go/kimi-k3",
                )
        finally:
            CLOUD_FALLBACK_MODEL.reset(token)
        assert out["content"] == "local"
        assert local.calls == ["qwen3:14b"]

    def test_no_fallback_when_unset(self):
        multi, _ = self._multi()
        with respx.mock:
            respx.post(_GO_CHAT).mock(
                return_value=httpx.Response(429, text="rate limited")
            )
            with pytest.raises(Exception):
                multi.generate(
                    [Message(role=Role.USER, content="x")],
                    model="opencode-go/kimi-k3",
                )

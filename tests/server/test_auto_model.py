"""Tests del selector automático de modelo (fork de Javi)."""

from __future__ import annotations

import pytest

from openjarvis.server import auto_model

INSTALLED = ["qwen3:14b", "qwen2.5-coder:14b", "qwen3:4b", "qwen2.5vl:7b"]

ROLES = """
[roles]
code = "qwen2.5-coder:14b"
reasoning = "qwen3:14b"
general = "qwen3:14b"
fast = "qwen3:4b"
vision = "qwen2.5vl:7b"

[keywords]
code = ["esp32"]
"""


@pytest.fixture()
def roles_file(tmp_path, monkeypatch):
    path = tmp_path / "model_roles.toml"
    path.write_text(ROLES, encoding="utf-8")
    monkeypatch.setattr(auto_model._CONFIG, "_path", path)
    monkeypatch.setattr(auto_model._CONFIG, "_mtime", -1.0)
    return path


@pytest.mark.parametrize(
    ("query", "role"),
    [
        ("hola jarvis", "fast"),
        ("programa un script en python que renombre fotos", "code"),
        ("tengo un bug en mi componente de React", "code"),
        ("configura el wifi del esp32", "code"),
        ("analiza por qué bajan las ventas este mes", "reasoning"),
        ("abre spotify y pon música", "general"),
        ("busca en google el tiempo en Alicante", "general"),
        ("qué ves en mi pantalla", "general"),
        ("escríbeme un email para un cliente con la tarifa", "general"),
    ],
)
def test_classify(roles_file, query, role):
    assert auto_model.classify(query) == role


def test_pick_model_uses_role(roles_file):
    assert auto_model.pick_model("arregla este error de compilación", INSTALLED) == (
        "qwen2.5-coder:14b",
        "code",
    )


def test_pick_model_falls_back_to_general(roles_file):
    installed = ["qwen3:14b"]
    assert auto_model.pick_model("hola", installed) == ("qwen3:14b", "general")


def test_pick_model_matches_latest_tag(roles_file):
    roles_file.write_text('[roles]\ngeneral = "llama3.2"\n', encoding="utf-8")
    auto_model._CONFIG._mtime = -1.0
    assert auto_model.pick_model("hola", ["llama3.2:latest"])[0] == "llama3.2:latest"


def test_disabled_without_file(tmp_path, monkeypatch):
    monkeypatch.setattr(auto_model._CONFIG, "_path", tmp_path / "nope.toml")
    monkeypatch.setattr(auto_model._CONFIG, "_mtime", -1.0)
    assert auto_model.is_enabled() is False
    model, role = auto_model.pick_model("hola", ["a:1", "b:2"], fallback="b:2")
    assert (model, role) == ("b:2", "default")


def test_never_picks_missing_model(roles_file):
    roles_file.write_text(
        '[roles]\ngeneral = "qwen3:14b"\nfast = "qwen3:4b"\n', encoding="utf-8"
    )
    auto_model._CONFIG._mtime = -1.0
    installed = ["nomic-embed-text:latest", "gemma4:e4b", "qwen3:8b", "qwen2.5vl:3b"]
    model, _ = auto_model.pick_model("hola", installed, fallback="qwen3:14b")
    assert model == "qwen3:8b"


def test_desktop_tools_registered():
    import importlib

    import openjarvis.tools.desktop_control as desktop_control
    from openjarvis.core.registry import ToolRegistry

    importlib.reload(desktop_control)  # conftest vacía los registros entre tests

    for name in (
        "desktop_screenshot",
        "desktop_elements",
        "desktop_click",
        "desktop_type",
        "desktop_keys",
        "desktop_open",
    ):
        assert ToolRegistry.contains(name), name


def test_update_status_reports_git_state(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from openjarvis.server import javi_update

    outputs = {
        "fetch": "",
        "rev-parse --short HEAD": "aaa111",
        "rev-parse --short origin/main": "bbb222",
        "rev-list --count HEAD..origin/main": "2",
        "rev-list --count origin/main..HEAD": "0",
        "log": "bbb222 Nuevo tema\nccc333 Arreglo",
        "status": "",
    }

    def fake_git(args, timeout=60.0):
        key = " ".join(args)
        for prefix, value in outputs.items():
            if key.startswith(prefix):
                return value
        raise AssertionError(key)

    monkeypatch.setattr(javi_update, "_git", fake_git)
    app = FastAPI()
    app.include_router(javi_update.router)
    data = TestClient(app).get("/api/javi/update").json()
    assert data["behind"] == 2
    assert data["current"] == "aaa111"
    assert data["changes"] == ["bbb222 Nuevo tema", "ccc333 Arreglo"]


def test_code_role_hides_file_tools_unless_asked():
    assert auto_model.hidden_tools_for("code", "escribe una función factorial") == {
        "file_write",
        "apply_patch",
    }
    assert (
        auto_model.hidden_tools_for("code", "guárdalo en factorial.py") == frozenset()
    )
    assert auto_model.hidden_tools_for("general", "escribe un email") == frozenset()


def test_executor_respects_hidden_tools():
    from openjarvis.tools._stubs import HIDDEN_TOOLS, BaseTool, ToolExecutor, ToolSpec

    class T(BaseTool):
        def __init__(self, name):
            self._n = name

        @property
        def spec(self):
            return ToolSpec(name=self._n, description="x")

        def execute(self, **p):
            return None

    ex = ToolExecutor([T("file_write"), T("think")])
    token = HIDDEN_TOOLS.set(frozenset({"file_write"}))
    try:
        names = [t["function"]["name"] for t in ex.get_openai_tools()]
    finally:
        HIDDEN_TOOLS.reset(token)
    assert names == ["think"]


# --- Fork de Javi: OpenCode en modo auto -------------------------------------


def test_cloud_models_never_picked_by_heuristic(roles_file):
    installed = ["opencode-go/qwen3.8-max", "llama3.2:3b"]
    model, _ = auto_model.pick_model("hola", installed, fallback="")
    assert model == "llama3.2:3b"


def test_role_can_name_cloud_model(roles_file):
    roles_file.write_text(
        ROLES.replace('code = "qwen2.5-coder:14b"', 'code = "opencode-go/kimi-k3"'),
        encoding="utf-8",
    )
    installed = INSTALLED + ["opencode-go/kimi-k3"]
    model, role = auto_model.pick_model(
        "programa un script en python", installed, fallback=""
    )
    assert (model, role) == ("opencode-go/kimi-k3", "code")
    assert auto_model.local_fallback(installed) == "qwen3:14b"


def test_opencode_ids_not_openrouter():
    from openjarvis.server.cloud_router import get_provider

    assert get_provider("opencode/kimi-k3") is None
    assert get_provider("opencode-go/kimi-k3") is None
    assert get_provider("meta-llama/llama-3-8b") == "openrouter"

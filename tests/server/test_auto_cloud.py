"""Fork de Javi: «auto» con nube para lo difícil y regla de privacidad."""

from __future__ import annotations

import json
import sqlite3
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from openjarvis.server import auto_model
from openjarvis.server import projects_router as pr

LOCAL = ["qwen3:14b", "qwen2.5-coder:14b", "qwen3:4b", "qwen2.5vl:7b"]
CLOUD = ["opencode-go/glm-5.3", "opencode-go/kimi-k3", "opencode-go/deepseek-v4-pro"]

ROLES = """
[roles]
code = "qwen2.5-coder:14b"
reasoning = "qwen3:14b"
general = "qwen3:14b"
fast = "qwen3:4b"
vision = "qwen2.5vl:7b"
"""

CLOUD_SECTION = """
[cloud]
enabled = true
min_complexity = 0.35
"""

HARD_CODE = (
    "Refactoriza este módulo de Python: separa la capa de acceso a datos, "
    "añade tests con pytest, y explica paso a paso por qué cada cambio "
    "mejora el diseño."
)
EASY_CODE = "escribe una función en python que sume dos números"
HARD_REASONING = (
    "analiza los pros y contras de usar Kafka frente a RabbitMQ para un "
    "sistema de pedidos con picos, y propón una estrategia de migración "
    "paso a paso"
)
MULTI_STEP = (
    "abre el navegador, busca vuelos a Roma para el viernes y luego guarda "
    "un resumen en un archivo del escritorio"
)


@pytest.fixture()
def roles_file(tmp_path, monkeypatch):
    path = tmp_path / "model_roles.toml"
    path.write_text(ROLES + CLOUD_SECTION, encoding="utf-8")
    monkeypatch.setattr(auto_model._CONFIG, "_path", path)
    monkeypatch.setattr(auto_model._CONFIG, "_mtime", -1.0)
    return path


def _rewrite(path, text):
    path.write_text(text, encoding="utf-8")
    auto_model._CONFIG._mtime = -1.0


# --- Decisión -----------------------------------------------------------------


def test_hard_code_goes_to_cloud_by_preference(roles_file):
    r = auto_model.decide(HARD_CODE, LOCAL + CLOUD)
    assert (r.model, r.where, r.role) == ("opencode-go/kimi-k3", "nube", "code")
    assert r.reason == "código complejo → nube"


def test_hard_reasoning_uses_reasoning_preference(roles_file):
    r = auto_model.decide(HARD_REASONING, LOCAL + CLOUD)
    assert (r.model, r.where) == ("opencode-go/deepseek-v4-pro", "nube")


def test_easy_and_fast_stay_local(roles_file):
    r = auto_model.decide(EASY_CODE, LOCAL + CLOUD)
    assert (r.model, r.where) == ("qwen2.5-coder:14b", "local")
    r = auto_model.decide("hola", LOCAL + CLOUD, to_agent=True)
    assert (r.model, r.where) == ("qwen3:4b", "local")


def test_agent_multi_step_goes_to_cloud_only_with_agent(roles_file):
    r = auto_model.decide(MULTI_STEP, LOCAL + CLOUD, to_agent=True)
    assert (r.model, r.where, r.role) == ("opencode-go/kimi-k3", "nube", "agent")
    r = auto_model.decide("abre spotify y pon música", LOCAL + CLOUD, to_agent=True)
    assert r.where == "local"
    r = auto_model.decide(MULTI_STEP, LOCAL + CLOUD, to_agent=False)
    assert r.where == "local"


def test_fixed_model_wins_and_falls_back_to_list(roles_file):
    _rewrite(roles_file, ROLES + CLOUD_SECTION + 'code = "glm-5.3"\n')
    assert auto_model.decide(HARD_CODE, LOCAL + CLOUD).model == "opencode-go/glm-5.3"
    _rewrite(roles_file, ROLES + CLOUD_SECTION + 'code = "opencode-go/nope"\n')
    assert auto_model.decide(HARD_CODE, LOCAL + CLOUD).model == "opencode-go/kimi-k3"


def test_custom_preference_list(roles_file):
    _rewrite(
        roles_file,
        ROLES + CLOUD_SECTION + '[cloud.prefer]\ncode = ["deepseek-v4-pro"]\n',
    )
    assert (
        auto_model.decide(HARD_CODE, LOCAL + CLOUD).model
        == "opencode-go/deepseek-v4-pro"
    )


def test_without_cloud_section_never_cloud(roles_file):
    _rewrite(roles_file, ROLES)
    assert auto_model.decide(HARD_CODE, LOCAL + CLOUD).where == "local"


def test_disabled_never_cloud(roles_file):
    _rewrite(roles_file, ROLES + "[cloud]\nenabled = false\n")
    assert auto_model.decide(HARD_CODE, LOCAL + CLOUD).where == "local"


def test_cloud_unavailable_falls_back_with_reason(roles_file):
    r = auto_model.decide(
        HARD_CODE, LOCAL, cloud_unavailable_reason="clave no válida o caducada"
    )
    assert (r.model, r.where) == ("qwen2.5-coder:14b", "local")
    assert r.reason == "nube no disponible: clave no válida o caducada"


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        ({"has_documents": True}, "privado: documentos adjuntos"),
        ({"has_images": True}, "privado: imágenes adjuntas"),
        ({"private_project": True}, "privado: proyecto privado"),
    ],
)
def test_privacy_beats_cloud(roles_file, kwargs, reason):
    r = auto_model.decide(HARD_CODE, LOCAL + CLOUD, to_agent=True, **kwargs)
    assert r.where == "local"
    assert not auto_model.is_cloud_id(r.model)
    assert r.reason == reason


def test_privacy_beats_cloud_model_named_in_roles(roles_file):
    _rewrite(roles_file, ROLES.replace('"qwen2.5-coder:14b"', '"opencode-go/kimi-k3"'))
    r = auto_model.decide(EASY_CODE, LOCAL + CLOUD, has_documents=True)
    assert r.where == "local"
    assert r.model == "qwen3:14b"


# --- Proyectos privados -----------------------------------------------------------


@pytest.fixture()
def projects_db(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "get_config_dir", lambda: tmp_path)
    return tmp_path


def test_project_private_flag_and_migration(projects_db):
    # Base de datos antigua sin la columna «private».
    conn = sqlite3.connect(str(projects_db / "projects.db"))
    conn.execute(
        "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL,"
        " instructions TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,"
        " updated_at INTEGER NOT NULL)"
    )
    conn.execute("INSERT INTO projects VALUES ('old', 'Viejo', '', 1, 1)")
    conn.commit()
    conn.close()
    assert pr.get_project("old")["private"] is False
    assert pr.is_private("old") is False

    p = pr.create_project("Secreto", private=True)
    assert p["private"] is True and pr.is_private(p["id"])
    assert pr.update_project(p["id"], private=False)["private"] is False
    assert pr.update_project(p["id"], name="Otro")["private"] is False
    assert pr.is_private(None) is False
    assert pr.is_private("no-existe") is False


def test_project_private_via_http(projects_db):
    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(pr.router)
    client = TestClient(app)
    p = client.post("/v1/projects", json={"name": "A", "private": True}).json()
    assert p["private"] is True
    p = client.put(f"/v1/projects/{p['id']}", json={"private": False}).json()
    assert p["private"] is False


# --- Ruta /v1/chat/completions -------------------------------------------------------


def _engine(models):
    engine = MagicMock()
    engine.engine_id = "mock"
    engine.health.return_value = True
    engine.list_models.return_value = list(models)

    async def stream(messages, *, model, temperature=0.7, max_tokens=1024, **kw):
        for token in ["Hola", " ", "mundo"]:
            yield token

    engine.stream = stream
    return engine


def _client(models):
    from openjarvis.core.config import JarvisConfig
    from openjarvis.server.app import create_app

    cfg = JarvisConfig()
    cfg.analytics.enabled = False
    cfg.traces.enabled = False
    cfg.security.enabled = False
    cfg.agent.context_from_memory = False
    app = create_app(_engine(models), "qwen3:14b", config=cfg)
    return TestClient(app)


def _stream(client, body):
    resp = client.post("/v1/chat/completions", json={**body, "stream": True})
    assert resp.status_code == 200, resp.text
    chunks = [
        json.loads(line[6:])
        for line in resp.text.splitlines()
        if line.startswith("data: ") and line != "data: [DONE]"
    ]
    return chunks


def test_stream_first_chunk_has_resolved_model_and_routing(roles_file):
    chunks = _stream(
        _client(LOCAL + CLOUD),
        {"model": "auto", "messages": [{"role": "user", "content": HARD_CODE}]},
    )
    first = chunks[0]
    assert first["model"] == "opencode-go/kimi-k3"
    assert first["routing"]["where"] == "nube"
    assert first["routing"]["reason"] == "código complejo → nube"
    assert chunks[-1]["routing"]["model"] == "opencode-go/kimi-k3"


def test_stream_with_document_stays_local(roles_file):
    content = f'<documento nombre="a.pdf">secreto</documento>\n{HARD_CODE}'
    chunks = _stream(
        _client(LOCAL + CLOUD),
        {
            "model": "auto",
            "messages": [
                {"role": "user", "content": content},
                {"role": "assistant", "content": "vale"},
                {"role": "user", "content": HARD_CODE},
            ],
        },
    )
    assert chunks[0]["model"] == "qwen2.5-coder:14b"
    assert chunks[0]["routing"] == {
        "model": "qwen2.5-coder:14b",
        "where": "local",
        "reason": "privado: documentos adjuntos",
        "role": "code",
    }


def test_stream_manual_model_routing(roles_file):
    chunks = _stream(
        _client(LOCAL),
        {"model": "qwen3:14b", "messages": [{"role": "user", "content": "hola"}]},
    )
    assert chunks[0]["model"] == "qwen3:14b"
    assert chunks[0]["routing"]["reason"] == "elegido a mano"
    assert chunks[0]["routing"]["where"] == "local"


def test_private_project_auto_stays_local(roles_file, projects_db):
    p = pr.create_project("Privado", private=True)
    chunks = _stream(
        _client(LOCAL + CLOUD),
        {
            "model": "auto",
            "project_id": p["id"],
            "messages": [{"role": "user", "content": HARD_CODE}],
        },
    )
    assert chunks[0]["routing"]["where"] == "local"
    assert chunks[0]["routing"]["reason"] == "privado: proyecto privado"


def test_private_project_rejects_manual_cloud_model(roles_file, projects_db):
    p = pr.create_project("Privado", private=True)
    body = {
        "model": "opencode-go/kimi-k3",
        "project_id": p["id"],
        "messages": [{"role": "user", "content": "hola"}],
    }
    client = _client(LOCAL + CLOUD)
    chunks = _stream(client, body)
    text = "".join(
        c["choices"][0]["delta"].get("content") or "" for c in chunks if c["choices"]
    )
    assert "proyecto es privado" in text
    resp = client.post("/v1/chat/completions", json=body)
    assert resp.status_code == 400
    assert "privado" in resp.json()["detail"]


def test_public_project_allows_manual_cloud_model(roles_file, projects_db):
    p = pr.create_project("Público")
    chunks = _stream(
        _client(LOCAL + CLOUD),
        {
            "model": "opencode-go/kimi-k3",
            "project_id": p["id"],
            "messages": [{"role": "user", "content": "hola"}],
        },
    )
    assert chunks[0]["routing"]["where"] == "nube"


def _collect(streaming) -> list[dict]:
    import asyncio

    async def run():
        out = []
        async for raw in streaming.body_iterator:
            raw = raw.decode() if isinstance(raw, bytes) else raw
            for line in raw.splitlines():
                if line.startswith("data: ") and line != "data: [DONE]":
                    out.append(json.loads(line[6:]))
        return out

    return asyncio.run(run())


def test_agent_stream_carries_routing(monkeypatch):
    import asyncio

    from openjarvis.server import routes
    from openjarvis.server.models import (
        ChatCompletionRequest,
        ChatCompletionResponse,
        ChatMessage,
        Choice,
        ChoiceMessage,
        UsageInfo,
    )

    response = ChatCompletionResponse(
        model="opencode-go/kimi-k3",
        choices=[Choice(message=ChoiceMessage(role="assistant", content="ok"))],
        usage=UsageInfo(),
    )
    monkeypatch.setattr(routes, "_handle_agent", lambda *a, **k: response)
    req = ChatCompletionRequest(
        model="opencode-go/kimi-k3",
        messages=[ChatMessage(role="user", content="hola")],
        stream=True,
    )
    routing = {
        "model": "opencode-go/kimi-k3",
        "where": "nube",
        "reason": "tarea de varios pasos → nube",
        "role": "agent",
    }
    streaming = asyncio.run(
        routes._handle_agent_stream(object(), req.model, req, routing=routing)
    )
    chunks = _collect(streaming)
    assert chunks[0]["model"] == "opencode-go/kimi-k3"
    assert chunks[0]["routing"] == routing
    assert chunks[-1]["routing"] == routing


def test_tools_stream_carries_routing():
    import asyncio

    from openjarvis.engine._stubs import StreamChunk
    from openjarvis.server import routes
    from openjarvis.server.models import ChatCompletionRequest, ChatMessage

    engine = MagicMock()
    engine.engine_id = "mock"

    async def stream_full(messages, *, model, **kw):
        yield StreamChunk(content="hola", finish_reason="stop")

    engine.stream_full = stream_full
    req = ChatCompletionRequest(
        model="qwen3:14b",
        messages=[ChatMessage(role="user", content="hola")],
        stream=True,
        tools=[{"type": "function", "function": {"name": "x", "parameters": {}}}],
    )
    streaming = asyncio.run(routes._handle_stream_tools(engine, "qwen3:14b", req))
    chunks = _collect(streaming)
    assert chunks[0]["model"] == "qwen3:14b"
    assert chunks[0]["routing"] == {
        "model": "qwen3:14b",
        "where": "local",
        "reason": "elegido a mano",
        "role": "",
    }


def test_cloud_unavailable_reason_from_engines():
    from openjarvis.engine.multi import MultiEngine
    from openjarvis.server.routes import _cloud_unavailable_reason

    class FakeCloud:
        model_prefix = "opencode-go/"
        has_key = True
        last_error = "clave no válida o caducada"

        def owns(self, m):
            return m.startswith(self.model_prefix)

        def list_models(self):
            return []

    local = MagicMock()
    local.list_models.return_value = ["qwen3:14b"]
    multi = MultiEngine([("ollama", local), ("opencode_go", FakeCloud())])
    assert _cloud_unavailable_reason(multi) == "clave no válida o caducada"
    assert _cloud_unavailable_reason(local) == "OpenCode no configurado"


def test_fallback_updates_routing_info():
    from openjarvis.engine._base import EngineConnectionError
    from openjarvis.engine.multi import (
        CLOUD_FALLBACK_INFO,
        CLOUD_FALLBACK_MODEL,
        _fallback_for,
    )

    info = {"model": "opencode-go/kimi-k3", "where": "nube", "reason": "x"}
    t1 = CLOUD_FALLBACK_MODEL.set("qwen3:14b")
    t2 = CLOUD_FALLBACK_INFO.set(info)
    try:
        assert _fallback_for("opencode-go/kimi-k3", EngineConnectionError("x")) == (
            "qwen3:14b"
        )
    finally:
        CLOUD_FALLBACK_INFO.reset(t2)
        CLOUD_FALLBACK_MODEL.reset(t1)
    assert info["model"] == "qwen3:14b" and info["where"] == "local"

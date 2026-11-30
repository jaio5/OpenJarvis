"""Fork de Javi: fallos de privacidad de «auto» encontrados por el QA.

1. Un chat con imágenes o documentos llegaba a la nube en turnos posteriores.
2. Deep Research se saltaba la regla del proyecto privado.
3. La memoria personal se mandaba a la nube cuando la elegía «auto».
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from openjarvis.core.config import JarvisConfig
from openjarvis.memory.store import Fact
from openjarvis.server import auto_model
from openjarvis.server import projects_router as pr
from openjarvis.server import research_router
from tests.server.test_auto_cloud import (  # noqa: F401 (fixtures)
    CLOUD,
    HARD_CODE,
    LOCAL,
    _client,
    _stream,
    projects_db,
    roles_file,
)

# --- 1. Adjuntos en turnos anteriores ---------------------------------------


def test_decide_has_attachments_is_private(roles_file):
    r = auto_model.decide(HARD_CODE, LOCAL + CLOUD, to_agent=True, has_attachments=True)
    assert r.where == "local"
    assert not auto_model.is_cloud_id(r.model)
    assert r.reason == "privado: adjuntos en la conversación"


def test_decide_specific_reasons_win_over_attachments_flag(roles_file):
    r = auto_model.decide(
        HARD_CODE, LOCAL + CLOUD, has_documents=True, has_attachments=True
    )
    assert r.reason == "privado: documentos adjuntos"


def _qa_images_body(**extra):
    # Lo que manda useChatSender: la imagen solo viaja en el turno que la trajo.
    return {
        "model": "auto",
        "messages": [
            {"role": "user", "content": "¿Qué pone en esta captura?"},
            {
                "role": "assistant",
                "content": "Es la factura de la luz de Javier, DNI 1234...",
            },
            {"role": "user", "content": HARD_CODE},
        ],
        **extra,
    }


def test_followup_after_image_stays_local(roles_file):
    """Reproducción del QA (test_qa_images.py), ya con el indicador."""
    chunks = _stream(_client(LOCAL + CLOUD), _qa_images_body(has_attachments=True))
    assert chunks[0]["routing"]["where"] == "local"
    assert chunks[0]["routing"]["reason"] == "privado: adjuntos en la conversación"
    assert not auto_model.is_cloud_id(chunks[0]["model"])


def test_followup_without_flag_still_checks_images_server_side(roles_file):
    # El servidor no confía solo en el indicador: si el historial trae la
    # imagen, sigue siendo privado aunque el cliente no lo diga.
    body = _qa_images_body()
    body["messages"][0]["images"] = ["data:image/png;base64,AAAA"]
    chunks = _stream(_client(LOCAL + CLOUD), body)
    assert chunks[0]["routing"]["reason"] == "privado: imágenes adjuntas"


def test_has_attachments_false_does_not_block_cloud(roles_file):
    chunks = _stream(_client(LOCAL + CLOUD), _qa_images_body(has_attachments=False))
    assert chunks[0]["routing"]["where"] == "nube"


# --- 3. Memoria personal y nube ---------------------------------------------

SECRET_FACT = "Javier vive en la calle Falsa 123"


def _memory_client(models):
    """Cliente con ``context_from_memory=True`` y un hecho en la memoria."""
    from openjarvis.server.app import create_app

    cfg = JarvisConfig()
    cfg.analytics.enabled = False
    cfg.traces.enabled = False
    cfg.security.enabled = False
    cfg.agent.context_from_memory = True
    seen: list[list] = []
    engine = MagicMock()
    engine.engine_id = "mock"
    engine.health.return_value = True
    engine.list_models.return_value = list(models)

    async def stream(messages, *, model, temperature=0.7, max_tokens=1024, **kw):
        seen.append(list(messages))
        for token in ["Hola"]:
            yield token

    engine.stream = stream
    memory_service = MagicMock()
    memory_service.list_facts.return_value = [Fact(text=SECRET_FACT)]
    app = create_app(engine, "qwen3:14b", config=cfg, memory_service=memory_service)
    return TestClient(app), seen


def _sent_text(seen) -> str:
    assert seen, "el motor no recibió ninguna petición"
    return "\n".join(str(getattr(m, "content", m)) for m in seen[-1])


def test_auto_cloud_does_not_inject_memory(roles_file):
    client, seen = _memory_client(LOCAL + CLOUD)
    chunks = _stream(
        client, {"model": "auto", "messages": [{"role": "user", "content": HARD_CODE}]}
    )
    assert chunks[0]["routing"]["where"] == "nube"
    assert chunks[0]["routing"]["reason"] == (
        "código complejo → nube (sin memoria personal)"
    )
    assert SECRET_FACT not in _sent_text(seen)


def test_auto_local_still_injects_memory(roles_file):
    client, seen = _memory_client(LOCAL + CLOUD)
    chunks = _stream(
        client,
        {
            "model": "auto",
            "messages": [
                {"role": "user", "content": "escribe una función que sume dos números"}
            ],
        },
    )
    assert chunks[0]["routing"]["where"] == "local"
    assert "sin memoria" not in chunks[0]["routing"]["reason"]
    assert SECRET_FACT in _sent_text(seen)


def test_manual_cloud_keeps_memory(roles_file):
    # Elegido a mano: comportamiento de siempre (decisión explícita del usuario).
    client, seen = _memory_client(LOCAL + CLOUD)
    chunks = _stream(
        client,
        {
            "model": "opencode-go/kimi-k3",
            "messages": [{"role": "user", "content": HARD_CODE}],
        },
    )
    assert chunks[0]["routing"]["reason"] == "elegido a mano"
    assert SECRET_FACT in _sent_text(seen)


# --- 2. Deep Research y proyectos privados -----------------------------------


def _frames(gen) -> list[dict]:
    async def run():
        out = []
        async for raw in gen:
            for line in raw.splitlines():
                if line.startswith("data: "):
                    out.append(json.loads(line[6:]))
        return out

    return asyncio.run(run())


class _Engine:
    def __init__(self, models):
        self._models = list(models)

    def list_models(self):
        return list(self._models)

    def can_serve(self, model):
        return model in self._models


@pytest.fixture()
def research_cfg(monkeypatch):
    cfg = JarvisConfig()
    monkeypatch.setattr(research_router, "load_config", lambda: cfg)
    return cfg


@pytest.fixture()
def planner_spy(monkeypatch):
    """Captura el modelo con el que se construiría el planificador."""
    captured: dict = {}

    def fake_build(config, **kwargs):
        captured.update(kwargs)
        raise RuntimeError("parado en el test")

    monkeypatch.setattr(research_router, "_build_planner_engine", fake_build)
    return captured


def _request(engine, model="qwen3:14b"):
    return SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(engine=engine, engine_name="ollama", model=model)
        )
    )


def _research(req, engine):
    response = asyncio.run(research_router.research(req, _request(engine)))
    return _frames(response.body_iterator)


def test_research_request_accepts_project_id():
    req = research_router.ResearchRequest(query="x", project_id="p1")
    assert req.project_id == "p1"


def test_research_private_project_rejects_cloud_model(
    roles_file, projects_db, research_cfg, planner_spy
):
    p = pr.create_project("Privado", private=True)
    frames = _research(
        research_router.ResearchRequest(
            query="busca mis notas", model="opencode-go/kimi-k3", project_id=p["id"]
        ),
        _Engine(LOCAL + CLOUD),
    )
    assert frames[0]["type"] == "error"
    assert "proyecto es privado" in frames[0]["message"]
    assert "opencode-go/kimi-k3" in frames[0]["message"]
    assert frames[-1]["type"] == "done"
    assert planner_spy == {}  # ni siquiera se construye el planificador


def test_research_private_project_rejects_configured_cloud_model(
    roles_file, projects_db, research_cfg, planner_spy
):
    research_cfg.deep_research.model = "opencode-go/glm-5.3"
    p = pr.create_project("Privado", private=True)
    frames = _research(
        research_router.ResearchRequest(query="x", model="auto", project_id=p["id"]),
        _Engine(LOCAL + CLOUD),
    )
    assert frames[0]["type"] == "error"
    assert "proyecto es privado" in frames[0]["message"]


def test_research_public_project_allows_manual_cloud_model(
    roles_file, projects_db, research_cfg, planner_spy
):
    p = pr.create_project("Público")
    _research(
        research_router.ResearchRequest(
            query="x", model="opencode-go/kimi-k3", project_id=p["id"]
        ),
        _Engine(LOCAL + CLOUD),
    )
    assert planner_spy["request_model"] == "opencode-go/kimi-k3"


@pytest.mark.parametrize("private", [True, False])
def test_research_auto_resolves_to_local(
    roles_file, projects_db, research_cfg, planner_spy, private
):
    p = pr.create_project("P", private=private)
    _research(
        research_router.ResearchRequest(query="x", model="auto", project_id=p["id"]),
        _Engine(LOCAL + CLOUD),
    )
    assert planner_spy["request_model"] == "qwen3:14b"
    assert not auto_model.is_cloud_id(planner_spy["request_model"])


def test_research_private_project_unreadable_is_private(monkeypatch):
    def boom(_pid):
        raise OSError("bloqueada")

    monkeypatch.setattr(pr, "is_private", boom)
    assert research_router._project_is_private("p1") is True
    assert research_router._project_is_private(None) is False

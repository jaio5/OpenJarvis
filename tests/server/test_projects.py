"""Fork de Javi: proyectos (instrucciones + archivos de conocimiento)."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openjarvis.core.types import Message, Role
from openjarvis.server import projects_router as pr
from openjarvis.server.routes import _merge_project_system

RECETAS = (
    "Receta de la tortilla de patatas: pelar las patatas, freírlas en aceite "
    "de oliva y cuajar con huevo.\n\n"
    "Las canciones del verano se ensayan los martes en el local de la banda."
)


@pytest.fixture(autouse=True)
def _tmp_db(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "get_config_dir", lambda: tmp_path)
    return tmp_path


@pytest.fixture()
def client():
    app = FastAPI()
    app.include_router(pr.router)
    return TestClient(app)


def _new_project(client, name="Cocina", instructions="Responde como un chef."):
    r = client.post("/v1/projects", json={"name": name, "instructions": instructions})
    assert r.status_code == 200
    return r.json()


class TestCrud:
    def test_create_list_get_update_delete(self, client, _tmp_db):
        p = _new_project(client)
        assert p["name"] == "Cocina"
        assert p["instructions"] == "Responde como un chef."
        assert p["created_at"] == p["updated_at"]
        assert (_tmp_db / "projects.db").exists()

        lst = client.get("/v1/projects").json()["projects"]
        assert [x["id"] for x in lst] == [p["id"]]

        r = client.put(f"/v1/projects/{p['id']}", json={"instructions": "Sé breve."})
        assert r.status_code == 200
        assert r.json()["instructions"] == "Sé breve."
        assert r.json()["name"] == "Cocina"
        got = client.get(f"/v1/projects/{p['id']}").json()
        assert got["instructions"] == "Sé breve."

        assert client.delete(f"/v1/projects/{p['id']}").status_code == 200
        assert client.get(f"/v1/projects/{p['id']}").status_code == 404
        assert client.get("/v1/projects").json()["projects"] == []

    def test_validation_and_404(self, client):
        assert client.post("/v1/projects", json={"name": "  "}).status_code == 422
        assert client.get("/v1/projects/nope").status_code == 404
        assert client.put("/v1/projects/nope", json={"name": "x"}).status_code == 404
        assert client.delete("/v1/projects/nope").status_code == 404
        p = _new_project(client)
        assert (
            client.put(f"/v1/projects/{p['id']}", json={"name": ""}).status_code == 422
        )


class TestFiles:
    def test_upload_list_delete(self, client):
        p = _new_project(client)
        r = client.post(
            f"/v1/projects/{p['id']}/files",
            files={"file": ("notas.md", RECETAS.encode(), "text/markdown")},
        )
        assert r.status_code == 200
        f = r.json()
        assert f["name"] == "notas.md"
        assert f["size"] == len(RECETAS.encode())
        assert f["chunks"] >= 1
        assert f["truncated"] is False

        files = client.get(f"/v1/projects/{p['id']}/files").json()["files"]
        assert [x["id"] for x in files] == [f["id"]]
        assert client.get(f"/v1/projects/{p['id']}").json()["file_count"] == 1

        assert pr.search_project(p["id"], "tortilla")
        r = client.delete(f"/v1/projects/{p['id']}/files/{f['id']}")
        assert r.status_code == 200
        assert client.get(f"/v1/projects/{p['id']}/files").json()["files"] == []
        assert pr.search_project(p["id"], "tortilla") == []
        assert (
            client.delete(f"/v1/projects/{p['id']}/files/{f['id']}").status_code
            == 404
        )

    def test_rejects_binary_and_unknown_project(self, client):
        p = _new_project(client)
        r = client.post(
            f"/v1/projects/{p['id']}/files",
            files={"file": ("x.exe", b"MZ\x00\x00", "application/octet-stream")},
        )
        assert r.status_code == 422
        r = client.post(
            "/v1/projects/nope/files",
            files={"file": ("a.txt", b"hola", "text/plain")},
        )
        assert r.status_code == 404

    def test_deleting_project_removes_chunks(self, client):
        p = _new_project(client)
        client.post(
            f"/v1/projects/{p['id']}/files",
            files={"file": ("a.txt", b"documento sobre astronomia", "text/plain")},
        )
        client.delete(f"/v1/projects/{p['id']}")
        assert pr.search_project(p["id"], "astronomía") == []


class TestSearch:
    def test_spanish_plurals_and_accents(self):
        p = pr.create_project("Música")
        pr.add_file(p["id"], "banda.txt", "Ensayo de la canción nueva.")
        pr.add_file(p["id"], "otro.txt", "Lista de la compra: pan y leche.")
        hits = pr.search_project(p["id"], "¿Qué canciones ensayamos?")
        assert hits[0]["file_name"] == "banda.txt"
        assert all(h["file_name"] != "otro.txt" for h in hits)

    def test_isolated_per_project_and_k(self):
        a = pr.create_project("A")
        b = pr.create_project("B")
        pr.add_file(a["id"], "a.txt", "\n\n".join(f"patatas {i}" for i in range(10)))
        pr.add_file(b["id"], "b.txt", "patatas en el proyecto B")
        # _chunk_text junta párrafos cortos: forzamos varios trozos.
        for i in range(8):
            pr.add_file(a["id"], f"extra{i}.txt", f"más patatas {i}")
        hits = pr.search_project(a["id"], "patatas", k=6)
        assert len(hits) == 6
        assert all(h["file_name"] != "b.txt" for h in hits)

    def test_fallback_to_first_chunks_when_nothing_matches(self):
        p = pr.create_project("P")
        pr.add_file(p["id"], "intro.txt", "Este documento explica el proyecto.")
        hits = pr.search_project(p["id"], "resúmelo")
        assert [h["file_name"] for h in hits] == ["intro.txt"]

    def test_fts_query_drops_stopwords(self):
        q = pr._fts_query("¿Qué es lo que dice el documento sobre proyectos?")
        assert '"proyect"*' in q
        assert '"que"' not in q and '"dice"*' in q


class TestPrompt:
    def test_format_includes_instructions_and_file_names(self):
        text = pr.format_project_prompt(
            "Cocina",
            "Responde como un chef.",
            [{"content": "Freír las patatas.", "file_name": "receta.md"}],
        )
        assert "«Cocina»" in text
        assert "Responde como un chef." in text
        assert '<fragmento archivo="receta.md">' in text
        assert "Freír las patatas." in text

    def test_build_prompt(self):
        p = pr.create_project("Cocina", "Sé breve.")
        pr.add_file(p["id"], "receta.md", RECETAS)
        text = pr.build_project_prompt(p["id"], "¿Cómo hago la tortilla?")
        assert "Sé breve." in text
        assert "tortilla de patatas" in text
        assert 'archivo="receta.md"' in text
        assert pr.build_project_prompt("nope", "x") is None

    def test_build_prompt_without_files(self):
        p = pr.create_project("Vacío", "Habla en verso.")
        text = pr.build_project_prompt(p["id"], "hola")
        assert "Habla en verso." in text
        assert "fragmento" not in text

    def test_merge_adds_identity_once_on_direct_path(self):
        cfg = _identity_config()
        msgs = [Message(role=Role.USER, content="hola")]
        out = _merge_project_system(msgs, "PROYECTO", add_identity=True, app_config=cfg)
        assert [m.role for m in out] == [Role.SYSTEM, Role.USER]
        assert "You are OpenJarvis." in out[0].content
        assert out[0].content.endswith("PROYECTO")

    def test_merge_folds_existing_system_messages(self):
        msgs = [
            Message(role=Role.USER, content="antes"),
            Message(role=Role.SYSTEM, content="MEMORIA"),
            Message(role=Role.USER, content="después"),
        ]
        out = _merge_project_system(msgs, "PROYECTO", add_identity=False)
        assert [m.role for m in out] == [Role.SYSTEM, Role.USER, Role.USER]
        assert out[0].content == "MEMORIA\n\nPROYECTO"


# ---------------------------------------------------------------------------
# Integración con /v1/chat/completions: un único mensaje de sistema.
# ---------------------------------------------------------------------------


def _identity_config():
    from openjarvis.core.config import JarvisConfig

    cfg = JarvisConfig()
    cfg.agent.default_system_prompt = "You are OpenJarvis."
    cfg.analytics.enabled = False
    return cfg


def _engine(captured: list):
    engine = MagicMock()
    engine.engine_id = "mock"
    engine.health.return_value = True
    engine.list_models.return_value = ["test-model"]
    engine.generate.return_value = {
        "content": "ok",
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        "model": "test-model",
        "finish_reason": "stop",
    }

    async def stream(messages, *, model, temperature=0.7, max_tokens=1024, **kw):
        captured.append(messages)
        yield "ok"

    engine.stream = stream
    return engine


def _project_with_file():
    p = pr.create_project("Cocina", "Responde como un chef.")
    pr.add_file(p["id"], "receta.md", RECETAS)
    return p


def _assert_single_system(messages):
    systems = [m for m in messages if m.role == Role.SYSTEM]
    assert len(systems) == 1
    assert messages[0].role == Role.SYSTEM
    content = systems[0].content
    assert content.count("You are OpenJarvis.") == 1
    assert "Responde como un chef." in content
    assert 'archivo="receta.md"' in content
    return content


class TestChatInjection:
    def _post(self, client, project_id, **extra):
        return client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "project_id": project_id,
                "messages": [{"role": "user", "content": "¿Cómo hago la tortilla?"}],
                **extra,
            },
        )

    def test_direct_path(self):
        from openjarvis.server.app import create_app

        p = _project_with_file()
        engine = _engine([])
        client = TestClient(create_app(engine, "test-model", config=_identity_config()))
        assert self._post(client, p["id"]).status_code == 200
        content = _assert_single_system(engine.generate.call_args.args[0])
        assert "tortilla de patatas" in content

    def test_stream_path(self):
        from openjarvis.server.app import create_app

        p = _project_with_file()
        captured: list = []
        client = TestClient(
            create_app(_engine(captured), "test-model", config=_identity_config())
        )
        resp = self._post(client, p["id"], stream=True)
        assert resp.status_code == 200
        _ = resp.text
        _assert_single_system(captured[-1])

    def test_direct_path_with_memory(self):
        from openjarvis.memory.store import Fact
        from openjarvis.server.app import create_app

        class _Memory:
            def list_facts(self):
                return [Fact(text="Al usuario le gusta la cebolla")]

        p = _project_with_file()
        engine = _engine([])
        cfg = _identity_config()
        cfg.agent.context_from_memory = True
        client = TestClient(
            create_app(engine, "test-model", config=cfg, memory_service=_Memory())
        )
        assert self._post(client, p["id"]).status_code == 200
        content = _assert_single_system(engine.generate.call_args.args[0])
        assert "cebolla" in content

    def test_agent_path(self):
        from openjarvis.agents.simple import SimpleAgent
        from openjarvis.prompt.builder import SystemPromptBuilder
        from openjarvis.server.app import create_app

        p = _project_with_file()
        engine = _engine([])
        cfg = _identity_config()
        agent = SimpleAgent(
            engine,
            "test-model",
            prompt_builder=SystemPromptBuilder(
                agent_template=cfg.agent.default_system_prompt,
                memory_files_config=cfg.memory_files,
                system_prompt_config=cfg.system_prompt,
            ),
        )
        client = TestClient(create_app(engine, "test-model", agent=agent, config=cfg))
        assert self._post(client, p["id"]).status_code == 200
        messages = engine.generate.call_args.args[0]
        _assert_single_system(messages)
        assert messages[-1].content == "¿Cómo hago la tortilla?"

    def test_unknown_project_is_ignored(self):
        from openjarvis.server.app import create_app

        engine = _engine([])
        client = TestClient(create_app(engine, "test-model", config=_identity_config()))
        assert self._post(client, "nope").status_code == 200
        systems = [
            m for m in engine.generate.call_args.args[0] if m.role == Role.SYSTEM
        ]
        assert len(systems) == 1
        assert "chef" not in systems[0].content

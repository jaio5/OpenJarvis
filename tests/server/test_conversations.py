"""Fork de Javi: conversaciones guardadas en el servidor."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openjarvis.server import conversations_router as cr


@pytest.fixture(autouse=True)
def _tmp_db(tmp_path, monkeypatch):
    monkeypatch.setattr(cr, "get_config_dir", lambda: tmp_path)
    return tmp_path


@pytest.fixture()
def client():
    app = FastAPI()
    app.include_router(cr.router)
    return TestClient(app)


def _msg(mid, role, content, parent=None, **extra):
    m = {"id": mid, "role": role, "content": content, "timestamp": 1000}
    if parent is not None:
        m["parentId"] = parent
    m.update(extra)
    return m


def _conv(cid="c1", **extra):
    body = {
        "id": cid,
        "title": "Receta",
        "model": "qwen3:8b",
        "createdAt": 1,
        "updatedAt": 2,
        "messages": [
            _msg(
                "u1",
                "user",
                "¿Cómo se hace la tortilla de patatas?",
                attachments=[{"name": "foto.png", "kind": "image", "size": 10}],
                contextText="texto del documento",
            ),
            _msg(
                "a1",
                "assistant",
                "<think>pienso en huevos</think>Pela las patatas y fríelas.",
                parent="u1",
                telemetry={"engine": "ollama", "model_id": "qwen3:8b"},
                toolCalls=[{"id": "t", "tool": "x", "arguments": "{}", "status": "success"}],
            ),
        ],
    }
    body.update(extra)
    return body


class TestCrud:
    def test_create_get_list_delete(self, client, _tmp_db):
        r = client.post("/v1/conversations", json=_conv(projectId="p1", pinned=True))
        assert r.status_code == 200
        conv = r.json()
        assert conv["id"] == "c1"
        assert conv["projectId"] == "p1"
        assert conv["pinned"] is True  # los campos desconocidos se conservan
        assert (_tmp_db / "conversations.db").exists()

        got = client.get("/v1/conversations/c1").json()
        assert [m["id"] for m in got["messages"]] == ["u1", "a1"]
        # El mensaje se guarda entero, con sus campos opcionales.
        assert got["messages"][0]["attachments"][0]["name"] == "foto.png"
        assert got["messages"][0]["contextText"] == "texto del documento"
        assert got["messages"][1]["telemetry"]["engine"] == "ollama"
        assert got["messages"][1]["parentId"] == "u1"

        summary = client.get("/v1/conversations").json()["conversations"]
        assert summary[0]["messageCount"] == 2
        assert "messages" not in summary[0]
        full = client.get("/v1/conversations?include_messages=true").json()
        assert len(full["conversations"][0]["messages"]) == 2

        assert client.post("/v1/conversations", json=_conv()).status_code == 409
        assert client.delete("/v1/conversations/c1").status_code == 200
        assert client.get("/v1/conversations/c1").status_code == 404
        assert client.delete("/v1/conversations/c1").status_code == 404

    def test_create_without_id(self, client):
        r = client.post("/v1/conversations", json={"title": "Sin id"})
        assert r.status_code == 200
        assert r.json()["id"]
        assert r.json()["messages"] == []

    def test_put_replaces_messages_and_branch(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        body = _conv(activeLeafId="a2")
        body["messages"].append(_msg("a2", "assistant", "Otra versión", parent="u1"))
        r = client.put("/v1/conversations/c1", json=body)
        assert r.status_code == 200
        assert r.json()["activeLeafId"] == "a2"
        assert [m["id"] for m in r.json()["messages"]] == ["u1", "a1", "a2"]

    def test_put_keeps_context_text_trimmed_by_the_app(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        body = _conv()
        del body["messages"][0]["contextText"]  # la caché local lo recortó
        client.put("/v1/conversations/c1", json=body)
        got = client.get("/v1/conversations/c1").json()
        assert got["messages"][0]["contextText"] == "texto del documento"
        client.put(
            "/v1/conversations/c1/messages/u1",
            json=_msg("u1", "user", "Otra pregunta"),
        )
        got = client.get("/v1/conversations/c1").json()
        assert got["messages"][0]["content"] == "Otra pregunta"
        assert got["messages"][0]["contextText"] == "texto del documento"

    def test_patch_rename_and_leaf(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        r = client.patch("/v1/conversations/c1", json={"title": "  Tortilla  "})
        assert r.status_code == 200
        assert r.json()["title"] == "Tortilla"
        r = client.patch("/v1/conversations/c1", json={"activeLeafId": "u1"})
        assert r.json()["activeLeafId"] == "u1"
        assert r.json()["title"] == "Tortilla"
        assert client.patch("/v1/conversations/c1", json={"title": " "}).status_code == 422
        assert client.patch("/v1/conversations/nope", json={"title": "x"}).status_code == 404

    def test_message_crud(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        r = client.post(
            "/v1/conversations/c1/messages",
            json=_msg("u2", "user", "¿Y con cebolla?", parent="a1"),
        )
        assert r.status_code == 200
        dup = client.post("/v1/conversations/c1/messages", json=_msg("u2", "user", "x"))
        assert dup.status_code == 409
        r = client.put(
            "/v1/conversations/c1/messages/u2",
            json=_msg("u2", "user", "¿Y con pimientos?", parent="a1"),
        )
        assert r.status_code == 200
        msgs = client.get("/v1/conversations/c1").json()["messages"]
        assert [m["id"] for m in msgs] == ["u1", "a1", "u2"]
        assert msgs[2]["content"] == "¿Y con pimientos?"
        assert client.delete("/v1/conversations/c1/messages/u2").status_code == 200
        assert client.delete("/v1/conversations/c1/messages/u2").status_code == 404
        assert client.put("/v1/conversations/c1/messages/zz", json=_msg("zz", "user", "x")).status_code == 404

    def test_validation(self, client):
        bad_role = _conv()
        bad_role["messages"][0]["role"] = "system"
        assert client.put("/v1/conversations/c1", json=bad_role).status_code == 422
        dup = _conv()
        dup["messages"][1]["id"] = "u1"
        assert client.put("/v1/conversations/c1", json=dup).status_code == 422
        no_id = _conv()
        del no_id["messages"][0]["id"]
        assert client.put("/v1/conversations/c1", json=no_id).status_code == 422

    def test_import_skips_existing(self, client):
        client.put("/v1/conversations/c1", json=_conv(title="Del servidor"))
        r = client.post(
            "/v1/conversations/import",
            json={"conversations": [_conv(title="Local"), _conv("c2")]},
        )
        assert r.status_code == 200
        assert r.json() == {"imported": ["c2"], "skipped": ["c1"], "errors": []}
        assert client.get("/v1/conversations/c1").json()["title"] == "Del servidor"
        r = client.post(
            "/v1/conversations/import",
            json={"conversations": [_conv(title="Local")], "overwrite": True},
        )
        assert r.json()["imported"] == ["c1"]
        assert client.get("/v1/conversations/c1").json()["title"] == "Local"


class TestSearch:
    def test_full_text_with_snippet(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        res = client.get("/v1/conversations/search", params={"q": "patatas"}).json()["results"]
        ids = {r["messageId"] for r in res}
        assert ids == {"u1", "a1"}
        hit = next(r for r in res if r["messageId"] == "a1")
        assert hit["conversationId"] == "c1"
        assert hit["conversationTitle"] == "Receta"
        assert hit["role"] == "assistant"
        assert f"{cr.HIGHLIGHT_START}patatas{cr.HIGHLIGHT_END}" in hit["snippet"]

    def test_accents_prefix_and_think_ignored(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        res = client.get("/v1/conversations/search", params={"q": "como"}).json()["results"]
        assert [r["messageId"] for r in res] == ["u1"]  # «Cómo» sin tilde
        res = client.get("/v1/conversations/search", params={"q": "torti"}).json()["results"]
        assert [r["messageId"] for r in res] == ["u1"]  # prefijo
        # El razonamiento no se indexa.
        assert client.get("/v1/conversations/search", params={"q": "huevos"}).json()["results"] == []

    def test_operators_are_literal_and_empty(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        for q in ['"', "AND OR NOT", "patatas*)(", ""]:
            r = client.get("/v1/conversations/search", params={"q": q})
            assert r.status_code == 200
        assert client.get("/v1/conversations/search", params={"q": ""}).json()["results"] == []

    def test_index_follows_updates_and_deletes(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        body = _conv()
        body["messages"][1]["content"] = "Mejor al horno."
        client.put("/v1/conversations/c1", json=body)
        assert {r["messageId"] for r in client.get("/v1/conversations/search", params={"q": "patatas"}).json()["results"]} == {"u1"}
        client.put(
            "/v1/conversations/c1/messages/a1",
            json=_msg("a1", "assistant", "Con cebolla caramelizada", parent="u1"),
        )
        assert [r["messageId"] for r in client.get("/v1/conversations/search", params={"q": "cebolla"}).json()["results"]] == ["a1"]
        client.delete("/v1/conversations/c1/messages/a1")
        assert client.get("/v1/conversations/search", params={"q": "cebolla"}).json()["results"] == []
        client.delete("/v1/conversations/c1")
        assert client.get("/v1/conversations/search", params={"q": "tortilla"}).json()["results"] == []


class TestLocalOnly:
    def test_rejects_remote_clients(self):
        app = FastAPI()
        app.include_router(cr.router)
        remote = TestClient(app, client=("192.168.1.50", 5000))
        assert remote.get("/v1/conversations").status_code == 403
        assert remote.get("/v1/conversations/search", params={"q": "x"}).status_code == 403


class TestTombstonesAndDbId:
    """Fork de Javi: pruebas positivas de borrado e identidad de la BD."""

    def test_delete_leaves_tombstone_listed_on_demand(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        client.put("/v1/conversations/c2", json=_conv("c2"))
        assert client.delete("/v1/conversations/c1").status_code == 200
        body = client.get(
            "/v1/conversations", params={"include_deleted_ids": "true"}
        ).json()
        assert [c["id"] for c in body["conversations"]] == ["c2"]
        assert body["deletedIds"] == ["c1"]
        # Sin pedirlo no se manda la lista (respuesta compatible).
        assert "deletedIds" not in client.get("/v1/conversations").json()

    def test_delete_of_unknown_id_also_leaves_tombstone(self, client):
        assert client.delete("/v1/conversations/nunca").status_code == 404
        body = client.get(
            "/v1/conversations", params={"include_deleted_ids": "true"}
        ).json()
        assert body["deletedIds"] == ["nunca"]

    def test_upload_after_delete_removes_tombstone(self, client):
        client.put("/v1/conversations/c1", json=_conv())
        client.delete("/v1/conversations/c1")
        client.put("/v1/conversations/c1", json=_conv())
        body = client.get(
            "/v1/conversations", params={"include_deleted_ids": "true"}
        ).json()
        assert body["deletedIds"] == []
        assert [c["id"] for c in body["conversations"]] == ["c1"]

    def test_db_id_is_stable_and_changes_when_db_is_recreated(self, client, _tmp_db):
        first = client.get("/v1/conversations").json()["dbId"]
        assert isinstance(first, str) and len(first) >= 16
        assert client.get("/v1/conversations").json()["dbId"] == first
        (_tmp_db / "conversations.db").unlink()
        second = client.get("/v1/conversations").json()["dbId"]
        assert second and second != first


class TestPartialImport:
    """Fork de Javi: una conversación mala no tumba el lote entero."""

    def test_invalid_conversation_is_reported_and_the_rest_imported(self, client):
        bad = _conv("malo")
        bad["messages"][0]["role"] = "system"
        r = client.post(
            "/v1/conversations/import",
            json={"conversations": [_conv("c1"), bad, "basura", _conv("c2")]},
        )
        assert r.status_code == 200
        data = r.json()
        assert data["imported"] == ["c1", "c2"]
        assert data["skipped"] == []
        errors = {e["index"]: e for e in data["errors"]}
        assert errors[1]["id"] == "malo"
        assert "role" in errors[1]["detail"]
        assert errors[2]["id"] is None
        ids = [c["id"] for c in client.get("/v1/conversations").json()["conversations"]]
        assert sorted(ids) == ["c1", "c2"]

    def test_duplicate_ids_in_batch(self, client):
        dup_msgs = _conv("c3")
        dup_msgs["messages"][1]["id"] = "u1"
        r = client.post(
            "/v1/conversations/import",
            json={
                "conversations": [_conv("c1"), _conv("c1", title="Otra"), dup_msgs],
                "overwrite": True,
            },
        )
        data = r.json()
        assert r.status_code == 200
        assert data["imported"] == ["c1"]
        assert [e["id"] for e in data["errors"]] == ["c1", "c3"]
        assert client.get("/v1/conversations/c1").json()["title"] == "Receta"
        assert client.get("/v1/conversations/c3").status_code == 404

    def test_failed_item_leaves_nothing_half_written(self, client):
        client.put("/v1/conversations/c1", json=_conv(title="Bueno"))
        bad = _conv("c1", title="Roto")
        bad["messages"] = [_msg("x", "user", "hola"), {"id": "y", "role": "robot"}]
        r = client.post(
            "/v1/conversations/import",
            json={"conversations": [bad], "overwrite": True},
        )
        assert r.json()["imported"] == []
        got = client.get("/v1/conversations/c1").json()
        assert got["title"] == "Bueno"
        assert [m["id"] for m in got["messages"]] == ["u1", "a1"]

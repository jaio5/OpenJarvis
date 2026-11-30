"""Fork de Javi: adjuntos (imágenes y archivos) y razonamiento visible."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openjarvis.core.types import Message, Role
from openjarvis.engine._base import (
    THINK_MODE,
    ThinkTagger,
    messages_to_dicts,
    strip_think,
    to_openai_vision,
    with_reasoning,
)
from openjarvis.server.models import ChatCompletionRequest, ChatMessage
from openjarvis.server.routes import _last_user_has_images, _to_messages

PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"


class TestMultimodalRequest:
    def test_parts_split_into_text_and_images(self):
        msg = ChatMessage.model_validate(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "¿Qué hay aquí?"},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{PNG_B64}"},
                    },
                ],
            }
        )
        assert msg.content == "¿Qué hay aquí?"
        assert msg.images == [PNG_B64]

    def test_remote_urls_ignored_and_plain_text_untouched(self):
        msg = ChatMessage.model_validate(
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": "https://x/y.png"}}
                ],
            }
        )
        assert msg.images is None
        assert ChatMessage(role="user", content="hola").images is None

    def test_images_reach_core_messages(self):
        req = ChatCompletionRequest(
            model="auto",
            messages=[
                {"role": "assistant", "content": "hola"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "mira"},
                        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{PNG_B64}"}},
                    ],
                },
            ],
            think=True,
        )
        assert req.think is True
        assert _last_user_has_images(req)
        core = _to_messages(req.messages)
        assert core[-1].images == [PNG_B64]
        assert messages_to_dicts(core)[-1]["images"] == [PNG_B64]


class TestVisionForOpenAI:
    def test_images_become_content_parts(self):
        msgs = [Message(role=Role.USER, content="mira", images=[PNG_B64])]
        out = to_openai_vision(messages_to_dicts(msgs))
        assert out[0]["content"][0] == {"type": "text", "text": "mira"}
        assert out[0]["content"][1]["image_url"]["url"].startswith(
            "data:image/png;base64,"
        )
        assert "images" not in out[0]


class TestThink:
    def test_tagger(self):
        t = ThinkTagger()
        out = t.feed("pienso", None) + t.feed(" más", None) + t.feed(None, "Hola")
        assert out == "<think>pienso más</think>\n\nHola"
        assert t.close() == ""

    def test_with_and_strip(self):
        text = with_reasoning("Respuesta", "razono")
        assert text.startswith("<think>razono</think>")
        assert strip_think(text) == "Respuesta"
        assert with_reasoning("x", None) == "x"

    def test_ollama_stream_wraps_thinking_when_enabled(self):
        from openjarvis.engine.ollama import OllamaEngine

        lines = [
            {"message": {"thinking": "hmm"}, "done": False},
            {"message": {"content": "Hola"}, "done": False},
            {"message": {"content": ""}, "done": True, "eval_count": 2},
        ]
        body = "\n".join(json.dumps(x) for x in lines)
        eng = OllamaEngine(host="http://ollama.test")

        async def collect():
            return [
                t
                async for t in eng.stream(
                    [Message(role=Role.USER, content="hola")], model="qwen3:14b"
                )
            ]

        with respx.mock:
            respx.post("http://ollama.test/api/show").mock(
                return_value=httpx.Response(200, json={"capabilities": ["thinking"]})
            )
            route = respx.post("http://ollama.test/api/chat").mock(
                return_value=httpx.Response(200, text=body)
            )
            token = THINK_MODE.set(True)
            try:
                out = asyncio.run(collect())
            finally:
                THINK_MODE.reset(token)
        sent = json.loads(route.calls.last.request.content)
        assert sent["think"] is True
        assert sent["options"]["num_predict"] >= 8192
        assert "".join(out) == "<think>hmm</think>\n\nHola"

    def test_ollama_think_off_by_default(self):
        from openjarvis.engine.ollama import OllamaEngine

        eng = OllamaEngine(host="http://ollama.test")
        with respx.mock:
            route = respx.post("http://ollama.test/api/chat").mock(
                return_value=httpx.Response(
                    200,
                    json={"message": {"content": "ok"}, "done": True},
                )
            )
            eng.generate([Message(role=Role.USER, content="x")], model="qwen3:4b")
        assert json.loads(route.calls.last.request.content)["think"] is False


@pytest.fixture()
def client():
    from openjarvis.server.attachments_router import router

    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


class TestExtract:
    def test_text_file(self, client):
        r = client.post(
            "/v1/attachments/extract",
            files={"file": ("notas.md", "# Hola\nmundo".encode(), "text/markdown")},
        )
        assert r.status_code == 200
        assert r.json()["text"] == "# Hola\nmundo"

    def test_cp1252_and_code(self, client):
        r = client.post(
            "/v1/attachments/extract",
            files={"file": ("main.ino", "// año".encode("cp1252"), "text/plain")},
        )
        assert r.json()["text"] == "// año"

    def test_binary_rejected(self, client):
        r = client.post(
            "/v1/attachments/extract",
            files={"file": ("x.exe", b"MZ\x00\x00", "application/octet-stream")},
        )
        assert r.status_code == 422

    def test_truncated(self, client):
        r = client.post(
            "/v1/attachments/extract",
            files={"file": ("big.txt", b"a" * 150_000, "text/plain")},
        )
        assert r.json()["truncated"] is True
        assert r.json()["chars"] == 100_000

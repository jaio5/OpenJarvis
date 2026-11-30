"""Shared engine utilities and re-exports."""

from __future__ import annotations

import contextvars
import re
from collections.abc import Sequence
from typing import Any, Dict, List

from openjarvis.core.types import Message
from openjarvis.engine._stubs import InferenceEngine


class EngineConnectionError(Exception):
    """Raised when an engine is unreachable."""


class EngineContextLengthError(EngineConnectionError):
    """The prompt exceeds the served model's maximum context window.

    Subclasses ``EngineConnectionError`` so existing ``except
    EngineConnectionError`` handlers keep catching it, while callers that want a
    distinct, user-facing "conversation too long" message can branch on this type
    (or the ``is_context_length_error`` marker) instead of surfacing a generic
    engine failure.
    """

    is_context_length_error: bool = True


# Substrings that identify an error body as a context-window overflow (vLLM,
# SGLang, and OpenAI-compatible servers phrase this a few different ways).
# Every marker is anchored on "context" on purpose: generic phrases like
# "please reduce" or "too many tokens" also appear in unrelated 400 bodies
# (max_tokens validation, rate limiting, oversized images) and would
# misclassify those as "conversation too long".
CONTEXT_LENGTH_MARKERS = (
    "context length",
    "maximum context",
    "context window",
    "maximum_context",
    "context_length_exceeded",
)


def looks_like_context_length_error(text: str) -> bool:
    """True when *text* reads like a context-window overflow error.

    The single shared heuristic for recognizing vendor context-overflow
    phrasings — used by the engine layer (typing upstream 400s), agent error
    classification, and the server stream bridge, so a new vendor phrasing
    only ever needs to be added here.
    """
    low = (text or "").lower()
    return any(marker in low for marker in CONTEXT_LENGTH_MARKERS)


_REASONING_METADATA_KEYS = ("reasoning_content", "thinking")


def _message_estimated_chars(message: Message) -> int:
    parts = [message.text]
    for key in _REASONING_METADATA_KEYS:
        value = message.metadata.get(key)
        if isinstance(value, str):
            parts.append(value)
    for tc in message.tool_calls or []:
        parts.extend((tc.id, tc.name, tc.arguments))
    if message.tool_call_id:
        parts.append(message.tool_call_id)
    return sum(len(part) for part in parts)


def messages_to_dicts(messages: Sequence[Message]) -> List[Dict[str, Any]]:
    """Convert ``Message`` objects to OpenAI-format dicts."""
    out: List[Dict[str, Any]] = []
    for m in messages:
        d: Dict[str, Any] = {"role": m.role.value, "content": m.content}
        if m.name:
            d["name"] = m.name
        if m.tool_calls:
            d["tool_calls"] = [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {
                        "name": tc.name,
                        "arguments": tc.arguments,
                    },
                }
                for tc in m.tool_calls
            ]
        if m.tool_call_id:
            d["tool_call_id"] = m.tool_call_id
        # Vision: forward base64 images to the engine. Ollama's /api/chat
        # accepts an "images" array on a message; text messages skip this.
        if getattr(m, "images", None):
            d["images"] = list(m.images)
        out.append(d)
    return out


def estimate_prompt_tokens(messages: Sequence[Message]) -> int:
    """Estimate full prompt token count from message content.

    Ollama's ``prompt_eval_count`` may report only *newly evaluated*
    tokens when KV-cache hits occur, under-counting the system prompt
    and earlier conversation turns.  This helper provides a
    cache-agnostic estimate so that downstream cost / FLOPs / energy
    calculations reflect the true prompt size — matching what a cloud
    provider would charge.

    Uses ~4 characters per token (standard BPE average for English) plus
    a small per-message overhead for role markers and separators. Counts
    content, reasoning metadata, tool-call payloads, and tool result IDs
    because all are replayed into later prompt turns when present.
    """
    total_chars = sum(_message_estimated_chars(m) for m in messages)
    # ~4 tokens overhead per message for role markers / separators
    overhead = len(messages) * 4
    return max(1, total_chars // 4 + overhead)


__all__ = [
    "CONTEXT_LENGTH_MARKERS",
    "EngineConnectionError",
    "EngineContextLengthError",
    "InferenceEngine",
    "estimate_prompt_tokens",
    "looks_like_context_length_error",
    "messages_to_dicts",
]


# ---------------------------------------------------------------------------
# Fork de Javi: razonamiento visible e imágenes en motores OpenAI-compatibles
# ---------------------------------------------------------------------------

# "Pensar" activado en la petición actual. Lo fija el servidor por petición;
# asyncio/to_thread copian el contexto, así que llega al hilo del agente.
THINK_MODE: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "THINK_MODE", default=False
)

# Con el razonamiento activado el modelo gasta tokens pensando antes de
# responder; con el límite habitual la respuesta visible salía vacía.
THINK_MIN_TOKENS = 8192


def resolve_think(kwargs: Dict[str, Any]) -> Any:
    """Valor de ``think`` para Ollama: el explícito o el de la petición."""
    if "think" in kwargs:
        return kwargs["think"]
    return THINK_MODE.get()


def think_max_tokens(max_tokens: int, think: Any) -> int:
    return max(max_tokens, THINK_MIN_TOKENS) if think else max_tokens


class ThinkTagger:
    """Envuelve el razonamiento en ``<think>…</think>`` dentro del texto.

    Los streams del servidor solo transportan texto; así el razonamiento
    llega a la interfaz (que lo muestra plegado) sin cambiar la tubería.
    """

    def __init__(self) -> None:
        self.open = False

    def feed(self, thinking: str | None = None, content: str | None = None) -> str:
        out = ""
        if thinking:
            if not self.open:
                out += "<think>"
                self.open = True
            out += thinking
        if content:
            out += self.close()
            out += content
        return out

    def close(self) -> str:
        if self.open:
            self.open = False
            return "</think>\n\n"
        return ""


def with_reasoning(content: str, reasoning: str | None) -> str:
    """Antepone el razonamiento de una respuesta no-stream."""
    if not reasoning:
        return content
    return f"<think>{reasoning}</think>\n\n{content}"


_THINK_RE = re.compile(r"<think>[\s\S]*?</think>\s*", re.IGNORECASE)


def strip_think(text: str) -> str:
    """Quita los bloques de razonamiento (para memoria y trazas)."""
    return _THINK_RE.sub("", text or "")


_IMAGE_MAGIC = (
    ("iVBOR", "image/png"),
    ("/9j/", "image/jpeg"),
    ("R0lG", "image/gif"),
    ("UklG", "image/webp"),
)


def image_mime(b64: str) -> str:
    for magic, mime in _IMAGE_MAGIC:
        if b64.startswith(magic):
            return mime
    return "image/png"


def to_openai_vision(msg_dicts: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Convierte el campo ``images`` (formato Ollama) en partes ``image_url``."""
    out = []
    for d in msg_dicts:
        images = d.pop("images", None)
        if images:
            parts: List[Dict[str, Any]] = []
            if d.get("content"):
                parts.append({"type": "text", "text": d["content"]})
            for b64 in images:
                parts.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{image_mime(b64)};base64,{b64}"},
                    }
                )
            d["content"] = parts
        out.append(d)
    return out

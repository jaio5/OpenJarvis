"""Multi-engine wrapper — routes requests to the right backend by model name."""

from __future__ import annotations

import contextvars
import logging
from collections.abc import AsyncIterator, Sequence
from typing import Any, Dict, List

from openjarvis.core.types import Message
from openjarvis.engine._base import EngineConnectionError, InferenceEngine
from openjarvis.engine._stubs import StreamChunk

logger = logging.getLogger(__name__)

# Fork de Javi: modelo local al que volver si un modelo de la nube (OpenCode)
# falla antes de responder. Lo fija el modo "auto" por petición; asyncio y
# to_thread copian el contexto, así que llega también al hilo del agente.
CLOUD_FALLBACK_MODEL: contextvars.ContextVar[str] = contextvars.ContextVar(
    "CLOUD_FALLBACK_MODEL", default=""
)
_FALLBACK_PREFIXES = ("opencode/", "opencode-go/")
# Fork de Javi: diccionario de routing de la petición (lo fija el modo
# "auto"). Si se vuelve al modelo local, se actualiza aquí para que el
# servidor lo diga en el chunk final. Es mutable a propósito: las copias del
# contexto (to_thread) comparten el mismo objeto.
CLOUD_FALLBACK_INFO: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "CLOUD_FALLBACK_INFO", default=None
)


def _fallback_for(model: str, exc: Exception) -> str:
    """Devuelve el modelo local de reserva si *exc* justifica usarlo."""
    fb = CLOUD_FALLBACK_MODEL.get()
    if not fb or fb == model or not model.startswith(_FALLBACK_PREFIXES):
        return ""
    if not isinstance(exc, (EngineConnectionError, ValueError)):
        return ""
    logger.warning("%s falló (%s); vuelvo al modelo local %s", model, exc, fb)
    info = CLOUD_FALLBACK_INFO.get()
    if info is not None:
        info.update(
            model=fb, where="local", reason=f"la nube falló ({model}) → local"
        )
    return fb


class MultiEngine(InferenceEngine):
    """Wraps multiple engines and routes by model name.

    Models from each engine are discovered via ``list_models()``.
    When ``generate()`` or ``stream()`` is called, the model name
    is looked up to find which engine owns it.
    """

    engine_id = "multi"

    def __init__(self, engines: list[tuple[str, InferenceEngine]]) -> None:
        self._engines = engines
        self._model_map: Dict[str, InferenceEngine] = {}
        self._model_key_map: Dict[str, str] = {}
        self._refresh_map()

    def _refresh_map(self) -> None:
        model_map: Dict[str, InferenceEngine] = {}
        key_map: Dict[str, str] = {}
        for key, engine in self._engines:
            try:
                model_ids = engine.list_models()
            except Exception as exc:
                logger.debug("Failed to list models for %s: %s", key, exc)
                # A transient discovery outage must not erase known ownership
                # and let a private org/model request switch to a cloud route.
                model_ids = [
                    model
                    for model, owner in self._model_map.items()
                    if owner is engine and self._model_key_map.get(model) == key
                ]
            for model_id in model_ids:
                model_map[model_id] = engine
                key_map[model_id] = key
        self._model_map = model_map
        self._model_key_map = key_map

    _CLOUD_PREFIXES = ("gpt-", "o1-", "o3-", "o4-", "claude-", "gemini-", "openrouter/")

    def _engine_for(self, model: str) -> InferenceEngine:
        """Find the engine that owns a model, refreshing the map once if needed."""
        engine = self._model_map.get(model)
        if engine is not None:
            return engine
        # Refresh and retry (a new model may have been pulled)
        self._refresh_map()
        engine = self._model_map.get(model)
        if engine is not None:
            return engine
        # If model looks like a cloud model, route to the cloud engine
        # rather than falling back to the local engine (which would 404).
        if any(model.startswith(p) for p in self._CLOUD_PREFIXES):
            for key, eng in self._engines:
                if key == "cloud":
                    logger.info("Routing cloud model %r to cloud engine", model)
                    return eng
        # Fork de Javi: un modelo de OpenCode sin lista (clave caducada, sin
        # red) debe decir por qué, no listar todos los modelos conocidos.
        if model.startswith(_FALLBACK_PREFIXES):
            for key, eng in self._engines:
                owns = getattr(eng, "owns", None)
                if callable(owns) and owns(model):
                    reason = getattr(eng, "last_error", "") or "sin modelos"
                    raise EngineConnectionError(f"OpenCode ({key}): {reason}")
            raise EngineConnectionError(
                "OpenCode no está configurado: añade la clave en Ajustes > OpenCode"
            )
        # Non-cloud models: do NOT silently fall back to cloud. A transient
        # vLLM outage during a long agentic run would otherwise route every
        # call to cloud, producing confusing "invalid model ID" errors
        # across all tasks.
        raise ValueError(
            f"Model {model!r} not found in any engine "
            f"(known: {', '.join(sorted(self._model_map.keys())) or '<none>'}). "
            f"Check that the expected backend (e.g. vLLM server) is reachable."
        )

    def generate(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        try:
            return self._engine_for(model).generate(
                messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                **kwargs,
            )
        except Exception as exc:
            fb = _fallback_for(model, exc)
            if not fb:
                raise
            return self._engine_for(fb).generate(
                messages,
                model=fb,
                temperature=temperature,
                max_tokens=max_tokens,
                **kwargs,
            )

    async def stream(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        temperature: float = 0.7,
        max_tokens: int = 1024,
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        sent = False
        try:
            async for token in self._engine_for(model).stream(
                messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                **kwargs,
            ):
                sent = True
                yield token
            return
        except Exception as exc:
            fb = "" if sent else _fallback_for(model, exc)
            if not fb:
                raise
        async for token in self._engine_for(fb).stream(
            messages,
            model=fb,
            temperature=temperature,
            max_tokens=max_tokens,
            **kwargs,
        ):
            yield token

    async def stream_full(
        self,
        messages: Sequence[Message],
        *,
        model: str,
        **kwargs: Any,
    ) -> AsyncIterator["StreamChunk"]:
        """Delegate stream_full() to the engine that owns the model."""
        sent = False
        try:
            engine = self._engine_for(model)
            async for chunk in engine.stream_full(messages, model=model, **kwargs):
                sent = True
                yield chunk
            return
        except Exception as exc:
            fb = "" if sent else _fallback_for(model, exc)
            if not fb:
                raise
        async for chunk in self._engine_for(fb).stream_full(
            messages, model=fb, **kwargs
        ):
            yield chunk

    def list_models(self) -> List[str]:
        self._refresh_map()
        return list(self._model_map.keys())

    def engine_key_for(self, model: str) -> str | None:
        """Return the registry key of the engine advertising *model*."""
        key = self._model_key_map.get(model)
        if key is not None:
            return key
        self._refresh_map()
        return self._model_key_map.get(model)

    def health(self) -> bool:
        return any(engine.health() for _key, engine in self._engines)

    def close(self) -> None:
        for _key, engine in self._engines:
            engine.close()


__all__ = ["MultiEngine"]

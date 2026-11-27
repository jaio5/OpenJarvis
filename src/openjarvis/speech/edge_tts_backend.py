"""Voces neuronales de Microsoft Edge (fork de Javi).

Mucho más naturales en español que Kokoro, que en español usa eSpeak para la
pronunciación y suena robótico. Requiere internet: el texto se envía al
servicio de voz de Microsoft Edge (gratuito, sin clave). Si no hay conexión,
``get_tts_backend`` pasa al siguiente motor (Kokoro, local).

Voces útiles en español de España:
  es-ES-AlvaroNeural (hombre, por defecto), es-ES-ElviraNeural (mujer),
  es-ES-XimenaNeural (mujer). Lista completa: ``edge-tts --list-voices``.

Ajustes en ``[speech]`` de config.toml::

    tts_backend = "edge"
    voice_id = "es-ES-AlvaroNeural"
    voice_speed = 0.92        # 1.0 = normal
    # Tono: variable de entorno JARVIS_TTS_PITCH, p. ej. "-6Hz" (más grave)
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
from typing import List

from openjarvis.core.registry import TTSRegistry
from openjarvis.speech.tts import TTSBackend, TTSResult

logger = logging.getLogger(__name__)

DEFAULT_VOICE = "es-ES-AlvaroNeural"

_SPANISH_VOICES = [
    "es-ES-AlvaroNeural",
    "es-ES-ElviraNeural",
    "es-ES-XimenaNeural",
    "es-MX-JorgeNeural",
    "es-MX-DaliaNeural",
]


def _rate(speed: float) -> str:
    pct = round((float(speed or 1.0) - 1.0) * 100)
    return f"{pct:+d}%"


def _run(coro):
    """Run *coro* even when called from inside a running event loop."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    box: dict = {}

    def worker() -> None:
        try:
            box["value"] = asyncio.run(coro)
        except BaseException as exc:  # pragma: no cover - re-raised below
            box["error"] = exc

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    t.join()
    if "error" in box:
        raise box["error"]
    return box["value"]


def _mp3_to_wav(mp3: bytes) -> bytes | None:
    """Convert MP3 to 16-bit mono WAV with PyAV (installed with the desktop extra)."""
    try:
        import io
        import wave

        import av
        import numpy as np
    except ImportError:
        return None
    try:
        frames = []
        rate = 24000
        with av.open(io.BytesIO(mp3), format="mp3") as container:
            resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
            for frame in container.decode(audio=0):
                for out in resampler.resample(frame):
                    frames.append(out.to_ndarray().reshape(-1))
            for out in resampler.resample(None):
                frames.append(out.to_ndarray().reshape(-1))
        pcm = np.concatenate(frames).astype("<i2").tobytes() if frames else b""
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(pcm)
        return buf.getvalue()
    except Exception:
        logger.debug("No se pudo convertir MP3 a WAV", exc_info=True)
        return None


@TTSRegistry.register("edge")
class EdgeTTSBackend(TTSBackend):
    backend_id = "edge"

    def __init__(self, **_: object) -> None:
        import edge_tts  # noqa: F401  (falla aquí si no está instalado)

    def synthesize(
        self,
        text: str,
        *,
        voice_id: str = "",
        speed: float = 1.0,
        output_format: str = "mp3",
    ) -> TTSResult:
        import edge_tts

        voice = voice_id if "Neural" in (voice_id or "") else DEFAULT_VOICE
        pitch = os.environ.get("JARVIS_TTS_PITCH", "-4Hz")

        async def _synth() -> bytes:
            comm = edge_tts.Communicate(text, voice, rate=_rate(speed), pitch=pitch)
            chunks: list[bytes] = []
            async for chunk in comm.stream():
                if chunk.get("type") == "audio":
                    chunks.append(chunk["data"])
            return b"".join(chunks)

        audio = _run(_synth())
        if not audio:
            raise RuntimeError("Edge TTS no devolvió audio")
        if output_format == "wav":
            wav = _mp3_to_wav(audio)
            if wav is not None:
                return TTSResult(
                    audio=wav, format="wav", voice_id=voice, sample_rate=24000
                )
        return TTSResult(audio=audio, format="mp3", voice_id=voice, sample_rate=24000)

    def available_voices(self) -> List[str]:
        return list(_SPANISH_VOICES)

    def health(self) -> bool:
        try:
            import edge_tts  # noqa: F401
        except ImportError:
            return False
        return True


__all__ = ["EdgeTTSBackend", "DEFAULT_VOICE"]

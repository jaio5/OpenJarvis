"""Fork de Javi: OpenCode Zen y OpenCode Go como motores en la nube.

Los dos hablan la API de chat/completions de OpenAI (tool calls incluidas),
así que heredan de ``_OpenAICompatibleEngine``. Diferencias con un motor
local:

* Los modelos se anuncian con prefijo, como en OpenCode: ``opencode/<id>``
  (Zen, pago por uso) y ``opencode-go/<id>`` (suscripción Go). El prefijo se
  quita al hablar con la API.
* La lista de modelos sale de ``/v1/models`` y el chat de
  ``/openai/v1/chat/completions``; la lista se cachea unos minutos porque
  ``MultiEngine`` la pide en cada fallo de búsqueda.
* Los modelos gratuitos (``*-free``, ``big-pickle``) se ocultan: OpenCode
  solo los sirve a su propio cliente.

La clave se busca, por orden, en la variable de entorno, en
``~/.openjarvis/cloud-keys.env`` y en la sesión de OpenCode
(``~/.local/share/opencode/auth.json``). Nunca se escribe en logs.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, List

import httpx

from openjarvis.core.paths import get_config_dir
from openjarvis.core.registry import EngineRegistry
from openjarvis.engine._openai_compat import _OpenAICompatibleEngine

logger = logging.getLogger(__name__)

_OPENCODE_AUTH = Path.home() / ".local" / "share" / "opencode" / "auth.json"
_MODELS_TTL = 600.0  # segundos

# Modelos que OpenCode solo sirve a su propio cliente.
_HIDDEN_MODELS = {"big-pickle"}


def _read_env_file(name: str) -> str:
    path = get_config_dir() / "cloud-keys.env"
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return ""
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() == name:
            return v.strip().strip("'\"")
    return ""


def _read_opencode_auth(entry: str) -> str:
    try:
        data = json.loads(_OPENCODE_AUTH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    value = data.get(entry) if isinstance(data, dict) else None
    if isinstance(value, dict) and value.get("type") == "api":
        key = value.get("key")
        return key.strip() if isinstance(key, str) else ""
    return ""


def resolve_key(env_name: str, auth_entry: str) -> tuple[str, str]:
    """Devuelve ``(clave, origen)``; origen es ``env``, ``archivo``,
    ``opencode`` o ``""`` si no hay clave."""
    val = os.environ.get(env_name, "").strip()
    if val:
        return val, "env"
    val = _read_env_file(env_name)
    if val:
        return val, "archivo"
    val = _read_opencode_auth(auth_entry)
    if val:
        return val, "opencode"
    return "", ""


def is_hidden_model(model_id: str) -> bool:
    return model_id in _HIDDEN_MODELS or model_id.endswith("-free")


class _OpenCodeEngine(_OpenAICompatibleEngine):
    """Base común de Zen y Go."""

    is_cloud = True
    # Una 400 de la nube no es un desbordamiento de contexto de vLLM.
    _stream_400_signals_context_length = False

    model_prefix: str = ""
    env_key: str = ""
    auth_entry: str = ""
    _api_prefix = "/openai/v1"
    _models_path = "/v1/models"

    def __init__(
        self,
        host: str | None = None,
        *,
        api_key: str | None = None,
        timeout: float = 600.0,
    ) -> None:
        if api_key is None:
            api_key, self.key_source = resolve_key(self.env_key, self.auth_entry)
        else:
            self.key_source = "manual"
        # El padre buscaría {ENGINE_ID}_API_KEY; le pasamos la clave resuelta.
        super().__init__(host, api_key=api_key or None, timeout=timeout)
        self._models_cache: list[str] = []
        self._models_at = 0.0
        self._models_lock = threading.Lock()
        self.last_error = ""

    @property
    def has_key(self) -> bool:
        return bool(self._api_key)

    # -- ids -----------------------------------------------------------------

    def owns(self, model: str) -> bool:
        return model.startswith(self.model_prefix)

    def _resolve_model_id(self, model: str) -> str:
        return model[len(self.model_prefix) :] if self.owns(model) else model

    def can_serve(self, model: str) -> bool:  # pragma: no cover - trivial
        return self.owns(model)

    # -- discovery -------------------------------------------------------------

    def fetch_models(self) -> list[str]:
        """Pide la lista a la API (sin caché). Lanza si falla."""
        resp = self._client.get(self._models_path, timeout=15.0)
        resp.raise_for_status()
        ids = [
            str(m.get("id", ""))
            for m in resp.json().get("data", [])
            if isinstance(m, dict)
        ]
        return sorted(
            f"{self.model_prefix}{mid}"
            for mid in ids
            if mid and not is_hidden_model(mid) and "embedding" not in mid
        )

    def list_models(self) -> List[str]:
        if not self.has_key:
            return []
        with self._models_lock:
            if self._models_cache and time.monotonic() - self._models_at < _MODELS_TTL:
                return list(self._models_cache)
            try:
                self._models_cache = self.fetch_models()
                self.last_error = ""
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                self.last_error = (
                    "clave no válida o caducada" if code in (401, 403) else f"HTTP {code}"
                )
                logger.warning("%s: no se pudo listar modelos (%s)", self.engine_id, self.last_error)
            except (httpx.HTTPError, ValueError) as exc:
                self.last_error = f"sin conexión ({type(exc).__name__})"
                logger.warning("%s: no se pudo listar modelos (%s)", self.engine_id, self.last_error)
            # En error se conserva la última lista buena; se reintenta en 60 s.
            self._models_at = time.monotonic() - (
                0 if not self.last_error else _MODELS_TTL - 60
            )
            return list(self._models_cache)

    def health(self) -> bool:
        return self.has_key and bool(self.list_models())

    def status(self) -> dict[str, Any]:
        models = self.list_models()
        return {
            "engine": self.engine_id,
            "prefix": self.model_prefix,
            "key_source": self.key_source if self.has_key else "",
            "ok": bool(models),
            "error": "" if models else (self.last_error or ("sin clave" if not self.has_key else "")),
            "models": models,
        }


@EngineRegistry.register("opencode")
class OpenCodeZenEngine(_OpenCodeEngine):
    """OpenCode Zen: pago por uso."""

    engine_id = "opencode"
    _default_host = "https://opencode.ai/inference"
    model_prefix = "opencode/"
    env_key = "OPENCODE_API_KEY"
    auth_entry = "opencode"


@EngineRegistry.register("opencode_go")
class OpenCodeGoEngine(_OpenCodeEngine):
    """OpenCode Go: suscripción mensual."""

    engine_id = "opencode_go"
    _default_host = "https://opencode.ai/inference/go"
    model_prefix = "opencode-go/"
    env_key = "OPENCODE_GO_API_KEY"
    auth_entry = "opencode-go"

    def usage(self) -> dict[str, Any]:
        resp = self._client.get("/v1/usage", timeout=15.0)
        resp.raise_for_status()
        return resp.json()


OPENCODE_PREFIXES = (OpenCodeZenEngine.model_prefix, OpenCodeGoEngine.model_prefix)
OPENCODE_ENGINES = {
    "opencode": OpenCodeZenEngine,
    "opencode_go": OpenCodeGoEngine,
}


def is_opencode_model(model: str) -> bool:
    return model.startswith(OPENCODE_PREFIXES)


__all__ = [
    "OPENCODE_ENGINES",
    "OPENCODE_PREFIXES",
    "OpenCodeGoEngine",
    "OpenCodeZenEngine",
    "is_hidden_model",
    "is_opencode_model",
    "resolve_key",
]

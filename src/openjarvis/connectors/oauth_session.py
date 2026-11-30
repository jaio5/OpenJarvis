"""Sesiones OAuth no bloqueantes para la app de escritorio.

Fork de Javi. Sustituye, para la UI, al flujo «abrir /oauth/start en un
popup y sondear»: en Tauri/WebView2 ese ``window.open`` se descarta sin abrir
nada, la redirect URI dependía del host por el que la UI hablaba con el
backend (y no coincidía con la que se pedía registrar, p. ej. en Spotify) y
la espera no se podía cancelar.

Cómo funciona:

1. ``start()`` levanta un servidor HTTP mínimo en el puerto de loopback del
   proveedor (``OAuthProvider.redirect_uri``, p. ej. 127.0.0.1:8888 para
   Spotify) en un hilo propio, fuera del event loop de FastAPI, y devuelve la
   URL de autorización (con ``state`` anti-CSRF). La UI la abre en el
   navegador del sistema y además la muestra para copiarla.
2. Cuando el proveedor redirige a ``/callback`` el hilo valida ``state``,
   canjea el código, guarda el token y cierra el servidor.
3. ``cancel()``, un nuevo ``start()`` para el mismo puerto o el plazo máximo
   cierran el servidor y liberan el puerto.

El estado se consulta con ``get()``; no hay ninguna llamada que bloquee
esperando al usuario.
"""

from __future__ import annotations

import html
import logging
import os
import secrets
import socket
import threading
import time
import uuid
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Callable, Dict, Optional
from urllib.parse import parse_qs, urlparse

from openjarvis.connectors.oauth import (
    OAuthProvider,
    build_provider_auth_url,
    exchange_and_save_provider_tokens,
    get_client_credentials,
    get_provider_for_connector,
)

logger = logging.getLogger(__name__)

DEFAULT_SESSION_TIMEOUT_SECONDS = 300

#: Estados terminales: el servidor de callback ya está cerrado.
TERMINAL_STATES = frozenset({"connected", "error", "cancelled", "expired"})


class OAuthSessionError(RuntimeError):
    """Error al iniciar una sesión (sin credenciales, puerto ocupado...)."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass
class OAuthSession:
    """Estado observable de un flujo OAuth en curso."""

    session_id: str
    connector_id: str
    provider: OAuthProvider
    state: str
    auth_url: str
    redirect_uri: str
    created_at: float
    expires_at: float
    # pending | exchanging | connected | error | cancelled | expired
    status: str = "pending"
    error: Optional[str] = None
    _server: Optional[HTTPServer] = field(default=None, repr=False)
    _thread: Optional[threading.Thread] = field(default=None, repr=False)
    _timer: Optional[threading.Timer] = field(default=None, repr=False)
    _stopper: Optional[threading.Thread] = field(default=None, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "session_id": self.session_id,
            "connector_id": self.connector_id,
            "provider": self.provider.name,
            "status": self.status,
            "error": self.error,
            "auth_url": self.auth_url,
            "redirect_uri": self.redirect_uri,
            "expires_at": self.expires_at,
            "expires_in": max(0, int(self.expires_at - time.time())),
        }


class _LoopbackServer(HTTPServer):
    """``HTTPServer`` que no comparte el puerto con otro proceso.

    En Windows ``SO_REUSEADDR`` permite que dos sockets escuchen en el mismo
    puerto (el callback podría ir a parar a otro programa), así que allí se
    usa ``SO_EXCLUSIVEADDRUSE``. En POSIX ``SO_REUSEADDR`` es seguro y evita
    fallos por conexiones en TIME_WAIT al reintentar.
    """

    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if os.name == "nt" and exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()


def _page(title: str, message: str, ok: bool) -> bytes:
    color = "#22c55e" if ok else "#ef4444"
    return (
        "<!doctype html><html lang='es'><head><meta charset='utf-8'>"
        f"<title>{html.escape(title)}</title></head>"
        "<body style='font-family:system-ui;text-align:center;padding:60px'>"
        f"<h2 style='color:{color}'>{html.escape(title)}</h2>"
        f"<p>{html.escape(message)}</p>"
        "</body></html>"
    ).encode("utf-8")


class OAuthSessionManager:
    """Gestiona como mucho una sesión por puerto de callback."""

    def __init__(
        self,
        *,
        timeout_seconds: float = DEFAULT_SESSION_TIMEOUT_SECONDS,
        exchange: Optional[Callable[..., Dict[str, Any]]] = None,
    ) -> None:
        self._timeout = timeout_seconds
        self._exchange = exchange or exchange_and_save_provider_tokens
        self._sessions: Dict[int, OAuthSession] = {}
        self._lock = threading.Lock()
        self._listeners: list[Callable[[OAuthSession], None]] = []

    # -- API pública --------------------------------------------------

    def add_connected_listener(self, fn: Callable[[OAuthSession], None]) -> None:
        """Registra *fn* para cuando una sesión termine en ``connected``."""
        self._listeners.append(fn)

    def start(self, connector_id: str) -> OAuthSession:
        provider = get_provider_for_connector(connector_id)
        if provider is None:
            raise OAuthSessionError(
                f"'{connector_id}' no usa OAuth con un proveedor conocido"
            )
        creds = get_client_credentials(provider)
        if not creds:
            raise OAuthSessionError(
                f"Faltan las credenciales de la app de {provider.display_name}. "
                f"Créala en {provider.setup_url} y pega aquí el Client ID y el "
                "Client Secret."
            )
        client_id, client_secret = creds
        port = provider.callback_port

        # Un reintento (o un proveedor que comparte puerto, p. ej. Google y
        # Strava en 8789) cancela la sesión anterior y libera el puerto antes
        # de volver a enlazarlo.
        with self._lock:
            previous = self._sessions.pop(port, None)
        if previous is not None:
            self._close(previous, "cancelled", None)
            self._wait_closed(previous)

        state = secrets.token_urlsafe(24)
        redirect_uri = provider.redirect_uri
        now = time.time()
        session = OAuthSession(
            session_id=uuid.uuid4().hex,
            connector_id=connector_id,
            provider=provider,
            state=state,
            auth_url=build_provider_auth_url(
                provider, client_id, redirect_uri=redirect_uri, state=state
            ),
            redirect_uri=redirect_uri,
            created_at=now,
            expires_at=now + self._timeout,
        )

        handler = self._make_handler(session, client_id, client_secret)
        try:
            server = _LoopbackServer((provider.callback_host, port), handler)
        except OSError as exc:
            raise OAuthSessionError(
                f"No se puede escuchar en {redirect_uri}: el puerto {port} está "
                "ocupado por otro programa. Ciérralo y vuelve a intentarlo.",
                status_code=409,
            ) from exc

        session._server = server
        session._thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.2},
            name=f"oauth-callback-{provider.name}",
            daemon=True,
        )
        session._timer = threading.Timer(
            self._timeout,
            lambda: self._close(
                session,
                "expired",
                "Se agotó el tiempo para autorizar. Vuelve a intentarlo.",
            ),
        )
        session._timer.daemon = True
        with self._lock:
            self._sessions[port] = session
        session._thread.start()
        session._timer.start()
        return session

    def get(self, connector_id: str) -> Optional[OAuthSession]:
        provider = get_provider_for_connector(connector_id)
        if provider is None:
            return None
        with self._lock:
            session = self._sessions.get(provider.callback_port)
        if session is None or session.provider.name != provider.name:
            return None
        return session

    def cancel(self, connector_id: str) -> bool:
        session = self.get(connector_id)
        if session is None:
            return False
        return self._close(session, "cancelled", None)

    def shutdown_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
        for session in sessions:
            self._close(session, "cancelled", None)

    # -- internos -----------------------------------------------------

    def _close(self, session: OAuthSession, status: str, error: Optional[str]) -> bool:
        """Pasa *session* a un estado terminal y libera el puerto.

        Devuelve ``False`` si ya estaba cerrada.
        """
        with session._lock:
            if session.status in TERMINAL_STATES:
                return False
            session.status = status
            session.error = error
        self._close_server(session)
        return True

    def _close_server(self, session: OAuthSession) -> None:
        if session._timer is not None:
            session._timer.cancel()
        server = session._server
        if server is not None:
            # ``shutdown()`` espera a que termine ``serve_forever``; si nos
            # llaman desde el propio hilo del servidor (callback recibido)
            # eso sería un interbloqueo, así que se hace en otro hilo.
            if threading.current_thread() is session._thread:
                session._stopper = threading.Thread(
                    target=self._stop_server, args=(server,), daemon=True
                )
                session._stopper.start()
            else:
                self._stop_server(server)

    @staticmethod
    def _wait_closed(session: OAuthSession, timeout: float = 5.0) -> None:
        """Espera a que el puerto de *session* quede libre de verdad."""
        for thread in (session._stopper, session._thread):
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout)

    @staticmethod
    def _stop_server(server: HTTPServer) -> None:
        try:
            server.shutdown()
        finally:
            server.server_close()

    def _make_handler(
        self, session: OAuthSession, client_id: str, client_secret: str
    ) -> type[BaseHTTPRequestHandler]:
        manager = self
        provider = session.provider

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def _reply(self, status: int, body: bytes) -> None:
                self.send_response(status)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                parsed = urlparse(self.path)
                if parsed.path != provider.callback_path:
                    self._reply(404, _page("No encontrado", "", ok=False))
                    return
                params = parse_qs(parsed.query)
                received_state = (params.get("state") or [""])[0]
                if not secrets.compare_digest(received_state, session.state):
                    # Petición ajena o de un intento anterior: se ignora y
                    # se sigue esperando la buena.
                    self._reply(
                        400,
                        _page(
                            "Enlace caducado",
                            "Esta autorización no corresponde al intento en "
                            "curso. Vuelve a Artemisa y pulsa «Conectar» otra vez.",
                            ok=False,
                        ),
                    )
                    return
                if session.status != "pending":
                    self._reply(
                        409,
                        _page("Ya procesado", "Puedes cerrar esta pestaña.", ok=True),
                    )
                    return
                error = (params.get("error") or [""])[0]
                code = (params.get("code") or [""])[0]
                if error or not code:
                    reason = error or "sin código"
                    message = f"{provider.display_name} denegó el acceso: {reason}"
                    manager._close(session, "error", message)
                    self._reply(400, _page("Autorización fallida", message, ok=False))
                    return

                session.status = "exchanging"
                try:
                    manager._exchange(
                        provider, code, client_id, client_secret, session.redirect_uri
                    )
                except Exception as exc:  # noqa: BLE001 - se muestra al usuario
                    logger.warning("Fallo canjeando el código OAuth: %s", exc)
                    message = f"No se pudo obtener el token: {exc}"
                    manager._close(session, "error", message)
                    self._reply(500, _page("Error al conectar", message, ok=False))
                    return

                # Si se canceló durante el canje el token ya está guardado:
                # el conector queda conectado igualmente.
                with session._lock:
                    session.status = "connected"
                    session.error = None
                manager._close_server(session)
                for listener in manager._listeners:
                    try:
                        listener(session)
                    except Exception:  # noqa: BLE001
                        logger.exception("Listener OAuth falló")
                self._reply(
                    200,
                    _page(
                        f"{provider.display_name} conectado",
                        "Ya puedes cerrar esta pestaña y volver a Artemisa.",
                        ok=True,
                    ),
                )

        return _Handler


_manager: Optional[OAuthSessionManager] = None
_manager_lock = threading.Lock()


def get_session_manager() -> OAuthSessionManager:
    """Devuelve el gestor de sesiones del proceso (perezoso)."""
    global _manager
    with _manager_lock:
        if _manager is None:
            _manager = OAuthSessionManager()
        return _manager

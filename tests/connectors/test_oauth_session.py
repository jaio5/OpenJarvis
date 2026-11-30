"""Sesiones OAuth no bloqueantes con callback en loopback (Fork de Javi).

Regresión del «no abre el navegador y se queda pillado» al conectar Spotify
desde la app de escritorio: la redirect URI debe ser exactamente la que se
pide registrar, la espera debe poder cancelarse o caducar, y el puerto de
callback debe quedar libre después.
"""

from __future__ import annotations

import dataclasses
import json
import socket
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

import openjarvis.connectors.oauth as oauth_mod
from openjarvis.connectors.oauth import OAUTH_PROVIDERS
from openjarvis.connectors.oauth_session import (
    OAuthSessionError,
    OAuthSessionManager,
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _port_is_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return False
        return True


def _get(url: str, params: Dict[str, str]) -> httpx.Response:
    # Sin proxies del entorno: el callback es loopback puro.
    return httpx.get(url, params=params, trust_env=False, timeout=10)


def _wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


@pytest.fixture()
def spotify_port(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> int:
    """Spotify en un puerto libre y con credenciales de app en *tmp_path*."""
    conn_dir = tmp_path / "connectors"
    conn_dir.mkdir()
    monkeypatch.setattr(oauth_mod, "_CONNECTORS_DIR", conn_dir)
    (conn_dir / "spotify.json").write_text(
        json.dumps({"client_id": "cid", "client_secret": "secret"})
    )
    port = _free_port()
    monkeypatch.setitem(
        OAUTH_PROVIDERS,
        "spotify",
        dataclasses.replace(OAUTH_PROVIDERS["spotify"], callback_port=port),
    )
    return port


@pytest.fixture()
def exchanges() -> List[Dict[str, Any]]:
    return []


@pytest.fixture()
def manager(exchanges: List[Dict[str, Any]]) -> Iterator[OAuthSessionManager]:
    def fake_exchange(provider, code, client_id, client_secret, redirect_uri):
        exchanges.append(
            {
                "provider": provider.name,
                "code": code,
                "client_id": client_id,
                "redirect_uri": redirect_uri,
            }
        )
        return {"access_token": "tok"}

    m = OAuthSessionManager(timeout_seconds=30, exchange=fake_exchange)
    yield m
    m.shutdown_all()


# ---------------------------------------------------------------------------
# Redirect URI: la que se envía == la que se pide registrar
# ---------------------------------------------------------------------------


def test_spotify_setup_hint_shows_exact_redirect_uri() -> None:
    spotify = OAUTH_PROVIDERS["spotify"]
    assert spotify.redirect_uri == "http://127.0.0.1:8888/callback"
    assert spotify.redirect_uri in spotify.setup_hint


@pytest.mark.parametrize("name", sorted(OAUTH_PROVIDERS))
def test_providers_never_use_localhost_redirect(name: str) -> None:
    # Spotify rechaza «localhost» desde 2025; 127.0.0.1 vale para todos.
    assert OAUTH_PROVIDERS[name].redirect_uri.startswith("http://127.0.0.1:")


def test_session_auth_url_uses_provider_redirect_and_state(
    manager: OAuthSessionManager, spotify_port: int
) -> None:
    with patch("openjarvis.core.open_browser") as browser:
        session = manager.start("spotify")
    # El backend no intenta abrir el navegador: lo hace la UI.
    browser.assert_not_called()

    query = parse_qs(urlparse(session.auth_url).query)
    assert session.auth_url.startswith("https://accounts.spotify.com/authorize?")
    assert query["redirect_uri"] == [f"http://127.0.0.1:{spotify_port}/callback"]
    assert query["redirect_uri"] == [session.redirect_uri]
    assert query["client_id"] == ["cid"]
    assert query["state"] == [session.state]
    assert session.status == "pending"
    assert not _port_is_free(spotify_port)


def test_start_without_credentials_raises_spanish_error(
    manager: OAuthSessionManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(oauth_mod, "_CONNECTORS_DIR", tmp_path)
    monkeypatch.delenv("OPENJARVIS_SPOTIFY_CLIENT_ID", raising=False)
    with pytest.raises(OAuthSessionError, match="Faltan las credenciales"):
        manager.start("spotify")


# ---------------------------------------------------------------------------
# Callback: canje, estado y liberación del puerto
# ---------------------------------------------------------------------------


def test_callback_exchanges_code_and_frees_port(
    manager: OAuthSessionManager,
    spotify_port: int,
    exchanges: List[Dict[str, Any]],
) -> None:
    connected: List[str] = []
    manager.add_connected_listener(lambda s: connected.append(s.connector_id))
    session = manager.start("spotify")

    resp = _get(session.redirect_uri, params={"code": "abc", "state": session.state})

    assert resp.status_code == 200
    assert "Spotify conectado" in resp.text
    assert exchanges == [
        {
            "provider": "spotify",
            "code": "abc",
            "client_id": "cid",
            "redirect_uri": session.redirect_uri,
        }
    ]
    assert session.status == "connected"
    assert connected == ["spotify"]
    assert _wait_for(lambda: _port_is_free(spotify_port))


def test_callback_with_wrong_state_is_ignored(
    manager: OAuthSessionManager,
    spotify_port: int,
    exchanges: List[Dict[str, Any]],
) -> None:
    session = manager.start("spotify")
    resp = _get(session.redirect_uri, params={"code": "abc", "state": "otro"})
    assert resp.status_code == 400
    assert exchanges == []
    assert session.status == "pending"


def test_callback_denied_marks_error(
    manager: OAuthSessionManager, spotify_port: int
) -> None:
    session = manager.start("spotify")
    resp = _get(
        session.redirect_uri,
        params={"error": "access_denied", "state": session.state},
    )
    assert resp.status_code == 400
    assert session.status == "error"
    assert "access_denied" in (session.error or "")
    assert _wait_for(lambda: _port_is_free(spotify_port))


def test_exchange_failure_marks_error(spotify_port: int) -> None:
    def boom(*_a: Any, **_k: Any) -> Dict[str, Any]:
        raise RuntimeError("INVALID_CLIENT: Invalid redirect URI")

    m = OAuthSessionManager(timeout_seconds=30, exchange=boom)
    try:
        session = m.start("spotify")
        resp = _get(
            session.redirect_uri, params={"code": "abc", "state": session.state}
        )
        assert resp.status_code == 500
        assert session.status == "error"
        assert "Invalid redirect URI" in (session.error or "")
    finally:
        m.shutdown_all()


# ---------------------------------------------------------------------------
# Sin bloqueos: cancelar, reintentar y caducar liberan el puerto
# ---------------------------------------------------------------------------


def test_cancel_frees_port_and_retry_rebinds(
    manager: OAuthSessionManager, spotify_port: int
) -> None:
    first = manager.start("spotify")
    assert manager.cancel("spotify") is True
    assert first.status == "cancelled"
    assert _port_is_free(spotify_port)

    second = manager.start("spotify")
    # Reintentar sin cancelar antes también funciona (cierra la anterior).
    third = manager.start("spotify")
    assert second.status == "cancelled"
    assert third.status == "pending"
    assert manager.get("spotify") is third


def test_session_expires_and_frees_port(spotify_port: int) -> None:
    m = OAuthSessionManager(timeout_seconds=0.3, exchange=lambda *a: {})
    try:
        session = m.start("spotify")
        assert _wait_for(lambda: session.status == "expired")
        assert "agotó" in (session.error or "")
        assert _wait_for(lambda: _port_is_free(spotify_port))
    finally:
        m.shutdown_all()


def test_port_taken_by_other_program_reports_409(
    manager: OAuthSessionManager, spotify_port: int
) -> None:
    blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    blocker.bind(("127.0.0.1", spotify_port))
    blocker.listen(1)
    try:
        with pytest.raises(OAuthSessionError) as info:
            manager.start("spotify")
        assert info.value.status_code == 409
        assert str(spotify_port) in str(info.value)
    finally:
        blocker.close()


def test_legacy_wait_for_callback_code_honours_timeout() -> None:
    """La espera de la CLI tenía un bucle infinito: ``timeout`` no terminaba."""
    port = _free_port()
    errors: List[BaseException] = []

    def run() -> None:
        try:
            oauth_mod._wait_for_callback_code(port=port, timeout=1)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(5)
    assert not t.is_alive(), "la espera no respetó el timeout"
    assert errors and "timed out" in str(errors[0])
    assert _port_is_free(port)

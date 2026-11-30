"""Fork de Javi: conectores MCP configurables desde la app (/v1/mcp)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

pytest.importorskip("fastapi")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from openjarvis.core.types import ToolResult  # noqa: E402
from openjarvis.mcp import app_store  # noqa: E402
from openjarvis.server import mcp_routes  # noqa: E402
from openjarvis.tools._stubs import BaseTool, ToolExecutor, ToolSpec  # noqa: E402
from openjarvis.tools.mcp_adapter import MCPToolAdapter  # noqa: E402

MASK = app_store.MASK


class _NativeTool(BaseTool):
    tool_id = "native"

    def __init__(self, name: str) -> None:
        self._spec = ToolSpec(name=name, description="nativa")

    @property
    def spec(self) -> ToolSpec:
        return self._spec

    def execute(self, **params):
        return ToolResult(tool_name=self._spec.name, content="ok")


class _FakeAgent:
    def __init__(self, tools):
        self._tools = list(tools)
        self._executor = ToolExecutor(self._tools)


class _FakeClient:
    """Cliente MCP simulado: no abre procesos ni conexiones."""

    def __init__(self, tools=None, fail: Exception | None = None) -> None:
        self._specs = [
            ToolSpec(name=n, description=f"Herramienta {n}") for n in (tools or [])
        ]
        self._fail = fail
        self.closed = False

    def initialize(self):
        if self._fail is not None:
            raise self._fail
        return {}

    def list_tools(self):
        return list(self._specs)

    def call_tool(self, name, arguments=None):
        return {"content": [{"type": "text", "text": name}]}

    def close(self):
        self.closed = True


def _config(servers: str = "", enabled: bool = True):
    return SimpleNamespace(
        tools=SimpleNamespace(mcp=SimpleNamespace(enabled=enabled, servers=servers))
    )


@pytest.fixture()
def store(tmp_path, monkeypatch):
    path = tmp_path / "mcp.json"
    monkeypatch.setattr(app_store, "STORE_PATH", path)
    monkeypatch.setattr(app_store, "OPENCODE_CONFIG_PATH", tmp_path / "oc.json")
    return path


@pytest.fixture()
def loaded(monkeypatch):
    """Simula la conexión de los servidores de mcp.json al recargar."""
    state = {"clients": []}

    def _fake_load():
        servers = [s for s in app_store.load_store() if s.get("enabled", True)]
        tools, clients = [], []
        for server in servers:
            client = _FakeClient([f"{server['name']}_tool"])
            clients.append(client)
            for spec in client.list_tools():
                spec.requires_confirmation = not server.get("auto_approve", False)
                tools.append(MCPToolAdapter(client, spec))
        state["clients"].extend(clients)
        return tools, clients

    monkeypatch.setattr(app_store, "load_store_tools", _fake_load)
    return state


@pytest.fixture()
def app(store, loaded):
    application = FastAPI()
    application.include_router(mcp_routes.router)
    application.state.config = _config()
    application.state.agent = _FakeAgent([_NativeTool("calculator")])
    application.state.mcp_tools = []
    application.state._mcp_clients = []
    return application


@pytest.fixture()
def client(app):
    return TestClient(app)


STDIO = {
    "name": "github",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {"GITHUB_TOKEN": "ghp_secreto123", "LOG": "info"},
}


class TestCrud:
    def test_empty_list(self, client, store):
        res = client.get("/v1/mcp/servers")
        assert res.status_code == 200
        body = res.json()
        assert body["servers"] == []
        assert body["path"] == str(store)
        assert body["config_override"] is False

    def test_add_list_update_delete(self, client, store):
        res = client.post("/v1/mcp/servers", json=STDIO)
        assert res.status_code == 201, res.text
        assert res.json()["server"]["env"] == {"GITHUB_TOKEN": MASK, "LOG": MASK}

        saved = json.loads(store.read_text(encoding="utf-8"))
        assert saved[0]["env"]["GITHUB_TOKEN"] == "ghp_secreto123"
        assert saved[0]["enabled"] is True
        assert saved[0]["auto_approve"] is False

        res = client.post(
            "/v1/mcp/servers",
            json={"name": "unity", "url": "http://127.0.0.1:8080/mcp"},
        )
        assert res.status_code == 201
        listed = client.get("/v1/mcp/servers").json()["servers"]
        assert [s["name"] for s in listed] == ["github", "unity"]
        assert listed[0]["type"] == "stdio" and listed[1]["type"] == "http"
        assert all(s["enabled"] for s in listed)

        res = client.put("/v1/mcp/servers/unity", json={"enabled": False})
        assert res.status_code == 200
        assert res.json()["server"]["enabled"] is False
        assert json.loads(store.read_text(encoding="utf-8"))[1]["enabled"] is False

        res = client.delete("/v1/mcp/servers/github")
        assert res.status_code == 200
        names = [s["name"] for s in client.get("/v1/mcp/servers").json()["servers"]]
        assert names == ["unity"]

    def test_duplicate_name(self, client):
        assert client.post("/v1/mcp/servers", json=STDIO).status_code == 201
        assert client.post("/v1/mcp/servers", json=STDIO).status_code == 409

    @pytest.mark.parametrize(
        "body",
        [
            {"name": "sin destino"},
            {"name": "x"},
            {"name": "x", "command": "npx", "url": "http://a"},
            {"name": "x", "url": "ftp://a"},
            {"name": "../evil", "command": "npx"},
            {"name": "x", "command": "npx", "env": {"MAL NOMBRE": "1"}},
        ],
    )
    def test_validation(self, client, body):
        assert client.post("/v1/mcp/servers", json=body).status_code == 400

    def test_missing_server(self, client):
        assert client.put("/v1/mcp/servers/nada", json={}).status_code == 404
        assert client.delete("/v1/mcp/servers/nada").status_code == 404
        assert client.post("/v1/mcp/servers/nada/test").status_code == 404

    def test_remote_requests_rejected(self, app):
        remote = TestClient(app, client=("192.168.1.50", 5000))
        assert remote.get("/v1/mcp/servers").status_code == 403


class TestMasking:
    def test_put_with_mask_keeps_secret(self, client, store):
        client.post("/v1/mcp/servers", json=STDIO)
        res = client.put(
            "/v1/mcp/servers/github",
            json={"env": {"GITHUB_TOKEN": MASK, "LOG": "debug", "NUEVA": MASK}},
        )
        assert res.status_code == 200
        env = json.loads(store.read_text(encoding="utf-8"))[0]["env"]
        assert env == {"GITHUB_TOKEN": "ghp_secreto123", "LOG": "debug"}
        assert "ghp_secreto123" not in res.text

    def test_put_new_value_replaces_and_removed_keys_go(self, client, store):
        client.post("/v1/mcp/servers", json=STDIO)
        client.put("/v1/mcp/servers/github", json={"env": {"GITHUB_TOKEN": "nuevo"}})
        env = json.loads(store.read_text(encoding="utf-8"))[0]["env"]
        assert env == {"GITHUB_TOKEN": "nuevo"}

    def test_token_masked(self, client, store):
        client.post(
            "/v1/mcp/servers",
            json={"name": "ha", "url": "https://ha.local/mcp", "token": "tok_123"},
        )
        listed = client.get("/v1/mcp/servers")
        assert listed.json()["servers"][0]["token"] == MASK
        assert "tok_123" not in listed.text
        client.put("/v1/mcp/servers/ha", json={"token": MASK, "enabled": False})
        assert json.loads(store.read_text(encoding="utf-8"))[0]["token"] == "tok_123"

    def test_switch_type_drops_old_fields(self, client, store):
        client.post("/v1/mcp/servers", json=STDIO)
        client.put("/v1/mcp/servers/github", json={"url": "http://127.0.0.1:9/mcp"})
        saved = json.loads(store.read_text(encoding="utf-8"))[0]
        assert "command" not in saved and "env" not in saved
        assert saved["url"] == "http://127.0.0.1:9/mcp"

    def test_secret_not_logged(self, client, caplog):
        caplog.set_level("DEBUG")
        client.post("/v1/mcp/servers", json=STDIO)
        client.get("/v1/mcp/servers")
        assert "ghp_secreto123" not in caplog.text


class TestReload:
    def test_hot_reload_swaps_agent_tools(self, app, client, loaded, monkeypatch):
        from openjarvis.mcp import app_store

        monkeypatch.setattr(app_store, "CLOSE_DELAY", 0)
        agent = app.state.agent
        res = client.post("/v1/mcp/servers", json=STDIO)
        reload = res.json()["reload"]
        assert reload["reloaded"] is True and reload["restart_required"] is False
        assert reload["tools"] == 1
        names = [t.spec.name for t in agent._tools]
        assert names == ["calculator", "github_tool"]
        assert "github_tool" in agent._executor._tools
        assert app.state.mcp_tools[0].spec.name == "github_tool"
        assert agent._executor._tools["github_tool"].spec.requires_confirmation

        first_clients = list(loaded["clients"])
        client.put("/v1/mcp/servers/github", json={"enabled": False})
        assert [t.spec.name for t in agent._tools] == ["calculator"]
        assert "github_tool" not in agent._executor._tools
        assert all(c.closed for c in first_clients)
        assert app.state.mcp_tools == []

    def test_auto_approve_skips_confirmation(self, app, client):
        client.post("/v1/mcp/servers", json={**STDIO, "auto_approve": True})
        tool = app.state.agent._executor._tools["github_tool"]
        assert tool.spec.requires_confirmation is False

    def test_config_toml_has_priority(self, app, client):
        app.state.config = _config(servers='[{"name":"a","url":"http://x"}]')
        res = client.post("/v1/mcp/servers", json=STDIO)
        assert res.json()["reload"]["reloaded"] is False
        assert client.get("/v1/mcp/servers").json()["config_override"] is True
        assert [t.spec.name for t in app.state.agent._tools] == ["calculator"]


class TestProbe:
    def test_lists_tools(self, client, monkeypatch):
        fake = _FakeClient(["leer", "escribir"])
        monkeypatch.setattr(mcp_routes, "_make_client", lambda s, t: fake)
        client.post("/v1/mcp/servers", json=STDIO)
        res = client.post("/v1/mcp/servers/github/test")
        body = res.json()
        assert body["ok"] is True
        assert [t["name"] for t in body["tools"]] == ["leer", "escribir"]
        assert body["tools"][0]["description"] == "Herramienta leer"
        assert fake.closed

    def test_readable_error(self, client, monkeypatch):
        monkeypatch.setattr(
            mcp_routes,
            "_make_client",
            lambda s, t: _FakeClient(fail=FileNotFoundError("npx")),
        )
        client.post("/v1/mcp/servers", json=STDIO)
        body = client.post("/v1/mcp/servers/github/test").json()
        assert body["ok"] is False
        assert "No se encuentra el comando «npx»" in body["error"]

    def test_error_hides_secrets(self, client, monkeypatch):
        monkeypatch.setattr(
            mcp_routes,
            "_make_client",
            lambda s, t: _FakeClient(fail=RuntimeError("bad token ghp_secreto123")),
        )
        client.post("/v1/mcp/servers", json=STDIO)
        body = client.post("/v1/mcp/servers/github/test").json()
        assert "ghp_secreto123" not in body["error"]


OPENCODE = {
    "$schema": "https://opencode.ai/config.json",
    "mcp": {
        "unityMCP": {
            "type": "remote",
            "url": "http://127.0.0.1:8080/mcp",
            "enabled": True,
        },
        "everything": {
            "type": "local",
            "command": ["npx", "-y", "@modelcontextprotocol/server-everything"],
            "environment": {"API_KEY": "sk-oc-1"},
            "enabled": False,
        },
        "roto": {"type": "local", "command": []},
    },
}


class TestOpenCodeImport:
    def test_missing_file(self, client):
        body = client.get("/v1/mcp/import/opencode").json()
        assert body["found"] is False and body["servers"] == []

    def test_converts_without_saving(self, client, tmp_path, store):
        (tmp_path / "oc.json").write_text(json.dumps(OPENCODE), encoding="utf-8")
        res = client.get("/v1/mcp/import/opencode")
        body = res.json()
        assert body["found"] is True
        by_name = {s["name"]: s for s in body["servers"]}
        assert set(by_name) == {"unityMCP", "everything"}
        assert by_name["unityMCP"]["url"] == "http://127.0.0.1:8080/mcp"
        assert by_name["unityMCP"]["type"] == "http"
        assert by_name["everything"]["command"] == "npx"
        assert by_name["everything"]["args"] == [
            "-y",
            "@modelcontextprotocol/server-everything",
        ]
        assert by_name["everything"]["env"] == {"API_KEY": MASK}
        assert by_name["everything"]["enabled"] is False
        assert "sk-oc-1" not in res.text
        assert not store.exists()

    def test_jsonc_comments(self, client, tmp_path):
        text = (
            '{\n  // comentario\n  "mcp": {\n'
            '    "u": {"type": "remote", "url": "http://a//b", },\n  },\n}\n'
        )
        (tmp_path / "oc.json").write_text(text, encoding="utf-8")
        body = client.get("/v1/mcp/import/opencode").json()
        assert body["servers"][0]["url"] == "http://a//b"

    def test_add_selected_keeps_real_env(self, client, tmp_path, store):
        (tmp_path / "oc.json").write_text(json.dumps(OPENCODE), encoding="utf-8")
        res = client.post("/v1/mcp/import/opencode", json={"names": ["everything"]})
        assert res.json()["added"] == ["everything"]
        saved = json.loads(store.read_text(encoding="utf-8"))
        assert saved[0]["env"] == {"API_KEY": "sk-oc-1"}
        listed = client.get("/v1/mcp/import/opencode").json()["servers"]
        flags = {s["name"]: s["already_added"] for s in listed}
        assert flags == {"unityMCP": False, "everything": True}
        again = client.post("/v1/mcp/import/opencode", json={"names": ["everything"]})
        assert again.json()["added"] == []


class TestLoaderAndTransport:
    def test_loader_confirmation_env_and_disabled(self, monkeypatch):
        from openjarvis.mcp import client as client_mod
        from openjarvis.mcp import transport as transport_mod
        from openjarvis.mcp.loader import load_mcp_tools_from_config

        created = []

        class _Transport:
            def __init__(self, command, env=None, **kwargs):
                created.append({"command": command, "env": env})

        monkeypatch.setattr(transport_mod, "StdioTransport", _Transport)
        monkeypatch.setattr(
            client_mod, "MCPClient", lambda transport: _FakeClient(["t1"])
        )
        servers = [
            {"name": "a", "command": "cmd", "args": ["x"], "env": {"K": "v"}},
            {"name": "b", "command": "cmd2", "enabled": False},
        ]
        tools, clients = load_mcp_tools_from_config(
            SimpleNamespace(enabled=True, servers=servers), confirm_by_default=True
        )
        assert created == [{"command": ["cmd", "x"], "env": {"K": "v"}}]
        assert [t.spec.name for t in tools] == ["t1"]
        assert tools[0].spec.requires_confirmation is True
        assert len(clients) == 1

        tools, _ = load_mcp_tools_from_config(
            SimpleNamespace(enabled=True, servers=servers[:1])
        )
        assert tools[0].spec.requires_confirmation is False

    def test_stdio_env_reaches_process(self, monkeypatch):
        from openjarvis.mcp import transport as transport_mod

        seen = {}

        def _popen(command, **kwargs):
            seen["command"] = command
            seen["env"] = kwargs.get("env")
            raise FileNotFoundError(command[0])

        monkeypatch.setattr(transport_mod.subprocess, "Popen", _popen)
        with pytest.raises(FileNotFoundError):
            transport_mod.StdioTransport(["no-existe-xyz"], env={"SECRETO": "1"})
        assert seen["env"]["SECRETO"] == "1"
        assert "PATH" in seen["env"] or "Path" in seen["env"]

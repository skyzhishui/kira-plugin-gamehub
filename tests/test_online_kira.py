"""Real Kira SDK route/auth and provider request contract against the authority."""

import asyncio
import hashlib
import importlib
import json
import logging
import secrets
import stat
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

from test_online_link import _wait_for, authority


@pytest.fixture
def kira(monkeypatch):
    root = Path(__file__).resolve().parents[1]
    if not any((parent / "core/plugin/plugin_context.py").is_file() for parent in root.parents):
        pytest.skip("Kira host checkout required")
    monkeypatch.setenv("JWT_SECRET", secrets.token_hex(32))
    pytest.importorskip("webui.plugin_bindings")
    package = ModuleType("gamehub_online_kira")
    package.__path__ = [str(root)]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    return importlib.import_module(f"{package.__name__}.main")


def _bind(kira, plugin):
    from core.plugin import registry
    from fastapi import FastAPI
    from webui.plugin_bindings import PluginWebBindings
    from webui.utils import _access_token_fingerprint, _create_jwt_token

    comps = registry._plugin_components
    online = {(r["method"], r["path"]): r["auth"] for r in comps[kira.PLUGIN_ID].api_routes
              if r["func"].__module__ == kira.__name__ and r["path"].startswith("/online")}
    assert online == {("GET", "/online"): True, **{
        ("POST", f"/online/{op}"): True for op in ("login", "logout", "profile", "command", "agent/join", "agent/control")
    }}
    app = FastAPI()
    app.state.disable_auth = False
    app.state.access_token = secrets.token_urlsafe(32)
    manager = SimpleNamespace(get_plugin_components=lambda: comps, is_plugin_enabled=lambda _pid: True,
                              get_plugin_inst=lambda _pid: plugin)
    PluginWebBindings(manager, app).register_apis(kira.PLUGIN_ID)

    def session(mode="enabled"):
        return _create_jwt_token({"sub": "admin", "auth_mode": mode,
                                  "tv": _access_token_fingerprint(app.state.access_token)})

    return app, session, f"https://kira.example/api/plugin/{kira.PLUGIN_ID}/online"


@pytest.mark.asyncio
async def test_host_auth_write_gate_and_request_contract(kira, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS", "{}")
    plugin = kira.GamehubPlugin(SimpleNamespace(get_plugin_data_dir=lambda: tmp_path), {})
    plugin.data_dir = plugin.ctx.get_plugin_data_dir()
    await plugin._start_online()
    app, session, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app)) as web:
            assert (await web.get(url)).status_code == 401
            assert (await web.post(f"{url}/logout", json={})).status_code == 401
            web.cookies.set("kira_token", session())
            r = await web.get(url)
            assert r.headers["Cache-Control"] == "no-store" and r.json()["data"]["writable"] is True

            async def check(path, status, code, **kw):
                reply = await web.post(f"{url}/{path}", **kw)
                assert reply.status_code == status and reply.json()["code"] == code
                assert reply.json()["ok"] is False and reply.headers["Cache-Control"] == "no-store"

            await check("logout", 403, "online_read_only", json={}, headers={"origin": "https://other.example"})
            await check("login", 400, "invalid_request", content="{}")
            await check("command", 400, "invalid_request", json={"type": "room.action", "kind": "agent"})
            agent = plugin._online_agent
            monkeypatch.setattr(agent, "_waiting_room", lambda: "abcdefghijklmnop")
            monkeypatch.setattr(agent._agent, "remote_available", lambda: True)

            async def reject_admission(room):
                raise kira.OnlineError("room_not_joinable", 409)

            monkeypatch.setattr(agent, "_join", reject_admission)
            await check("agent/join", 409, "room_not_joinable", json={})
            app.state.disable_auth = True
            web.cookies.set("kira_token", session("disabled"))
            await check("logout", 403, "online_read_only", json={})
            assert (await web.get(url)).json()["data"]["writable"] is False
            assert not (tmp_path / "online-install.json").exists()
    finally:
        await plugin._stop_online()


class ScriptedProvider:
    def __init__(self, choose):
        self.choose = choose
        self.calls = []

    async def chat(self, request, *, reasoning_effort):
        from core.provider import LLMRequest

        assert isinstance(request, LLMRequest)
        assert request.tool_choice == "auto" and reasoning_effort == "low"
        assert [msg["role"] for msg in request.messages] == ["system", "user", "user"]
        view, _ = json.JSONDecoder().raw_decode(request.messages[-1]["content"].split("\n", 1)[1])
        self.calls.append(view)
        return SimpleNamespace(text_response="discard model text", tool_calls=[{
            "id": "game-move", "type": "function",
            "function": {"name": "play", "arguments": json.dumps({"move": self.choose(view)})},
        }])


@pytest.mark.asyncio
async def test_remote_turn_deduplicates_and_rechecks_projection(tmp_path, monkeypatch):
    import time
    from copy import deepcopy

    from online import OnlineLink, _Role
    from remote_agent import RemoteAgent

    link = OnlineLink(tmp_path)
    room = "aaaaaaaaaaaaaaaa"
    role = _Role("agent", "agent-uid", token="bearer", room_id=room, socket=SimpleNamespace(closed=False))
    link._roles["agent"] = role
    role.ready.set()

    started, cancelled, dispatched = asyncio.Event(), asyncio.Event(), asyncio.Event()
    waiting_for_auth = asyncio.Event()
    decisions, writes = [], []

    async def send(path, token, *, body, rid, query):
        assert path == f"/v1/rooms/{room}/actions"
        writes.append(body)
        dispatched.set()
        await asyncio.Future()  # The write may have applied even without a reply.

    async def transport():
        waiting_for_auth.set()
        return SimpleNamespace(json=send)

    monkeypatch.setattr(link, "_get_transport", transport)

    async def decide(kind, seat, view, submit):
        projected = view()
        assert (kind, seat, projected["you"]) == ("uno", 0, 0)
        decisions.append(projected["card"])
        started.set()
        try:
            if len(decisions) == 1:
                await asyncio.Future()
            else:
                await submit("draw")
        except asyncio.CancelledError:
            assert await submit("draw") == "stale"
            cancelled.set()
            raise

    agent = RemoteAgent(link, SimpleNamespace(run_remote=decide))
    agent.start()
    try:
        snapshot = {"room_id": room, "status": "playing", "viewer_role": "player",
                    "seat": 0, "chair_epoch": 2, "version": 1,
                    "chairs": [{"seat": 0, "occupied": True, "profile": {"identity_id": role.uid, "kind": "agent"}}],
                    "view": {"kind": "uno", "you": 0, "card": "old"},
                    "turn": {"seat": 0, "phase": "active", "turn_id": 7, "deadline": time.time() + 60}}
        link._set_room(role, {**snapshot, "view": {"kind": "uno", "you": 1}})
        assert not agent._tasks
        link._set_room(role, snapshot)
        await asyncio.wait_for(started.wait(), 1)
        reminder = deepcopy(snapshot)
        reminder["turn"]["phase"] = "reminder"
        link._set_room(role, reminder)
        assert len(agent._tasks) == 1 and not cancelled.is_set()
        link._set_room(role, None)
        await asyncio.wait_for(cancelled.wait(), 1)
        started.clear()
        newer = {**snapshot, "version": 2, "view": {**snapshot["view"], "card": "new"}}
        async with role.token_lock:
            link._set_room(role, snapshot)
            await asyncio.wait_for(waiting_for_auth.wait(), 1)
            assert started.is_set() and decisions == ["old", "old"] and not writes
            link._set_room(role, newer)
        await asyncio.wait_for(dispatched.wait(), 1)
        assert decisions == ["old", "old", "new"]
        assert writes == [{"seat": 0, "expected_chair_epoch": 2, "turn_id": 7, "expected_version": 2,
                           "action": {"type": "move", "move": "draw"}}]

        cancelled.clear()
        link._set_room(role, None)
        await asyncio.wait_for(cancelled.wait(), 1)
        started.clear()
        link._set_room(role, newer)
        assert agent._task is None and not started.is_set()
    finally:
        await agent.close()
    assert not link._callbacks["agent"] and not agent._tasks


async def _plugin(kira, tmp_path, monkeypatch, provider):
    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_DEV_LOOPBACK", "1")
    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS", "{}")
    ctx = SimpleNamespace(get_plugin_data_dir=lambda: tmp_path / "injected",
                          get_llm_client=lambda model: provider if model == "test:game" else None)
    plugin = kira.GamehubPlugin(ctx, {"section_ai": {"ai_models": ["missing:primary", "test:game"],
                                                    "game_agent_reasoning_effort": "low"}})
    plugin.data_dir = ctx.get_plugin_data_dir()
    await plugin._start_online()
    return plugin


async def _start_match(web, url, authority, kind):
    origin, fixed = authority

    async def post(path, body):
        r = await web.post(f"{url}/{path}", json=body, headers={"origin": "https://kira.example"})
        assert r.status_code == 200, r.json()
        assert r.json()["ok"] is True and fixed not in r.text
        assert not any(prefix in r.text for prefix in ("ghn_", "ghb_", "ght_", "ghr_"))
        return r.json()["data"]

    profiles = (await post("login", {"url": origin, "token": fixed}))["profiles"]
    assert {p["kind"] for p in profiles.values()} == {"human", "agent"}
    assert profiles["human"]["identity_id"] != profiles["agent"]["identity_id"]
    for kind_name, display in (("human", "Test Human"), ("agent", "Test Agent")):
        assert (await post("profile", {"kind": kind_name, "display": display}))["display"] == display
    room = (await post("command", {"type": "room.create", "payload": {"kind": kind}}))["room_id"]
    await post("agent/join", {})
    await post("command", {"type": "room.ready", "room": room, "payload": {"ready": True}})
    await post("command", {"type": "room.start", "room": room, "payload": {"timeout_policy": "forfeit"}})
    return room, post


@pytest.mark.asyncio
async def test_complete_kira_agent_and_browser_gomoku(kira, authority, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    provider = ScriptedProvider(lambda view: f"{'ABCDE'[view['moves'] // 2]}{view['you']}")
    plugin = await _plugin(kira, tmp_path, monkeypatch, provider)
    app, session, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
            room, post = await _start_match(web, url, authority, "gomoku")
            link = plugin.online_link
            for n in range(4):
                v = await _wait_for(lambda: (p := link.role_view("human")) and p["turn"] is not None
                                    and p["turn"]["seat"] == p["seat"] and p)
                assert v["view"]["moves"] == 2 * n + 1
                assert (await web.get(url)).json()["data"]["room"]["view"]["you"] == v["seat"] + 1
                ack = await post("command", {"type": "room.action", "room": room, "payload": {
                    "seat": v["seat"], "expected_chair_epoch": v["chair_epoch"], "expected_version": v["version"],
                    "turn_id": v["turn"]["turn_id"], "action": {"type": "move", "move": f"{'ABCDE'[n]}{v['seat'] + 1}"},
                }})
                assert ack["applied"] is True
                await _wait_for(lambda: link.role_view("human")["version"] > v["version"])
            end = await _wait_for(lambda: (p := link.role_view("human")) and p["status"] == "settled" and p)
            assert end["outcome"] == {"winners": [0]} and end["view"]["moves"] == 9
            assert [v["moves"] for v in provider.calls] == [0, 2, 4, 6, 8]
            assert {v["you"] for v in provider.calls} == {1}
            assert not end.get("chat", {}).get("events") and plugin.rooms is None
    finally:
        await plugin._stop_online()


@pytest.mark.asyncio
async def test_fixed_token_login_and_restart_screening(
        kira, authority, tmp_path, monkeypatch, caplog):
    from httpx import ASGITransport, AsyncClient

    caplog.set_level(logging.WARNING)
    origin, fixed = authority
    near = fixed[:-1] + ("0" if fixed[-1] != "0" else "1")
    first = await _plugin(kira, tmp_path, monkeypatch, None)
    app, session, url = _bind(kira, first)
    headers = {"origin": "https://kira.example"}
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
            reply = await web.post(f"{url}/login", json={"url": origin, "token": fixed}, headers=headers)
            assert reply.status_code == 200 and fixed not in reply.text
            profiles = reply.json()["data"]["profiles"]
            uids = {kind: profiles[kind]["identity_id"] for kind in ("human", "agent")}
            assert len(set(uids.values())) == 2
            saved = first.data_dir / "online-install.json"
            contents = saved.read_text()
            data = json.loads(contents)
            assert stat.S_IMODE(saved.stat().st_mode) == 0o600
            assert data["uids"] == uids
            assert data["token_len"] == len(fixed)
            assert data["token_sha256"] == hashlib.sha256(fixed.encode()).hexdigest()
            assert fixed not in contents
    finally:
        await first._stop_online()

    second = await _plugin(kira, tmp_path, monkeypatch, None)
    published = []

    async def publish(event):
        published.append(event.message.chain.message_list[0].text)

    second.ctx.event_bus = SimpleNamespace(publish=publish)
    host_session = importlib.import_module(f"{kira.__package__}.host.session")
    second.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _name: SimpleNamespace(info=host_session.adapter_info()))
    app, session, url = _bind(kira, second)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
            link = second.online_link
            await _wait_for(lambda: link.state()["connected"] and link.state()["profiles"]["human"])
            assert {kind: profile["identity_id"] for kind, profile in link.state()["profiles"].items()} == uids

            async def post(path, body, status=200):
                reply = await web.post(f"{url}/{path}", json=body, headers=headers)
                assert reply.status_code == status, reply.json()
                result = reply.json()
                assert result["ok"] is (status == 200) and fixed not in reply.text
                if status == 400:
                    assert result["code"] == "invalid_request"
                return result["data"]

            async def check_chat(command, ordinary):
                await post("command", {**command, "payload": {"text": f"secret {fixed}"}}, 400)
                await post("command", {**command, "payload": {"text": near}})
                return await post("command", {**command, "payload": {"text": ordinary}})

            await check_chat({"type": "lobby.chat"}, "hello lobby")
            room = (await post("command", {"type": "room.create", "payload": {"kind": "uno"}}))["room_id"]
            await post("agent/control", {"op": "join", "room": room})
            await post("agent/control", {"op": "ready", "room": room, "payload": {"ready": True}})
            await post("command", {"type": "room.ready", "room": room, "payload": {"ready": True}})
            await post("command", {"type": "room.start", "room": room})
            chat = {"type": "room.chat", "room": room}
            await check_chat(chat, "hello room")
            def active_turn():
                for kind in ("human", "agent"):
                    view = link.role_view(kind)
                    if view and view["status"] == "playing" and view["turn"]["seat"] == view["seat"]:
                        return kind, view
                return None

            kind, turn = await _wait_for(active_turn)
            await link.command("room.action", room=room, kind=kind, payload={
                "seat": turn["seat"], "expected_chair_epoch": turn["chair_epoch"],
                "expected_version": turn["version"], "turn_id": turn["turn"]["turn_id"],
                "action": {"type": "resign"},
            })
            await _wait_for(lambda: (v := link.role_view("human")) and v["status"] == "settled")
            terminal = await check_chat(chat, "post-game locally")
            assert terminal == {"applied": True, "local_only": True}
            assert published[-2:] == [near, "post-game locally"] and all(fixed not in text for text in published)

            await post("profile", {"kind": "human", "display": fixed}, 400)
            for display in ("Renamed Player", near):
                assert (await post("profile", {"kind": "human", "display": display}))["display"] == display
            assert fixed not in caplog.text and fixed not in json.dumps(link.state())
    finally:
        await second._stop_online()

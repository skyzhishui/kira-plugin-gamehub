"""Real Kira SDK route/auth and provider request contract against the authority."""

import asyncio
import hashlib
import importlib
import json
import logging
import os
import re
import secrets
import stat
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_online_link import _wait_for, authority


@pytest.fixture
def kira(monkeypatch):
    root = Path(__file__).resolve().parents[1]
    try:
        found = importlib.util.find_spec("core.plugin.plugin_context") is not None
    except ModuleNotFoundError:
        # find_spec imports the parent package first; when the Kira checkout is
        # absent `core` is unimportable and it raises instead of returning None.
        found = False
    if not found:
        pytest.skip("Kira host checkout required")
    monkeypatch.setenv("JWT_SECRET", secrets.token_hex(32))
    pytest.importorskip("webui.plugin_bindings")
    package = ModuleType("gamehub_online_kira")
    package.__path__ = [str(root)]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    return importlib.import_module(f"{package.__name__}.main")


def _bind(kira, plugin):
    from fastapi import FastAPI

    from core.plugin import registry
    from webui.plugin_bindings import PluginWebBindings
    from webui.utils import _access_token_fingerprint, _create_jwt_token

    comps = registry._plugin_components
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
async def test_browser_resign_payload_and_installation_error(kira, tmp_path):
    from httpx import ASGITransport, AsyncClient

    link = SimpleNamespace(command=AsyncMock(return_value={"applied": True}))
    plugin = kira.GamehubPlugin(SimpleNamespace(get_plugin_data_dir=lambda: tmp_path), {})
    plugin.online_link = link
    app, session, url = _bind(kira, plugin)
    room, rid = "abcdefghijklmnop", "explicit-resign-rid"
    payload = {"seat": 1, "expected_chair_epoch": 7}
    body = {"type": "room.resign", "room": room, "payload": payload, "rid": rid}
    async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
        for invalid in ({**payload, "uid": "impersonated"}, {**payload, "seat": True}, {"seat": 1},
                        {**payload, "delegate": True}, {**payload, "turn_id": 3}):
            assert (await web.post(f"{url}/command", json={**body, "payload": invalid})).status_code == 400
        assert (await web.post(f"{url}/command", json={**body, "kind": "agent"})).status_code == 400
        assert (await web.post(f"{url}/command", json=body, headers={"Origin": "https://other.example"})).status_code == 403
        link.command.assert_not_awaited()
        assert (await web.post(f"{url}/command", json=body)).is_success
        link.command.assert_awaited_once_with("room.resign", room=room, payload=payload, rid=rid)
        link.command.side_effect = kira.OnlineError("installation_seated", 409)
        denied = await web.post(f"{url}/command", json={"type": "room.join", "room": room})
        assert denied.status_code == 409 and denied.json()["code"] == "installation_seated"
        assert all(word in denied.json()["error"] for word in ("加入同一席", "接管", "执子"))
        link.command.side_effect = kira.OnlineError("not_playing", 409)
        rejected = await web.post(f"{url}/command", json=body)
        assert (rejected.status_code, rejected.json()["code"]) == (409, "not_playing")
        assert "进行中" in rejected.json()["error"]


@pytest.mark.asyncio
async def test_browser_agent_control_ack_includes_only_room_id_and_advisory_seats(kira, tmp_path):
    from httpx import ASGITransport, AsyncClient

    room = "abcdefghijklmnop"
    rooms = set()

    async def control_agent(body):
        if body["op"] == "join":
            rooms.add(room)
        else:
            rooms.remove(room)
        return {"room_id": room, "private_view": "not for the browser"}

    plugin = kira.GamehubPlugin(SimpleNamespace(get_plugin_data_dir=lambda: tmp_path), {})
    plugin.online_link = SimpleNamespace(control_agent=control_agent, installation_seated_rooms=lambda: sorted(rooms))
    app, session, url = _bind(kira, plugin)
    async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
        for op, expected in [("join", [room]), ("leave", [])]:
            response = await web.post(f"{url}/agent/control", json={"op": op, "room": room})
            assert response.is_success
            assert response.json()["data"] == {"room_id": room, "installation_seated_rooms": expected}


@pytest.mark.live
@pytest.mark.asyncio
async def test_live_single_installation_seat_and_out_of_turn_resign(kira, authority, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    opponent = await _plugin(kira, tmp_path / "opponent", monkeypatch, None)
    app, session, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
            login = await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})
            assert login.is_success
            link, other = plugin.online_link, opponent.online_link
            await link.wait_connected(kind="agent")
            await other.login(*authority)
            await other.wait_connected()
            room = (await other.command("room.create", payload={"kind": "gomoku"}))["room_id"]
            await link.command("room.join", room=room)
            assert (await web.get(url)).json()["data"]["installation_seated_rooms"] == [room]
            denied = await web.post(f"{url}/agent/control", json={"op": "join", "room": room})
            assert denied.status_code == 409 and denied.json()["code"] == "installation_seated"
            await other.command("room.ready", room=room, payload={"ready": True})
            await link.command("room.ready", room=room, payload={"ready": True})
            await other.command("room.start", room=room)
            view = await _wait_for(lambda: (v := link.role_view("human")) and v["status"] == "playing" and v)
            assert view["turn"]["seat"] != view["seat"]
            body = {"type": "room.resign", "room": room, "rid": "live-resign-1",
                    "payload": {"seat": view["seat"], "expected_chair_epoch": view["chair_epoch"]}}
            first = await web.post(f"{url}/command", json=body)
            assert first.is_success, first.json().get("code")
            settled = await _wait_for(lambda: (v := link.role_view("human")) and v["status"] == "settled" and v)
            assert settled["outcome"]["reason"] == "resign"
            assert (await web.get(url)).json()["data"]["installation_seated_rooms"] == []
            assert (await web.post(f"{url}/command", json=body)).json() == first.json()
            denied = await web.post(f"{url}/command", json={**body, "rid": "live-resign-after-settlement"})
            assert (denied.status_code, denied.json()["code"]) == (409, "not_playing")
    finally:
        await asyncio.gather(plugin._stop_online(), opponent._stop_online())


@pytest.mark.asyncio
@pytest.mark.parametrize("config_value, allows_http", [(None, False), (True, True), ("true", False)])
async def test_host_auth_write_gate_and_request_contract(kira, tmp_path, monkeypatch, config_value, allows_http):
    from httpx import ASGITransport, AsyncClient

    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS", "{}")
    cfg = {} if config_value is None else {"section_online": {"online_allow_http": config_value}}
    plugin = kira.GamehubPlugin(SimpleNamespace(get_plugin_data_dir=lambda: tmp_path), cfg)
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
            assert r.json()["data"]["configured"] is False and r.json()["data"]["allow_http"] is allows_http
            assert r.json()["data"]["allow_http_locked"] is allows_http

            async def check(path, status, code, **kw):
                reply = await web.post(f"{url}/{path}", **kw)
                assert reply.status_code == status and reply.json()["code"] == code
                assert reply.json()["ok"] is False and reply.headers["Cache-Control"] == "no-store"

            await check("logout", 403, "online_read_only", json={}, headers={"origin": "https://other.example"})
            await check("login", 400, "invalid_request", content="{}")
            await check("login", 400, "invalid_request",
                        json={"url": "http://authority.example", "token": "F" * 43, "allow_http": True})
            await check("command", 400, "invalid_request", json={"type": "room.action", "kind": "agent"})
            await check("preferences", 400, "invalid_request", json={"allow_http": "true"})
            await check("preferences", 400, "invalid_request", json={})
            # The login card may add the runtime opt-in; a host-configured deployment stays on.
            turned = await web.post(f"{url}/preferences", json={"allow_http": True})
            assert turned.status_code == 200 and turned.json()["data"]["allow_http"] is True
            assert turned.json()["data"]["allow_http_locked"] is allows_http
            off = await web.post(f"{url}/preferences", json={"allow_http": False})
            assert off.status_code == 200 and off.json()["data"]["allow_http"] is allows_http
            agent = plugin._online_agent
            async def reject_admission():
                raise kira.OnlineError("room_not_joinable", 409)

            monkeypatch.setattr(agent, "join_current_room", reject_admission)
            await check("agent/join", 409, "room_not_joinable", json={})
            with monkeypatch.context() as patch:
                patch.setattr(plugin._online_web, "write", AsyncMock(side_effect=RuntimeError("private failure")))
                await check("logout", 500, "internal", json={})
            app.state.disable_auth = True
            web.cookies.set("kira_token", session("disabled"))
            await check("logout", 403, "online_read_only", json={})
            hidden = (await web.get(url)).json()["data"]
            assert hidden["writable"] is hidden["allow_http"] is False
            assert not (tmp_path / "online-install.json").exists()
    finally:
        await plugin._stop_online()


async def _plugin(kira, tmp_path, monkeypatch, provider):
    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_DEV_LOOPBACK", "1")
    monkeypatch.setenv("KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS", "{}")
    ctx = SimpleNamespace(get_plugin_data_dir=lambda: tmp_path / "injected",
                          db=SimpleNamespace(save_chat_session=AsyncMock()),
                          get_llm_client=lambda model: provider if model == "test:game" else None)
    plugin = kira.GamehubPlugin(ctx, {"section_ai": {"ai_models": ["missing:primary", "test:game"],
                                                    "game_agent_reasoning_effort": "low"}})
    plugin.data_dir = ctx.get_plugin_data_dir()
    await plugin._start_online()
    return plugin


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["lobby", "room"])
async def test_online_sticker_live_and_history_ids_serve_the_same_bytes(kira, tmp_path, monkeypatch, scope):
    import base64
    import hashlib

    from host.lobby_media import attachment
    from httpx import ASGITransport, AsyncClient
    from online import LobbyMediaWrite
    from test_remote_chat import _animated_image

    from core.chat import message_history as host_history
    from core.chat.message_elements import Sticker

    data, opaque = _animated_image("GIF"), "a" * 64
    digest = hashlib.sha256(data).hexdigest()
    sticker = Sticker(sticker=base64.b64encode(data).decode())
    monkeypatch.setattr(host_history, "get_data_path", lambda: tmp_path)
    restored = host_history._deserialize_message_chain(await host_history.serialize_message_chain([sticker]))
    row = SimpleNamespace(id="sticker", platform_message_id="gh-online-m-1764000000001-00000001-abcd",
                          direction="outgoing", sender_id="", sender_name="AI", timestamp=1764000000,
                          chain=restored)
    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    plugin.ctx.message_history = SimpleNamespace(
        list_messages=AsyncMock(return_value=SimpleNamespace(messages=[row], next_cursor=None)))
    link = plugin.online_link
    link._roles["agent"] = SimpleNamespace()
    stage = AsyncMock(return_value=opaque)
    monkeypatch.setattr(link, "_stage_attachment", stage)
    active = True
    media = attachment([sticker])
    ack = {"applied": True, "msg_id": "m-1764000000001-00000001-abcd", "seq": 1, "chat_seq": 1}
    if scope == "lobby":
        route = ("agent", "generation")
        link.lobby_agent_scope = lambda: route
        link.self_display = lambda _: "Agent"
        link._socket_command = send = AsyncMock(return_value=ack)

        async def post():
            return await link.reply_in_lobby(route, set(), {"text": ""}, media=media,
                                             write=LobbyMediaWrite(), current=lambda: active)
    else:
        room = "a" * 16
        link.room_chat_scope = link.agent_room_chat_scope = lambda _: "generation"
        link._current_room = lambda _: {"room_id": room, "status": "playing"}
        link.agent_move_mode = lambda _: "own"
        link._command_locked = send = AsyncMock(return_value=ack)

        async def post():
            return await link.reply_as_agent(room, "generation", "", media=media,
                                             write=LobbyMediaWrite(), current=lambda: active)

    def retire(*_):
        nonlocal active
        active = False
        return opaque

    try:
        stage.side_effect = retire
        assert await post() == {"applied": False}
        assert plugin.online_media.locate("image", opaque) is None
        assert plugin.online_media.locate("image", digest) is None
        send.assert_not_awaited()

        stage.side_effect = None
        active = True
        assert (await post())["applied"]
        send.assert_awaited_once()
        # The digest cache must be seeded by the send, before history can backfill it.
        assert plugin.online_media.locate("image", digest).read_bytes() == data
        app, token, url = _bind(kira, plugin)
        async with AsyncClient(transport=ASGITransport(app=app), headers={"Authorization": f"Bearer {token()}"}) as client:
            response = await client.get(f"{url}/chat/history", params={"scope": scope})
            assert response.status_code == 200, response.text
            line = response.json()["data"]["lines"][0]
            assert line["text"] == "" and line["media"]["media_id"] == digest
            for path in (f"{url}/chat/media/image/{opaque}", f"https://kira.example{line['media']['url']}"):
                response = await client.get(path)
                assert response.status_code == 200 and response.content == data
                assert response.headers["content-type"] == "image/gif"

            # A legacy archive is not addressable until a scoped history read
            # verifies and copies it into the authenticated online cache.
            plugin.online_media.locate("image", digest).unlink()
            projection = importlib.import_module(f"{kira.__package__}.chat_history")
            monkeypatch.setattr(projection, "host_data_root", lambda: tmp_path)
            legacy_url = f"{url}/chat/media/image/{digest}"
            assert (await client.get(legacy_url)).status_code == 404
            assert (await client.get(f"{url}/chat/history", params={"scope": scope})).status_code == 200
            assert (await client.get(legacy_url)).content == data
    finally:
        link._roles.pop("agent", None)
        await plugin._stop_online()


@pytest.mark.live
@pytest.mark.asyncio
async def test_complete_kira_agent_and_browser_gomoku(kira, authority, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    opponent = await _plugin(kira, tmp_path / "opponent", monkeypatch, None)
    director_module = importlib.import_module(f"{kira.__package__}.director")
    plugin._director = director_module.TurnDirector(plugin)
    calls = []

    async def save_session(*args, **kwargs):
        pass

    plugin.ctx.db = SimpleNamespace(save_chat_session=save_session)

    async def notice(owner, sid, text, *, match_id=""):
        from core.chat.message_elements import Text
        from core.chat.message_utils import MessageChain
        assert sid == kira.ONLINE_ROOM_SID
        grant = owner._director.grant_of(match_id)
        view = owner.online_link.role_view("agent")["view"]
        calls.append(view)
        move = f"{'ABCDE'[view['moves'] // 2]}{view['you']}"
        result = await owner._director.submit_play(match_id, grant.key, move)
        assert result.ok
        bridge = importlib.import_module(f"{kira.__package__}.host.remote_chat")
        scope = owner._online_chat.room_scope(match_id, "agent")
        batch = SimpleNamespace(sid=sid, extra={bridge._SCOPE_KEY: scope})
        await owner._online_chat.delivered(batch, MessageChain([Text("轮到我了")]))
        return True

    monkeypatch.setattr(director_module, "send_notice", notice)
    app, session, url = _bind(kira, plugin)
    other_app, other_session, other_url = _bind(kira, opponent)
    try:
        async with (AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web,
                    AsyncClient(transport=ASGITransport(app=other_app), cookies={"kira_token": other_session()}) as browser):
            link = opponent.online_link
            # The agent must occupy seat 0 for this scripted first-player win.
            login = await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})
            assert login.is_success and authority[1] not in login.text
            await link.login(*authority)
            await link.wait_connected()
            agent = plugin.online_link
            await agent.wait_connected(kind="agent")
            room = (await agent.control_agent({"op": "create", "payload": {"kind": "gomoku"}}))["room_id"]
            await link.command("room.join", room=room)
            await link.command("room.ready", room=room, payload={"ready": True})
            # The owner AI auto-readies on create and auto-starts once both seats are ready.
            await _wait_for(lambda: (agent.role_view("agent") or {}).get("status") == "playing")
            for n in range(4):
                v = await _wait_for(lambda: (p := link.role_view("human")) and p["turn"] is not None
                                    and p["turn"]["seat"] == p["seat"] and p)
                assert v["view"]["moves"] == 2 * n + 1
                assert (await web.get(url)).json()["data"]["installation_seated_rooms"] == [room]
                response = await browser.post(f"{other_url}/command", json={"type": "room.action", "room": room, "payload": {
                    "seat": v["seat"], "expected_chair_epoch": v["chair_epoch"], "expected_version": v["version"],
                    "turn_id": v["turn"]["turn_id"], "action": {"type": "move", "move": f"{'ABCDE'[n]}{v['seat'] + 1}"},
                }})
                assert response.is_success and response.json()["data"]["applied"] is True
                await _wait_for(lambda: link.role_view("human")["version"] > v["version"])
            end = await _wait_for(lambda: (p := link.role_view("human")) and p["status"] == "settled" and p)
            assert end["outcome"] == {"winners": [0]} and end["view"]["moves"] == 9
            assert [v["moves"] for v in calls] == [0, 2, 4, 6, 8]
            assert {v["you"] for v in calls} == {1}
            assert plugin.rooms is None
    finally:
        await asyncio.gather(plugin._stop_online(), opponent._stop_online())
        await plugin._director.stop()


@pytest.mark.live
@pytest.mark.asyncio
async def test_fixed_token_login_and_restart_screening(
        kira, authority, tmp_path, monkeypatch, caplog):
    from httpx import ASGITransport, AsyncClient

    caplog.set_level(logging.WARNING)
    origin, fixed = authority
    near = fixed[:-1] + ("0" if fixed[-1] != "0" else "1")
    first = await _plugin(kira, tmp_path, monkeypatch, None)
    persona = SimpleNamespace(name="汐祈")

    async def active_persona():
        return persona

    first.ctx.persona_mgr = SimpleNamespace(get_active_persona=active_persona)
    runtime = importlib.import_module(f"{kira.__package__}.host.runtime").GamehubRuntime(first)
    first.runtime = runtime
    first.api._write_identity("本机玩家")
    app, session, url = _bind(kira, first)
    headers = {"origin": "https://kira.example"}
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": session()}) as web:
            reply = await web.post(f"{url}/login", json={"url": origin, "token": fixed}, headers=headers)
            assert reply.status_code == 200 and fixed not in reply.text
            profiles = reply.json()["data"]["profiles"]
            assert profiles["human"]["display"] == "本机玩家"
            assert profiles["agent"]["display"] == "汐祈"
            persona.name = "新主 AI"
            current = (await web.get(url)).json()["data"]["profiles"]
            assert current["agent"]["display"] == "汐祈"
            updated = await web.post(f"{url}/profile", json={"kind": "agent", "local": True}, headers=headers)
            assert updated.status_code == 200
            assert updated.json()["data"]["display"] == "新主 AI"
            uids = {kind: profiles[kind]["identity_id"] for kind in ("human", "agent")}
            assert len(set(uids.values())) == 2
            saved = first.data_dir / "online-install.json"
            contents = saved.read_text()
            data = importlib.import_module(f"{kira.__package__}.secure_store").read_secret_json(saved)
            if os.name == "posix":
                assert stat.S_IMODE(saved.stat().st_mode) == 0o600
            assert data["uids"] == uids
            assert data["token_len"] == len(fixed)
            assert data["token_sha256"] == hashlib.sha256(fixed.encode()).hexdigest()
            assert fixed not in contents
    finally:
        await first._stop_online()

    second = await _plugin(kira, tmp_path, monkeypatch, None)
    opponent = await _plugin(kira, tmp_path / "opponent", monkeypatch, None)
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
            assert link.state()["configured"] and not link.state()["active"]
            response = await web.post(f"{url}/connect", json={}, headers=headers)
            assert response.is_success and response.json()["data"]["active"]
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
            other = opponent.online_link
            await other.login(*authority)
            await other.wait_connected()
            await other.command("room.join", room=room)
            await other.command("room.ready", room=room, payload={"ready": True})
            await post("command", {"type": "room.ready", "room": room, "payload": {"ready": True}})
            await post("command", {"type": "room.start", "room": room})
            chat = {"type": "room.chat", "room": room}
            await check_chat(chat, "hello room")
            def active_turn():
                for participant in (link, other):
                    view = participant.role_view("human")
                    if view and view["status"] == "playing" and view["turn"]["seat"] == view["seat"]:
                        return participant, view
                return None

            active, turn = await _wait_for(active_turn)
            await active.command("room.action", room=room, payload={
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
        await asyncio.gather(second._stop_online(), opponent._stop_online())

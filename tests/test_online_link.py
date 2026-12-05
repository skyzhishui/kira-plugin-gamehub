from __future__ import annotations

import asyncio
import os
import secrets
import socket
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from aiohttp import ClientSession, ClientTimeout, web
from aiohttp.test_utils import TestServer

from online import EgressPolicy, OnlineError, OnlineLink, _PinnedResolver, _Role, _Transport, _server_error


@pytest.mark.asyncio
async def test_egress_defaults_fail_closed():
    with pytest.raises(OnlineError, match="origin_blocked"):
        await EgressPolicy().pin("http://8.8.8.8")

    received, forwarded = [], []
    ticket = "ght_" + secrets.token_urlsafe(32)

    async def sink(request):
        forwarded.append(request.query.get("token"))
        return web.Response()

    target = web.Application()
    target.router.add_get("/sink", sink)
    async with TestServer(target, host="127.0.0.1") as other_origin:
        async def redirect(request):
            received.append(request.query.get("token"))
            raise web.HTTPTemporaryRedirect(other_origin.make_url("/sink").with_query(token=ticket))

        app = web.Application()
        app.router.add_get("/v1/ws", redirect)
        async with TestServer(app, host="127.0.0.1") as server:
            origin = str(server.make_url("/").origin())
            transport = _Transport(origin, await EgressPolicy(dev_loopback=True).pin(origin))
            try:
                with pytest.raises(OnlineError, match="remote_redirect"):
                    await transport.socket(ticket)
            finally:
                await transport.close()
    assert received == [ticket] and not forwarded


@pytest.mark.parametrize("host", ["10.0.0.5", "172.16.5.4", "192.168.1.5", "[fd00::1]",
                                  "127.0.0.1", "127.0.0.2", "[::1]"])
async def test_public_http_opt_in_allows_literal_lan_addresses(host):
    assert (await EgressPolicy(allow_http=True).pin(f"http://{host}")).port == 80


@pytest.mark.parametrize("host", ["0.0.0.0", "0.1.2.3", "[::]",
                                  "169.254.169.254", "168.63.129.16", "[fd00:ec2::254]", "[fe80::1]",
                                  "100.64.0.1", "224.0.0.1", "[::ffff:10.0.0.5]",
                                  "198.18.0.0", "198.19.255.255", "192.0.2.1", "198.51.100.1",
                                  "203.0.113.1", "[2001:db8::1]"])
async def test_public_http_opt_in_still_blocks_metadata_and_special_ranges(host):
    with pytest.raises(OnlineError, match="^origin_blocked$"):
        await EgressPolicy(allow_http=True).pin(f"http://{host}")


async def test_lan_http_needs_the_opt_in_and_a_literal_address(monkeypatch):
    with pytest.raises(OnlineError, match="^origin_blocked$"):
        await EgressPolicy().pin("http://172.16.5.4:18080")
    # A hostname that resolves to a private address is a rebinding vector, not a LAN peer.
    resolve = AsyncMock(return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP,
                                       "", ("192.168.1.5", 18080))])
    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    with pytest.raises(OnlineError, match="^origin_blocked$"):
        await EgressPolicy(allow_http=True).pin("http://lobby.lan:18080")
    # The explicit HTTPS private-origin mapping still wins for non-http schemes.
    policy = EgressPolicy(allow_http=True, private_origins={"https://10.0.0.5": "10.0.0.5"})
    assert (await policy.pin("https://10.0.0.5")).answers == ((socket.AF_INET, "10.0.0.5"),)


async def test_public_http_pins_dns_and_rejects_mixed_answers(monkeypatch):
    loop = asyncio.get_running_loop()
    resolve = AsyncMock(return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP,
                                       "", ("8.8.8.8", 80))])
    monkeypatch.setattr(loop, "getaddrinfo", resolve)
    policy = EgressPolicy(allow_http=True)
    origin = "http://authority.example"
    pin = await policy.pin(origin)
    assert (await pin.resolve("authority.example", 80))[0]["host"] == "8.8.8.8"
    resolve.assert_awaited_once_with("authority.example.", 80, family=socket.AF_UNSPEC,
                                     type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    resolve.return_value.append((socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP,
                                 "", ("192.168.1.5", 80)))
    with pytest.raises(OnlineError, match="^origin_blocked$"):
        await policy.pin(origin)


@pytest.mark.asyncio
async def test_paired_private_snapshot_settles_the_follow_without_enabling_ai(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    role = _Role("agent", "agent-id")
    link._roles["agent"] = role
    role.ready.set()
    seen = []
    link.subscribe_room("agent", seen.append)

    class Socket:
        closed = False

        async def send_json(self, frame):
            assert frame["type"] == "room.subscribe"
            await link._on_frame(role, {"type": "room.state", "room": room, "rid": frame["rid"], "seq": 1,
                                        "payload": {"chairs": [], "viewer_role": "player", "status": "playing",
                                                    "seat": 0, "chair_epoch": 7,
                                                    "view": {"kind": "uno", "hand": ["private"]}}})

    role.socket = Socket()
    result = await asyncio.wait_for(link._follow(role, room), 1)
    assert result["view"]["hand"] == ["private"]
    assert result["agent_driving"] is False
    assert role.room_id == room and seen[-1] == result and not role.pending


@pytest.mark.asyncio
async def test_player_joins_ai_seated_room_as_driver_without_changing_the_seat(tmp_path):
    """加入游戏 = 订阅本安装同一席，不是接管：席位/代次/席主都不变。"""
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    human, agent = _Role("human", "id_" + "h" * 22), _Role("agent", "id_" + "a" * 22)
    link._roles.update(human=human, agent=agent)
    human.ready.set()
    sent = []

    class Socket:
        closed = False

        async def send_json(self, frame):
            sent.append(frame)
            assert frame["type"] == "room.subscribe"
            await link._on_frame(human, {"type": "room.state", "room": room, "rid": frame["rid"], "seq": 1,
                                         "payload": {"status": "playing", "viewer_role": "player", "seat": 0,
                                                     "chair_epoch": 7, "version": 3,
                                                     "chairs": [{"seat": 0, "occupied": True, "ready": True,
                                                                 "profile": {"identity_id": agent.uid,
                                                                             "kind": "agent", "display": "AI"}}],
                                                     "turn": {"seat": 0, "turn_id": 3, "phase": "active",
                                                              "deadline": 4102444800},
                                                     "view": {"kind": "uno", "hand": ["private"]}}})

    human.socket = Socket()
    link._request = AsyncMock()
    view = await asyncio.wait_for(link.command("room.subscribe", room=room), 1)

    # The join is a read subscription: no occupancy write, no local takeover
    # fence, and the AI keeps the chair and the driving default.
    assert [frame["type"] for frame in sent] == ["room.subscribe"]
    link._request.assert_not_awaited()
    assert (view["seat"], view["chair_epoch"]) == (0, 7)
    assert view["chairs"][0]["profile"]["identity_id"] == agent.uid
    assert link._control is None and link._takeover_fence is None
    assert link.role_view("human")["agent_driving"] is True
    assert link.agent_move_mode(link.role_view("human")) == "own"

    # The player can still take the seat explicitly; the local control switch
    # is a separate action that never reaches the authority.
    assert (await link.command("room.control", room=room, payload={"agent_driving": False}))["applied"]
    assert link.role_view("human")["agent_driving"] is False
    assert link.role_view("human")["seat"] == 0 and link.role_view("human")["chair_epoch"] == 7
    assert [frame["type"] for frame in sent] == ["room.subscribe"]
    link._request.assert_not_awaited()


@pytest.mark.live
@pytest.mark.asyncio
@pytest.mark.parametrize("visibility", ["public", "unlisted"])
async def test_cold_waiting_member_requires_authorized_resubscribe(tmp_path, authority, visibility):
    host, guest, stranger = [OnlineLink(tmp_path / name, EgressPolicy(dev_loopback=True))
                             for name in ("host", "guest", "stranger")]
    restarted = OnlineLink(tmp_path / "guest", EgressPolicy(dev_loopback=True))
    try:
        for link in (host, guest, stranger):
            await link.login(*authority)
            await link.wait_connected()
        room = (await host.command("room.create", payload={"kind": "gomoku", "visibility": visibility}))["room_id"]
        await guest.command("room.join", room=room)
        assert guest.installation_seated_rooms() == [room]
        enrolled_uid = guest.local_chat_identity()
        await guest.close()
        # Exercise an explicit cold follow, without local subscription intent.
        (tmp_path / "guest" / "online-resume.json").unlink()
        await restarted.start()
        assert restarted.state()["configured"] and not restarted.state()["active"]
        await restarted.connect()
        await restarted.wait_connected()
        # Without the local intent record there is no implicit follow. Public listings
        # contain no member IDs and unlisted rooms are absent altogether.
        assert enrolled_uid is not None and restarted.local_chat_identity() == enrolled_uid
        assert restarted.role_view("human") is None and restarted.installation_seated_rooms() == []
        cards = restarted.state()["lobby"]["rooms"]
        assert any(card["room_id"] == room for card in cards) == (visibility == "public")

        for kind in ("human", "agent"):
            await stranger.wait_connected(kind=kind)
            with pytest.raises(OnlineError, match="^not_in_room$"):
                await stranger.command("room.subscribe", room=room, kind=kind)
        assert stranger.installation_seated_rooms() == []
        # A free paired agent can follow its human's active waiting membership;
        # doing so does not create an agent seat or expose an agent-owned room.
        await restarted.wait_connected(kind="agent")
        paired = await restarted.command("room.subscribe", room=room, kind="agent")
        assert (paired["room_id"], paired["status"], paired["seat"]) == (room, "waiting", None)
        assert restarted.agent_room() is None
        assert restarted.installation_seated_rooms() == []
        if visibility == "public":
            await stranger.command("spectate.subscribe", room=room)
            assert stranger.state()["spectator_room"]["room_id"] == room
            assert stranger.installation_seated_rooms() == []

        waiting = await restarted.command("room.subscribe", room=room)
        assert waiting["status"] == "waiting" and waiting["host_identity"] != restarted.local_chat_identity()
        assert (waiting["viewer_role"], waiting["seat"], waiting["chairs"]) == ("spectator", None, [])
        assert restarted.installation_seated_rooms() == [room]
        await restarted.command("room.leave", room=room)
        assert restarted.installation_seated_rooms() == []
    finally:
        await asyncio.gather(*(link.close() for link in (host, guest, stranger, restarted)))


async def _async(value):
    return value


def _profile(uid, kind, display):
    return {"identity_id": uid, "kind": kind, "display": display, "avatar_url": None, "client_family": None}


@pytest_asyncio.fixture
async def http_authority(monkeypatch):
    host, public_ip = "authority.example", "8.8.8.8"
    fixed, instance, install_id = "F" * 43, "ghn_" + "N" * 43, "install:" + "I" * 22
    roles = ("human", "agent")
    profiles = {kind: _profile("id_" + kind[0] * 22, kind, kind) for kind in roles}
    tokens = {kind: "ghb_" + kind[0] * 43 for kind in roles}
    tickets = {kind: "ght_" + kind[0] * 43 for kind in roles}
    events, peers, connections = [], {}, {}
    app = web.Application()
    routes = web.RouteTableDef()

    @routes.post("/v1/auth/enroll")
    async def enroll(request):
        assert request.headers["Authorization"] == f"Bearer {fixed}" and await request.json() == {}
        events.append("enroll")
        return web.json_response({"installation_id": install_id, "instance_token": instance,
                                  "profiles": profiles, "tokens": tokens})

    @routes.post("/v1/auth/enroll/refresh")
    async def refresh(request):
        assert request.headers["Authorization"] == f"Bearer {instance}"
        kind = (await request.json())["kind"]
        events.append(f"refresh:{kind}")
        return web.json_response({"installation_id": install_id, "profile": profiles[kind], "token": tokens[kind]})

    @routes.post("/v1/auth/ws-ticket")
    async def ticket(request):
        kind = next(kind for kind in roles if request.headers["Authorization"] == f"Bearer {tokens[kind]}")
        events.append(f"ticket:{kind}")
        return web.json_response({"ticket": tickets[kind]})

    @routes.post("/v1/profile")
    async def profile(request):
        assert request.headers["Authorization"] == f"Bearer {tokens['human']}"
        events.append("profile:human")
        return web.json_response({"profile": {**profiles["human"], **(await request.json())}})

    @routes.get("/v1/ws")
    async def websocket(request):
        kind = next(kind for kind in roles if request.query["token"] == tickets[kind])
        events.append(f"ws:{kind}")
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        peers[kind] = ws
        connections[kind] = request.transport
        await ws.send_json({"v": 1, "type": "welcome", "payload": {"identity_id": profiles[kind]["identity_id"]}})
        async for message in ws:
            assert message.json()["type"] == "lobby.subscribe"
            await ws.send_json({"v": 1, "type": "lobby.state", "seq": 0,
                                "payload": {"seq": 0, "roster": [], "rooms": []}})
        return ws

    app.add_routes(routes)
    async with TestServer(app, host="127.0.0.1") as server:
        origin = f"http://{host}:{server.port}"
        dns = AsyncMock(return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP,
                                       "", (public_ip, server.port))])
        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", dns)
        pinned_resolve = _PinnedResolver.resolve

        async def resolve_to_local_fixture(self, address, port, family=socket.AF_UNSPEC):
            answers = await pinned_resolve(self, address, port, family)
            # Check the real policy pin, then route the test transport to the local server.
            assert len(answers) == 1 and answers[0]["host"] == public_ip
            return [{**answers[0], "host": server.host}]

        monkeypatch.setattr(_PinnedResolver, "resolve", resolve_to_local_fixture)

        yield SimpleNamespace(origin=origin, loopback=str(server.make_url("/").origin()), fixed=fixed, roles=roles,
                              events=events, dns=dns, peers=peers, connections=connections)


async def test_public_http_fixed_token_rest_and_websocket_with_restore(tmp_path, http_authority):
    authority = http_authority
    for opt_in, restore in ((True, False), (False, True), (True, True)):
        link = OnlineLink(tmp_path, EgressPolicy(allow_http=opt_in))
        authority.events.clear()
        authority.dns.reset_mock()
        install_file = tmp_path / "online-install.json"
        saved_install = install_file.read_bytes() if restore else b""
        try:
            assert link.state()["allow_http"] is opt_in
            if restore:
                await link.start()
            else:
                await link.login(authority.origin, authority.fixed, auto_login=True)
            if not opt_in:
                assert link.state()["configured"] is True
                with pytest.raises(OnlineError, match="^origin_blocked$"):
                    await link._get_transport()
                assert link.state()["connected"] is False and not authority.events
                authority.dns.assert_not_awaited()
                # Blocked restore must not send or rewrite the saved credentials.
                assert install_file.read_bytes() == saved_install
                continue
            for kind in authority.roles:
                await link.wait_connected(kind=kind)
                assert link._roles[kind].ready.is_set()
            assert link.state()["connected"] is True
            assert sorted(authority.events) == sorted([
                f"{op}:{kind}" for kind in authority.roles for op in ("ticket", "ws")
            ] + ([f"refresh:{kind}" for kind in authority.roles] if restore else ["enroll"]))
        finally:
            await link.close()


@pytest.mark.parametrize("reconnecting", [False, True], ids=["live-rest", "reconnect-backoff"])
async def test_disabling_runtime_http_revokes_cached_transport(tmp_path, http_authority, reconnecting):
    authority = http_authority
    link = OnlineLink(tmp_path, EgressPolicy())
    try:
        await link.set_allow_http(True)
        await link.login(authority.origin, authority.fixed, auto_login=True)
        for kind in authority.roles:
            await link.wait_connected(kind=kind)
            assert link._roles[kind].ready.is_set()
        roles = tuple(link._roles.values())
        transport = await link._get_transport()
        assert (await link.set_profile("human", "Before"))["display"] == "Before"
        if reconnecting:
            await authority.peers["human"].close()
            await _wait_for(lambda: not link.state()["connected"], timeout=2)
        authority.events.clear()
        authority.dns.reset_mock()

        await asyncio.wait_for(link.set_allow_http(False), timeout=4)

        if reconnecting:
            await _wait_for(lambda: all(role.task.done() for role in roles) or authority.events, timeout=3)
            assert not authority.events, "a revoked reader obtained another HTTP ticket or socket"
        else:
            with pytest.raises(OnlineError, match="^not_configured$"):
                await link.set_profile("human", "After")
            assert not authority.events, "REST still reached the authority"
        assert all(role.task.done() and role.socket is None for role in roles)
        assert transport.session.closed
        await _wait_for(lambda: all(conn.is_closing() for conn in authority.connections.values()), timeout=2)
        state = link.state()
        assert state["configured"] and state["auto_login"]
        assert not state["active"] and not state["connected"] and not state["allow_http"]

        await link.connect()
        with pytest.raises(OnlineError, match="^origin_blocked$"):
            await link._get_transport()
        authority.dns.assert_not_awaited()
        assert not authority.events
        await link.set_allow_http(True)
        await link.wait_connected()
        assert link.state()["connected"]
        assert await link._get_transport() is not transport
    finally:
        await link.close()


async def test_disabling_runtime_http_fences_an_in_flight_pin(tmp_path, http_authority, monkeypatch):
    authority = http_authority
    policy = EgressPolicy()
    link = OnlineLink(tmp_path, policy)
    pin_resolved, release_pin = asyncio.Event(), asyncio.Event()
    pending = None
    try:
        await link.set_allow_http(True)
        await link.login(authority.origin, authority.fixed)
        await link.disconnect()
        authority.events.clear()
        pin = policy.pin

        async def delayed_pin(origin):
            resolver = await pin(origin)
            pin_resolved.set()
            await release_pin.wait()
            return resolver

        monkeypatch.setattr(policy, "pin", delayed_pin)
        await link.connect()
        pending = asyncio.create_task(link._get_transport())
        await asyncio.wait_for(pin_resolved.wait(), timeout=2)

        await asyncio.wait_for(link.set_allow_http(False), timeout=4)
        release_pin.set()
        with pytest.raises(OnlineError, match="^not_configured$"):
            await asyncio.wait_for(pending, timeout=2)
        assert link._transport is None and not authority.events
    finally:
        if pending is not None:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
        await link.close()


async def test_failed_http_preference_write_keeps_http_transport(tmp_path, http_authority, monkeypatch):
    authority = http_authority
    link = OnlineLink(tmp_path, EgressPolicy())
    preferences = tmp_path / "online-preferences.json"
    try:
        await link.set_allow_http(True)
        await link.login(authority.origin, authority.fixed)
        await link.wait_connected()
        transport = await link._get_transport()
        saved = preferences.read_bytes()

        def fail_write(*args):
            raise OSError("test write failure")

        monkeypatch.setattr("online._write_local_json", fail_write)
        with pytest.raises(OnlineError, match="^credential_storage$"):
            await link.set_allow_http(False)

        assert link.state()["allow_http"] and link.state()["connected"]
        assert preferences.read_bytes() == saved
        assert await link._get_transport() is transport
        assert (await link.set_profile("human", "Still connected"))["display"] == "Still connected"
    finally:
        await link.close()


@pytest.mark.parametrize("forced", [True, False], ids=["host-policy", "dev-loopback"])
async def test_disabling_runtime_http_preserves_independently_allowed_transport(tmp_path, http_authority, forced):
    authority = http_authority
    link = OnlineLink(tmp_path, EgressPolicy(allow_http=forced, dev_loopback=not forced))
    try:
        await link.set_allow_http(True)
        await link.login(authority.origin if forced else authority.loopback, authority.fixed)
        await link.wait_connected()
        transport = await link._get_transport()
        reader = link._roles["human"].task

        await link.set_allow_http(False)

        assert link.state()["allow_http"] is link.state()["allow_http_locked"] is forced
        assert link.state()["connected"] and link._roles["human"].task is reader
        assert await link._get_transport() is transport
        assert (await link.set_profile("human", "Still connected"))["display"] == "Still connected"
    finally:
        await link.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("stored, expected", [
    ("Player abcdefgh", "本机玩家"),   # 首次登记的种子名：用本机默认名回填
    ("自定义称呼", ""),                # 档案里改过的昵称：不能被登录覆盖
    ("本机玩家", "本机玩家"),           # 仍是本机默认名：登录写入幂等
])
async def test_login_seeds_only_the_authoritys_default_nickname(tmp_path, monkeypatch, stored, expected):
    link = OnlineLink(tmp_path, EgressPolicy(dev_loopback=True))
    profiles = {"human": _profile("id_" + "h" * 22, "human", "Player abcdefgh"),
                "agent": _profile("id_" + "a" * 22, "agent", "Agent abcdefgh")}
    writes = []

    async def json(path, token, *, body=None, **_):
        if path == "/v1/auth/enroll":
            return {"installation_id": "install:" + "I" * 22, "instance_token": "ghn_" + "N" * 43,
                    "profiles": profiles, "tokens": {"human": "ghb_" + "H" * 43, "agent": "ghb_" + "A" * 43}}
        if path == "/v1/profile" and body is None:
            return {"profile": {**profiles["human"], "display": stored}}
        writes.append(body["display"])
        return {"profile": {**profiles["human"], "display": body["display"]}}

    def json_request(_self, path, token, *, body=None, **_):
        return json(path, token, body=body)

    monkeypatch.setattr(_Transport, "json", json_request)
    monkeypatch.setattr(_Transport, "__init__", lambda _self, origin, resolver: None)

    def activate(install, *, transport=None, roles=None):
        link._install, link._transport, link._roles = install, transport, roles

    monkeypatch.setattr(link, "_activate", activate)
    await link.login("http://127.0.0.1:1", "x" * 43, displays={"human": "本机玩家", "agent": ""})
    assert writes == ([expected] if expected else [])


_RESIGN_ROOM = "abcdefghijklmnop"
_RESIGN_PAYLOAD = {"seat": 1, "expected_chair_epoch": 7}


def _resign_link(tmp_path, kind="human"):
    link = OnlineLink(tmp_path, EgressPolicy())
    role = _Role(kind, f"{kind}-id", room_id=_RESIGN_ROOM, socket=SimpleNamespace(closed=False))
    role.ready.set()
    role.room = {"room_id": _RESIGN_ROOM, "viewer_role": "player", "status": "playing", "seat": 1,
                 "chair_epoch": 7, "turn": {"seat": 0, "phase": "expired", "deadline": 0},
                 "chairs": [{"seat": 1, "occupied": True, "ready": True,
                             "profile": {"identity_id": f"{kind}-id", "kind": kind, "display": "I"}}]}
    link._roles[kind] = role
    return link, role


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["human", "agent"])
async def test_resign_forwards_exact_payload_and_replays_receipt(tmp_path, monkeypatch, kind):
    link, role = _resign_link(tmp_path, kind)
    response = {"applied": True, "outcome": {"reason": "resign"}}

    async def send(request_role, path, *, body, rid, before_send):
        before_send()
        assert request_role is role and link._gate.locked()
        assert path == f"/v1/rooms/{_RESIGN_ROOM}/resign" and rid == "same-rid"
        assert body == _RESIGN_PAYLOAD
        role.room["status"] = "settled"
        return response

    request = AsyncMock(side_effect=send)
    monkeypatch.setattr(link, "_request", request)
    assert link.state()["installation_seated_rooms"] == [_RESIGN_ROOM]
    first = await link.command("room.resign", room=_RESIGN_ROOM, kind=kind, payload=_RESIGN_PAYLOAD, rid="same-rid")
    first["outcome"]["reason"] = "client mutation"
    replay = await link.command("room.resign", room=_RESIGN_ROOM, kind=kind, payload=_RESIGN_PAYLOAD, rid="same-rid")
    assert replay["outcome"]["reason"] == "resign"
    assert link.state()["installation_seated_rooms"] == []
    with pytest.raises(OnlineError, match="^rid_conflict$"):
        await link.command("room.resign", room=_RESIGN_ROOM, kind=kind, payload={**_RESIGN_PAYLOAD, "seat": 0}, rid="same-rid")
    request.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("change,code", [({"status": "waiting"}, "not_playing"), ({"status": "settled"}, "not_playing"),
                                        ({"status": "waiting", "viewer_role": "spectator", "seat": None}, "not_in_room"),
                                        ({"viewer_role": "spectator"}, "not_in_room"),
                                        ({"seat": True}, "not_in_room"),
                                        ({"chair_epoch": None}, "not_in_room"), ({"chair_epoch": 8}, "stale_epoch")])
async def test_resign_preflight_rejects_invalid_current_seat(tmp_path, monkeypatch, change, code):
    link, role = _resign_link(tmp_path)
    role.room.update(change)
    request = AsyncMock()
    monkeypatch.setattr(link, "_request", request)
    with pytest.raises(OnlineError, match=f"^{code}$") as denied:
        await link.command("room.resign", room=_RESIGN_ROOM, payload=_RESIGN_PAYLOAD)
    assert denied.value.status == 409
    request.assert_not_awaited()


@pytest.mark.asyncio
async def test_resign_rechecks_after_auth_and_rejects_spectator(tmp_path, monkeypatch):
    link, role = _resign_link(tmp_path)
    role.spectator_id = _RESIGN_ROOM
    request = AsyncMock()
    monkeypatch.setattr(link, "_request", request)
    with pytest.raises(OnlineError, match="^spectator_readonly$"):
        await link.command("room.resign", room=_RESIGN_ROOM, payload=_RESIGN_PAYLOAD)
    request.assert_not_awaited()
    assert link.installation_seated_rooms() == []
    role.spectator_id = None

    for change, code in [({"chair_epoch": 8}, "stale_epoch"), ({"status": "settled"}, "not_playing")]:
        async def after_auth(_, __, *, before_send, **kwargs):
            role.room.update(change)
            before_send()
            pytest.fail("stale resignation reached transport")

        request.side_effect = after_auth
        with pytest.raises(OnlineError, match=f"^{code}$") as denied:
            await link.command("room.resign", room=_RESIGN_ROOM, payload=_RESIGN_PAYLOAD)
        assert denied.value.status == 409
        role.room.update(status="playing", chair_epoch=7)


@pytest.mark.asyncio
async def test_resign_maps_the_authoritys_non_playing_race_without_changing_join_errors(tmp_path, monkeypatch):
    link, _ = _resign_link(tmp_path)
    monkeypatch.setattr(link, "_request", AsyncMock(side_effect=_server_error("room_not_joinable", _RESIGN_ROOM)))
    with pytest.raises(OnlineError, match="^not_playing$") as denied:
        await link.command("room.resign", room=_RESIGN_ROOM, payload=_RESIGN_PAYLOAD)
    assert (denied.value.status, denied.value.room_id) == (409, _RESIGN_ROOM)
    with pytest.raises(OnlineError, match="^room_not_joinable$"):
        await link.command("room.join", room=_RESIGN_ROOM)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["human", "agent"])
@pytest.mark.parametrize("status", ["waiting", "starting", "playing", "settled", "archived", "abandoned"])
@pytest.mark.parametrize("left", [False, True])
async def test_leave_clears_the_cached_room_on_any_successful_ack(tmp_path, monkeypatch, kind, status, left):
    # A successful leave ack means the authority no longer holds this identity
    # in the room. left=false is not limited to terminal rooms: it is also what
    # a stale playing/starting cache gets once the authority already dropped the
    # seat, so every successful ack must clear the cached room (or the page
    # stays stuck, which is the bug this PR fixes).
    link, role = _resign_link(tmp_path, kind)
    role.room["status"] = status
    seen = []
    link.subscribe_room(kind, seen.append)

    async def send(request_role, path, *, body, rid, **kwargs):
        assert request_role is role
        assert path == f"/v1/rooms/{_RESIGN_ROOM}/leave" and body == {}
        return {"room_id": _RESIGN_ROOM, "left": left}

    monkeypatch.setattr(link, "_request", AsyncMock(side_effect=send))
    result = await link.command("room.leave", room=_RESIGN_ROOM, kind=kind)
    assert result == {"room_id": _RESIGN_ROOM, "left": left}
    assert role.room_id is None and role.room is None
    assert link.role_view(kind) is None
    assert link.state()["room"] is None
    assert seen == [None]


@pytest.mark.asyncio
async def test_leave_clears_when_the_ack_omits_the_room_id(tmp_path, monkeypatch):
    link, role = _resign_link(tmp_path)
    role.room["status"] = "settled"
    monkeypatch.setattr(link, "_request", AsyncMock(return_value={"left": False}))
    await link.command("room.leave", room=_RESIGN_ROOM)
    assert role.room_id is None and role.room is None


@pytest.mark.asyncio
@pytest.mark.parametrize("requested, acked", [(_RESIGN_ROOM, "aaaaaaaaaaaaaaaa"),
                                             ("aaaaaaaaaaaaaaaa", _RESIGN_ROOM)])
async def test_leave_keeps_the_cached_room_unless_request_and_ack_name_it(tmp_path, monkeypatch, requested, acked):
    link, role = _resign_link(tmp_path)
    monkeypatch.setattr(link, "_request", AsyncMock(return_value={"room_id": acked, "left": True}))
    await link.command("room.leave", room=requested)
    assert role.room_id == _RESIGN_ROOM
    assert role.room is not None and role.room["room_id"] == _RESIGN_ROOM


def test_installation_seated_error_mapping():
    error = _server_error("installation_seated", _RESIGN_ROOM)
    assert (error.code, error.status) == ("installation_seated", 409)


@pytest.mark.asyncio
async def test_resign_rest_wire_bytes(tmp_path, monkeypatch):
    seen = []

    async def resign(request):
        seen.append((request.method, request.path, request.headers["Idempotency-Key"], await request.read()))
        return web.json_response({"applied": True})

    app = web.Application()
    path = f"/v1/rooms/{_RESIGN_ROOM}/resign"
    app.router.add_post(path, resign)
    async with TestServer(app, host="127.0.0.1") as server:
        origin = str(server.make_url("/").origin())
        transport = _Transport(origin, await EgressPolicy(dev_loopback=True).pin(origin))
        link, role = _resign_link(tmp_path)
        role.token = "test-only"
        monkeypatch.setattr(link, "_get_transport", AsyncMock(return_value=transport))
        try:
            await link.command("room.resign", room=_RESIGN_ROOM, payload={"expected_chair_epoch": 7, "seat": 1}, rid="resign-1")
            await link.command("room.resign", room=_RESIGN_ROOM, payload=_RESIGN_PAYLOAD, rid="resign-1")
        finally:
            await transport.close()
    assert seen == [("POST", path, "resign-1", b'{"seat": 1, "expected_chair_epoch": 7}')]


async def _wait_for(check: Callable, *, timeout: float = 8):
    async def ready():
        while not (value := check()):
            await asyncio.sleep(0.02)
        return value

    return await asyncio.wait_for(ready(), timeout)


@pytest_asyncio.fixture
async def authority(tmp_path):
    checkout = os.environ.get("GAMEHUB_SERVER_CHECKOUT")
    if not checkout:
        pytest.skip("set GAMEHUB_SERVER_CHECKOUT and optionally GAMEHUB_SERVER_PYTHON for standalone server integration")
    server = Path(checkout)
    python = Path(os.environ.get("GAMEHUB_SERVER_PYTHON", str(server / ".venv/bin/python")))
    fixed = secrets.token_urlsafe(32)
    env = {**os.environ, "GAMEHUB_AUTH_MODE": "fixed", "GAMEHUB_AUTH_TOKEN": fixed, "PYTHONDONTWRITEBYTECODE": "1"}
    env.pop("GAMEHUB_AUTH_TOKEN_FILE", None)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(16)
    port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    # Pass an already bound socket so no competing process can take the port.
    try:
        child = await asyncio.create_subprocess_exec(
            str(python), "-c", "import socket, sys; from aiohttp import web; from server.app import create_app; "
            "web.run_app(create_app(db_path=sys.argv[1]), sock=socket.socket(fileno=int(sys.argv[2])), access_log=None)",
            str(tmp_path / "authority.db"), str(listener.fileno()), cwd=server, env=env, pass_fds=(listener.fileno(),),
            stdout=asyncio.subprocess.DEVNULL,
        )
    finally:
        listener.close()
    try:
        async def ready():
            async with ClientSession(timeout=ClientTimeout(total=0.25)) as client:
                while True:
                    assert child.returncode is None
                    try:
                        async with client.get(origin + "/v1/healthz") as reply:
                            assert reply.status == 200
                            return
                    except (OSError, asyncio.TimeoutError):
                        await asyncio.sleep(0.02)

        await asyncio.wait_for(ready(), 5)
        yield origin, fixed
    finally:
        if child.returncode is None:
            child.terminate()
            try:
                await asyncio.wait_for(child.wait(), 6)
            except asyncio.TimeoutError:
                child.kill()
                await child.wait()


def _playing_payload(room, human_uid, *, seq, epoch=4, version=7):
    return {"type": "room.state", "room": room, "seq": seq, "payload": {
        "status": "playing", "viewer_role": "player", "seat": 0, "chair_epoch": epoch,
        "version": version, "chairs": [{"seat": 0, "occupied": True, "ready": True,
                                        "profile": {"identity_id": human_uid, "kind": "human", "display": "Me"}}],
        "view": {"kind": "gomoku", "toPlay": 0, "cells": []},
        "turn": {"seat": 0, "turn_id": epoch, "deadline": 4102444800}}}


@pytest.mark.asyncio
async def test_player_room_auto_subscribes_the_paired_ai_as_teammate(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    human, agent = _Role("human", "id_" + "h" * 22), _Role("agent", "id_" + "a" * 22)
    link._roles.update(human=human, agent=agent)
    for role in (human, agent):
        role.ready.set()
    human.socket = SimpleNamespace(closed=False)
    sent = []

    class AgentSocket:
        closed = False

        async def send_json(self, frame):
            sent.append(frame["type"])
            await link._on_frame(agent, {**_playing_payload(room, human.uid, seq=2), "rid": frame["rid"]})

    agent.socket = AgentSocket()
    link._request = AsyncMock()
    human.room_id = room  # Already followed: this is an ordinary authoritative frame.
    await link._on_frame(human, _playing_payload(room, human.uid, seq=1))
    await _wait_for(lambda: agent.room_id == room and agent.room is not None)
    # The paired AI follows the player's seat as a teammate: read/chat only,
    # no grant and no second seat.
    assert (agent.room["seat"], agent.room["chair_epoch"]) == (0, 4)
    assert link.agent_move_mode(agent.room) is None
    assert link.role_view("agent")["agent_driving"] is False
    assert sent == ["room.subscribe"]
    link._request.assert_not_awaited()

    # Explicit exit is not silently undone by a later authoritative frame.
    link._drop_room(agent)
    agent.excluded_room = room
    await link._on_frame(human, _playing_payload(room, human.uid, seq=3))
    await asyncio.sleep(0.05)
    assert sent == ["room.subscribe"]


@pytest.mark.asyncio
async def test_room_control_error_vocabulary_matches_the_local_contract(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    human = _Role("human", "id_" + "h" * 22)
    link._roles["human"] = human
    human.ready.set()
    human.socket = SimpleNamespace(closed=False)

    with pytest.raises(OnlineError, match="^not_in_room$"):
        await link.command("room.control", room=room, payload={"agent_driving": True})
    with pytest.raises(OnlineError, match="^forbidden$"):
        await link.command("room.control", room=room, payload={"agent_driving": True}, kind="agent")
    for bad in ({"agent_driving": 1}, {"delegate": True}, {}):
        with pytest.raises(OnlineError, match="^invalid_request$"):
            await link.command("room.control", room=room, payload=bad)

    human.spectator_id = room
    human.spectator = {"room_id": room, "status": "playing", "seq": 1}
    with pytest.raises(OnlineError, match="^spectator_readonly$"):
        await link.command("room.control", room=room, payload={"agent_driving": True})

    human.spectator_id = human.spectator = None
    human.room_id = room
    await link._on_frame(human, _playing_payload(room, human.uid, seq=1))
    assert (await link.command("room.control", room=room, payload={"agent_driving": True}))["applied"]

    link._takeover_fence = (room, 0, 4)  # 刚接管的旧代次不沿用
    with pytest.raises(OnlineError, match="^stale_epoch$"):
        await link.command("room.control", room=room, payload={"agent_driving": False})


@pytest.mark.asyncio
async def test_spectator_chat_uses_the_spectate_socket_and_terminal_is_not_in_room(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    human = _Role("human", "id_" + "h" * 22)
    link._roles["human"] = human
    human.ready.set()
    sent = []

    class Socket:
        closed = False

        async def send_json(self, frame):
            sent.append(frame)
            assert frame["type"] == "room.chat" and frame["room"] == room
            assert frame["payload"] == {"text": "观众留言"}
            await link._on_frame(human, {"type": "ack", "room": room, "rid": frame["rid"],
                                         "payload": {"applied": True, "chat_seq": 3, "msg_id": "m-3"}})

    human.socket = Socket()
    human.spectator_id = room
    human.spectator = {"room_id": room, "status": "playing", "seq": 2}
    ack = await link.command("room.chat", room=room, payload={"text": "观众留言"})
    assert ack["chat_seq"] == 3 and [frame["type"] for frame in sent] == ["room.chat"]

    # The authority bans chat after the result; history is still readable.
    human.spectator = {"room_id": room, "status": "settled", "seq": 3}
    with pytest.raises(OnlineError, match="^not_in_room$"):
        await link.command("room.chat", room=room, payload={"text": "太晚了"})
    assert [frame["type"] for frame in sent] == ["room.chat"]


@pytest.mark.asyncio
async def test_ai_leaving_the_room_clears_the_local_control_intent(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    human, agent = _Role("human", "id_" + "h" * 22), _Role("agent", "id_" + "a" * 22)
    link._roles.update(human=human, agent=agent)
    human.ready.set()
    view = {"room_id": room, "status": "playing", "viewer_role": "player", "seat": 0, "chair_epoch": 7,
            "version": 3, "room_id": room,
            "chairs": [{"seat": 0, "occupied": True, "ready": True,
                        "profile": {"identity_id": agent.uid, "kind": "agent", "display": "AI"}}]}
    for role in (human, agent):
        role.socket = SimpleNamespace(closed=False)
        role.room_id, role.room = room, dict(view)
    link._control = {"room_id": room, "seat": 0, "chair_epoch": 7, "agent_driving": True}
    assert link.role_view("human")["agent_driving"] is True
    revision = link.control_revision
    link._drop_room(agent)
    # No stale local intent left behind: the human-only copy no longer claims AI control.
    assert link._control is None and link.control_revision > revision

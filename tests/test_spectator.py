"""Real HTTP/WS boundary tests for the independent spectator application."""

import asyncio
import json
import time
from dataclasses import replace
from types import SimpleNamespace

import pytest
from aiohttp import ClientSession, CookieJar
from aiohttp.test_utils import TestClient, TestServer

from engine.games.uno import uno
from engine.games.uno.cards import DECK as UNO_DECK
from host.settings import Settings
from host.spectator import SpectatorServer, listener_port
from host.web import ApiError, GamehubApi, serve_ws, ws_hub
from test_web_api import FakeWS, make_plugin, wait_for


@pytest.fixture
async def spectator(tmp_path, request, monkeypatch):
    plugin = make_plugin(tmp_path)
    plugin.api = GamehubApi(plugin)
    plugin.host_agent_name = "AI"
    kind = getattr(request, "param", "gomoku")
    options = {"kind": kind}
    if kind == "uno":
        monkeypatch.setattr(uno, "ready", True)
        options["mode_options"] = {"preset": "four"}
    created = (await plugin.api.create_match(options))["data"]
    server = SpectatorServer(plugin)
    match_id = created["match"]["id"]
    token = await server.invitation(match_id)
    client = TestClient(TestServer(server.app()), cookie_jar=CookieJar(unsafe=True))
    await client.start_server()
    try:
        yield plugin, server, client, match_id, token, created["token"]
    finally:
        await client.close()
        if plugin.api._own_store:
            await plugin.api._own_store.close()


async def enter(client, match_id, token, name="观众甲", *, path="/spectator/join"):
    response = await client.post(path, json={"match_id": match_id, "token": token, "name": name})
    assert response.status == 200
    return (await response.json())["data"]


def test_default_port_and_invalid_port():
    assert listener_port(Settings({}), 5267) == 15267
    assert listener_port(Settings({"spectator_port": 16000}), 5267) == 16000
    with pytest.raises(ValueError):
        listener_port(Settings({}), 60000)
    with pytest.raises(ValueError):
        listener_port(Settings({"spectator_port": 5267}), 5267)


async def test_invitation_auth_and_read_only_surface(spectator):
    plugin, server, client, match_id, token, seat = spectator
    base = "/api/plugin/kira-plugin-gamehub"
    assert (await client.get(f"{base}/matches/{match_id}")).status == 403
    assert (await client.post("/spectator/join", json={"match_id": match_id, "token": "wrong", "name": "x"})).status == 403
    identity = await enter(client, match_id, token)
    headers = {"Authorization": "Bearer " + identity["credential"]}
    response = await client.get(f"{base}/matches/{match_id}", headers=headers)
    view = (await response.json())["data"]["match"]
    assert view["me"] is None
    assert seat not in str(view)
    wrong_match = await client.get(f"{base}/matches/another-match", headers=headers)
    assert wrong_match.status == 403
    original_cookie = client.session.cookie_jar.filter_cookies(client.make_url("/"))["gamehub_spectator"].value
    client.session.cookie_jar.clear()
    assert (await client.get(f"{base}/matches/{match_id}", headers=headers)).status == 403
    client.session.cookie_jar.update_cookies({"gamehub_spectator": original_cookie}, response_url=client.make_url("/"))
    for path in [f"/matches/{match_id}/control", "/identity", "/matches"]:
        assert (await client.get(base + path, headers=headers)).status == 404
    assert (await client.post(f"{base}/matches/{match_id}/actions", headers=headers, json={"type": "resign"})).status == 405
    assert (await client.get("/index.html")).status == 404
    page = await client.get("/match.html")
    assert 'data-spectator="true"' in await page.text()
    assert (await client.get("/shared/spectator.js")).status == 200
    assert (await client.post("/spectator/join", headers={"Origin": "https://evil.example"}, json={})).status == 403


async def test_listener_shutdown_closes_websockets(spectator):
    plugin, server, client, match_id, token, seat = spectator
    identity = await enter(client, match_id, token)
    ws = await client.ws_connect(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws?access={identity['credential']}")
    await ws.receive_json()
    assert len(server.sockets) == 1
    await server.shutdown(None)
    for _ in range(4):
        frame = await asyncio.wait_for(ws.receive(), 3)
        if frame.type.name in {"CLOSE", "CLOSED"}:
            break
    assert frame.type.name in {"CLOSE", "CLOSED"}


@pytest.mark.parametrize("spectator", ["aeroplane"], indirect=True)
async def test_aeroplane_spectator_http_and_ws_never_project_rng(spectator):
    plugin, _, client, match_id, invite, seat_token = spectator
    room = await plugin.rooms.get_or_load(match_id)
    identity = await enter(client, match_id, invite)
    credential = identity["credential"]
    path = f"/api/plugin/kira-plugin-gamehub/matches/{match_id}"
    response = await client.get(path, headers={"Authorization": f"Bearer {credential}"})
    assert response.status == 200
    snapshot = (await response.json())["data"]["match"]

    def check_public(match):
        assert match["me"] is match["view"]["you"] is None
        assert match["mode_options"]["preset"] == "four"
        assert len(match["view"]["players"]) == 4
        assert "state" not in match and '"rng"' not in json.dumps(match)
        assert seat_token not in json.dumps(match)

    check_public(snapshot)
    async with client.ws_connect(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws?access={credential}") as ws:
        assert (await ws.receive_json(timeout=2)) == {"type": "match", "match": snapshot}
        await room.apply(0, {"type": "move", "move": "roll"}, client_version=snapshot["version"])
        updated = (await ws.receive_json(timeout=2))["match"]
        assert updated["version"] == snapshot["version"] + 1
        check_public(updated)


@pytest.mark.parametrize("spectator", ["uno"], indirect=True)
async def test_uno_spectator_http_and_ws_keep_same_seat_draw_private(spectator):
    plugin, _, client, match_id, invite, _ = spectator
    room = await plugin.rooms.get_or_load(match_id)
    # Draw the other physical R5: check private fields, not the duplicate ID.
    deck = list(UNO_DECK)
    hands = [["Y1"], ["G2"], ["B3"], ["R4"]]
    top = {"card": "R5", "color": "R"}
    for card in ("Y1", "G2", "B3", "R4", "R5", "R5"):
        deck.remove(card)
    state = {**room.match.state, "hands": hands, "top": top, "discard": [top], "deck": [*deck, "R5"]}
    assert uno.validate_state(state) == ""
    room.match = replace(room.match, state=state)
    identity = await enter(client, match_id, invite)
    credential = identity["credential"]

    def check_public(match, counts):
        view = match["view"]
        assert match["kind"] == "uno" and match["mode_options"]["preset"] == "four"
        assert match["me"] is view["you"] is None
        assert view["players"] == 4 and view["counts"] == counts
        assert view["current"] == 0 and match["status"]["waitingOn"] == [0]
        assert view["top"] == top and view["discardTop"] == [top]
        assert view["hand"] == view["legal"] == []
        assert view["drawn"] is None and view["myTurn"] is False
        assert "state" not in match
        raw = json.dumps(match)
        assert not any(f'"{key}"' in raw for key in ("hands", "deck", "seed", "rng", "token"))

    path = f"/api/plugin/kira-plugin-gamehub/matches/{match_id}"
    response = await client.get(path, headers={"Authorization": f"Bearer {credential}"})
    assert response.status == 200
    opening = (await response.json())["data"]["match"]
    check_public(opening, [1, 1, 1, 1])
    assert opening["log"] == []

    async with client.ws_connect(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws?access={credential}") as ws:
        assert (await ws.receive_json(timeout=2)) == {"type": "match", "match": opening}
        await room.apply(0, {"type": "move", "move": "  DRAW  "}, client_version=opening["version"])
        frame = await ws.receive_json(timeout=2)
        assert frame["type"] == "match"
        updated = frame["match"]
        assert updated["version"] == opening["version"] + 1
        check_public(updated, [2, 1, 1, 1])
        [entry] = updated["log"]
        assert entry == {"seat": 0, "move": "draw", "t": updated["updated_at"]}
        own = room.view(0)["view"]
        assert own["drawn"] == {"seat": 0, "card": "R5"}
        assert "play R5" in own["legal"]


@pytest.mark.parametrize("spectator", ["chess"], indirect=True)
async def test_chess_spectator_opening_and_final_projection(spectator):
    plugin, _, client, match_id, invite, seat_token = spectator
    room = await plugin.rooms.get_or_load(match_id)
    plan = "private chess strategy"
    await room.set_plan(1, text=plan, ttl_moves=8, ttl_s=60)
    identity = await enter(client, match_id, invite)
    credential = identity["credential"]
    path = f"/api/plugin/kira-plugin-gamehub/matches/{match_id}"
    headers = {"Authorization": f"Bearer {credential}"}

    def public_view(match):
        assert match["kind"] == "chess" and match["supports_levels"] is True
        assert match["me"] is None
        assert "state" not in match
        for seat in match["seats"]:
            assert seat.keys().isdisjoint({"plan", "token"})
        serialized = json.dumps(match)
        assert all(secret not in serialized for secret in (plan, seat_token, invite, credential))
        view = match["view"]
        assert view["you"] is None and "history" not in view
        return view

    response = await client.get(path, headers=headers)
    assert response.status == 200
    snapshot = (await response.json())["data"]["match"]
    opening = public_view(snapshot)
    assert opening["ep"] is opening["checkSquare"] is None
    assert opening.keys().isdisjoint({"last", "result"})
    assert "e2e4" in opening["legal"] and len(opening["legal"]) == 20

    async with client.ws_connect(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws?access={credential}") as ws:
        assert (await ws.receive_json(timeout=2)) == {"type": "match", "match": snapshot}
        for seat, move in enumerate(("f2f3", "e7e5", "g2g4", "d8h4")):
            if seat % 2 == 0:
                await room.apply(0, {"type": "move", "move": move}, client_version=room.match.version)
            else:
                match, error = await room.apply_ai_move(1, move)
                assert match is not None and not error
            frame = await ws.receive_json(timeout=2)
            assert frame["type"] == "match"
            view = public_view(frame["match"])
            assert view["last"]["uci"] == move

        assert view["over"] is True and view["legal"] == []
        assert view["result"]["winner"] == "b"
        assert view["last"]["san"] == "Qh4#"
    assert room.match.state["history"] and room.match.seats[1].plan["text"] == plan
    assert (await client.get(path, headers=headers)).status == 410


async def test_temporary_identity_scoped_history_chat_and_expiry(spectator, monkeypatch):
    plugin, server, client, match_id, token, seat = spectator
    calls = []

    async def publish(plugin, uid, name, text, **kwargs):
        calls.append((uid, name, text, kwargs))

    monkeypatch.setattr("host.group_chat.append_spectator_history", publish)
    identity = await enter(client, match_id, token)
    repeated = await enter(client, match_id, token)
    uid = server.visitors[identity["credential"]]["uid"]
    assert uid == server.visitors[repeated["credential"]]["uid"]
    headers = {"Authorization": "Bearer " + identity["credential"]}
    base = "/api/plugin/kira-plugin-gamehub"
    store = await plugin.api.chat_store()
    await store.chat_append("player", "old", "other match secret", match_id="other")
    response = await client.post(f"{base}/chat?match_id={match_id}", headers=headers, json={"text": "AI @AI 请回复", "role": "player", "uid": "admin"})
    assert response.status == 200
    message = (await response.json())["data"]["message"]
    assert message["role"] == "spectator" and message["sender"] == "观众甲"
    assert calls[-1][0] == uid and calls[-1][3]["match_id"] == match_id
    before_ms = int(time.time() * 1000)
    history = await client.get(f"{base}/chat?match_id={match_id}", headers=headers)
    assert history.status == 200
    server_now_ms = (await history.json())["data"]["server_now_ms"]
    assert type(server_now_ms) is int
    assert before_ms <= server_now_ms <= int(time.time() * 1000)
    assert "other match secret" not in await history.text()
    assert (await client.post(f"{base}/chat?match_id={match_id}", headers=headers, json={"text": "again"})).status == 429
    ws = await client.ws_connect(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws?access={identity['credential']}")
    assert (await ws.receive_json())["match"]["me"] is None
    room = await plugin.rooms.get_or_load(match_id)
    await room.apply(0, {"type": "resign"}, client_version=room.match.version)
    for _ in range(4):
        frame = await asyncio.wait_for(ws.receive(), 3)
        if frame.type.name in {"CLOSE", "CLOSED"}:
            break
    assert ws.closed or frame.type.name == "CLOSE"
    assert (await client.get(f"{base}/matches/{match_id}", headers=headers)).status == 410
    assert (await client.post("/spectator/join", json={"match_id": match_id, "token": token, "name": "x"})).status in {403, 410}


async def test_chat_projects_ownership_across_response_history_and_sockets(spectator, monkeypatch):
    plugin, server, client, match_id, token, seat = spectator

    async def publish(*args, **kwargs):
        pass

    monkeypatch.setattr("host.group_chat.append_spectator_history", publish)
    monkeypatch.setattr("host.group_chat.publish_chat", publish)
    join_url = client.make_url("/spectator/join")
    chat_url = client.make_url(f"/api/plugin/kira-plugin-gamehub/chat?match_id={match_id}")
    ws_url = client.make_url(f"/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws")

    def auth(identity):
        return {"Authorization": f"Bearer {identity['credential']}"}

    async def read(response):
        assert response.status == 200
        return (await response.json())["data"]

    async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as other:
        first = await enter(client, match_id, token)
        renewed = await enter(client, match_id, token)
        second = await enter(other, match_id, token, path=join_url)
        first_uid, second_uid = (server.visitors[i["credential"]]["uid"] for i in (first, second))
        assert first_uid != second_uid

        def private(data):
            assert first_uid not in json.dumps(data)
            assert second_uid not in json.dumps(data)

        for identity in (first, renewed, second):
            private(identity)
            assert "uid" not in identity

        host = FakeWS()
        host_task = asyncio.create_task(serve_ws(plugin, host, match_id, seat))
        try:
            async with (
                client.session.ws_connect(ws_url.with_query(access=first["credential"])) as first_ws,
                other.ws_connect(ws_url.with_query(access=second["credential"])) as second_ws,
            ):
                assert (await first_ws.receive_json(timeout=2))["type"] == "match"
                assert (await second_ws.receive_json(timeout=2))["type"] == "match"
                await wait_for(lambda: ws_hub.subscriber_count(match_id) == 3)

                # A new credential in the same cookie still owns the same rows.
                first_post = await read(await client.session.post(
                    chat_url, headers=auth(renewed), json={"text": "same text", "uid": second_uid, "mine": False},
                ))
                second_post = await read(await other.post(
                    chat_url, headers=auth(second), json={"text": "same text", "uid": first_uid, "mine": True},
                ))
                host_post = (await plugin.api.chat_send({"text": "host line", "match_id": match_id}))["data"]
                assert host_post["message"]["uid"] == "admin"
                ids = [post["message"]["id"] for post in (first_post, second_post, host_post)]
                assert len(set(ids)) == 3

                def check(rows, ownership):
                    private(rows)
                    assert [row["id"] for row in rows] == ids
                    for row, mine in zip(rows, ownership):
                        if row["role"] == "spectator":
                            assert "uid" not in row
                            assert row["sender"] == "观众甲" and row["text"] == "same text"
                        elif mine is False:
                            assert row["role"] == "player" and "uid" not in row
                        assert row.get("mine") is mine

                for post in (first_post, second_post):
                    assert post["enabled"] is True
                    assert post["message"]["mine"] is True
                    assert "uid" not in post["message"]
                    private(post)

                for socket, session, identity, own_post, own_index, ownership in (
                    (first_ws, client.session, renewed, first_post, 0, (True, False, False)),
                    (second_ws, other, second, second_post, 1, (False, True, False)),
                ):
                    frames = [await socket.receive_json(timeout=2) for _ in ids]
                    assert {frame["type"] for frame in frames} == {"chat_message"}
                    check(frames, ownership)
                    history = await read(await session.get(chat_url, headers=auth(identity)))
                    check(history["messages"], ownership)
                    assert history["messages"][own_index] == own_post["message"]
                    assert [{k: v for k, v in frame.items() if k != "type"} for frame in frames] == history["messages"]

                check([frame for frame in host.sent if frame["type"] == "chat_message"], (False, False, None))
                for scope in (match_id, None):
                    history = (await plugin.api.chat_history(match_id=scope))["data"]
                    check(history["messages"], (False, False, None))
                raw = await (await plugin.api.chat_store()).chat_recent(match_id=match_id)
                assert [row["uid"] for row in raw] == [first_uid, second_uid, "admin"]
        finally:
            await host.queue.put(None)
            await asyncio.wait_for(host_task, timeout=2)


@pytest.mark.parametrize(
    "role, is_notice, trigger",
    [
        ("spectator", False, False),  # observers: buffered, never wake the host
        ("player", False, True),      # every player line is a strong signal
        ("system", True, True),       # notices always flush
    ],
)
async def test_group_route_buffers_spectators_and_flushes_only_on_trigger(
    role, is_notice, trigger
):
    """Spectator lines are buffered for context but never wake the host;
    player lines (no mention needed) and notices flush the buffer as one
    batch."""
    from host.group_chat import GAME_SID, route_group_message

    class Buffer:
        lock = asyncio.Lock()
        def __init__(self): self.items = []
        def add(self, item): self.items.append(item)
        def get_length(self): return len(self.items)
        def pop(self, count): del self.items[:count]

    buffer = Buffer()
    flushed = []
    async def flush(sid, filter_fn=None):
        # Mirror the host: only events matching ``filter_fn`` drain.
        keep = filter_fn or (lambda item: True)
        drained = [item for item in buffer.items if keep(item)]
        buffer.items[:] = [item for item in buffer.items if not keep(item)]
        flushed.append(drained)
    plugin = SimpleNamespace(ctx=SimpleNamespace(get_buffer=lambda sid: buffer, flush_session_messages=flush))
    event = SimpleNamespace(
        session=GAME_SID, extra={"gamehub_role": role},
        is_notice=is_notice, is_mentioned=False, stop=lambda: None,
    )

    await route_group_message(plugin, event)

    if trigger:
        assert len(flushed) == 1 and flushed[0] == [event]
        assert buffer.items == []
    else:
        assert buffer.items == [event] and flushed == []


async def test_native_group_event_against_real_host_message_classes(monkeypatch):
    """Load real message dataclasses without importing the host service graph."""
    import importlib.util
    import sys
    import types
    from pathlib import Path

    def _find_host_root() -> Path | None:
        """Walk up to the checkout that actually contains ``core/``.

        The plugin may be installed at any depth (a sibling plugin dir, a
        monorepo worktree), so a hard-coded ``parents[N]`` silently skips this
        test on every other layout.
        """
        for parent in Path(__file__).resolve().parents:
            if (parent / "core" / "chat" / "message_utils.py").is_file():
                return parent
        return None

    root = _find_host_root()
    if root is None:
        pytest.skip("host checkout with core/ not found next to the plugin")
    monkeypatch.syspath_prepend(str(root))
    def load(name, path):
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        monkeypatch.setitem(sys.modules, name, module)
        spec.loader.exec_module(module)
        return module

    package = types.ModuleType("core.chat")
    package.__path__ = [str(root / "core/chat")]
    monkeypatch.setitem(sys.modules, "core.chat", package)
    logging = types.ModuleType("core.logging_manager")
    logging.get_logger = lambda *args: __import__("logging").getLogger("test")
    monkeypatch.setitem(sys.modules, "core.logging_manager", logging)
    load("core.adapter.adapter_info", root / "core/adapter/adapter_info.py")
    load("core.chat.session", root / "core/chat/session.py")
    load("core.chat.message_elements", root / "core/chat/message_elements.py")
    messages = load("core.chat.message_utils", root / "core/chat/message_utils.py")
    from host.group_chat import publish_chat

    events = []
    async def publish(event): events.append(event)
    plugin = SimpleNamespace(ctx=SimpleNamespace(
        adapter_mgr=SimpleNamespace(get_adapter=lambda name: SimpleNamespace(info=SimpleNamespace(name="gamehub"))),
        event_bus=SimpleNamespace(publish=publish),
    ))
    await publish_chat(plugin, "match:hash", "Guest", "hello", role="spectator", match_id="match")
    event = events[-1]
    assert isinstance(event, messages.KiraMessageEvent)
    assert str(event.session) == "gamehub:gm:room"
    assert event.message.sender.user_id == "match:hash"
    assert event.message.sender.nickname == "Guest"
    assert event.extra == {"gamehub_role": "spectator", "match_id": "match"}
    assert not event.is_mentioned and not event.is_notice


async def test_player_rename_is_rejected_at_api_boundary(spectator):
    plugin, server, client, match_id, token, seat = spectator
    with pytest.raises(Exception) as error:
        await plugin.api.actions(match_id, seat, {"type": "rename", "name": "bypass"})
    assert error.value.code == "rename_lobby_only"


async def test_every_player_message_is_a_strong_signal_without_mention_or_notice():
    from host.group_chat import GAME_SID, route_group_message

    class Buffer:
        def __init__(self):
            self.lock = asyncio.Lock()
            self.items = []

        def add(self, item): self.items.append(item)
        def get_length(self): return len(self.items)
        def pop(self, count): del self.items[:count]

    buffer = Buffer()
    batches = []

    async def flush(sid, filter_fn=None):
        assert sid == GAME_SID
        keep = filter_fn or (lambda item: True)
        drained = [item for item in buffer.items if keep(item)]
        buffer.items[:] = [item for item in buffer.items if not keep(item)]
        batches.append(drained)

    plugin = SimpleNamespace(ctx=SimpleNamespace(
        get_buffer=lambda sid: buffer, flush_session_messages=flush,
    ))
    for text in ("你好", "嗯", "这步不错", "不用唤醒词也应触发"):
        event = SimpleNamespace(
            session=GAME_SID, extra={"gamehub_role": "player"},
            is_notice=False, is_mentioned=False, text=text, stop=lambda: None,
        )
        await route_group_message(plugin, event)
        assert batches[-1] == [event]
    assert len(batches) == 4


# ----------------------------------------------------------------------
#  P1-10 regression: Origin check (same authority direct/TLS-proxy passes;
#  foreign/malformed rejected; configured public origin fallback) + the
#  DB-free authorize_fast fast path.
# ----------------------------------------------------------------------
class _FakeRequest:
    def __init__(self, host: str = "10.0.0.8:15267"):
        self.host = host
        self.match_info = {"match_id": "m1"}
        self.query: dict[str, str] = {}
        self.headers: dict[str, str] = {}
        self.cookies: dict[str, str] = {}


def _origin_allowed(server, origin, request=None):
    return server._origin_allowed(origin, request or _FakeRequest())


def test_origin_same_authority_direct_http_is_allowed():
    plugin = make_plugin(None)
    server = SpectatorServer(plugin)
    assert _origin_allowed(server, "http://10.0.0.8:15267")
    # Without a pinned public origin any scheme on the same authority is the
    # CSRF boundary — the listener cannot see a TLS-terminating proxy's scheme.
    assert _origin_allowed(server, "https://10.0.0.8:15267")


@pytest.mark.parametrize(
    "configured, host, origin, allowed",
    [
        # Regression: the proxy forwards the *public* Host verbatim, so the
        # Host branch would match the same authority. The pinned configured
        # scheme must still be enforced (no http downgrade of an https origin).
        ("https://watch.example.com", "watch.example.com", "https://watch.example.com", True),
        ("https://watch.example.com", "watch.example.com", "http://watch.example.com", False),
        # Same rule for an explicitly plaintext public URL.
        ("http://watch.example.com:8080", "watch.example.com:8080", "http://watch.example.com:8080", True),
        ("http://watch.example.com:8080", "watch.example.com:8080", "https://watch.example.com:8080", False),
        # The configured branch is authority-scoped: an origin on a *different*
        # authority that matches Host keeps the scheme-agnostic Host rule (the
        # TLS proxy path where Host is rewritten stays intact).
        ("https://watch.example.com", "internal-lan:15267", "https://internal-lan:15267", True),
        ("https://watch.example.com", "internal-lan:15267", "http://internal-lan:15267", True),
    ],
)
def test_origin_configured_scheme_is_authoritative_for_its_authority(
    configured, host, origin, allowed
):
    plugin = make_plugin(None)
    plugin.settings.spectator_public_url = configured
    server = SpectatorServer(plugin)
    assert _origin_allowed(server, origin, _FakeRequest(host=host)) is allowed


def test_origin_unparseable_configured_url_leaves_host_rule_scheme_agnostic():
    plugin = make_plugin(None)
    plugin.settings.spectator_public_url = "https://[::1"
    server = SpectatorServer(plugin)
    request = _FakeRequest(host="10.0.0.8:15267")
    assert _origin_allowed(server, "http://10.0.0.8:15267", request)
    assert _origin_allowed(server, "https://10.0.0.8:15267", request)


@pytest.mark.parametrize(
    "origin",
    [
        "https://evil.example.com",       # foreign host
        "http://10.0.0.8:9999",           # same host, other port
        "null",                           # opaque origin
        "ftp://10.0.0.8:15267",           # only http(s) are origins
        "not a url",
        "",
        # Malformed authorities: url_split raises, the guard must catch it
        # and fail closed instead of surfacing a 500.
        "http://[::1",
        "https://[::1]:15267",
        "http://10.0.0.8:99999",          # invalid port
        "http://10.0.0.8:notaport",
        # Origin syntax has no credentials/path/query/fragment.
        "http://user:pass@10.0.0.8:15267",
        "http://u@10.0.0.8:15267",
        "http://10.0.0.8:15267/evil",
        "http://10.0.0.8:15267?x=1",
        "http://10.0.0.8:15267#frag",
    ],
)
def test_origin_foreign_malformed_or_dirty_is_rejected(origin):
    server = SpectatorServer(make_plugin(None))
    assert _origin_allowed(server, origin) is False


@pytest.mark.parametrize(
    "configured, origin, allowed",
    [
        # The configured origin matches on scheme AND authority.
        ("https://watch.example.com", "https://watch.example.com", True),
        ("https://watch.example.com", "http://watch.example.com", False),
        ("https://watch.example.com", "https://watch.example.com:8443", False),
        ("https://watch.example.com", "https://evil.example.com", False),
        # The config value is a base URL: a path is legitimate and stripped.
        ("https://watch.example.com/base/", "https://watch.example.com", True),
        ("https://watch.example.com/base/", "http://watch.example.com", False),
        # Strictness applies through the configured branch too.
        ("https://watch.example.com", "https://u:pw@watch.example.com", False),
        ("https://watch.example.com", "https://watch.example.com/evil", False),
        ("https://watch.example.com", "https://watch.example.com?x=1", False),
    ],
)
def test_origin_configured_public_url_matches_scheme_and_authority(
    configured, origin, allowed
):
    """Proxy target: the Host header is internal, the browser Origin is the
    configured public one. Only scheme+authority are compared."""
    plugin = make_plugin(None)
    plugin.settings.spectator_public_url = configured
    server = SpectatorServer(plugin)
    request = _FakeRequest(host="internal-lan:15267")
    assert _origin_allowed(server, origin, request) is allowed


def test_origin_malformed_configured_url_fails_closed_but_host_stays_valid():
    """A malformed configured URL must not break the Host branch or raise."""
    plugin = make_plugin(None)
    plugin.settings.spectator_public_url = "https://[::1"
    server = SpectatorServer(plugin)
    # Host branch unaffected by the broken configured value.
    assert _origin_allowed(server, "http://10.0.0.8:15267")
    # An Origin that does not match Host is rejected (never a 500).
    request = _FakeRequest(host="internal-lan:15267")
    assert _origin_allowed(server, "http://anything-else.example", request) is False


@pytest.mark.parametrize(
    "origin",
    ["http://[::1", "http://10.0.0.8:99999", "https://evil.example.com"],
)
async def test_guard_answers_403_for_rejected_origins(spectator, origin):
    """The middleware must answer 403 (never an unhandled 500) end to end."""
    _plugin, _server, client, match_id, _token, _seat_token = spectator
    resp = await client.get(
        f"/api/plugin/kira-plugin-gamehub/matches/{match_id}",
        headers={"Origin": origin},
    )
    assert resp.status == 403


async def test_authorize_fast_checks_identity_without_the_db(spectator):
    plugin, server, client, match_id, token, _seat_token = spectator
    join = await client.post(
        "/spectator/join", json={"match_id": match_id, "token": token, "name": "访客"}
    )
    credential = (await join.json())["data"]["credential"]
    cookie = client.session.cookie_jar.filter_cookies(
        client.make_url("/spectator/join")
    ).get("gamehub_spectator")
    request = _FakeRequest()
    request.match_info = {"match_id": match_id}
    request.headers["Authorization"] = f"Bearer {credential}"
    request.cookies["gamehub_spectator"] = cookie.value
    # No room reload involved: a credential that was never issued fails fast.
    stranger = _FakeRequest()
    stranger.match_info = {"match_id": match_id}
    stranger.headers["Authorization"] = "Bearer not-a-credential"
    with pytest.raises(ApiError):
        server.authorize_fast(stranger)
    server.authorize_fast(request)  # valid identity: no raise, no DB

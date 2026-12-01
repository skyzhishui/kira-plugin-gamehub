import asyncio
import os
import secrets
import socket
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from aiohttp import ClientSession, ClientTimeout

from online import EgressPolicy, OnlineError, OnlineLink, _Role


ROOM = "abcdefghijklmnop"
OTHER_ROOM = "ponmlkjihgfedcba"
HUMAN, AGENT, FOREIGN = ("id_" + letter * 22 for letter in "haf")


class Socket:
    closed = False

    def __init__(self):
        self.sent = []

    async def close(self):
        self.closed = True

    async def send_json(self, frame):
        self.sent.append(frame)


def make_link(tmp_path):
    link = OnlineLink(tmp_path)
    human, agent = _Role("human", HUMAN), _Role("agent", AGENT)
    for role in (human, agent):
        role.socket = Socket()
        role.ready.set()
    link._roles = {role.kind: role for role in (human, agent)}
    return link, human, agent


def occupant(uid, seat=None, ready=False, **extra):
    return {"identity_id": uid, "seat": seat, "ready": ready, "profile": {
        "identity_id": uid, "display": uid, "kind": "agent" if uid == AGENT else "human", "private": "omit",
    }, **extra}


async def snapshot(link, role, rows, *, watching=False, preview=None, version=4, seq=1, room=ROOM, **fields):
    payload = {"status": "waiting", "viewer_role": "spectator", "seat": None, "chair_epoch": None,
               "chairs": [], "view": None, "occupants": rows, "room_version": version, "version": 99,
               "seat_transfer": preview, **fields}
    if watching:
        role.spectator_id = room
    else:
        role.room_id = room
    await link._on_frame(role, {"type": "room.state", "room": room, "seq": seq, "payload": payload}, ws=role.socket)


def install_socket_authority(link, human, agent, events, *, fail=None):
    owner = None

    async def request(role, path, *, body, rid, before_send):
        nonlocal owner
        assert role is human and path == f"/v1/rooms/{ROOM}/seat/transfer"
        before_send()
        events.append(("write", body))
        owner = body["owner"]
        return {"rid": rid, "applied": True, "version": body["expected_version"] + 1}

    async def send(ws, typ, payload, *, room=None, rid=None, may_send=None):
        role = human if ws is human.socket else agent
        events.append((role.kind, typ))
        if fail == typ:
            await link._on_frame(role, {"type": "room.error", "rid": rid, "payload": {"code": "unavailable"}}, ws=ws)
        elif typ == "spectate.unsubscribe":
            await link._on_frame(role, {"type": "ack", "rid": rid, "payload": {"applied": True}}, ws=ws)
        elif typ in {"room.subscribe", "spectate.subscribe"}:
            assert room == ROOM and (typ == "spectate.subscribe" or role.kind == owner)
            assert typ != "room.subscribe" or role.spectator_id is None
            uid = AGENT if owner == "agent" else HUMAN
            preview = None if role is agent else {"owner": "agent" if owner == "human" else "human", "expected_version": 5}
            await link._on_frame(role, {"type": "room.state", "room": room, "rid": rid, "seq": 2, "payload": {
                "status": "waiting", "viewer_role": "spectator", "seat": None, "chair_epoch": None, "chairs": [],
                "occupants": [occupant(uid)], "room_version": 5, "seat_transfer": preview,
                "host_identity": uid, "chat": {"seq": 0, "events": []},
            }}, ws=ws)

    link._request = request
    link._send = send


@pytest.mark.asyncio
@pytest.mark.parametrize(("owner", "watching"), [("human", True), ("human", False), ("agent", False)])
async def test_transfer_reprojects_the_committed_owner_without_allocating_a_chair(tmp_path, owner, watching):
    link, human, agent = make_link(tmp_path)
    agent.admission_kind = ROOM, "uno"
    uid = AGENT if owner == "human" else HUMAN
    if owner == "human":
        await snapshot(link, agent, [occupant(AGENT)], host_identity=AGENT)
    rows = [occupant(uid)]
    if owner == "human" and not watching:  # The authority also supports legacy dual admissions.
        rows.append(occupant(HUMAN, 1, True))
    await snapshot(link, human, rows, watching=watching, preview={"owner": owner, "expected_version": 4})
    if watching:
        assert human.spectator["kind"] == "uno"
    if watching:
        # Only the takeover direction is offered from a spectator connection; handing
        # the seat back to the AI requires being a member (the human already sits).
        with pytest.raises(OnlineError, match="^forbidden$"):
            await link.command("room.seat.transfer", room=ROOM, payload={"owner": "agent"}, rid="transfer")
        return
    events = []
    install_socket_authority(link, human, agent, events)
    cmd = dict(room=ROOM, payload={"owner": owner}, rid="transfer")
    first = await link.command("room.seat.transfer", **cmd)
    assert first == {"applied": True, "room_id": ROOM, "version": 5}
    assert await link.command("room.seat.transfer", **cmd) == first
    assert events[0] == ("write", {"owner": owner, "expected_version": 4})
    assert sum(kind == "write" for kind, _ in events) == 1
    assert link.installation_seated_rooms() == [ROOM]
    if owner == "human":
        assert events[1:] == ([('human', 'spectate.unsubscribe')] if watching else []) + [("human", "room.subscribe")]
        assert human.spectator_id is None and human.room["kind"] == "uno" and human.room["seat"] is None
        # Losing the chair does not evict the paired AI: it stays subscribed
        # (read/chat) but no longer owns a seat, so it gets no move grant.
        assert agent.room is not None and not link.owns_agent_seat(agent.room)
    else:
        assert events[1:] == [("agent", "room.subscribe")] + ([] if watching else [("human", "spectate.subscribe")])
        assert human.room is None and human.spectator_id == ROOM and agent.room["seat"] is None
        assert human.spectator["chat"]["events"] == []
        assert link.agent_room()["owned"] is True


@pytest.mark.asyncio
async def test_waiting_follower_can_take_the_ai_seat_with_the_transfer_preview(tmp_path):
    """配对人类只订阅了 AI 的等待席（waiting_followers）：换我入座走既有 transfer。"""
    link, human, agent = make_link(tmp_path)
    await snapshot(link, agent, [occupant(AGENT)], seq=1, kind="uno", host_identity=AGENT)
    await snapshot(link, human, [occupant(AGENT)], seq=2, kind="uno",
                   preview={"owner": "human", "expected_version": 4})
    assert human.room["status"] == "waiting" and human.room["seat"] is None
    assert link._waiting_member(human, human.room) is False
    sent = {}

    async def request(role, path, *, body, rid, before_send):
        before_send()
        sent.update(role=role, path=path, body=body, rid=rid)
        return {"rid": rid, "applied": True, "version": 5}

    link._request = request
    link._follow_committed = AsyncMock()
    result = await link.command("room.seat.transfer", room=ROOM, payload={"owner": "human"}, rid="take-seat")
    assert result == {"applied": True, "room_id": ROOM, "version": 5}
    assert sent == {"role": human, "path": f"/v1/rooms/{ROOM}/seat/transfer",
                    "body": {"owner": "human", "expected_version": 4}, "rid": "take-seat"}
    link._follow_committed.assert_awaited_once_with(human, ROOM)


@pytest.mark.asyncio
@pytest.mark.parametrize("problem", ["wrong-version", "bool-version", "foreign-source", "extra-preview", "missing-preview"])
async def test_spectator_filters_foreign_and_malformed_waiting_data(tmp_path, problem):
    link, human, _ = make_link(tmp_path)
    rows = [occupant(AGENT, 2, True, hand=["secret"]), occupant(FOREIGN, False)]
    preview = {"owner": "human", "expected_version": 4}
    if problem == "wrong-version":
        preview["expected_version"] = 99  # Match version is not the CAS.
    elif problem == "bool-version":
        preview["expected_version"] = True
    elif problem == "foreign-source":
        rows[0] = occupant(FOREIGN, 2, True, hand=["secret"])
        rows.pop()
    elif problem == "extra-preview":
        preview["identity_id"] = FOREIGN
    else:
        preview = None
    await snapshot(link, human, rows, watching=True, preview=preview, view={"hand": ["secret"]},
                   chat={"seq": 0, "events": []})
    watched = link.state()["spectator_room"]
    assert watched["view"] is None and watched["chat"]["events"] == [] and "seat_transfer" not in watched
    row, = watched["occupants"]
    assert set(row) == {"identity_id", "seat", "ready", "profile"}
    assert row["seat"] == 2 and row["ready"] is True and "private" not in row["profile"]
    link._request = AsyncMock()
    for room, payload, reason in ((ROOM, {"owner": "human"}, "forbidden"),
                                  (OTHER_ROOM, {"owner": "human"}, "not_in_room"),
                                  (ROOM, {"owner": "human", "expected_version": 4}, "invalid_request"),
                                  (ROOM, {"owner": "human", "token": "browser"}, "invalid_request")):
        with pytest.raises(OnlineError, match=reason):
            await link.command("room.seat.transfer", room=room, payload=payload)
    link._request.assert_not_awaited()


@pytest.mark.asyncio
async def test_fixed_role_leave_accepts_an_unchairred_waiting_occupant(tmp_path):
    link, _, agent = make_link(tmp_path)
    link._request = AsyncMock(return_value={"room_id": ROOM, "left": True})
    agent.room_id = ROOM
    await snapshot(link, agent, [occupant(AGENT)], seq=2, kind="uno", host_identity=FOREIGN)
    assert link.agent_room() == {"id": ROOM, "kind": "uno", "status": "waiting", "owned": False,
                                 "ready": False, "can_start": False, "agent_driving": False, "seated": True}
    assert await link.control_agent({"op": "leave", "room": ROOM}) == {"room_id": ROOM}
    assert link._request.call_args.args == (agent, f"/v1/rooms/{ROOM}/leave")
    assert agent.room is None and link.agent_room() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_step", ["spectate.unsubscribe", "room.subscribe"])
async def test_committed_transfer_survives_follow_failure(tmp_path, failed_step):
    link, human, agent = make_link(tmp_path)
    await snapshot(link, human, [occupant(AGENT)], watching=True, preview={"owner": "human", "expected_version": 4})
    events = []
    install_socket_authority(link, human, agent, events, fail=failed_step)
    assert (await link.command("room.seat.transfer", room=ROOM, payload={"owner": "human"}))["applied"] is True
    assert human.room_id == ROOM and human.room is None and human.spectator_id is None and human.socket.closed


@pytest.mark.asyncio
async def test_agent_follow_failure_preserves_commit_and_still_offers_spectating(tmp_path):
    link, human, agent = make_link(tmp_path)
    await snapshot(link, human, [occupant(HUMAN)], preview={"owner": "agent", "expected_version": 4}, kind="uno")
    events = []
    install_socket_authority(link, human, agent, events, fail="room.subscribe")
    assert (await link.command("room.seat.transfer", room=ROOM, payload={"owner": "agent"}))["applied"] is True
    assert agent.room_id == ROOM and agent.room is None and agent.socket.closed
    assert human.room is None and human.spectator["seat_transfer"]["owner"] == "human"


@pytest.mark.asyncio
async def test_transfer_rechecks_snapshot_after_authentication_yields(tmp_path):
    link, human, _ = make_link(tmp_path)
    await snapshot(link, human, [occupant(HUMAN)], preview={"owner": "agent", "expected_version": 4})

    async def request(role, path, *, body, rid, before_send):
        await snapshot(link, human, [occupant(HUMAN)], preview={"owner": "agent", "expected_version": 5}, version=5, seq=2)
        before_send()
        pytest.fail("the previous version should not be sent")

    link._request = request
    with pytest.raises(OnlineError, match="stale_version"):
        await link.command("room.seat.transfer", room=ROOM, payload={"owner": "agent"})
    assert human.room["room_version"] == 5 and human.spectator_id is None


@pytest.mark.asyncio
async def test_closed_room_clears_follow_and_restores_legacy_spectator_mode(tmp_path):
    link, human, agent = make_link(tmp_path)
    await snapshot(link, human, [occupant(AGENT)], watching=True, preview={"owner": "human", "expected_version": 4})
    await snapshot(link, agent, [occupant(AGENT)], kind="uno", host_identity=AGENT)
    for role in (human, agent):
        await link._on_frame(role, {"type": "room.closed", "room": ROOM, "payload": {}}, ws=role.socket)
    assert human.spectator is None and human.spectator_id is None and link.agent_room() is None
    await link._on_frame(human, {"type": "room.error", "payload": {"code": "spectator_readonly"}}, ws=human.socket)
    assert [frame["type"] for frame in human.socket.sent] == ["lobby.subscribe", "spectate.unsubscribe", "lobby.subscribe"]


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed", [False, True])
async def test_playing_takeover_from_spectator_still_needs_the_authority_preview(tmp_path, allowed):
    link, human, agent = make_link(tmp_path)
    human.spectator_id = ROOM
    human.spectator = {"room_id": ROOM, "status": "playing"}
    agent.room_id = ROOM
    agent.room = {"room_id": ROOM, "status": "playing", "seat": 0, "chair_epoch": 2, "viewer_role": "player",
                  "chairs": [{"seat": 0, "occupied": True, "profile": occupant(AGENT)["profile"]}]}
    target = {"seat": 0, "expected_chair_epoch": 2}
    human.spectator_takeover = (target["seat"], target["expected_chair_epoch"]) if allowed else None
    link._request = AsyncMock(return_value={"applied": True})
    link._socket_command = AsyncMock(return_value={"applied": True})
    link._follow_committed = AsyncMock()
    if not allowed:
        with pytest.raises(OnlineError, match="forbidden"):
            await link.command("room.takeover", room=ROOM)
        link._socket_command.assert_not_awaited()
        link._request.assert_not_awaited()
    else:
        assert (await link.command("room.takeover", room=ROOM))["applied"] is True
        assert link._request.call_args.args == (human, f"/v1/rooms/{ROOM}/chairs/0/takeover")
        assert link._socket_command.call_args.args[1] == "spectate.unsubscribe"
        link._follow_committed.assert_awaited_once_with(human, ROOM)
        assert link._takeover_fence == (ROOM, 0, 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("visibility", ["public", "unlisted"])
async def test_waiting_transfer_round_trip_against_authority(tmp_path, visibility):
    if not (checkout := os.environ.get("GAMEHUB_SERVER_CHECKOUT")):
        pytest.skip("set GAMEHUB_SERVER_CHECKOUT to run against the standalone authority")
    python = os.environ.get("GAMEHUB_SERVER_PYTHON", str(Path(checkout) / ".venv/bin/python"))
    fixed = secrets.token_urlsafe(32)
    env = {**os.environ, "GAMEHUB_AUTH_MODE": "fixed", "GAMEHUB_AUTH_TOKEN": fixed, "PYTHONDONTWRITEBYTECODE": "1"}
    env.pop("GAMEHUB_AUTH_TOKEN_FILE", None)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(16)
        origin = f"http://127.0.0.1:{listener.getsockname()[1]}"
        child = await asyncio.create_subprocess_exec(
            python, "-c", "import socket, sys; from aiohttp import web; from server.app import create_app; "
            "web.run_app(create_app(db_path=sys.argv[1]), sock=socket.socket(fileno=int(sys.argv[2])), access_log=None)",
            str(tmp_path / "authority.db"), str(listener.fileno()), cwd=checkout, env=env, pass_fds=(listener.fileno(),),
            stdout=asyncio.subprocess.DEVNULL,
        )
    link = OnlineLink(tmp_path / "host", EgressPolicy(dev_loopback=True))

    async def ready():
        async with ClientSession(timeout=ClientTimeout(total=0.25)) as client:
            while child.returncode is None:
                try:
                    async with client.get(origin + "/v1/healthz") as response:
                        if response.status == 200:
                            return
                except (OSError, asyncio.TimeoutError):
                    await asyncio.sleep(0.02)
        pytest.fail("standalone authority exited")

    async def wait_lobby():
        while link._roles["human"].lobby_paused:
            await asyncio.sleep(0.01)

    try:
        await asyncio.wait_for(ready(), 5)
        await link.login(origin, fixed)
        await link.wait_connected()
        created = await link.control_agent({"op": "create", "payload": {"kind": "uno", "visibility": visibility}})
        room = created["room_id"]
        await link.command("spectate.subscribe", room=room)
        watched = link.state()["spectator_room"]
        assert watched["kind"] == "uno" and watched["seat_transfer"]["owner"] == "human"
        assert len(watched["occupants"]) == 1 and watched["occupants"][0]["seat"] is None
        await link.command("room.seat.transfer", room=room, payload={"owner": "human"})
        current = link.state()
        assert "spectator_room" not in current and "agent_room" not in current
        assert current["room"]["kind"] == "uno" and current["room"]["seat_transfer"]["owner"] == "agent"
        await link.command("room.seat.transfer", room=room, payload={"owner": "agent"})
        current = link.state()
        assert current["room"] is None and current["agent_room"]["id"] == room
        assert current["spectator_room"]["seat_transfer"]["owner"] == "human"
        await link.control_agent({"op": "leave", "room": room})
        await asyncio.wait_for(wait_lobby(), 3)
        current = link.state()
        assert "spectator_room" not in current and "agent_room" not in current and current["lobby"] is not None
        assert all(card["room_id"] != room for card in current["lobby"]["rooms"])
    finally:
        await link.close()
        if child.returncode is None:
            child.terminate()
            try:
                await asyncio.wait_for(child.wait(), 6)
            except asyncio.TimeoutError:
                child.kill()
                await child.wait()


@pytest.mark.asyncio
async def test_live_leave_handover_subscribes_the_unsubscribed_agent(tmp_path):
    """对局中离开把席位交给主 AI：从未订阅的 agent 立即跟随接席。"""
    link, human, agent = make_link(tmp_path)
    link._request = AsyncMock(return_value={"room_id": ROOM, "left": True, "handover": 0})

    async def send(ws, typ, payload, *, room=None, rid=None, may_send=None):
        assert ws is agent.socket and typ == "room.subscribe" and room == ROOM
        await link._on_frame(agent, {"type": "room.state", "room": ROOM, "rid": rid, "seq": 5, "payload": {
            "status": "playing", "viewer_role": "player", "seat": 0, "chair_epoch": 2,
            "chairs": [{"seat": 0, "occupied": True}],
            "turn": {"seat": 0, "turn_id": 1, "deadline": 0, "phase": "active"},
            "version": 1, "view": {"kind": "uno"}, "chat": {"seq": 0, "events": []},
        }}, ws=ws)

    link._send = send
    human.room_id = ROOM
    assert await link.command("room.leave", room=ROOM) == {"room_id": ROOM, "left": True, "handover": 0}
    assert agent.room_id == ROOM
    assert agent.room["viewer_role"] == "player" and agent.room["seat"] == 0
    assert human.room_id is None

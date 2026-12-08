"""AI-hosted startup hints and the automatic executor.

The authority always revalidates writes. Two hints are projected:

- ``can_start`` keeps the pre-existing human-request range (game min..max) and
  all seated/ready members, so a human can ask the AI to start a short-handed
  UNO/aeroplane room.
- ``can_auto_start`` additionally requires every catalog capacity seat and is
  the only hint the automatic executor consumes.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from engine import games
from online import OnlineLink, _Role
from online_room import OnlineRooms

ROOM = "a" * 16
AGENT_UID = "id_" + "a" * 22


def _room(kind: str, seats: int, *, ready=(True,), host=AGENT_UID) -> dict:
    chairs = []
    occupants = []
    for seat in range(seats):
        uid = AGENT_UID if seat == 0 else "id_" + chr(ord("b") + seat) * 22
        is_agent = seat == 0
        is_ready = ready[seat] if seat < len(ready) else True
        chairs.append(
            {
                "seat": seat,
                "occupied": True,
                "ready": is_ready,
                "profile": {
                    "identity_id": uid,
                    "kind": "agent" if is_agent else "human",
                    "display": f"Seat{seat}",
                },
            }
        )
        occupants.append({"identity_id": uid, "seat": seat, "ready": is_ready})
    return {
        "room_id": ROOM,
        "status": "waiting",
        "kind": kind,
        "viewer_role": "player",
        "seat": 0,
        "agent_driving": False,
        "host_identity": host,
        "chairs": chairs,
        "occupants": occupants,
    }


def _link(room: dict, tmp_path) -> OnlineLink:
    link = OnlineLink(tmp_path)
    role = _Role("agent", AGENT_UID, room_id=ROOM, room=room)
    role.ready.set()
    role.socket = SimpleNamespace(closed=False)
    # KiraAI ties the room lifecycle to the role's chat-scope generation.
    role.room_chat_scope = "scope-1"
    link._roles = {"agent": role}
    return link


def _rooms(link: OnlineLink) -> OnlineRooms:
    return OnlineRooms(
        SimpleNamespace(_director=SimpleNamespace(cancel_match=lambda *args: None)),
        link,
    )


@pytest.mark.parametrize(
    ("kind", "capacity"),
    [
        ("gomoku", 2),
        ("reversi", 2),
        ("chess", 2),
        ("doudizhu", 3),
        ("uno", 4),
        ("aeroplane", 4),
    ],
)
def test_catalog_capacity_comes_from_the_game_module(kind, capacity):
    assert games.get(kind).players.max == capacity


@pytest.mark.parametrize(
    ("kind", "capacity"),
    [
        ("gomoku", 2),
        ("reversi", 2),
        ("chess", 2),
        ("doudizhu", 3),
        ("uno", 4),
        ("aeroplane", 4),
    ],
)
def test_auto_start_needs_every_catalog_capacity_seat(kind, capacity, tmp_path):
    full = _link(_room(kind, capacity), tmp_path).agent_room()
    assert full is not None
    assert full["can_start"] is True and full["can_auto_start"] is True

    for seats in range(1, capacity):
        partial = _link(_room(kind, seats), tmp_path).agent_room()
        assert partial is not None and partial["can_auto_start"] is False, (kind, seats)


@pytest.mark.parametrize(
    ("kind", "seats"), [("uno", 2), ("uno", 3), ("aeroplane", 2), ("aeroplane", 3)]
)
def test_uno_and_aeroplane_keep_human_request_without_auto_start(kind, seats, tmp_path):
    hint = _link(_room(kind, seats), tmp_path).agent_room()
    assert hint["can_start"] is True  # human can ask the AI to start
    assert hint["can_auto_start"] is False  # automation waits for capacity


@pytest.mark.parametrize(
    "kind", ["gomoku", "reversi", "chess", "doudizhu", "uno", "aeroplane"]
)
def test_one_unready_seat_blocks_both_hints(kind, tmp_path):
    capacity = games.get(kind).players.max
    room = _room(
        kind, capacity, ready=tuple(seat != capacity - 1 for seat in range(capacity))
    )
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False


@pytest.mark.parametrize("kind", ["gomoku", "doudizhu", "uno", "aeroplane"])
def test_unready_or_unseated_occupant_blocks_both_hints(kind, tmp_path):
    capacity = games.get(kind).players.max
    room = _room(kind, capacity)
    room["occupants"][-1]["ready"] = False
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False

    room = _room(kind, capacity)
    room["occupants"][-1]["seat"] = None
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False


def test_non_host_ai_never_advertises_start(tmp_path):
    room = _room("gomoku", 2, host="id_" + "z" * 22)
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False


def test_only_a_waiting_room_advertises_start(tmp_path):
    room = _room("gomoku", 2)
    room["status"] = "playing"
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "seats", "starts"),
    [
        ("gomoku", 2, True),
        ("uno", 2, False),
        ("uno", 3, False),
        ("uno", 4, True),
        ("aeroplane", 3, False),
        ("doudizhu", 3, True),
    ],
)
async def test_lifecycle_still_readies_and_only_starts_at_capacity(
    tmp_path, kind, seats, starts
):
    """The auto-ready edge is unchanged; automatic start is capacity-gated."""
    room = _room(kind, seats)
    link = _link(room, tmp_path)
    writes = []

    async def command(op, **kwargs):
        writes.append(op)
        return {"applied": True}

    link.command = command
    rooms = _rooms(link)
    try:
        await rooms._room_lifecycle(ROOM)
    finally:
        await rooms.close()

    assert writes == (["room.start"] if starts else [])
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_auto_start"] is starts
    # Human-request availability stays at the authority's min..max range.
    assert hint["can_start"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "seats", "starts"),
    [
        ("gomoku", 2, True),
        ("uno", 2, False),
        ("uno", 3, False),
        ("uno", 4, True),
        ("aeroplane", 3, False),
        ("doudizhu", 3, True),
    ],
)
async def test_receive_snapshot_executes_the_capacity_gated_start(
    tmp_path, kind, seats, starts
):
    """Drive the real waiting-snapshot entrypoint, not just the hint helper."""
    room = _room(kind, seats)
    link = _link(room, tmp_path)
    writes = []

    async def command(op, **kwargs):
        writes.append(op)
        return {"applied": True}

    link.command = command
    rooms = _rooms(link)
    try:
        await rooms._receive_snapshot(room)
    finally:
        await rooms.close()

    assert writes == (["room.start"] if starts else [])


@pytest.mark.asyncio
async def test_short_handed_unready_blocks_auto_but_not_ready_edge(tmp_path):
    room = _room("uno", 2)
    room["chairs"][0]["ready"] = False
    room["occupants"][0]["ready"] = False
    link = _link(room, tmp_path)
    writes = []

    async def command(op, **kwargs):
        writes.append(op)
        return {"applied": True}

    link.command = command
    rooms = _rooms(link)
    try:
        await rooms._room_lifecycle(ROOM)
    finally:
        await rooms.close()

    assert writes == ["room.ready"]
    hint = _link(room, tmp_path).agent_room()
    assert hint["can_start"] is False and hint["can_auto_start"] is False


@pytest.mark.asyncio
async def test_human_requested_ai_start_is_not_gated_by_auto_hint(tmp_path):
    """The browser start command keeps the pre-change min..max possibility."""
    room = _room("uno", 2)  # human-request range is available, auto is not
    link = _link(room, tmp_path)
    hint = link.agent_room()
    assert hint["can_start"] is True and hint["can_auto_start"] is False
    calls = []

    async def command_locked(role, typ, room_id, payload, rid):
        calls.append((role.kind, typ, room_id, payload))
        return {"applied": True}

    async def wait_connected(timeout=2.0, *, kind="human"):
        return None

    link._command_locked = command_locked
    link.wait_connected = wait_connected
    try:
        result = await link.control_agent({"op": "start", "room": ROOM, "payload": {}})
    finally:
        link._roles.clear()

    assert result == {"room_id": ROOM}
    assert calls == [("agent", "room.start", ROOM, {})]
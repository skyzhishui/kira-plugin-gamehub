"""The agent reads its own room's move log through the real ``command`` gate.

``agent_observation`` calls ``room.move.history`` with ``kind="agent"``. That
read-only capability must be open to the agent, while spectating, takeover,
seat transfer and every other public command remain human-only. These tests use
a fake transport to record requests and verify the role, connection and
current-room gates plus human compatibility.
"""

import asyncio
import time

import pytest
from engine import (
    NewMatchOptions,
    NewSeat,
    create_match,
    view_match,
)
from observation import observation_text
from online import OnlineError, OnlineLink, _Role

ROOM = "abcdefghijklmnop"
OTHER_ROOM = "ponmlkjihgfedcba"
HUMAN, AGENT = ("id_" + letter * 22 for letter in "ha")

PAGE = {
    "moves": [
        {"seq": 2, "seat": 0, "action": "move", "move": "H8", "t": 103},
        {
            "seq": 3,
            "seat": 1,
            "action": "move",
            "move": "S7 H7 C7 D7",
            "cards": ["S7", "H7", "C7", "D7"],
            "t": 104,
        },
        {"seq": 4, "seat": 1, "action": "resign", "move": None, "t": 105},
    ],
    "truncated": False,
    "next": 4,
}


class Socket:
    closed = False

    async def close(self):
        self.closed = True

    async def send_json(self, frame):  # pragma: no cover - reads never send frames
        raise AssertionError("room.move.history is a read")


def make_link(tmp_path):
    link = OnlineLink(tmp_path)
    human, agent = (
        _Role("human", HUMAN, socket=Socket()),
        _Role("agent", AGENT, socket=Socket()),
    )
    for role in (human, agent):
        role.ready.set()
    link._roles = {role.kind: role for role in (human, agent)}
    return link, human, agent


def hold_room(role, *, status="playing", room=ROOM):
    role.room_id = room
    role.room = {
        "room_id": room,
        "status": status,
        "viewer_role": "player",
        "seat": 0,
        "chair_epoch": 1,
    }


def capture(link, page=None):
    """Fake transport: record requests and never reach HTTP."""
    seen = []

    async def request(
        role, path, *, body=None, rid=None, query=None, before_send=None, raw_body=None
    ):
        seen.append((role.kind, path, body, query))
        return dict(page if page is not None else PAGE)

    link._request = request
    return seen


@pytest.mark.asyncio
async def test_agent_reads_its_own_room_history_through_command(tmp_path):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    seen = capture(link)

    page = await link.command(
        "room.move.history", room=ROOM, payload={"since": 3}, kind="agent"
    )

    assert page == PAGE
    assert seen == [("agent", f"/v1/rooms/{ROOM}/moves", None, {"since": 3})]


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["waiting", "playing", "settled", "archived"])
async def test_agent_may_replay_every_status_its_room_can_hold(tmp_path, status):
    link, _, agent = make_link(tmp_path)
    hold_room(agent, status=status)
    seen = capture(link)

    assert (
        await link.command(
            "room.move.history", room=ROOM, payload={"since": 0}, kind="agent"
        )
    )["next"] == 4
    assert seen == [("agent", f"/v1/rooms/{ROOM}/moves", None, {"since": 0})]


@pytest.mark.asyncio
@pytest.mark.parametrize("where", ["other_room", "no_room", "unknown_status"])
async def test_agent_cannot_read_a_room_it_does_not_hold(tmp_path, where):
    link, _, agent = make_link(tmp_path)
    if where == "other_room":
        hold_room(agent, room=OTHER_ROOM)
    elif where == "no_room":
        agent.room_id, agent.room = None, None
    else:
        hold_room(agent, status="")
    seen = capture(link)

    with pytest.raises(OnlineError, match="not_in_room") as raised:
        await link.command(
            "room.move.history", room=ROOM, payload={"since": 0}, kind="agent"
        )
    assert raised.value.status == 409
    assert seen == []


@pytest.mark.asyncio
@pytest.mark.parametrize("disconnected", ["not_ready", "closed_socket"])
async def test_agent_history_keeps_the_connection_gate(tmp_path, disconnected):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    if disconnected == "not_ready":
        agent.ready.clear()
    else:
        agent.socket.closed = True
    seen = capture(link)

    with pytest.raises(OnlineError, match="not_connected") as raised:
        await link.command(
            "room.move.history", room=ROOM, payload={"since": 0}, kind="agent"
        )
    assert raised.value.status == 503
    assert seen == []


@pytest.mark.asyncio
async def test_bad_since_is_rejected_for_agent_before_any_request(tmp_path):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    seen = capture(link)

    with pytest.raises(OnlineError, match="invalid_request"):
        await link.command(
            "room.move.history",
            room=ROOM,
            payload={"since": 3, "seat": 0},
            kind="agent",
        )
    assert seen == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("typ", "room"),
    [
        ("room.takeover", ROOM),
        ("room.seat.transfer", ROOM),
        ("spectate.subscribe", ROOM),
        ("spectate.unsubscribe", None),
    ],
)
async def test_other_public_commands_remain_human_only(tmp_path, typ, room):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    seen = capture(link)

    with pytest.raises(OnlineError, match="forbidden") as raised:
        await link.command(typ, room=room, kind="agent")
    assert raised.value.status == 403
    assert seen == []


@pytest.mark.asyncio
async def test_human_history_stays_compatible_after_the_shared_helper(tmp_path):
    link, human, _ = make_link(tmp_path)
    hold_room(human)
    seen = capture(link)

    assert (
        await link.command("room.move.history", room=ROOM, payload={"since": 2}) == PAGE
    )
    assert seen == [("human", f"/v1/rooms/{ROOM}/moves", None, {"since": 2})]


@pytest.mark.asyncio
async def test_human_spectator_reads_only_the_watched_room(tmp_path):
    link, human, _ = make_link(tmp_path)
    human.spectator_id = ROOM
    human.spectator = {"room_id": ROOM, "status": "playing"}
    seen = capture(link)

    assert (
        await link.command("room.move.history", room=ROOM, payload={"since": 0}) == PAGE
    )
    with pytest.raises(OnlineError, match="spectator_readonly"):
        await link.command("room.move.history", room=OTHER_ROOM)
    assert len(seen) == 1


def _snapshot(version=14):
    match = create_match(
        NewMatchOptions(
            id="observation-test",
            kind="gomoku",
            now=1,
            seed=42,
            seats=[
                NewSeat(kind="human", name="玩家1", joined=True, token="SECRET"),
                NewSeat(kind="human", name="玩家2", joined=True, token="SECRET"),
            ],
        )
    )
    return {
        "room_id": ROOM,
        "kind": match.kind,
        "version": version,
        "status": "playing",
        "view": view_match(match, 0)["view"],
        "turn": {"seat": 0},
        "outcome": None,
        "chairs": [
            {
                "seat": 0,
                "occupied": True,
                "profile": {"display": "玩家1", "kind": "human"},
            },
            {
                "seat": 1,
                "occupied": True,
                "profile": {"display": "玩家2", "kind": "human"},
            },
        ],
    }


@pytest.mark.asyncio
async def test_agent_observation_reads_through_the_real_command_path(tmp_path):
    link, _, agent = make_link(tmp_path)
    agent.room_id = ROOM
    agent.room = _snapshot(version=14)
    seen = capture(
        link,
        page={
            "moves": [
                {"seq": i, "seat": i % 2, "action": "move", "move": f"A{i}", "t": 1}
                for i in range(3, 17)
            ],
            "truncated": False,
            "next": 16,
        },
    )

    observation = await link.agent_observation()

    assert seen == [("agent", f"/v1/rooms/{ROOM}/moves", None, {"since": 3})]
    assert [row["move"] for row in observation["log"]] == [
        f"A{i}" for i in range(5, 15)
    ]


@pytest.mark.asyncio
async def test_agent_observation_keeps_public_board_on_history_protocol_error(tmp_path):
    link, _, agent = make_link(tmp_path)
    agent.room_id = ROOM
    agent.room = _snapshot()
    agent.room["view"]["private_canary"] = "SECRET_PRIVATE"
    seen = capture(link, page={"moves": None})

    observation = await link.agent_observation()

    assert seen == [("agent", f"/v1/rooms/{ROOM}/moves", None, {"since": 3})]
    assert observation["view"]["cells"] == agent.room["view"]["cells"]
    assert "private_canary" not in observation["view"]
    assert "log" not in observation
    text = observation_text(observation)
    assert "完整公开局面" in text
    assert "动作记录暂不可用" in text
    assert "暂无动作记录" not in text


@pytest.mark.asyncio
async def test_agent_observation_distinguishes_successful_empty_history(tmp_path):
    link, _, agent = make_link(tmp_path)
    agent.room_id = ROOM
    agent.room = _snapshot()
    capture(link, page={"moves": []})

    observation = await link.agent_observation()

    assert observation["log"] == []
    assert "暂无动作记录" in observation_text(observation)
    assert "动作记录暂不可用" not in observation_text(observation)


@pytest.mark.asyncio
async def test_history_bad_cards_preserves_board_and_valid_actions(tmp_path):
    link, _, agent = make_link(tmp_path)
    agent.room_id, agent.room = ROOM, _snapshot()
    capture(
        link,
        page={
            "moves": [
                {
                    "seq": 1,
                    "seat": 0,
                    "action": "move",
                    "move": "H8",
                    "cards": ["invalid"],
                },
                {"seq": 2, "seat": 1, "action": "move", "move": "H9", "cards": ["S7"]},
            ]
        },
    )
    observation = await link.agent_observation()
    assert observation["view"]["cells"] == agent.room["view"]["cells"]
    assert [row["move"] for row in observation["log"]] == ["H8", "H9"]
    assert "cards" not in observation["log"][0]
    assert observation["log"][1]["cards"] == ["S7"]


@pytest.mark.asyncio
async def test_pending_history_does_not_hold_write_gate_and_rechecks_room(tmp_path):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    entered, release = asyncio.Event(), asyncio.Event()

    async def request(*args, **kwargs):
        entered.set()
        await release.wait()
        return PAGE

    link._request = request
    task = asyncio.create_task(
        link.command("room.move.history", room=ROOM, kind="agent")
    )
    try:
        await asyncio.wait_for(entered.wait(), 1)
        await asyncio.wait_for(link._gate.acquire(), 1)
        link._gate.release()
        hold_room(agent, room=OTHER_ROOM)
        release.set()
        with pytest.raises(OnlineError, match="not_in_room"):
            await task
    finally:
        release.set()
        if not task.done():
            task.cancel()


@pytest.mark.asyncio
async def test_move_sends_while_history_is_pending_and_expired_move_still_fails(
    tmp_path,
):
    link, _, agent = make_link(tmp_path)
    hold_room(agent)
    agent.room.update(
        seat=0,
        chair_epoch=7,
        version=4,
        turn={"seat": 0, "turn_id": 4, "phase": "active", "deadline": time.time() + 60},
    )
    link.agent_move_mode = lambda _: "own"
    entered, release = asyncio.Event(), asyncio.Event()
    writes = []

    async def request(role, path, **kwargs):
        if path.endswith("/moves"):
            entered.set()
            await release.wait()
            return PAGE
        kwargs["before_send"]()
        writes.append(path)
        return {"applied": True}

    link._request = request
    history = asyncio.create_task(
        link.command("room.move.history", room=ROOM, kind="agent")
    )
    action = {
        "seat": 0,
        "expected_chair_epoch": 7,
        "expected_version": 4,
        "turn_id": 4,
        "action": {"type": "move", "move": "H8"},
    }
    try:
        await asyncio.wait_for(entered.wait(), 1)
        assert await asyncio.wait_for(
            link.command("room.action", room=ROOM, kind="agent", payload=action), 1
        ) == {"applied": True}
        assert not history.done()
        agent.room["turn"]["deadline"] = time.time() - 1
        with pytest.raises(OnlineError, match="fence_lost"):
            await link.command("room.action", room=ROOM, kind="agent", payload=action)
        assert writes == [f"/v1/rooms/{ROOM}/actions"]
    finally:
        release.set()
        await history


@pytest.mark.asyncio
async def test_agent_observation_propagates_history_cancellation(tmp_path):
    link, _, agent = make_link(tmp_path)
    agent.room_id = ROOM
    agent.room = _snapshot()

    async def request(*args, **kwargs):
        raise asyncio.CancelledError

    link._request = request

    with pytest.raises(asyncio.CancelledError):
        await link.agent_observation()


@pytest.mark.asyncio
async def test_agent_observation_discards_old_board_if_room_changes_and_history_fails(
    tmp_path,
):
    link, _, agent = make_link(tmp_path)
    agent.room_id = ROOM
    agent.room = _snapshot()

    async def request(*args, **kwargs):
        hold_room(agent, room=OTHER_ROOM)
        raise OnlineError("remote_unavailable", 502)

    link._request = request

    with pytest.raises(OnlineError, match="not_in_room") as raised:
        await link.agent_observation()
    assert raised.value.status == 409

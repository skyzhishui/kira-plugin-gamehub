"""room.move.history：走子日志回补的翻译层（假传输，不打真实服务端）。

浏览器只说 `{since}`；插件把它翻成 `GET /v1/rooms/{id}/moves?since=`，
与 room.chat.history 同一套公开命令先例。读操作在终局之后仍然开放
（settled/archived/abandoned 回放是重点），鉴权与状态由服务端裁决、错误透传。
"""

import asyncio
import time
from types import SimpleNamespace

import pytest

from online import OnlineError, OnlineLink, _Role

ROOM = "abcdefghijklmnop"
OTHER_ROOM = "ponmlkjihgfedcba"
HUMAN, AGENT = ("id_" + letter * 22 for letter in "ha")

PAGE = {
    "moves": [
        {"seq": 2, "seat": 0, "action": "move", "move": "H8", "t": 103},
        {"seq": 3, "seat": 0, "action": "move", "move": "S7 H7 C7 D7", "cards": ["S7", "H7", "C7", "D7"], "t": 104},
        {"seq": 4, "seat": 1, "action": "resign", "move": None, "t": 105},
    ],
    "truncated": False,
    "next": 4,
}


def make_link(tmp_path):
    link = OnlineLink(tmp_path)
    human = _Role("human", HUMAN, socket=SimpleNamespace(closed=False))
    agent = _Role("agent", AGENT, socket=SimpleNamespace(closed=False))
    for role in (human, agent):
        role.ready.set()
    link._roles = {role.kind: role for role in (human, agent)}
    return link, human, agent


def seat_room(human, *, status="playing", room=ROOM):
    human.room_id = room
    human.room = {"room_id": room, "status": status, "viewer_role": "player", "seat": 0, "chair_epoch": 1}


def capture(link, page=None):
    """假传输：只记录读请求，绝不落到 HTTP。"""
    seen = []

    async def request(role, path, *, body=None, rid=None, query=None, before_send=None, raw_body=None):
        seen.append((role.kind, path, body, query))
        return dict(page if page is not None else PAGE)

    link._request = request
    return seen


@pytest.mark.asyncio
async def test_history_translates_to_the_public_moves_endpoint(tmp_path):
    link, human, _ = make_link(tmp_path)
    seat_room(human)
    seen = capture(link)
    page = await link.command("room.move.history", room=ROOM, payload={"since": 3})
    assert seen == [("human", f"/v1/rooms/{ROOM}/moves", None, {"since": 3})]
    assert page == PAGE


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["waiting", "starting", "playing", "settled", "archived", "abandoned"])
async def test_any_known_room_status_may_be_replayed(tmp_path, status):
    """终局后仍要能看记录：门禁只要求「这间房还在本会话里」。"""
    link, human, _ = make_link(tmp_path)
    seat_room(human, status=status)
    seen = capture(link)
    assert (await link.command("room.move.history", room=ROOM, payload={}))["next"] == 4
    assert seen and seen[0][3] == {"since": 0}


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    {"since": -1}, {"since": 1.5}, {"since": "3"}, {"since": True}, {"since": 1 << 63},
    {"since": 2, "seat": 0}, {"since": 2, "extra": "x"},
])
async def test_bad_since_is_rejected_before_any_request(tmp_path, payload):
    link, human, _ = make_link(tmp_path)
    seat_room(human)
    seen = capture(link)
    with pytest.raises(OnlineError, match="invalid_request"):
        await link.command("room.move.history", room=ROOM, payload=payload)
    assert seen == []


@pytest.mark.asyncio
async def test_largest_legal_cursor_is_translated(tmp_path):
    link, human, _ = make_link(tmp_path)
    seat_room(human)
    seen = capture(link)
    await link.command("room.move.history", room=ROOM, payload={"since": (1 << 63) - 1})
    assert seen and seen[0][3] == {"since": (1 << 63) - 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("where", ["other_room", "no_room", "unknown_status"])
async def test_rooms_this_link_does_not_hold_are_refused(tmp_path, where):
    link, human, _ = make_link(tmp_path)
    if where == "other_room":
        seat_room(human, room=OTHER_ROOM)
    elif where == "no_room":
        human.room_id, human.room = None, None
    else:
        seat_room(human, status="")
    seen = capture(link)
    with pytest.raises(OnlineError, match="not_in_room"):
        await link.command("room.move.history", room=ROOM, payload={"since": 0})
    assert seen == []


@pytest.mark.asyncio
async def test_spectators_can_read_deciding_move_but_cannot_play(tmp_path):
    link, human, _ = make_link(tmp_path)
    human.spectator_id = ROOM
    human.spectator = {"room_id": ROOM, "status": "settled"}
    seen = capture(link)
    assert await link.command("room.move.history", room=ROOM, payload={"since": 0}) == PAGE
    with pytest.raises(OnlineError, match="spectator_readonly"):
        await link.command("room.action", room=ROOM, payload={})
    assert seen == [("human", f"/v1/rooms/{ROOM}/moves", None, {"since": 0})]


@pytest.mark.asyncio
async def test_authority_errors_pass_through_untouched(tmp_path):
    link, human, _ = make_link(tmp_path)
    seat_room(human, status="archived")

    async def request(*args, **kwargs):
        raise OnlineError("room_not_found", 404)

    link._request = request
    with pytest.raises(OnlineError, match="room_not_found") as raised:
        await link.command("room.move.history", room=ROOM, payload={"since": 0})
    assert raised.value.status == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("page", [
    [], {"moves": "nope"}, {"moves": [], "next": -1}, {"moves": [], "next": True}, {"moves": [], "next": 1.5},
])
async def test_malformed_pages_are_remote_protocol(tmp_path, page):
    link, human, _ = make_link(tmp_path)
    seat_room(human)
    capture(link, page=page)
    with pytest.raises(OnlineError, match="remote_protocol"):
        await link.command("room.move.history", room=ROOM, payload={"since": 0})


@pytest.mark.asyncio
async def test_empty_first_page_keeps_the_null_cursor(tmp_path):
    link, human, _ = make_link(tmp_path)
    seat_room(human, status="settled")
    capture(link, page={"moves": [], "truncated": False, "next": None})
    assert await link.command("room.move.history", room=ROOM, payload={"since": 0}) == {
        "moves": [], "truncated": False, "next": None,
    }


@pytest.mark.asyncio
async def test_spectator_chat_history_stays_readable_after_settlement(tmp_path):
    link, human, _ = make_link(tmp_path)
    human.spectator_id = ROOM
    human.spectator = {"room_id": ROOM, "status": "settled"}
    seen = capture(link, page={"seq": 0, "events": []})
    assert (await link.command("room.chat.history", room=ROOM, payload={"since": 0}))["events"] == []
    assert seen == [("human", f"/v1/rooms/{ROOM}/chat", None, {"since": 0})]


@pytest.mark.asyncio
async def test_driver_announcement_parks_until_the_paired_agent_is_ready(tmp_path):
    """Turning delegation on before the agent reconnects must not drop the hint."""
    import asyncio

    link, human, agent = make_link(tmp_path)
    agent.ready.clear()
    sent = []

    async def command(role, typ, payload, room, rid):
        sent.append((role.kind, typ, payload))
        return {}

    link._socket_command = command
    link._publish_driver(ROOM, (ROOM, 0, 1), True)
    await asyncio.sleep(0.05)
    assert sent == [], "no executor yet: keep the hint parked, do not publish a ghost AI"
    agent.ready.set()
    link._flush_driver()
    await asyncio.sleep(0.05)
    assert sent == [("human", "room.driver",
                     {"seat": 0, "expected_chair_epoch": 1, "driving": True})]

    # An older cancelled loop must not clear the replacement loop's marker.
    link._driver_wanted[ROOM] = ((ROOM, 0, 1), False)
    link._start_driver_loop(ROOM)
    replacement = link._driver_current[ROOM]
    stale = asyncio.create_task(asyncio.sleep(0))
    link._driver_done(ROOM, stale)
    assert link._driver_current.get(ROOM) is replacement
    replacement.cancel()
    await asyncio.gather(replacement, return_exceptions=True)


@pytest.mark.asyncio
async def test_driver_retry_budget_resets_for_a_new_target_and_parks_on_exhaustion(tmp_path):
    """A newer toggle gets a fresh retry budget; exhausted retries stay pending."""
    link, human, _ = make_link(tmp_path)
    attempts = []

    async def command(role, typ, payload, room, rid):
        attempts.append(payload["driving"])
        raise RuntimeError("transient socket failure")

    link._socket_command = command
    link._publish_driver(ROOM, (ROOM, 0, 1), True)
    await asyncio.sleep(0.65)  # first target has already failed once or twice
    link._publish_driver(ROOM, (ROOM, 2, 1), False)
    deadline = time.monotonic() + 4
    while ROOM not in link._driver_parked and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    assert ROOM in link._driver_parked, "exhausted retries must park the last target"
    assert attempts[-3:] == [False, False, False], "new target gets three attempts, not one"
    assert link._driver_wanted.get(ROOM) == ((ROOM, 2, 1), False)


@pytest.mark.asyncio
async def test_driver_new_target_during_final_attempt_is_not_parked(tmp_path):
    """A newer toggle arriving mid-final-retry restarts at once, without a ready edge."""
    link, _, _ = make_link(tmp_path)
    attempts = []

    async def command(role, typ, payload, room, rid):
        attempts.append(payload["driving"])
        if len(attempts) == 3:
            link._publish_driver(ROOM, (ROOM, 4, 1), False)
        raise RuntimeError("transient socket failure")

    link._socket_command = command
    link._publish_driver(ROOM, (ROOM, 0, 1), True)
    deadline = time.monotonic() + 5
    while len(attempts) < 4 and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    assert attempts[:4] == [True, True, True, False], attempts
    assert ROOM not in link._driver_parked, "a newer target must not wait for a ready edge"
    task = link._driver_current.get(ROOM)
    if task is not None:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

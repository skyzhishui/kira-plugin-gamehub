"""The online session calls the same director and play surface as local games."""

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from director import TurnDirector
from engine import games
from engine.types import CreateContext
from online_room import OnlineRooms, room_session_id


def snapshot(delegate=False):
    module = games.get("gomoku")
    state = module.create(CreateContext(seed=7, players=2))
    view = json.loads(json.dumps(module.view(state, 0)))
    view["kind"] = "gomoku"
    return {"room_id": "a" * 16, "status": "playing", "seat": 0, "chair_epoch": 3,
            "version": 1, "delegate": delegate, "view": view,
            "turn": {"turn_id": 1, "seat": 0, "phase": "active", "deadline": time.time() + 60},
            "chairs": [{"seat": i, "profile": {"display": f"Player{i}"}} for i in range(2)]}


class Link:
    def __init__(self, room):
        self.room, self.writes = room, []
        self.lifecycle = None

    def role_view(self, kind):
        return self.room

    def agent_room(self):
        return self.lifecycle

    def agent_move_mode(self, room):
        return "delegate" if room.get("delegate") else "own"

    async def command(self, command, **kwargs):
        if command == "room.move.history":
            return {"moves": []}
        if command in ("room.ready", "room.start"):
            self.writes.append((command, kwargs))
            return {"applied": True}
        kwargs["on_agent_dispatch"]()
        self.writes.append((command, kwargs))
        return {"applied": True}


@pytest.mark.asyncio
@pytest.mark.parametrize("delegate", [False, True])
async def test_online_uses_shared_director_and_independent_session(delegate):
    data = snapshot(delegate)
    plugin = SimpleNamespace(stopping=False, settings=SimpleNamespace(), rooms=None,
                             ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=AsyncMock())))
    director = TurnDirector(plugin)
    plugin._director = director
    notices = []

    async def notice(grant, room):
        notices.append(grant)

    director._run_turn = notice
    link = Link(data)
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        await asyncio.sleep(0)
        grant = director.grant_of(data["room_id"])
        assert grant.session_id == room_session_id(data["room_id"])
        assert grant.kind == ("delegated_human" if delegate else "nori_turn")
        from context import build_game_state_context
        block = build_game_state_context(plugin, grant.session_id, match_id=grant.match_id)
        assert block and "未提供完整局面" not in block
        await online._receive(data)
        await asyncio.sleep(0)
        assert len(notices) == 1
        assert (await director.submit_play(grant.match_id, grant.key, "H8")).ok
        assert len(link.writes) == 1
        assert not (await director.submit_play(grant.match_id, grant.key, "H9")).ok
        assert len(link.writes) == 1
    finally:
        await online.close()
        await director.stop()


@pytest.mark.asyncio
async def test_notice_enters_online_session_with_shared_play_surface():
    from core.chat.session import Session
    from host.session import adapter_info
    from host.notices import send_notice
    from host.group_chat import route_group_message

    data = snapshot()
    sid = room_session_id(data["room_id"])
    session = Session(adapter_name="gamehub", session_type="gm", session_id="onlineroom-" + data["room_id"])
    link = Link(data)
    link.agent_room_chat_scope = lambda room: "connection-1"
    link.room_chat_scope = lambda room: None
    plugin = SimpleNamespace(online_link=link, settings=SimpleNamespace(), ctx=SimpleNamespace(
        session_mgr=SimpleNamespace(resolve_session=lambda _: session), publish_notice=AsyncMock(),
        adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())),
        event_bus=SimpleNamespace(publish=AsyncMock())))
    from host.remote_chat import OnlineChat, remote_scope
    plugin._online_chat = OnlineChat(plugin)
    assert await send_notice(plugin, sid, "行动通知", match_id=data["room_id"])
    event = plugin.ctx.event_bus.publish.await_args.args[0]
    assert str(event.session) == sid
    assert event.is_notice and remote_scope(event).room == data["room_id"]
    await route_group_message(plugin, event)
    assert event.process_strategy == "flush"


def waiting(status="waiting"):
    return {"room_id": "a" * 16, "status": status, "seat": None, "version": 1, "view": {},
            "chairs": [], "turn": {}}


@pytest.mark.asyncio
async def test_ai_auto_readies_and_owner_auto_starts_when_ready():
    data = waiting()
    plugin = SimpleNamespace(stopping=False, settings=SimpleNamespace(), rooms=None,
                             ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=AsyncMock())))
    director = TurnDirector(plugin)
    plugin._director = director
    link = Link(data)
    link.lifecycle = {"id": data["room_id"], "status": "waiting", "owned": True, "ready": False, "can_start": False}
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        assert link.writes == [("room.ready", {"room": data["room_id"], "payload": {"ready": True}, "kind": "agent"})]
        link.lifecycle = {"id": data["room_id"], "status": "waiting", "owned": True, "ready": True, "can_start": True}
        await online._receive(data)
        assert link.writes[-1] == ("room.start", {"room": data["room_id"], "payload": {}, "kind": "agent"})
    finally:
        await online.close()
        await director.stop()


@pytest.mark.asyncio
async def test_non_owner_ai_readies_but_never_starts():
    data = waiting()
    plugin = SimpleNamespace(stopping=False, settings=SimpleNamespace(), rooms=None,
                             ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=AsyncMock())))
    director = TurnDirector(plugin)
    plugin._director = director
    link = Link(data)
    link.lifecycle = {"id": data["room_id"], "status": "waiting", "owned": False, "ready": True, "can_start": True}
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        assert link.writes == []
    finally:
        await online.close()
        await director.stop()


def test_opponent_seat_shows_the_driving_agent_not_the_absent_human():
    from online_room import OnlineRoom

    data = snapshot(delegate=True)
    own, opp = data["seat"], 1 - data["seat"]
    data["chairs"][opp]["delegate_profile"] = {"identity_id": "id_" + "d" * 22,
                                               "kind": "agent", "display": "对面 AI"}
    data["chairs"][own]["profile"]["kind"] = "human"
    data["chairs"][own]["delegate_profile"] = {"identity_id": "id_" + "e" * 22,
                                               "kind": "agent", "display": "本机 AI"}
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert room.match.seats[opp].name == "对面 AI"
    assert room.match.seats[opp].kind == "ai"
    assert room.match.seats[own].name == f"Player{own}"
    assert room.match.seats[own].kind == "human"


def test_driver_name_wins_even_if_occupants_restate_the_same_seat():
    from online_room import OnlineRoom

    data = snapshot()
    opp = 1 - data["seat"]
    data["chairs"][opp]["delegate_profile"] = {"identity_id": "id_" + "d" * 22,
                                               "kind": "agent", "display": "对面 AI"}
    data["occupants"] = [
        {"seat": opp, "profile": {"identity_id": "id_" + "o" * 22,
                                  "kind": "human", "display": "不在场的人类"}},
    ]
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert room.match.seats[opp].name == "对面 AI"
    assert room.match.seats[opp].kind == "ai"


def test_anonymous_occupied_chair_keeps_its_seat_name():
    from online_room import OnlineRoom

    data = snapshot()
    data["view"]["players"] = [None]  # A partial view must not shrink the chair list.
    data["chairs"][1] = {"seat": 1, "occupied": True,
                        "delegate_profile": {"kind": "agent", "display": "  "}}
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert room.match.seats[1].name == "座位1"
    assert room.match.seats[1].kind == "human"

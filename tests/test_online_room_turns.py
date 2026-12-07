"""The online session calls the same director and play surface as local games."""

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from context import build_game_state_context
from director import TurnDirector, build_turn_notice
from engine import games
from engine.games.chess.rules import chess_from_fen
from engine.types import CreateContext
from host.session import ONLINE_ROOM_GROUP, ONLINE_ROOM_SID, ensure_online_room_session
from online_room import OnlineRoom, OnlineRooms, room_session_id


def snapshot(teammate=False):
    module = games.get("gomoku")
    state = module.create(CreateContext(seed=7, players=2))
    view = json.loads(json.dumps(module.view(state, 0)))
    view["kind"] = "gomoku"
    return {"room_id": "a" * 16, "status": "playing", "seat": 0, "chair_epoch": 3,
            "version": 1, "agent_driving": True, "view": view,
            "turn": {"turn_id": 1, "seat": 0, "phase": "active", "deadline": time.time() + 60},
            "chairs": [{"seat": 0, "profile": {"display": "Player0", "kind": "human" if teammate else "agent"}},
                       {"seat": 1, "profile": {"display": "Player1", "kind": "human"}}]}


class Link:
    def __init__(self, room):
        self.room, self.writes = room, []
        self.lifecycle = None
        self.generation = "agent-1"
        self.control_revision = 0

    def role_view(self, kind):
        return self.room

    def agent_room(self):
        return self.lifecycle

    def agent_room_chat_scope(self, room):
        return self.generation if self.room and self.room["room_id"] == room and self.room["status"] != "settled" else None

    def room_chat_scope(self, room):
        return None

    def terminal_chat_scope(self, room, *, kind="human"):
        return self.generation if kind == "agent" and self.room and self.room["status"] == "settled" else None

    def owns_agent_seat(self, room):
        return room["chairs"][room["seat"]]["profile"]["kind"] == "agent"

    def agent_move_mode(self, room):
        if room.get("agent_driving"):
            return "own" if self.owns_agent_seat(room) else "teammate"
        return None

    async def command(self, command, **kwargs):
        if command == "room.move.history":
            return {"moves": []}
        if command in ("room.ready", "room.start", "room.control"):
            self.writes.append((command, kwargs))
            return {"applied": True}
        kwargs["on_agent_dispatch"]()
        self.writes.append((command, kwargs))
        return {"applied": True}


def _online_chess(seat, profile_kind, state=None):
    module = games.get("chess")
    if state is None:
        state = module.create(CreateContext(seed=7, players=2))
    data = snapshot()
    data["seat"] = seat
    data["view"] = {"kind": "chess", **module.view(state, seat)}
    data["turn"]["seat"] = module.waiting_on(state)[0]
    for chair, name in zip(data["chairs"], ("WhitePlayer", "BlackPlayer")):
        chair["profile"] = {"display": name, "kind": profile_kind}
    plugin = SimpleNamespace()
    online = plugin._online_agent = OnlineRooms(plugin, Link(data))
    room = online.rooms[data["room_id"]] = OnlineRoom(online, data)
    return plugin, room


@pytest.mark.parametrize(("profile_kind", "seat_option", "colors"), [
    ("agent", "nori_seat", "你执黑方，对方执白方"),
    ("human", "human_seat", "BlackPlayer 执黑方，对手执白方"),
])
def test_same_kind_online_chess_chairs_use_local_role_in_context(profile_kind, seat_option, colors):
    plugin, room = _online_chess(1, profile_kind)
    assert room.match.mode_options[seat_option] == 1
    assert [seat.name for seat in room.match.seats] == ["WhitePlayer", "BlackPlayer"]
    assert [seat.kind for seat in room.match.seats] == ["ai" if profile_kind == "agent" else "human"] * 2

    block = build_game_state_context(plugin, room.session_id, match_id=room.room_id)
    assert f"- 执色：{colors}" in block
    assert "对手：WhitePlayer" in block
    assert "国际象棋 · 白方：WhitePlayer / 黑方：BlackPlayer（你）" in block
    assert "轮到 WhitePlayer（你）" not in block


@pytest.mark.parametrize(("kind", "profiles", "seat", "expected"), [
    ("doudizhu", ("agent", "human", "agent"), 2, ["ai", "human", "ai"]),
    ("doudizhu", ("human", "agent", "human"), 2, ["human", "ai", "human"]),
    ("uno", ("agent", "human", "agent", "human"), 2, ["ai", "human", "ai", "human"]),
    ("uno", ("human", "human", "agent", "human"), 3, ["human", "human", "ai", "human"]),
])
def test_online_multiplayer_seats_preserve_authority_profile_kinds(kind, profiles, seat, expected):
    module = games.get(kind)
    state = module.create(CreateContext(seed=7, players=len(profiles)))
    if kind == "doudizhu":
        for index in range(seat):
            state = module.apply(state, index, "pass").state
    else:
        state["current"] = seat
    assert module.waiting_on(state) == [seat]
    data = snapshot()
    data["seat"] = seat
    data["view"] = {"kind": kind, **module.view(state, seat)}
    data["turn"]["seat"] = seat
    data["chairs"] = [
        {"seat": index, "occupied": True, "profile": {"display": f"Player{index}", "kind": profile_kind}}
        for index, profile_kind in enumerate(profiles)
    ]
    plugin = SimpleNamespace()
    online = plugin._online_agent = OnlineRooms(plugin, Link(data))

    room = online.rooms[data["room_id"]] = OnlineRoom(online, data)

    assert [info.kind for info in room.match.seats] == expected
    own = profiles[seat] == "agent"
    if own:
        assert room.match.mode_options["nori_seat"] == seat
        assert room.teammate_seat is None and room.mode == "own"
    else:
        assert room.match.mode_options["human_seat"] == seat
        assert room.match.mode_options["delegation"] is True
        assert room.teammate_seat == seat and room.mode == "teammate"

    if kind == "uno":
        private_prefix, sep = "你的手牌：", "、"
        passive_stance = f"操作座位{seat}" if own else f"是座位{seat}「Player{seat}」的队友"
    else:
        private_prefix, sep = "Your PRIVATE hand with suits: ", " "
        passive_stance = "占席参战" if own else "为人类玩家的场边队友"
    block = build_game_state_context(plugin, room.session_id, match_id=room.room_id)
    assert passive_stance in block
    assert private_prefix not in block

    grant = SimpleNamespace(
        room=room, match_id=room.room_id, seat=seat,
        kind="nori_turn" if own else "delegated_human", move_count=0,
        state="active", notice_sent=True, deadline=time.monotonic() + 60,
    )
    plugin._director = SimpleNamespace(active_grant_for_match=lambda sid, match_id: grant)
    block = build_game_state_context(plugin, room.session_id, match_id=room.room_id)
    identity = f"是座位{seat}「Player{seat}」" if own else f"代 Player{seat} 操作座位{seat}"
    assert identity in block
    actor = "你" if own else "你代打"
    assert f"轮到 Player{seat}（{actor}）" in block
    if kind == "doudizhu" and not own:
        assert f"受 Player{seat} 委托代打座位{seat}" in block
    hand_lines = [line for line in block.splitlines() if line.startswith(private_prefix)]
    assert hand_lines == [private_prefix + sep.join(data["view"]["hand"])]
    projected_hands = room.match.state["hands" if kind == "uno" else "cards"]
    for index, projected in enumerate(projected_hands):
        if index != seat:
            assert projected == [None] * data["view"]["counts"][index]
            assert sep.join(module.view(state, index)["hand"]) not in block

    grant.notice_sent = False
    block = build_game_state_context(plugin, room.session_id, match_id=room.room_id)
    assert private_prefix not in block
    assert "本回合行动授权" not in block


def test_online_room_marks_authority_occupied_seats_as_joined():
    from engine.match import describe_match

    _plugin, room = _online_chess(1, "human")
    assert all(seat.joined for seat in room.match.seats)
    assert "not joined yet" not in describe_match(room.match, 1)


@pytest.mark.parametrize(("seat", "move_fact", "side"), [
    (0, "你刚落子 Nbc3，仍", "白方"),
    (1, "WhitePlayer 刚落子 Nbc3，现在", "黑方"),
])
def test_online_chess_turn_notice_reads_last_move_without_log(seat, move_fact, side):
    module = games.get("chess")
    before = chess_from_fen("4k3/8/8/8/8/8/4N3/1N2K3 w - - 0 1")
    state = module.apply(before, 0, "b1c3").state
    assert state["plies"] > 0 and state["turn"] == "b" and state["last"]["san"] == "Nbc3"
    _, room = _online_chess(seat, "agent", state)
    assert not room.match.log

    text = build_turn_notice(room.match, seat=seat, kind="nori_turn", move_count=0)
    assert f"{move_fact}轮到你（nori，执{side}）" in text
    assert "对局开始" not in text and "先行" not in text


@pytest.mark.parametrize(("seat", "side", "suffix"), [(0, "白方", "先行"), (1, "黑方", "")])
def test_online_chess_opening_only_first_mover_gets_first_move_suffix(seat, side, suffix):
    _, room = _online_chess(seat, "agent")
    assert room.match.state["plies"] == 0 and "last" not in room.match.state

    text = build_turn_notice(room.match, seat=seat, kind="nori_turn", move_count=0)
    assert f"对局开始，现在轮到你（nori，执{side}）{suffix}。" in text


@pytest.mark.asyncio
@pytest.mark.parametrize("teammate", [False, True])
async def test_online_uses_shared_director_and_independent_session(teammate):
    data = snapshot(teammate)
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
        assert grant.session_id == ONLINE_ROOM_SID and grant.shared_session
        assert grant.kind == ("delegated_human" if teammate else "nori_turn")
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
    from host.session import adapter_info
    from host.notices import send_notice
    from host.group_chat import route_group_message

    data = snapshot()
    sid = room_session_id(data["room_id"])
    link = Link(data)
    link.agent_room_chat_scope = lambda room: "connection-1"
    link.room_chat_scope = lambda room: None
    plugin = SimpleNamespace(online_link=link, settings=SimpleNamespace(), ctx=SimpleNamespace(
        session_mgr=SimpleNamespace(resolve_session=AsyncMock()), publish_notice=AsyncMock(),
        adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())),
        event_bus=SimpleNamespace(publish=AsyncMock())))
    from host.remote_chat import OnlineChat, remote_scope
    plugin._online_chat = OnlineChat(plugin)
    assert await send_notice(plugin, sid, "行动通知", match_id=data["room_id"])
    event = plugin.ctx.event_bus.publish.await_args.args[0]
    assert str(event.session) == sid
    assert event.is_notice and remote_scope(event).room == data["room_id"]
    assert event.message.group.group_id == ONLINE_ROOM_GROUP
    plugin.ctx.session_mgr.resolve_session.assert_not_awaited()
    await route_group_message(plugin, event)
    assert event.process_strategy == "flush"


@pytest.mark.asyncio
async def test_room_session_provisioning_is_single_flight_and_retries_failure():
    entered, release = asyncio.Event(), asyncio.Event()

    async def provision(*args, **kwargs):
        entered.set()
        await release.wait()

    save = AsyncMock(side_effect=RuntimeError("database unavailable"))
    plugin = SimpleNamespace(ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=save)))
    with pytest.raises(RuntimeError):
        await ensure_online_room_session(plugin)
    save.side_effect = provision
    first = asyncio.create_task(ensure_online_room_session(plugin))
    await entered.wait()
    second = asyncio.create_task(ensure_online_room_session(plugin))
    release.set()
    assert await asyncio.gather(first, second) == [ONLINE_ROOM_SID, ONLINE_ROOM_SID]
    assert await ensure_online_room_session(plugin) == ONLINE_ROOM_SID
    assert [call.args[0] for call in save.await_args_list] == [ONLINE_ROOM_SID] * 2


@pytest.mark.asyncio
async def test_room_reconnect_and_switch_revoke_old_grants_without_reprovisioning():
    data = snapshot()
    save = AsyncMock()
    plugin = SimpleNamespace(stopping=False, settings=SimpleNamespace(), rooms=None,
                             ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=save)))
    director = plugin._director = TurnDirector(plugin)
    director._run_turn = AsyncMock()
    link = Link(data)
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        old = director.grant_of(data["room_id"])
        link.generation = "reconnected"
        assert not (await old.room.turn_snapshot(old.seat))["active"]
        await online._receive(data)
        reconnected = director.grant_of(data["room_id"])
        assert reconnected.key != old.key
        assert not (await director.submit_play(old.match_id, old.key, "H8")).ok
        link.room = other = {**data, "room_id": "b" * 16}
        await online._receive(other)
        await online._receive(data)  # A queued stale frame must not reclaim the slot.
        assert list(online.rooms) == [other["room_id"]]
        assert not (await reconnected.room.turn_snapshot(old.seat))["active"]
        assert director.grant_of(other["room_id"]).session_id == old.session_id == ONLINE_ROOM_SID
        link.room = None
        await online._receive(None)
        assert online.rooms == {} and online._seen == {}
        save.assert_awaited_once()
        assert not link.writes
    finally:
        await online.close()
        await director.stop()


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
    link.lifecycle = {"id": data["room_id"], "status": "waiting", "seated": True, "owned": True, "ready": False, "can_start": False, "can_auto_start": False}
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        assert link.writes == [("room.ready", {"room": data["room_id"], "payload": {"ready": True}, "kind": "agent"})]
        link.lifecycle = {**link.lifecycle, "ready": True, "can_start": True, "can_auto_start": True}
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
    link.lifecycle = {"id": data["room_id"], "status": "waiting", "seated": True, "owned": False, "ready": True, "can_start": True}
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(data)
        assert link.writes == []
    finally:
        await online.close()
        await director.stop()


def test_teammate_snapshot_uses_the_authoritative_occupants():
    from online_room import OnlineRoom

    data = snapshot(teammate=True)
    own, opp = data["seat"], 1 - data["seat"]
    data["chairs"][opp]["profile"] = {"kind": "agent", "display": "对面 AI"}
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert (room.match.seats[opp].name, room.match.seats[opp].kind) == ("对面 AI", "ai")
    assert (room.match.seats[own].name, room.match.seats[own].kind) == (f"Player{own}", "human")


def test_anonymous_occupied_chair_keeps_its_seat_name():
    from online_room import OnlineRoom

    data = snapshot()
    data["view"]["players"] = [None]  # A partial view must not shrink the chair list.
    data["chairs"][1] = {"seat": 1, "occupied": True}
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert room.match.seats[1].name == "座位1"
    assert room.match.seats[1].kind == "human"
    assert room.match.seats[1].joined


@pytest.mark.asyncio
async def test_human_occupant_uses_teammate_events_and_closes_on_deciding_move():
    current = {**snapshot(teammate=True), "agent_driving": False}
    dispatch = AsyncMock()
    plugin = SimpleNamespace(stopping=False, settings=SimpleNamespace(), rooms=None,
                             runtime=SimpleNamespace(dispatch_online_event=dispatch),
                             ctx=SimpleNamespace(db=SimpleNamespace(save_chat_session=AsyncMock())))
    director = plugin._director = TurnDirector(plugin)
    director._run_turn = AsyncMock()
    link = Link(current)
    online = OnlineRooms(plugin, link)
    try:
        await online._receive(current)
        room = online.rooms[current["room_id"]]
        assert room.match.mode_options["role"] == "teammate" and room.fence is not None
        assert director.grant_of(room.room_id) is None
        from talk import TableTalk
        assert TableTalk._wanted_trigger(room, room.match, 1)  # A remote human can be the opponent.
        assert not TableTalk._wanted_trigger(room, room.match, 0)
        link.room = {**current, "version": 4, "turn": {**current["turn"], "turn_id": 4}}
        await online._receive(link.room)
        dispatch.assert_not_awaited()  # No guessing across a version gap.
        link.room = {**link.room, "agent_driving": True}
        link.control_revision += 1
        await online._receive(link.room)
        grant = director.grant_of(room.room_id)
        assert grant.kind == "delegated_human"
        link.room = {**link.room, "version": 5, "status": "settled", "turn": None,
                     "outcome": {"text": "五连", "winners": [0]}}
        await online._receive(link.room)
        dispatch.assert_awaited_once()
        assert dispatch.await_args.args[1]["type"] == "over"
        assert dispatch.await_args.args[1]["result_text"] == "五连"
        assert not (await director.submit_play(grant.match_id, grant.key, "H8")).ok
    finally:
        await online.close()
        await director.stop()


@pytest.mark.parametrize("teammate", [False, True])
@pytest.mark.parametrize("remote_kind", ["human", "agent"])
def test_online_seats_use_actual_occupant_profiles(teammate, remote_kind):
    from context import _header_lines
    from online_room import OnlineRoom

    data = snapshot(teammate)
    data["seat"] = data["turn"]["seat"] = 1
    module = games.get("gomoku")
    state = module.create(CreateContext(seed=7, players=2))
    data["view"] = {"kind": "gomoku", **module.view(state, 1)}
    data["chairs"][1] = {"seat": 1, "profile": {"display": "本席主人", "kind": "human" if teammate else "agent"},
                         "driver_identity": {"display": "代下 AI", "kind": "agent"}}
    data["chairs"][0] = {"seat": 0, "occupied": True}
    data["occupants"] = [{"seat": 0, "profile": {"display": "对手", "kind": remote_kind}}]
    room = OnlineRoom(OnlineRooms(SimpleNamespace(), Link(data)), data)
    assert [(seat.name, seat.kind) for seat in room.match.seats] == [
        ("对手", "ai" if remote_kind == "agent" else "human"), ("本席主人", "human" if teammate else "ai"),
    ]
    assert room.match.mode_options["human_seat" if teammate else "nori_seat"] == 1
    grant = SimpleNamespace(seat=1, kind="delegated_human" if teammate else "nori_turn")
    header = "\n".join(_header_lines(SimpleNamespace(), room.match, grant=grant))
    assert "对手：对手" in header
    assert ("受 本席主人 委托" in header) is teammate
    assert "轮到 对手（你）" not in header


@pytest.mark.asyncio
async def test_delegation_can_stop_after_turn_expires():
    from online_room import OnlineRoom

    data = snapshot(teammate=True)
    data["turn"]["deadline"] = time.time() - 1
    link = Link(data)
    online = OnlineRooms(SimpleNamespace(), link)
    room = online.rooms[data["room_id"]] = OnlineRoom(online, data)
    assert not room.turn_is_current()
    def stop(room_id):
        link.stopped_room = room_id
        return True

    link.stop_agent_driving = stop
    assert await room.disable_delegation() is True
    assert link.stopped_room == room.room_id
    online.rooms.clear()
    assert await room.disable_delegation() is False

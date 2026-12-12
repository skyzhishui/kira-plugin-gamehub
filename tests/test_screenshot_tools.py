"""Standing tool behavior against the public observation contract."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from test_main_turn_hooks import MAIN
from test_tools import _doudizhu_hand, _event, _plugin, _Room, _Rooms

import tools
from host.session import LOBBY_SID
from observation import local_observation

pytestmark = pytest.mark.asyncio


async def test_unique_cross_session_public_view_preserves_existing_seat_and_no_load():
    rooms = _Rooms()
    rooms.active_rooms = Mock(side_effect=lambda: [_Room(rooms.match)])
    plugin = _plugin(rooms)
    await tools.game_new(plugin, _event(), kind="doudizhu")
    rooms.get_or_load = AsyncMock(side_effect=AssertionError("hot path must not load"))
    own = await tools.game_state(plugin, _event())
    assert _doudizhu_hand(rooms.match, 0) in own and "当前游戏指导" in own
    rooms.active_rooms.assert_not_called()
    other = _event("im:dm:outside")
    public = await tools.game_state(plugin, other)
    assert "完整公开局面" in public and "最近公开动作（最多 10 条" in public
    assert "Your PRIVATE hand" not in public and "当前游戏指导" not in public
    assert all(_doudizhu_hand(rooms.match, seat) not in public for seat in range(3))
    rooms.active_rooms.assert_called_once_with()
    rooms.get_or_load.assert_not_awaited()
    rooms.active_rooms.side_effect = None
    rooms.active_rooms.return_value = [_Room(rooms.match), _Room(rooms.match)]
    assert "不唯一" in await tools.game_state(plugin, other)


async def test_online_text_reads_actions_only_for_a_started_agent_room():
    rooms = _Rooms()
    plugin = _plugin(rooms)
    await tools.game_new(plugin, _event(), kind="gomoku")
    observation = local_observation(rooms.match)
    observation["log"] = [{"seat": 0, "move": f"A{n}"} for n in range(1, 12)]
    room = {
        "id": observation["id"],
        "kind": "gomoku",
        "owned": True,
        "status": "waiting",
    }
    link = SimpleNamespace(
        state=Mock(return_value={"active": True, "agent_room": room}),
        agent_observation=AsyncMock(return_value=observation),
    )


    plugin.online_link = link
    assert "尚未开局" in await tools.game_state(plugin, _event(LOBBY_SID))
    await tools.game_state(plugin, _event(LOBBY_SID), scope="rooms")
    link.agent_observation.assert_not_awaited()
    room["status"] = "playing"
    result = await tools.game_state(plugin, _event(), scope="online")
    assert "完整公开局面" in result and "A11" in result and "：A1\n" not in result
    link.agent_observation.assert_awaited_once_with(include_actions=True)
    link.agent_observation.side_effect = tools.OnlineError("not_in_room")
    assert "公开盘面或动作记录暂不可用" in await tools.game_state(
        plugin, _event(), scope="online"
    )


@pytest.mark.parametrize("kind", ["gomoku", "chess", "doudizhu"])
async def test_explicit_match_spectator_gets_board_but_seated_caller_keeps_private_view(kind):
    rooms = _Rooms()
    plugin = _plugin(rooms)
    await tools.game_new(plugin, _event(), kind=kind)
    spectator = await tools.game_state(plugin, _event("im:dm:outside"), match_id="m1")
    assert "完整公开局面" in spectator
    assert "观战视角" in spectator
    seated = await tools.game_state(plugin, _event(), match_id="m1")
    assert "观战视角" not in seated
    if kind == "doudizhu":
        assert _doudizhu_hand(rooms.match, 0) in seated
        assert all(_doudizhu_hand(rooms.match, i) not in spectator for i in range(3))


async def test_local_screenshot_uses_one_public_snapshot_and_inline_host_delivery(
    monkeypatch,
):
    from core.chat.session import Session

    import screenshot

    rooms = _Rooms()
    plugin = _plugin(rooms)
    event = _event()
    event.session = Session("webchat", "dm", "u1", internal_id="kept")
    await tools.game_new(plugin, event, kind="doudizhu")
    send = AsyncMock(return_value=SimpleNamespace(ok=True))
    plugin.ctx = SimpleNamespace(send_message_chain=send)
    original_name = rooms.match.seats[0].name
    project = Mock(wraps=tools.local_observation)
    monkeypatch.setattr(tools, "local_observation", project)

    async def render(snapshot):
        rooms.match.seats[0].name = "name changed during capture"
        assert snapshot["seats"][0]["name"] == original_name
        assert not snapshot["view"].get("hand")
        assert not snapshot["view"].get("bottom")
        assert "chat" not in snapshot
        return b"png"

    monkeypatch.setattr(screenshot, "render_screenshot", AsyncMock(side_effect=render))
    reply = await tools.game_screenshot(plugin, event, scope="local")
    assert "已发送观战截图" in reply and original_name in reply
    assert "name changed during capture" not in reply and "base64" not in reply
    project.assert_called_once_with(rooms.match)
    send.assert_awaited_once()
    assert send.await_args.args[0] is event.session


async def test_online_screenshot_has_no_history_request_and_propagates_cancellation(
    monkeypatch,
):
    from core.chat.session import Session

    import screenshot

    rooms = _Rooms()
    plugin = _plugin(rooms)
    event = _event()
    event.session = Session("webchat", "dm", "u1")
    await tools.game_new(plugin, event, kind="gomoku")
    observation = local_observation(rooms.match)
    load = AsyncMock(return_value=observation)
    plugin.online_link = SimpleNamespace(
        state=lambda **_: {"active": True, "agent_room": {"status": "playing"}},
        agent_observation=load,
    )
    plugin.ctx = SimpleNamespace(send_message_chain=AsyncMock())
    capture = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(screenshot, "render_screenshot", capture)
    with pytest.raises(asyncio.CancelledError):
        await tools.game_screenshot(plugin, event, scope="online")
    load.assert_awaited_once_with(include_actions=False)
    capture.assert_awaited_once_with(observation)
    plugin.ctx.send_message_chain.assert_not_awaited()


async def test_screenshot_registration_schema_and_gate():
    event = SimpleNamespace(sid="webchat:gm:outside")
    plugin = SimpleNamespace(settings=MAIN.Settings(None))
    assert "未获授权" in await MAIN.GamehubPlugin.tool_game_screenshot(
        plugin, event, scope="local"
    )
    plugin.settings = MAIN.Settings({"tool_allowed_session_ids": [event.sid]})
    assert "请指定" in await MAIN.GamehubPlugin.tool_game_screenshot(
        plugin, event, scope="rooms"
    )
    registry = pytest.importorskip("core.plugin.registry")
    params = registry._plugin_components[MAIN.PLUGIN_ID].tools["game_screenshot"][
        "parameters"
    ]
    assert params == MAIN.GAME_SCREENSHOT_PARAMS
    assert params["required"] == ["scope"] and params["additionalProperties"] is False

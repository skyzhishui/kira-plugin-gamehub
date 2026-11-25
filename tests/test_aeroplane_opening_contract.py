"""Aeroplane opening through the WebUI API and real chat creation."""

from unittest.mock import AsyncMock

import pytest

import modes
from host.web import ApiError, GamehubApi
from test_tools import _event, _plugin
from test_web_api import data_of, make_plugin
from tools import game_new


@pytest.mark.parametrize(
    ("options", "takeoff"),
    [
        (None, [6]), ({}, [6]), ({"takeoff": "6"}, [6]), ({"takeoff": "56"}, [5, 6]),
        *[({"takeoff": value}, None) for value in ("1", "", None, 6, False, [], {})],
    ],
)
async def test_http_takeoff_contract(tmp_path, options, takeoff):
    plugin = make_plugin(tmp_path)
    api = GamehubApi(plugin)
    body = {"kind": "aeroplane"}
    if options is not None:
        body["options"] = options
    if takeoff is None:
        with pytest.raises(ApiError, match="takeoff") as error:
            await api.create_match(body)
        assert (error.value.status, error.value.code) == (400, "bad_request")
        assert not plugin.rooms.repository.snapshots
    else:
        opened = await data_of(api.create_match(body))
        assert opened["match"]["view"]["takeoff"] == takeoff


@pytest.mark.parametrize(("fields", "preset", "drivers"), [
    ({"players": 2}, "duel_turn", ["human", "turn"]),
    ({"players": 2, "mode_options": {"seat_drivers": ["human", "agent"]}},
     "duel_agent", ["human", "agent"]),
    ({"players": 2, "seat_drivers": ["human", "agent"]},
     "duel_agent", ["human", "agent"]),
    ({"players": 2, "mode_options": {"seat_drivers": ["human", "bot"]}}, None, None),
    ({"players": 3, "mode_options": {"seat_drivers": ["human", "agent"]}}, None, None),
    ({"mode_options": {"seat_drivers": ["human", "agent"]}}, None, None),
    ({"players": 2, "mode_options": {"preset": "duel_turn", "seat_drivers": ["human", "agent"]}},
     None, None),
])
async def test_http_legacy_driver_lineup(tmp_path, fields, preset, drivers):
    plugin = make_plugin(tmp_path)
    request = GamehubApi(plugin).create_match({"kind": "aeroplane", **fields})
    if preset is None:
        with pytest.raises(ApiError) as error:
            await request
        assert (error.value.status, error.value.code) == (400, "bad_request")
        assert not plugin.rooms.repository.snapshots
    else:
        opened = await data_of(request)
        assert opened["mode_options"]["preset"] == preset
        assert [seat["driver"] for seat in opened["match"]["seats"]] == drivers


@pytest.mark.parametrize("args", [
    {"players": 2, "opponent": "bot", "difficulty": "easy"},
    {"players": 4, "opponent": "bot", "difficulty": "easy"},
    {"players": 2, "mode": "bot", "difficulty": "easy"},
    {"opponent": "bot"},
    {"preset": "duel_agent", "opponent": "bot", "difficulty": "easy"},
    {"role": "teammate"},
])
async def test_chat_legacy_practice_request_does_not_start_match(tmp_path, args):
    rooms = make_plugin(tmp_path).rooms
    rooms.create = AsyncMock(wraps=rooms.create)
    reply = await game_new(_plugin(rooms), _event(), kind="aeroplane", **args)
    assert "规则陪练" in reply and "preset" in reply
    rooms.create.assert_not_awaited()
    assert not rooms.repository.snapshots


@pytest.mark.parametrize(("args", "preset", "drivers"), [
    ({}, "four", ["human", "turn", "agent", "bot"]),
    ({"players": 2}, "duel_turn", ["human", "turn"]),
    ({"players": 3}, "trio", ["human", "turn", "agent"]),
    ({"preset": "duel_agent"}, "duel_agent", ["human", "agent"]),
])
async def test_chat_starts_requested_lineup(tmp_path, args, preset, drivers):
    plugin = make_plugin(tmp_path)
    reply = await game_new(plugin, _event(), kind="aeroplane", **args)
    assert "已开局：飞行棋" in reply
    [match] = plugin.rooms.repository.snapshots.values()
    assert modes.options_of(match)["preset"] == preset
    assert modes.options_of(match)["seat_drivers"] == drivers
    if "agent" in drivers:
        assert match.seats[drivers.index("agent")].name == plugin.settings.agent_name

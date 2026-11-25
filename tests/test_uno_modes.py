import pytest

from engine.games.uno import uno
from host.web import ApiError, GamehubApi
from test_tools import _event
from test_web_api import data_of, make_plugin
from tools import game_new


async def test_published_in_catalog_and_creation_accepted(tmp_path):
    plugin = make_plugin(tmp_path)
    api = GamehubApi(plugin)
    catalog = await data_of(api.games())
    assert "uno" in {game["kind"] for game in catalog["games"]}
    await data_of(api.create_match({"kind": "uno"}))
    assert plugin.rooms.repository.snapshots


@pytest.mark.parametrize(("preset", "drivers"), [
    ("duel_turn", ["human", "turn"]), ("duel_bot", ["human", "bot"]),
    ("duel_agent", ["human", "agent"]), ("trio", ["human", "turn", "agent"]),
    ("four", ["human", "turn", "agent", "bot"]),
])
async def test_opening_presets_and_spectator_token_boundary(monkeypatch, tmp_path, preset, drivers):
    monkeypatch.setattr(uno, "ready", True)
    plugin = make_plugin(tmp_path)
    plugin.host_agent_name = "星澜"
    api = GamehubApi(plugin)
    catalog = await data_of(api.games())
    game = next(item for item in catalog["games"] if item["kind"] == "uno")
    labels = {item["id"]: item["label"] for item in game["seat_presets"]}
    assert "星澜" in labels["duel_turn"] and plugin.settings.agent_name in labels["duel_agent"]
    assert not game["seat_join"]["supported"]
    opened = await data_of(api.create_match({"kind": "uno", "mode_options": {"preset": preset}}))
    match = opened["match"]
    assert [seat["driver"] for seat in match["seats"]] == drivers
    assert len(match["view"]["hand"]) == 7
    public = (await data_of(api.get_match(match["id"])))["match"]
    assert public["me"] is None and public["view"]["drawn"] is None
    assert public["view"]["hand"] == [] and public["view"]["legal"] == []
    assert set(public["view"]).isdisjoint({"seed", "rng", "deck", "hands"})
    own = (await data_of(api.get_match(match["id"], opened["token"])))["match"]
    assert own["view"]["hand"] == match["view"]["hand"]
    with pytest.raises(ApiError) as denied:
        await api.get_match(match["id"], "invalid")
    assert denied.value.status == 403


@pytest.mark.parametrize("selection", [{"preset": "duel_bot"}, {"mode": "bot"}])
async def test_chat_opens_bot_preset_without_private_cards(monkeypatch, tmp_path, selection):
    monkeypatch.setattr(uno, "ready", True)
    plugin = make_plugin(tmp_path)
    reply = await game_new(plugin, _event(), kind="uno", **selection)
    assert "已开局：UNO" in reply and "你的手牌" not in reply
    [match] = plugin.rooms.repository.snapshots.values()
    assert match.mode_options["preset"] == "duel_bot"


async def test_chat_bot_mode_rejected_when_no_bot_preset_for_players(monkeypatch, tmp_path):
    monkeypatch.setattr(uno, "ready", True)
    plugin = make_plugin(tmp_path)
    # mode=bot 只有两人 duel_bot 预设：3/4 人不能静默落到 turn 预设。
    reply = await game_new(plugin, _event(), kind="uno", players=4, mode="bot")
    assert "已开局" not in reply and "duel_bot" in reply and "preset" in reply
    assert not plugin.rooms.repository.snapshots

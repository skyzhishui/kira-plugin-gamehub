"""Host-independent rule replays plus shared snapshot/privacy contracts."""

from __future__ import annotations

import hashlib
import json
import sys
from collections import Counter
from dataclasses import asdict, replace
from importlib import import_module
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "tests" / "golden" / "engine"
# The Nori conftest also aliases renamed checkouts to this package name.
PACKAGED = (ROOT / "__init__.py").is_file()
PREFIX = "nori_plugin_gamehub." if PACKAGED else ""
engine = import_module(f"{PREFIX}engine")


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def new_match(kind, *, seed=7, options=None, kinds=None, mode_options=None):
    kinds = kinds or ["human"] * (3 if kind == "doudizhu" else 2)
    return engine.create_match(engine.NewMatchOptions(
        id=f"golden-{kind}", kind=kind, seed=seed, options=options or {}, now=1000,
        mode_options=mode_options or {}, autoplay_bots=False,
        seats=[engine.NewSeat(
            kind=seat_kind, name=f"Player {i}", joined=True, token=f"private-token-{i}",
            actor=f"private-actor-{i}", session_id=f"private-session-{i}", source="chat",
        ) for i, seat_kind in enumerate(kinds)],
    ))


def move_result(match, seat, move, *, now=1001):
    return engine.apply_match_action(
        match, seat, {"type": "move", "move": move}, now, autoplay_bots=False,
    )


def moved(match, seat, move):
    result = move_result(match, seat, move)
    assert result.ok, result
    return result.match


def expect_status(match, waiting_on, outcome):
    status = engine.status_of(match)
    assert status.waiting_on == waiting_on
    assert (None if status.outcome is None else asdict(status.outcome)) == outcome


def assert_subset(actual, expected):
    for key, value in expected.items():
        assert actual[key] == value, key


REPLAYS = sorted(GOLDEN.glob("*.json"))


def test_replays_cover_two_complete_games_of_each_kind():
    counts = Counter(json.loads(path.read_text(encoding="utf-8"))["kind"] for path in REPLAYS)
    assert counts == {"gomoku": 2, "reversi": 2, "doudizhu": 2, "chess": 2, "uno": 2}


@pytest.mark.parametrize("path", REPLAYS, ids=lambda path: path.stem)
def test_complete_replay(path):
    case = json.loads(path.read_text(encoding="utf-8"))
    kinds = ["human"] * case["players"] if "players" in case else None
    match = new_match(case["kind"], seed=case["seed"], options=case["options"], kinds=kinds)
    assert digest(match.state) == case["initial_digest"]
    checkpoints = case.get("checkpoints", {})
    seen_checkpoints = set()
    for i, (seat, move, state_digest) in enumerate(case["steps"], 1):
        before = match
        frozen = canonical(before.to_dict())
        status = engine.status_of(before)
        assert status.outcome is None and status.waiting_on == [seat], (i, seat, move)
        result = move_result(before, seat, move, now=1000 + i)
        assert result.ok, (i, seat, move, result)
        assert canonical(before.to_dict()) == frozen, (i, "input mutated")
        match = result.match
        assert digest(match.state) == state_digest, (i, seat, move)
        assert len(match.log) == i and match.version == i + 1

        # Resume from a JSON snapshot on every step, including mode metadata.
        snapshot = match.to_dict()
        match = engine.Match.from_dict(json.loads(canonical(snapshot)))
        assert match.state == snapshot["state"]
        assert match.to_dict()["log"] == snapshot["log"]
        assert match.mode_options == snapshot["mode_options"]
        if str(i) in checkpoints:
            checkpoint = checkpoints[str(i)]
            seen_checkpoints.add(str(i))
            assert_subset(match.state, checkpoint.get("state", {}))
            assert_subset(match.log[-1].to_dict(), checkpoint.get("log", {}))
            assert engine.status_of(match).waiting_on == checkpoint["waiting_on"]

    assert seen_checkpoints == set(checkpoints)
    expect = case["expect"]
    assert expect["outcome"] is not None and expect["waiting_on"] == []
    expect_status(match, expect["waiting_on"], expect["outcome"])
    assert_subset(match.state, expect.get("state", {}))
    if "cells" in expect:
        assert {str(k): v for k, v in Counter(match.state["cells"]).items()} == expect["cells"]
    assert move_result(match, 0, case["steps"][-1][1]).error == "game_over"


@pytest.mark.parametrize("kind,prefix,seat,move,error,message", [
    ("gomoku", [], 0, "P16", "illegal", "看不懂这步"),
    ("gomoku", [], -1, "H8", "bad_seat", "没有这个座位"),
    ("gomoku", [], True, "H8", "bad_seat", "没有这个座位"),
    ("gomoku", [], 1, "H8", "illegal", "还没轮到你"),
    ("gomoku", [], 0, " ", "empty_move", "没有写这步棋"),
    ("gomoku", [(0, "H8")], 1, "H8", "illegal", "这里已经有子了"),
    ("reversi", [], 0, "H9", "illegal", "看不懂这步"),
    ("reversi", [], 1, "C5", "illegal", "还没轮到你"),
    ("reversi", [], 0, "A1", "illegal", "要夹住对方的棋子"),
    ("doudizhu", [], 3, "bid 1", "bad_seat", "没有这个座位"),
    ("doudizhu", [], 1, "bid 1", "illegal", "还没轮到你"),
    ("doudizhu", [(0, "bid 2")], 1, "bid 2", "illegal", "要叫得比 2 分高"),
    ("doudizhu", [(0, "bid 3")], 0, "pass", "illegal", "该你先出"),
    ("doudizhu", [(0, "bid 3")], 0, "C3 S4", "illegal", "不是有效的牌型"),
])
def test_invalid_move_is_atomic(kind, prefix, seat, move, error, message):
    match = new_match(kind, seed=12)
    for player, played in prefix:
        match = moved(match, player, played)
    before = canonical(match.to_dict())
    result = engine.apply_match_action(
        match, seat, {"type": "move", "move": move, "say": "must not reach chat"}, 2000,
        autoplay_bots=False,
    )
    assert not result.ok and result.error == error and message in result.message
    assert canonical(match.to_dict()) == before


DELETE = object()


@pytest.mark.parametrize("kind,path,value,message", [
    ("gomoku", ("kind",), DELETE, "缺少对局 ID 或游戏类型"),
    ("gomoku", ("state", "cells"), DELETE, "state.cells"),
    ("gomoku", ("state",), [], "state 不是对象"),
    ("gomoku", ("version",), True, "version 不是整数"),
    ("gomoku", ("seats", 1), DELETE, "快照座位数不符"),
    ("gomoku", ("log",), [{"seat": 2, "move": "H8"}], "log.seat 越界"),
    ("gomoku", ("state", "winLine"), [225], "state.winLine 非法"),
    ("gomoku", ("state", "full"), True, "state.full 非法"),
    ("aeroplane", ("state", "roll"), DELETE, r"state\.roll 缺失"),
    ("aeroplane", ("state", "rollBy"), DELETE, r"state\.rollBy 缺失"),
    ("aeroplane", ("state", "prev"), DELETE, r"state\.prev 缺失"),
    ("aeroplane", ("state", "last"), DELETE, r"state\.last 缺失"),
    ("reversi", ("state", "passed"), True, "state.passed 非法"),
    ("reversi", ("state", "over"), "yes", "state.over 非法"),
    ("doudizhu", ("state", "turn"), 3, "state.turn 非法"),
    ("doudizhu", ("state", "trick"), DELETE, "state.bidder/trick 缺失"),
    ("doudizhu", ("state", "cards", 0, 0), "XX", "state.cards 含非法牌面"),
    ("doudizhu", ("state", "bottom", 0), "C1", "state.cards 含非法牌面"),
])
def test_rejected_snapshot(kind, path, value, message):
    snapshot = json.loads(canonical(new_match(kind).to_dict()))
    target = snapshot
    for key in path[:-1]:
        target = target[key]
    if value is DELETE:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    with pytest.raises(ValueError, match=message):
        engine.Match.from_dict(snapshot)


@pytest.mark.parametrize("bad_seat", [True, "not-a-seat", 99])
def test_damaged_resignation_is_terminal_after_reload(bad_seat):
    raw = new_match("gomoku").to_dict()
    raw["resigned"] = bad_seat
    raw["log"] = [{"seat": bad_seat, "move": "resign"}]
    match = engine.Match.from_dict(json.loads(canonical(raw)))
    match = engine.Match.from_dict(json.loads(canonical(match.to_dict())))
    expect_status(match, [], {"winners": [], "text": "认输"})
    view = engine.view_match(match, None)
    assert view["resigned"] is None and view["log"][0]["seat"] is None
    assert move_result(match, 0, "H8").error == "game_over"


@pytest.mark.parametrize("fabricated", [{"winLine": [225]}, {"winLine": [112]}, {"full": True}])
def test_damaged_live_gomoku_terminal_flags_fail_closed(fabricated):
    match = moved(new_match("gomoku"), 0, "H8")
    match = replace(match, state={**match.state, **fabricated})
    field = next(iter(fabricated))
    with pytest.raises(ValueError, match=rf"state\.{field} 非法"):
        engine.Match.from_dict(match.to_dict())
    expect_status(match, [], {"winners": [], "text": "对局数据损坏"})
    assert engine.view_match(match, None)["status"]["outcome"]["winners"] == []
    assert move_result(match, 0, "H8").error == "game_over"


def test_gomoku_overline_snapshot_requires_the_actual_line_through_last_move():
    match = new_match("gomoku")
    for black, white in zip(("A15", "B15", "C15", "E15", "F15"),
                            ("A1", "B1", "C1", "E1", "F1")):
        match = moved(moved(match, 0, black), 1, white)
    match = moved(match, 0, "D15")
    snapshot = match.to_dict()
    assert snapshot["state"]["winLine"] == list(range(6))
    expect_status(engine.Match.from_dict(snapshot), [], {"winners": [0], "text": "黑连五"})
    for invalid in (list(range(5)), [0, 1, 2, 3, 5], [5, 4, 3, 2, 1, 0]):
        raw = {**snapshot, "state": {**snapshot["state"], "winLine": invalid}}
        with pytest.raises(ValueError, match=r"state\.winLine 非法"):
            engine.Match.from_dict(raw)


def test_aeroplane_snapshot_roll_fields_match_the_phase():
    match = new_match("aeroplane", seed=4)
    opening = match.to_dict()
    assert all(opening["state"][key] is None for key in ("roll", "rollBy", "prev", "last"))
    assert engine.Match.from_dict(opening).state == match.state
    for _ in range(20):
        match = moved(match, match.state["toMove"], "roll")
        assert engine.Match.from_dict(match.to_dict()).state == match.state
        if match.state["phase"] == "choose":
            break
    else:
        pytest.fail("expected a take-off roll")
    for roll, roll_by in ((None, match.state["toMove"]), (6, None), (6, 1 - match.state["toMove"])):
        raw = match.to_dict()
        raw["state"] = {**raw["state"], "roll": roll, "rollBy": roll_by}
        with pytest.raises(ValueError, match="不符合选机阶段"):
            engine.Match.from_dict(raw)


@pytest.mark.parametrize("winner,home,message", [
    (0, 0, r"state\.winner 的飞机未全部到家"),
    (0, 3, r"state\.winner 的飞机未全部到家"),
    (True, 0, r"state\.winner 非法"),
    ("0", 0, r"state\.winner 非法"),
    (2, 0, r"state\.winner 非法"),
    (None, 0, r"state\.phase 与 state\.winner 不一致"),
])
def test_aeroplane_rejects_invalid_terminal_winner(winner, home, message):
    board = import_module(f"{PREFIX}engine.games.aeroplane.board")
    raw = new_match("aeroplane").to_dict()
    if home:
        centre = board.AEROPLANE_CENTRE
        raw["state"]["planes"][0] = [centre] * home + [centre - 1] * (4 - home)
    raw["state"].update(phase="over", winner=winner)
    with pytest.raises(ValueError, match=message):
        engine.Match.from_dict(raw)


def test_aeroplane_terminal_snapshot_round_trips():
    board = import_module(f"{PREFIX}engine.games.aeroplane.board")
    centre = board.AEROPLANE_CENTRE
    raw = new_match("aeroplane").to_dict()
    raw["state"]["planes"][1] = [centre, centre, centre, centre - 1]
    raw["state"].update(phase="choose", toMove=1, roll=1, rollBy=1)
    match = moved(engine.Match.from_dict(raw), 1, "move 4")
    snapshot = json.loads(canonical(match.to_dict()))
    restored = engine.Match.from_dict(snapshot)
    assert restored.to_dict() == snapshot
    expect_status(restored, [], {"winners": [1], "text": "4 架全部到家 · 对手到家 0 架"})


@pytest.mark.parametrize("drivers", ["external_ai", {"0": "human"}, True, None])
def test_aeroplane_strict_preset_rejects_non_list_drivers(drivers):
    modes = import_module(f"{PREFIX}modes")
    with pytest.raises(ValueError, match="seat_drivers 必须是列表"):
        modes.normalize_mode_options({"players": 2, "seat_drivers": drivers}, kind="aeroplane")


@pytest.mark.parametrize("options,preset,drivers", [
    ({"players": 2}, "duel_turn", ["human", "turn"]),
    ({"players": 2, "seat_drivers": ["human", "agent"]}, "duel_agent", ["human", "agent"]),
])
def test_aeroplane_preset_defaults_only_when_drivers_are_absent(options, preset, drivers):
    modes = import_module(f"{PREFIX}modes")
    result = modes.normalize_mode_options(options, kind="aeroplane")
    assert result["preset"] == preset
    assert result["seat_drivers"] == drivers


def test_doudizhu_projected_apply_validates_without_transition_or_log():
    mod = engine.games.get("doudizhu")
    match_module = import_module(f"{PREFIX}engine.match")
    match = new_match("doudizhu", seed=12)

    def check(match, legal, illegal):
        seat = match.state["turn"]
        view = mod.view(match.state, seat)
        state = match_module.state_from_public_view(mod, view, seat)
        assert state is not None
        before = canonical(state)
        for move in legal:
            result = mod.apply(state, seat, move)
            assert isinstance(result, engine.MoveResultOk)
            assert result.state is state and result.log is None
        assert isinstance(mod.apply(state, seat, illegal), engine.MoveResultErr)
        assert canonical(state) == before

    check(match, ("bid 3", "pass"), "bid 4")
    match = moved(match, 0, "bid 3")
    card = match.state["cards"][0][0]
    check(match, (card,), "pass")
    check(moved(match, 0, card), ("pass",), "bid 3")


@pytest.mark.parametrize("failure", ["write", "replace"])
def test_sync_manifest_failure_keeps_original(tmp_path, monkeypatch, failure):
    sync = import_module("scripts.engine_sync_check")
    path = tmp_path / "SYNCED.sha256"
    path.write_bytes(b"original\n")
    if failure == "write":
        open_temporary = sync.NamedTemporaryFile

        class FailingWriter:
            def __init__(self, **kwargs):
                self.stream = open_temporary(**kwargs)

            def __enter__(self):
                self.name = self.stream.__enter__().name
                return self

            def __exit__(self, *exc):
                return self.stream.__exit__(*exc)

            def write(self, data):
                self.stream.write(data[:1])
                raise OSError("disk full")

        monkeypatch.setattr(sync, "NamedTemporaryFile", FailingWriter)
    else:
        def failed_replace(self, target):
            assert self.parent == target.parent
            assert self.read_bytes() == b"new manifest\n"
            raise OSError("replace failed")

        monkeypatch.setattr(Path, "replace", failed_replace)
    with pytest.raises(OSError, match="disk full|replace failed"):
        sync.write_manifest(path, b"new manifest\n")
    assert path.read_bytes() == b"original\n"
    assert list(tmp_path.iterdir()) == [path]


def test_damaged_live_doudizhu_degrades_view_and_status():
    match = new_match("doudizhu")
    state = {k: v for k, v in match.state.items() if k not in {"phase", "cards"}}
    match = replace(match, state=state)
    expect_status(match, [], {"winners": [], "text": "对局数据损坏"})
    for viewer in (None, 0):
        projection = engine.view_match(match, viewer)
        assert projection["view"] == {}
        assert projection["status"]["waitingOn"] == []
    assert move_result(match, 0, "bid 3").error == "game_over"


def test_bad_lineup_loads_from_seat_kinds_but_cannot_be_written():
    kinds = ["human", "ai", "bot"]
    raw = new_match("doudizhu", kinds=kinds).to_dict()
    bad = {"lineup": "golden-invalid-lineup", "junk": 1}
    raw["mode_options"] = bad
    match = engine.Match.from_dict(json.loads(canonical(raw)))
    assert match.mode_options["lineup"] == "nori_bot"
    assert match.mode_options["seat_drivers"] == ["human", "turn", "bot"]
    assert "junk" not in match.mode_options
    assert engine.view_match(match, None)["mode_options"] == match.mode_options
    with pytest.raises(ValueError, match="阵容"):
        new_match("doudizhu", kinds=kinds, mode_options=bad)


@pytest.mark.parametrize("lineup,drivers,delegation", [
    ("agent_bot", ["human", "agent", "bot"], True),
    ("nori_bot", ["human", "turn", "bot"], False),
    (None, ["human", "turn", "agent"], False),
])
def test_new_doudizhu_mode_options_use_the_snapshot_contract(lineup, drivers, delegation):
    raw = {"delegation": True, "seat_drivers": ["invalid"], "private": "do not persist"}
    if lineup is not None:
        raw["lineup"] = lineup
    kinds = ["human", *("bot" if driver == "bot" else "ai" for driver in drivers[1:])]
    match = new_match("doudizhu", kinds=kinds, mode_options=raw)
    snapshot = json.loads(canonical(match.to_dict()))
    options = snapshot["mode_options"]
    assert options["schema"] == 2
    assert options["lineup"] == (lineup or "nori_agent")
    assert options["seat_drivers"] == drivers
    assert options["delegation"] is delegation
    assert "private" not in options and raw["seat_drivers"] == ["invalid"]
    assert engine.Match.from_dict(snapshot).mode_options == options
    assert engine.view_match(match, None)["mode_options"] == options


def test_malformed_board_mode_options_keep_the_view_renderable():
    limit = getattr(sys, "get_int_max_str_digits", lambda: 0)()
    if not limit:
        pytest.skip("interpreter does not limit integer string conversion")
    match = new_match("gomoku", kinds=["human", "ai"], mode_options={
        "mode": 10 ** limit,
        "difficulty": {"private": "do not expose"},
        "driver": ["turn"],
        "level": "advanced",
    })
    projection = engine.view_match(match, 0)
    assert projection["mode_options"] == {
        "mode": "nori", "role": "opponent", "driver": "turn", "difficulty": "",
        "delegation": False, "level": "advanced",
    }
    assert projection["status"]["waitingOn"] == [0]


def test_malformed_doudizhu_lineup_recovers_without_echoing_nested_data(caplog):
    snapshot = new_match("doudizhu", kinds=["human", "ai", "bot"]).to_dict()
    snapshot["mode_options"] = json.loads('{"lineup":[{"private":"do not echo"}]}')
    match = engine.Match.from_dict(snapshot)
    options = engine.view_match(match, None)["mode_options"]
    assert options["lineup"] == "nori_bot"
    assert "do not echo" not in canonical(options)
    assert "<list>" in caplog.text and "do not echo" not in caplog.text


def test_view_omits_raw_mode_options_when_normalization_is_unavailable(monkeypatch):
    match = new_match("gomoku", mode_options={"private": "do not expose"})
    match_module = import_module(f"{PREFIX}engine.match")
    monkeypatch.setattr(match_module, "_host_module", lambda name: None)
    assert engine.view_match(match, 0)["mode_options"] == {}


def test_waiting_on_iterables_are_materialized_and_validated(monkeypatch):
    match = new_match("gomoku")
    module = engine.games.get(match.kind)

    monkeypatch.setattr(module, "waiting_on", lambda state: iter([1]))
    expect_status(match, [1], None)

    def broken_waiting(state):
        yield 0
        raise RuntimeError("iteration failed")

    for waiting in (broken_waiting, lambda state: iter([True]), lambda state: {0: "invalid"}):
        monkeypatch.setattr(module, "waiting_on", waiting)
        expect_status(match, [], {"winners": [], "text": "对局数据损坏"})


@pytest.mark.parametrize("chat_limit", [0, -1, 1])
def test_chat_limit_can_disable_room_and_group_prompt_text(chat_limit):
    match = new_match("gomoku")
    said = engine.apply_match_action(match, 0, {"type": "say", "text": "room line"}, 1001)
    assert said.ok
    prompt = engine.agent_view_text(said.match, 0, chat_limit=chat_limit, group_messages=[
        {"role": "player", "sender": "Group player", "text": "group line"},
    ], threat_analysis=False)
    for text in ("Recent messages:", "room line", "group line"):
        assert (text in prompt) == (chat_limit > 0)


def test_doudizhu_short_anti_spring_from_validated_endgame_snapshot():
    match = moved(new_match("doudizhu", seed=12), 0, "bid 3")
    # Reduced state, not a full deal: landlord's first single is beaten by
    # a farmer's last single. The other farmer wins the hand too.
    state = {**match.state, "cards": [["C3", "S4"], ["H5"], ["D6"]]}
    match = engine.Match.from_dict(json.loads(canonical(replace(match, state=state).to_dict())))
    match = moved(moved(match, 0, "C3"), 1, "H5")
    expect_status(match, [], {"winners": [1, 2], "text": "积分 -12 · +6 · +6"})
    assert match.state["results"] == [{
        "hand": 1, "landlord": 0, "winner": 1, "landlordWon": False, "bid": 3,
        "bombs": 0, "spring": False, "antiSpring": True, "score": 6, "deltas": [-12, 6, 6],
    }]


def test_doudizhu_bomb_then_rocket_overrides_the_trick():
    match = moved(new_match("doudizhu", seed=12), 0, "bid 3")
    # A small, validated rule state to force bomb precedence without relying on a deal.
    state = {**match.state, "cards": [
        ["C3", "C4"], ["S7", "H7", "C7", "D7", "C8"], ["D9", "BJ", "RJ"],
    ]}
    match = engine.Match.from_dict(replace(match, state=state).to_dict())
    match = moved(match, 0, "C3")
    match = moved(match, 1, "S7 H7 C7 D7")
    assert match.state["bombs"] == 1 and match.state["trick"]["combo"]["type"] == "bomb"
    err = move_result(match, 2, "D9")
    assert not err.ok and err.error == "illegal" and "压不过" in err.message
    match = moved(match, 2, "BJ RJ")
    assert match.state["bombs"] == 2 and match.state["trick"]["combo"]["type"] == "rocket"
    match = moved(moved(moved(match, 0, "pass"), 1, "pass"), 2, "D9")
    expect_status(match, [], {"winners": [1, 2], "text": "积分 -48 · +24 · +24"})
    assert match.state["results"][0]["antiSpring"] is True


@pytest.mark.parametrize("kind,phase", [
    ("gomoku", None), ("reversi", None), ("doudizhu", "bid"), ("doudizhu", "play"),
    ("chess", None), ("uno", None),
])
def test_seat_and_anonymous_views(kind, phase):
    match = new_match(kind, seed=12)
    if phase == "play":
        match = moved(match, 0, "bid 3")
    for i, seat in enumerate(match.seats):
        seat.plan = {"direction": f"private-plan-{i}"}

    for token in [*(seat.token for seat in match.seats), None, "invalid-token"]:
        viewer = engine.seat_by_token(match, token)
        assert viewer == (None if token in (None, "invalid-token") else int(token[-1]))
        projection = engine.view_match(match, viewer)
        rendered = canonical(projection)
        assert projection["me"] == viewer and "state" not in projection
        for i, seat in enumerate(match.seats):
            row = projection["seats"][i]
            assert set(row) == {"name", "kind", "joined"} | ({"plan"} if viewer == i else set())
            assert (seat.plan["direction"] in rendered) is (viewer == i)
            if viewer == i:
                assert row["plan"] == seat.plan
            assert all(value not in rendered for value in (seat.token, seat.actor, seat.session_id))

        view = projection["view"]
        if kind == "uno":
            assert set(view) == {
                "phase", "players", "current", "direction", "top", "discardTop", "counts",
                "hand", "drawn", "legal", "myTurn", "you", "pendingDraw", "challenge",
                "winner", "lastMove",
            }
            assert view["hand"] == ([] if viewer is None else match.state["hands"][viewer])
            assert view["you"] == viewer and view["drawn"] is None
            assert view["counts"] == [7, 7]
            assert view["myTurn"] is (viewer == 0)
            assert ("draw" in view["legal"]) is (viewer == 0)
            if viewer != 0:
                assert view["legal"] == []
            continue
        if kind == "chess":
            assert view["board"] == match.state["board"]
            assert set(view) == {
                "board", "turn", "you", "castling", "ep", "fen", "plies", "moveNumber",
                "halfmove", "check", "checkSquare", "legal", "captured", "material", "over",
            }
            assert view["you"] == (None if viewer is None else "wb"[viewer])
            assert len(view["legal"]) == 20
            continue
        if kind != "doudizhu":
            assert view["cells"] == match.state["cells"]
            assert view["you"] == (None if viewer is None else viewer + 1)
            continue
        assert not {"cards", "rng", "plays", "playsBy"} & view.keys()
        assert view["viewer"] == viewer
        assert view["hand"] == ([] if viewer is None else match.state["cards"][viewer])
        assert view["counts"] == ([17, 17, 17] if phase == "bid" else [20, 17, 17])
        assert view["bottom"] == (None if phase == "bid" else match.state["bottom"])
        if viewer != 0:
            assert view["hints"] == view["legalBids"] == []
            assert view["myTurn"] is False
        else:
            assert view["myTurn"] is True
            if phase == "bid":
                assert view["legalBids"] == [0, 1, 2, 3] and view["hints"] == []
            else:
                assert view["hints"] and view["legalBids"] == []
        visible_cards = set(view["hand"]) | set(view["bottom"] or [])
        dealt_cards = {card for cards in [*match.state["cards"], match.state["bottom"]] for card in cards}
        assert all(json.dumps(card) not in rendered for card in dealt_cards - visible_cards)


async def test_seat_plan_survives_host_database_reload(tmp_path):
    match = new_match("gomoku")
    plans = [{"direction": "先守后攻", "ttl_moves": 4}, {"direction": "other-plan-sentinel"}]
    match = replace(match, plan={"direction": "transient"})
    for seat, plan in zip(match.seats, plans):
        seat.plan = plan

    if PACKAGED:
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

        repository = import_module(f"{PREFIX}repository")
        db = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'gamehub.db'}")
        try:
            async with db.begin() as connection:
                await connection.run_sync(repository.GamehubMatch.__table__.create)

            class Database:
                session = staticmethod(async_sessionmaker(db, expire_on_commit=False))

            await repository.MatchRepository(Database()).save(match, engine.status_of(match))
            restored = await repository.MatchRepository(Database()).get(match.id)
        finally:
            await db.dispose()
    else:
        store = import_module("host.store").MatchStore(tmp_path)
        await store.init()
        try:
            await store.upsert(match)
        finally:
            await store.close()
        reader = import_module("host.store").MatchStore(tmp_path)
        await reader.init()
        try:
            restored = await reader.get(match.id)
        finally:
            await reader.close()

    assert restored is not None and restored.plan is None
    assert [seat.plan for seat in restored.seats] == plans
    for viewer in (None, 0, 1, True, 5):
        view = engine.view_match(restored, viewer)
        for i, seat in enumerate(view["seats"]):
            if type(viewer) is int and viewer == i:
                assert seat["plan"] == plans[i]
            else:
                assert "plan" not in seat

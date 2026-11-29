"""Authority game views drive the same seat-scoped renderer as local play."""

import hashlib
import json
from importlib import import_module
from pathlib import Path

import pytest

PREFIX = "nori_plugin_gamehub." if (Path(__file__).resolve().parents[1] / "__init__.py").is_file() else ""
engine = import_module(f"{PREFIX}engine")
games = import_module(f"{PREFIX}engine.games")
match = import_module(f"{PREFIX}engine.match")
types = import_module(f"{PREFIX}engine.types")


def create(mod, total):
    return mod.create(types.CreateContext(seed=4 if mod.kind == "aeroplane" else 7, players=total))


def advance(mod, state, moves):
    for move in moves:
        seat, = mod.waiting_on(state)
        result = mod.apply(state, seat, move if move is not None else mod.bot(state, seat))
        assert isinstance(result, types.MoveResultOk), result
        state = result.state
    return state


def projected(mod, state, seat):
    """Replicate projection-only differences (server is not a test dependency)."""
    view = json.loads(json.dumps(mod.view(state, seat)))
    view["kind"] = mod.kind
    if mod.kind == "doudizhu":
        view.pop("viewer")
        for play in (view["trick"], *view["recent"], *view["latest"]):
            if play is not None:
                play.pop("name")
        for hint in view["hints"]:
            hint.pop("name")
    elif mod.kind == "chess":
        view.pop("fen")  # the authority sends a flat board, not this FEN field
    elif mod.kind == "reversi" and seat not in mod.waiting_on(state):
        view["legal"] = {}
    elif mod.kind == "aeroplane" and seat not in mod.waiting_on(state):
        view["choices"] = []
    return view


CASES = [
    ("gomoku", 2, ["H8", "G7"], "Last move: G7", "Moves so far:"),
    ("reversi", 2, ["D6", None], "Last move:", "flipped"),
    ("chess", 2, ["e2e4", "d7d5", "e4d5"], "Last move: exd5 (e4d5)", "a b c d e f g h"),
    ("doudizhu", 3, ["bid 3", "3", "pass"], "Recent PUBLIC plays:", "Current PUBLIC play to beat:"),
    ("aeroplane", 2, ["roll", "launch 1", "roll"], "Last roll:", "plane 1:"),
    ("uno", 2, [None, None, None], "最近动作：", "UNO · 顶牌"),
]


@pytest.mark.parametrize("kind,total,moves,last,board", CASES)
def test_seat_roundtrip(kind, total, moves, last, board):
    mod = games.get(kind)
    original = advance(mod, create(mod, total), moves)
    seat, = mod.waiting_on(original)
    names = [f"Actual player {i}" for i in range(total)]
    view = projected(mod, original, seat)
    rebuilt = match.state_from_public_view(mod, view, seat)
    assert rebuilt is not None
    assert mod.waiting_on(rebuilt) == [seat]
    assert mod.describe(rebuilt, seat, names) == mod.describe(original, seat, names)
    assert mod.chat_context(rebuilt, seat, names) == mod.chat_context(original, seat, names)
    if hasattr(mod, "threat_summary"):
        assert mod.threat_summary(rebuilt, seat) == mod.threat_summary(original, seat)
    move = mod.bot(rebuilt, seat)
    assert move and isinstance(mod.apply(rebuilt, seat, move), types.MoveResultOk)
    assert isinstance(mod.apply(original, seat, move), types.MoveResultOk)

    prompt = match.agent_view_text_from_view(
        kind, view, seat, names=names, labels=[f"Room label {i}" for i in range(total)],
        chat_lines=["- old line", "- first", "- second", "- third"], assistance_text="Candidate: " + move,
        plan_text="Use the plan",
    )
    assert prompt is not None
    assert last in prompt and board in prompt and mod.describe(original, seat, names) in prompt
    assert f"You are {names[seat]} in seat {seat} (Room label {seat})." in prompt
    assert "Status: YOUR TURN." in prompt and "Move syntax:" in prompt
    assert "- old line" not in prompt and "- first\n- second\n- third" in prompt
    assert prompt.index("Rules:") < prompt.index("Current position:") < prompt.index("Recent messages:")
    assert prompt.index("Recent messages:") < prompt.index("Current plan:") < prompt.index("Candidate:")

    other = (seat + 1) % total
    other_view = projected(mod, original, other)
    other_state = match.state_from_public_view(kind, other_view, other)
    assert other_state is not None
    assert mod.describe(other_state, other, names) == mod.describe(original, other, names)
    assert f"Status: waiting for {names[seat]}." in match.agent_view_text_from_view(kind, other_view, other, names=names)

    if mod.hidden_information:
        key = "cards" if kind == "doudizhu" else "hands"
        assert all(card is None for card in rebuilt[key][other])
        # Even accidentally asking for another seat must not render placeholders.
        other_text = mod.describe(rebuilt, other, names)
        public_text = mod.describe(original, None, names)
        assert other_text == public_text
        assert mod.bot(other_state, seat) is None


def test_over_and_external_outcome():
    mod = games.get("gomoku")
    state = advance(mod, create(mod, 2), ["A1", "A2", "B1", "B2", "C1", "C2", "D1", "D2", "E1"])
    view = projected(mod, state, 0)
    text = match.agent_view_text_from_view(mod, view, 0, names=["Alice", "Bob"], assistance_text="not active")
    assert "GAME OVER: Alice 胜 · 黑连五." in text and "Last move: E1." in text
    assert "not active" not in text and "Status: YOUR TURN" not in text
    live = projected(mod, create(mod, 2), 0)
    text = match.agent_view_text_from_view("gomoku", live, 0, names=["Alice", "Bob"],
                                           status_text="GAME OVER: Bob 胜 · 认输.")
    assert "GAME OVER: Bob 胜 · 认输." in text and "Status: YOUR TURN" not in text
    assert "Bot top-3 recommendations" not in text


def test_delegate_assistance_defaults_and_overrides():
    mod = games.get("gomoku")
    state = advance(mod, create(mod, 2), ["H8"])
    seat = 1
    view = projected(mod, state, seat)
    names = ["Alice", "Bob"]
    text = match.agent_view_text_from_view(mod, view, seat, names=names, chat_lines=None)
    assert "Bot top-3 recommendations" in text
    assert "Threat analysis" in text and "Recent messages:" not in text
    text = match.agent_view_text_from_view(mod, view, seat, names=names, assistance_text="",
                                           status_text="Override: local UI turn status.", threat_analysis=False)
    assert "Override: local UI turn status." in text and "Status: YOUR TURN" not in text
    assert "Bot top-3 recommendations" not in text and "Threat analysis" not in text


def test_chess_fen_board_keeps_counters_capture_and_en_passant():
    mod = games.get("chess")
    state = advance(mod, create(mod, 2), ["e2e4", "a7a6", "e4e5", "d7d5"])
    seat = 0
    view = projected(mod, state, seat)
    view["board"] = mod.view(state, seat)["fen"]
    rebuilt = match.state_from_public_view(mod, view, seat)
    assert rebuilt is not None
    assert mod.describe(rebuilt, seat, ["Alice", "Bob"]) == mod.describe(state, seat, ["Alice", "Bob"])
    assert isinstance(mod.apply(rebuilt, seat, "e5d6"), types.MoveResultOk)
    assert match.state_from_public_view(mod, {**view, "ep": None}, seat) is None


def test_bid_hides_bottom_and_cannot_fabricate_deal():
    mod = games.get("doudizhu")
    state = advance(mod, create(mod, 3), ["pass"])
    rebuilt = match.state_from_public_view(mod, projected(mod, state, 1), 1)
    assert rebuilt is not None and rebuilt["bottom"] is None
    names = ["Alice", "Bob", "Eve"]
    assert mod.describe(rebuilt, 1, names) == mod.describe(state, 1, names)
    assert "Bottom cards: 3 hidden cards" in mod.describe(rebuilt, 1, names)
    assert mod.apply(rebuilt, 1, "bid 3").state == rebuilt


def test_uno_private_pending_draw_and_nonmoving_view():
    mod = games.get("uno")
    state = advance(mod, create(mod, 2), ["draw"])
    for _ in range(20):
        if state["drawn"] is not None:
            break
        state = advance(mod, state, ["draw"])
    assert state["drawn"] is not None
    current = state["current"]
    names = ["Alice", "Bob"]
    for seat in (current, 1 - current):
        rebuilt = match.state_from_public_view(mod, projected(mod, state, seat), seat)
        assert rebuilt is not None
        text = mod.describe(rebuilt, seat, names)
        assert text == mod.describe(state, seat, names)
        assert ("你抽到的牌：" in text) == (seat == current)
    assert mod.apply(rebuilt, current, "end").error == "没有该座位的私有视图"


@pytest.mark.parametrize("kind,total,moves,last,board", CASES)
def test_malformed_or_wrong_seat_views_fail_closed(kind, total, moves, last, board):
    mod = games.get(kind)
    original = advance(mod, create(mod, total), moves)
    seat, = mod.waiting_on(original)
    view = projected(mod, original, seat)
    assert match.state_from_public_view(kind, view, (seat + 1) % total) is None
    assert match.state_from_public_view(kind, view, True) is None
    assert match.state_from_public_view("unknown", view, seat) is None
    essential = {"gomoku": "cells", "reversi": "flipped", "chess": "captured", "doudizhu": "hand",
                 "aeroplane": "players", "uno": "top"}[kind]
    missing = dict(view)
    del missing[essential]
    for bad in ({}, missing, {**view, essential: False}, {**view, "you": False}, {**view, "kind": "wrong"}):
        assert match.state_from_public_view(kind, bad, seat) is None
        assert match.agent_view_text_from_view(kind, bad, seat, names=["x"] * total) is None


LOCAL_PROMPT_SHA256 = {
    "gomoku": "7645a0eee873dd28240afc87b823460a753271feb2e6e8a666b2b38ee00091d2",
    "reversi": "8f8706a14c94cb61b653fb629ebd59074647bb42014d50476c4297604f4739a8",
    "doudizhu": "3e807758f4ba4661fe451585d6ef1e225c9f754269eb6599685eb086a3093194",
    "chess": "dd94f206eb2da7965bfd3a024c7e98adbde7170476d4b297c6bc784d82afa98a",
    "aeroplane": "3813c5311d23a421e41d8dfe49f60ecaa2a0a15c2661367bc34ec9565608ef33",
    "uno": "2cf7a4eaf4a2f8b91be1a81bbe181982df90ebf91a771c3d99cc6b7b5ed6c627",
}


@pytest.mark.parametrize("kind,total,moves,last,board", CASES)
def test_local_prompt_byte_golden(kind, total, moves, last, board):
    local = engine.create_match(engine.NewMatchOptions(
        id=f"view-golden-{kind}", kind=kind, seed=7, now=1000, autoplay_bots=False,
        seats=[engine.NewSeat(kind="human", name=f"Player {i}", joined=True, token=str(i)) for i in range(total)],
    ))
    seat, = games.get(kind).waiting_on(local.state)
    text = match.agent_view_text(local, seat, plan_text="Play carefully", plan_review=True,
                                 group_messages=[{"sender": "Gallery", "text": "A public comment"}])
    assert hashlib.sha256(text.encode("utf-8")).hexdigest() == LOCAL_PROMPT_SHA256[kind]


def test_chess_opening_view_tolerates_explicit_null_metadata():
    """authority 若在开局显式下发 last/result=null，重建仍应成功。"""
    mod = games.get("chess")
    opening = create(mod, 2)
    view = projected(mod, opening, 0)
    view["last"] = None
    view["result"] = None
    rebuilt = match.state_from_public_view("chess", view, 0)
    assert rebuilt is not None
    assert "last" not in rebuilt and "result" not in rebuilt
    # 有历史棋步却没有 last：仍然判非法，不能凭空补一手。
    played = advance(mod, opening, ["e2e4"])
    broken = projected(mod, played, 0)
    broken["last"] = None
    assert match.state_from_public_view("chess", broken, 0) is None

"""Chess bot regressions for fifty-move adjudication."""

import pytest

from engine.games.chess import bot as chess_search
from engine.games.chess.rules import apply_move, chess_from_fen, chess_legal_moves


@pytest.mark.parametrize("parity", ["0", "1"], ids=["runtime", "parity"])
@pytest.mark.parametrize("rank_two", ["8", "1PPPPPPP"], ids=["quiet-only", "with-pawn-moves"])
def test_bot_prefers_checkmate_at_fifty_move_limit(monkeypatch, parity, rank_two):
    monkeypatch.setenv("CHESS_BOT_PARITY", parity)
    state = chess_from_fen(f"6k1/5ppp/8/8/8/8/{rank_two}/R6K w - - 99 60")
    finished, san = apply_move(state, "a1a8")
    assert finished["halfmove"] == 100
    assert finished["result"] == {"winner": "w", "text": "将死"}
    assert san == "Ra8#"

    assert chess_search.chess_bot(state, 0) == "a1a8"
    best = chess_search.chess_rank(state, 0)[0]
    assert best["move"] == "a1a8"
    assert best["score"] > 0
    assert best["bound"] == "exact"


@pytest.mark.parametrize("parity", ["0", "1"], ids=["runtime", "parity"])
def test_bot_scores_nonmating_fifty_move_draws_zero(monkeypatch, parity):
    monkeypatch.setenv("CHESS_BOT_PARITY", parity)
    state = chess_from_fen("6k1/8/8/8/8/8/8/R6K w - - 99 60")
    finished, san = apply_move(state, "a1a8")
    assert finished["halfmove"] == 100
    assert finished["result"] == {"winner": "draw", "text": "五十步和棋"}
    assert san == "Ra8+"
    ranked = chess_search.chess_rank(state, 0)
    assert {row["move"] for row in ranked} == set(chess_legal_moves(state))
    assert all(row["score"] == 0 and row["bound"] == "exact" for row in ranked)

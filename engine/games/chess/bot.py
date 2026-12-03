"""Deterministic chess search, ported from rain-go's chess-bot.ts.

Adapted from SerenQi/rain-go (06e4b75), under the MIT license (LICENSE.rain-go).
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache
from typing import TypedDict

from .rules import ChessColor, ChessState, Mv, Pos, attacked, in_check, king_sq, legal_moves, play, pseudo_moves, uci_of

_VAL = {"p": 100, "n": 320, "b": 330, "r": 500, "q": 900, "k": 0}
_MATE = 100_000
_INF = 1_000_000_000

# White's board indexing: a8 first. Black's tables are flipped vertically.
_PST = {
    "p": (
        0, 0, 0, 0, 0, 0, 0, 0,
        50, 50, 50, 50, 50, 50, 50, 50,
        10, 10, 20, 30, 30, 20, 10, 10,
        5, 5, 10, 25, 25, 10, 5, 5,
        0, 0, 0, 20, 20, 0, 0, 0,
        5, -5, -10, 0, 0, -10, -5, 5,
        5, 10, 10, -20, -20, 10, 10, 5,
        0, 0, 0, 0, 0, 0, 0, 0,
    ),
    "n": (
        -50, -40, -30, -30, -30, -30, -40, -50,
        -40, -20, 0, 0, 0, 0, -20, -40,
        -30, 0, 10, 15, 15, 10, 0, -30,
        -30, 5, 15, 20, 20, 15, 5, -30,
        -30, 0, 15, 20, 20, 15, 0, -30,
        -30, 5, 10, 15, 15, 10, 5, -30,
        -40, -20, 0, 5, 5, 0, -20, -40,
        -50, -40, -30, -30, -30, -30, -40, -50,
    ),
    "b": (
        -20, -10, -10, -10, -10, -10, -10, -20,
        -10, 0, 0, 0, 0, 0, 0, -10,
        -10, 0, 5, 10, 10, 5, 0, -10,
        -10, 5, 5, 10, 10, 5, 5, -10,
        -10, 0, 10, 10, 10, 10, 0, -10,
        -10, 10, 10, 10, 10, 10, 10, -10,
        -10, 5, 0, 0, 0, 0, 5, -10,
        -20, -10, -10, -10, -10, -10, -10, -20,
    ),
    "r": (
        0, 0, 0, 0, 0, 0, 0, 0,
        5, 10, 10, 10, 10, 10, 10, 5,
        -5, 0, 0, 0, 0, 0, 0, -5,
        -5, 0, 0, 0, 0, 0, 0, -5,
        -5, 0, 0, 0, 0, 0, 0, -5,
        -5, 0, 0, 0, 0, 0, 0, -5,
        -5, 0, 0, 0, 0, 0, 0, -5,
        0, 0, 0, 5, 5, 0, 0, 0,
    ),
    "q": (
        -20, -10, -10, -5, -5, -10, -10, -20,
        -10, 0, 0, 0, 0, 0, 0, -10,
        -10, 0, 5, 5, 5, 5, 0, -10,
        -5, 0, 5, 5, 5, 5, 0, -5,
        0, 0, 5, 5, 5, 5, 0, -5,
        -10, 5, 5, 5, 5, 5, 0, -10,
        -10, 0, 5, 0, 0, 0, 0, -10,
        -20, -10, -10, -5, -5, -10, -10, -20,
    ),
    "k": (
        -30, -40, -40, -50, -50, -40, -40, -30,
        -30, -40, -40, -50, -50, -40, -40, -30,
        -30, -40, -40, -50, -50, -40, -40, -30,
        -30, -40, -40, -50, -50, -40, -40, -30,
        -20, -30, -30, -40, -40, -30, -30, -20,
        -10, -20, -20, -20, -20, -20, -20, -10,
        20, 20, 0, 0, 0, 0, 20, 20,
        20, 30, 10, 0, 0, 10, 30, 20,
    ),
}
_KING_END = (
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50,
)
_INFO = {
    piece: (
        tuple(sign * (_VAL[kind] + _PST[kind][sq ^ flip]) for sq in range(64)),
        _VAL[kind] if kind != "p" else 0,
        sign > 0,
    )
    for kind in "pnbrq"
    for piece, sign, flip in ((kind.upper(), 1, 0), (kind, -1, 56))
}


def _evaluate(b: list[str], turn: ChessColor) -> int:
    score = officers_w = officers_b = 0
    kw = kb = -1
    for sq, piece in enumerate(b):
        if piece == ".":
            continue
        if piece == "K":
            kw = sq
        elif piece == "k":
            kb = sq
        else:
            table, heavy, white = _INFO[piece]
            score += table[sq]
            if white:
                officers_w += heavy
            else:
                officers_b += heavy
    endgame = officers_w + officers_b <= 1400
    kings = _KING_END if endgame else _PST["k"]
    if kw >= 0:
        score += kings[kw]
    if kb >= 0:
        score -= kings[kb ^ 56]
    if endgame and kw >= 0 and kb >= 0:
        mat = officers_w - officers_b + 100 * (b.count("P") - b.count("p"))
        if abs(mat) >= 300 and (officers_b if mat > 0 else officers_w) <= 330:
            loser = kb if mat > 0 else kw
            f, r = loser & 7, loser >> 3
            center = max(3 - f, f - 4) + max(3 - r, r - 4)
            dist = max(abs((kw & 7) - (kb & 7)), abs((kw >> 3) - (kb >> 3)))
            bonus = 10 * center + 4 * (7 - dist)
            score += bonus if mat > 0 else -bonus
    return score if turn == "w" else -score


def _is_capture(b: list[str], m: Mv) -> bool:
    return b[m.to] != "." or bool(m.flag & 2)


def _order_key(b: list[str], m: Mv, turn: ChessColor) -> int:
    kind = b[m.frm].lower()
    if _is_capture(b, m):
        victim = "p" if m.flag & 2 else b[m.to].lower()
        return 100_000 + _VAL[victim] * 10 - _VAL[kind] // 10 + (_VAL[m.promo] if m.promo else 0)
    if m.promo:
        return 90_000 + _VAL[m.promo]
    flip = 0 if turn == "w" else 56
    table = _PST[kind]
    return table[m.to ^ flip] - table[m.frm ^ flip]


def _ordered(p: Pos, moves: list[Mv]) -> list[Mv]:
    return sorted(moves, key=lambda m: _order_key(p.board, m, p.turn), reverse=True)


def _legal_after(next_pos: Pos, mover: ChessColor) -> bool:
    k = king_sq(next_pos.board, mover)
    return k < 0 or not attacked(next_pos.board, k, next_pos.turn)


@dataclass
class _Search:
    nodes: int = 0
    limit: int = _INF
    aborted: bool = False

    def enter(self) -> bool:
        self.nodes += 1
        if self.nodes > self.limit:
            self.aborted = True
        return not self.aborted


def _quiesce(p: Pos, alpha: int, beta: int, qd: int, ctx: _Search) -> int:
    if not ctx.enter():
        return 0
    stand = _evaluate(p.board, p.turn)
    if stand >= beta or qd >= 6:
        return stand
    if stand > alpha:
        alpha = stand
    for m in _ordered(p, pseudo_moves(p, True)):
        next_pos = play(p, m)
        if not _legal_after(next_pos, p.turn):
            continue
        v = -_quiesce(next_pos, -beta, -alpha, qd + 1, ctx)
        if ctx.aborted:
            return 0
        if v >= beta:
            return v
        if v > alpha:
            alpha = v
    return alpha


def _negamax(p: Pos, depth: int, alpha: int, beta: int, ply: int, ctx: _Search) -> int:
    if depth <= 0:
        return _quiesce(p, alpha, beta, 0, ctx)
    if not ctx.enter():
        return 0
    best = -_INF
    for m in _ordered(p, pseudo_moves(p)):
        next_pos = play(p, m)
        if not _legal_after(next_pos, p.turn):
            continue
        v = -_negamax(next_pos, depth - 1, -beta, -alpha, ply + 1, ctx)
        if ctx.aborted:
            return 0
        if v > best:
            best = v
        if v > alpha:
            alpha = v
        if alpha >= beta:
            break
    if best == -_INF:
        return -_MATE + ply if in_check(p) else 0
    return best


def _hash(s: str) -> int:
    h = 0x811C9DC5
    for c in s:  # Chess boards, turn, plies and UCI are ASCII.
        h = ((h ^ ord(c)) * 0x01000193) & 0xFFFFFFFF
    return h


@dataclass(frozen=True)
class _Limits:
    depth_one: int
    depth_two: int
    deeper: int
    confirm: int = 0


_PARITY_LIMITS = _Limits(_INF, 60_000, 16_000)
# The depth limits are cumulative; confirmations have a separate node allowance.
# Keep enough headroom for a synchronous runtime call on slower hosts.
_RUNTIME_LIMITS = _Limits(4_000, 6_000, 4_000, 500)
_NEAR_BEST_CP = 35


@dataclass(frozen=True)
class _Root:
    uci: str
    next_pos: Pos
    draw: bool


@dataclass(frozen=True)
class _Score:
    move: str
    score: int
    bound: str
    variation_ok: bool = False


class RankedMove(TypedDict):
    move: str
    score: float
    bound: str
    variation_ok: bool


def _repeats(halfmove: int, history: frozenset[str], pos: Pos, next_pos: Pos, move: Mv) -> bool:
    if _is_capture(pos.board, move) or pos.board[move.frm].lower() == "p":
        return False
    if halfmove >= 99:
        # Checkmate takes precedence over the fifty-move draw.
        return not in_check(next_pos) or bool(legal_moves(next_pos))
    key = f"{''.join(next_pos.board)} {next_pos.turn} {next_pos.castling or '-'} -"
    return key in history


def _confirm_variations(
    completed: list[tuple[int, _Score]], roots: list[_Root], depth: int, limit: int
) -> list[_Score]:
    best = completed[0][1]
    if limit <= 0 or best.bound != "exact" or abs(best.score) >= _MATE - 10:
        return [row for _, row in completed]
    threshold = best.score - _NEAR_BEST_CP
    ctx = _Search(limit=limit)
    checked = [best]
    confirmed = 0
    for i, row in completed[1:]:
        if row.score >= threshold and confirmed < 2 and not ctx.aborted:
            if row.bound == "exact":
                row = _Score(row.move, row.score, "exact", True)
            elif row.bound == "upper":
                # Root score >= threshold iff the child fails low at -threshold.
                # This proves the threshold, but the displayed root score remains an upper bound.
                child = _negamax(roots[i].next_pos, depth - 1, -threshold, 1 - threshold, 1, ctx)
                if not ctx.aborted and child <= -threshold:
                    row = _Score(row.move, row.score, "upper", True)
            confirmed += row.variation_ok
        checked.append(row)
    return checked


@lru_cache(maxsize=32)
def _search(
    board: str, turn: ChessColor, castling: str, ep: int | None, halfmove: int, plies: int,
    history: frozenset[str], limits: _Limits,
) -> tuple[_Score, ...]:
    pos = Pos(list(board), turn, castling, ep)
    legal = legal_moves(pos)
    if not legal:
        return ()
    if len(legal) == 1:
        return (_Score(uci_of(legal[0]), 0, "unsearched"),)

    seed = _hash(f"{board}{turn}{plies}")
    ordered = sorted(legal, key=lambda m: (-_order_key(pos.board, m, turn), _hash(f"{seed}:{uci_of(m)}")))
    roots: list[_Root] = []
    for move in ordered:
        next_pos = play(pos, move)
        roots.append(_Root(uci_of(move), next_pos, _repeats(halfmove, history, pos, next_pos, move)))
    order = list(range(len(roots)))
    max_depth = 4 if sum(piece not in ".pPkK" for piece in board) <= 3 else 3
    ctx = _Search()
    completed = [(i, _Score(roots[i].uci, 0, "unsearched")) for i in order]
    completed_depth = 0
    for depth in range(1, max_depth + 1):
        ctx.limit = limits.depth_one if depth == 1 else limits.depth_two if depth == 2 else limits.deeper
        ctx.aborted = False
        alpha = -_INF
        scores = []
        for i in order:
            root = roots[i]
            v = 0 if root.draw else -_negamax(root.next_pos, depth - 1, -_INF, -alpha, 1, ctx)
            if ctx.aborted:
                break
            # A root fail-low can tie alpha without actually tying the best score.
            scores.append((i, _Score(root.uci, v, "exact" if root.draw or v > alpha else "upper")))
            alpha = max(alpha, v)
        if ctx.aborted:
            break
        completed = sorted(scores, key=lambda r: r[1].score, reverse=True)
        completed_depth = depth
        if alpha >= _MATE - 10:
            break
        order = [i for i, _ in completed]
    return tuple(_confirm_variations(completed, roots, completed_depth, limits.confirm))


def _rank(state: ChessState) -> tuple[_Score, ...]:
    if state.get("result") is not None:
        return ()
    return _search(
        state["board"], state["turn"], state["castling"], state["ep"], state["halfmove"], state["plies"],
        frozenset(state["history"]), _PARITY_LIMITS if os.environ.get("CHESS_BOT_PARITY") == "1" else _RUNTIME_LIMITS,
    )


def chess_bot(state: ChessState, seat: int) -> str:
    """Return the top UCI move, or an empty string when over; turn comes from state."""
    ranked = _rank(state)
    return ranked[0].move if ranked else ""


def chess_rank(state: ChessState, seat: int) -> list[RankedMove]:
    """Return fresh rank rows; only variation_ok alternatives are proven near-best.

    Scores are centipawn estimates at the last completed depth. ``upper`` is a
    search bound, not an exact value; ``unsearched`` carries no score estimate.
    """
    return [
        {"move": row.move, "score": float(row.score), "bound": row.bound, "variation_ok": row.variation_ok}
        for row in _rank(state)
    ]

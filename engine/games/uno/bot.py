"""Conservative, deterministic fallback for every active UNO phase."""

from ...types import Seat
from .cards import WILDS
from .rules import UnoState, legal_moves


def choose_move(state: UnoState, seat: Seat) -> str | None:
    moves = legal_moves(state, seat)
    if not moves:
        return None
    if "pass" in moves:
        return "pass"
    plays = [move for move in moves if move.startswith("play ")]
    if plays:
        return min(plays, key=lambda move: (move.split()[1] in WILDS, move))
    return moves[0]

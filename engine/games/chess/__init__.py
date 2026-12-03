"""GameHub module for the chess port from SerenQi/rain-go (06e4b75, MIT)."""

from __future__ import annotations

from typing import Any

from ...types import (
    CreateContext,
    GameModule,
    MoveResult,
    MoveResultErr,
    MoveResultOk,
    OptionSpec,
    Outcome,
    PlayerSpec,
    Seat,
)
from .bot import RankedMove, chess_bot, chess_rank
from .rules import (
    EN_PASSANT,
    START_FEN,
    ChessColor,
    ChessState,
    apply_move,
    chess_from_fen,
    chess_legal_moves,
    chess_square_name,
    fen_of,
    in_check,
    king_sq,
    legal_moves,
    material,
    opp,
    san_of,
    to_pos,
    uci_of,
)


_COLOR_EN = {"w": "White", "b": "Black"}
_COLOR_ZH = {"w": "白方", "b": "黑方"}
_LETTER_CASE = {"w": "uppercase", "b": "lowercase"}
_REASON_EN = {
    "将死": "checkmate",
    "逼和": "stalemate (draw)",
    "五十步和棋": "fifty-move rule (draw)",
    "三次重复": "threefold repetition (draw)",
    "子力不足": "insufficient material (draw)",
}
_BOARD_ALPHABET = frozenset(".PNBRQKpnbrqk")
_CAPTURE_ALPHABET = {"w": frozenset("pnbrq"), "b": frozenset("PNBRQ")}
_KEY_EVENTS = ("check", "capture", "castle", "promotion", "mate")


def _color_of(seat: Seat) -> ChessColor:
    return "w" if seat == 0 else "b"


def _seat_of(color: ChessColor) -> Seat:
    return 0 if color == "w" else 1


def _board_text(board: str) -> str:
    files = "    a b c d e f g h"
    rows = [f" {8 - row}  {' '.join(board[row * 8:row * 8 + 8])}  {8 - row}" for row in range(8)]
    return "\n".join([files, *rows, files])


def _is_square(value: Any) -> bool:
    return type(value) is int and 0 <= value < 64


def validate_chess_state(state: Any) -> str:
    """Check the persisted wire shape without replaying the game or searching."""
    if not isinstance(state, dict):
        return "state 非法"
    board = state.get("board")
    if (
        not isinstance(board, str) or len(board) != 64 or not _BOARD_ALPHABET.issuperset(board)
        or board.count("K") != 1 or board.count("k") != 1
    ):
        return "state.board 非法"
    if state.get("turn") not in ("w", "b"):
        return "state.turn 非法"
    castling = state.get("castling")
    if not isinstance(castling, str) or castling != "".join(right for right in "KQkq" if right in castling):
        return "state.castling 非法"
    if "ep" not in state or (state["ep"] is not None and not _is_square(state["ep"])):
        return "state.ep 非法"
    for key, minimum in (("halfmove", 0), ("fullmove", 1), ("plies", 0)):
        if type(state.get(key)) is not int or state[key] < minimum:
            return f"state.{key} 非法"
    # FEN starts carry a historical halfmove/fullmove clock, but only one history key.
    history = state.get("history")
    if not isinstance(history, list) or not history or not all(isinstance(key, str) for key in history):
        return "state.history 非法"
    captured = state.get("captured")
    if not isinstance(captured, dict) or any(
        not isinstance(captured.get(color), str) or not allowed.issuperset(captured[color])
        for color, allowed in _CAPTURE_ALPHABET.items()
    ):
        return "state.captured 非法"
    if "last" in state:
        last = state["last"]
        if not isinstance(last, dict) or not _is_square(last.get("from")) or not _is_square(last.get("to")):
            return "state.last 非法"
        uci, san = last.get("uci"), last.get("san")
        base = chess_square_name(last["from"]) + chess_square_name(last["to"])
        if (
            last["from"] == last["to"] or not isinstance(uci, str) or uci[:4] != base
            or uci[4:] not in ("", "q", "r", "b", "n") or not isinstance(san, str) or not san.strip()
        ):
            return "state.last 非法"
    if "result" in state:
        result = state["result"]
        if not isinstance(result, dict):
            return "state.result 非法"
        winner, text = result.get("winner"), result.get("text")
        if (
            winner not in ("w", "b", "draw") or not isinstance(text, str) or text not in _REASON_EN
            or (winner == "draw") != (text != "将死")
        ):
            return "state.result 非法"
    return ""


class Chess(GameModule):
    kind = "chess"
    name = {"zh": "国际象棋", "en": "Chess"}
    family = "棋"
    blurb = "经典西洋棋，将死对方的王。"
    ready = True
    players = PlayerSpec(2, 2, 2)
    options: list[OptionSpec] = []
    supports_turn_driver = True
    supports_levels = True
    rules = "\n".join((
        "Standard chess moves for two players, with automatic draws as described below. "
        "Seat 0 plays White and moves first; seat 1 plays Black. "
        "Pieces move as usual: king one square any direction, queen any distance straight or diagonal, rook "
        "straight, bishop diagonal, knight in an L and may jump, pawns forward one (two from their starting rank) "
        "and capture diagonally forward.",
        "Castling: move the king two squares toward an unmoved rook (e1g1 / e1c1 for White, e8g8 / e8c8 for Black); "
        "the king and that rook must not have moved, the squares between them must be empty, and the king may not "
        "be in check, pass through an attacked square or land in check.",
        "En passant: a pawn that just advanced two squares may be captured by an enemy pawn beside it as if it "
        "had moved one, on the very next move only.",
        "Promotion: a pawn reaching the last rank becomes a queen, rook, bishop or knight (queen if you do not say).",
        "No move may leave your own king in check. Checkmate wins. Stalemate, 100 plies without a capture or pawn "
        "move (fifty-move rule), the same position occurring three times (threefold repetition) and insufficient "
        "mating material are draws and end the game automatically.",
        'Moves: UCI "from-square to-square" such as "e2e4", "g1f3", castling as the king move "e1g1", promotion '
        'with a suffix "e7e8q" (q/r/b/n). Standard algebraic (SAN) such as "Nf3", "exd5", "O-O", "e8=Q" is also accepted.',
    ))
    move_help = 'UCI like "e2e4", "e1g1" (castle), "e7e8q" (promote); SAN like "Nf3" or "O-O" also works'

    def create(self, ctx: CreateContext) -> ChessState:
        return chess_from_fen(START_FEN)

    def validate_state(self, state: Any) -> str:
        return validate_chess_state(state)

    def apply(self, state: ChessState, seat: Seat, move: str) -> MoveResult:
        if "result" in state:
            return MoveResultErr("对局已经结束")
        if type(seat) is not int or seat != _seat_of(state["turn"]):
            return MoveResultErr("还没轮到你")
        try:
            next_state, san = apply_move(state, move)
        except ValueError as exc:
            return MoveResultErr(str(exc))
        return MoveResultOk(next_state, san)

    def waiting_on(self, state: ChessState) -> list[Seat]:
        return [] if "result" in state else [_seat_of(state["turn"])]

    def outcome(self, state: ChessState) -> Outcome | None:
        if "result" not in state:
            return None
        result = state["result"]
        winner = result["winner"]
        return Outcome([] if winner == "draw" else [_seat_of(winner)], result["text"])

    def seat_labels(self, state: ChessState) -> list[str]:
        return ["白方", "黑方"]

    def view(self, state: ChessState, viewer: Seat | None) -> dict[str, Any]:
        pos = to_pos(state)
        check = in_check(pos)
        view: dict[str, Any] = {
            "board": state["board"],
            "turn": pos.turn,
            "you": None if viewer is None else _color_of(viewer),
            "castling": pos.castling,
            "ep": pos.ep,
            "fen": fen_of(state),
            "plies": state["plies"],
            "moveNumber": state["fullmove"],
            "halfmove": state["halfmove"],
            "check": check,
            "checkSquare": king_sq(pos.board, pos.turn) if check else None,
            "legal": [] if "result" in state else [uci_of(move) for move in legal_moves(pos)],
            "captured": {color: state["captured"][color] for color in _COLOR_ZH},
            "material": material(state["board"]),
            "over": "result" in state,
        }
        if "last" in state:
            last = state["last"]
            view["last"] = {key: last[key] for key in ("from", "to", "uci", "san")}
        if "result" in state:
            result = state["result"]
            view["result"] = {"winner": result["winner"], "text": result["text"]}
        return view

    def describe(self, state: ChessState, seat: Seat | None, names: list[str]) -> str:
        def player(color: ChessColor, fallback: str) -> str:
            index = _seat_of(color)
            return names[index] if index < len(names) and names[index] else fallback

        ai = None if seat is None else _color_of(seat)
        them = player(opp(ai), "Your opponent") if ai is not None else ""
        pos = to_pos(state)
        turn = _COLOR_EN[pos.turn]
        if ai is None:
            out = [f"White: {player('w', 'White')}. Black: {player('b', 'Black')}."]
        else:
            other = opp(ai)
            out = [
                f"You play {_COLOR_EN[ai]} ({_LETTER_CASE[ai]} letters). "
                f"{them} plays {_COLOR_EN[other]} ({_LETTER_CASE[other]} letters)."
            ]
        if "result" in state:
            result = state["result"]
            winner = result["winner"]
            if winner == "draw":
                who = "Draw"
            elif ai is None:
                who = f"{_COLOR_EN[winner]} won"
            else:
                who = f"{'You' if winner == ai else them} ({_COLOR_EN[winner]}) won"
            out.append(f"Game over: {_REASON_EN[result['text']]}. {who}.")
        elif ai is None:
            out.append(f"Move {state['fullmove']}, {turn} to move.")
        else:
            status = "YOUR TURN." if pos.turn == ai else f"waiting for {them}."
            out.append(f"Move {state['fullmove']}, {turn} to move: {status}")
        if "last" in state:
            last = state["last"]
            mover = opp(pos.turn)
            if ai is None:
                name = player(mover, _COLOR_EN[mover])
            else:
                name = "you" if mover == ai else them
            out.append(f"Last move: {last['san']} ({last['uci']}) by {name}.")
        if "result" not in state and in_check(pos):
            square = chess_square_name(king_sq(pos.board, pos.turn))
            if ai is None:
                out.append(f"CHECK: {turn}'s king on {square} is in check.")
            elif pos.turn == ai:
                out.append(f"CHECK: your king on {square} is in check. You must get out of check.")
            else:
                out.append("You are giving check.")
        mat = material(state["board"])
        balance = ""
        if ai is not None:
            diff = mat[ai] - mat[opp(ai)]
            relative = "even" if diff == 0 else f"you are {'up' if diff > 0 else 'down'} {abs(diff)}"
            balance = f" ({relative})"
        captured_w = " ".join(state["captured"]["w"]) or "none"
        captured_b = " ".join(state["captured"]["b"]) or "none"
        out.extend((
            f"Material: White {mat['w']}, Black {mat['b']}{balance}. "
            f"Captured by White: {captured_w}. Captured by Black: {captured_b}.",
            f"Castling rights: {pos.castling or 'none'}. Halfmove clock: {state['halfmove']}/100.",
            f"FEN: {fen_of(state)}",
            "",
            _board_text(state["board"]),
            "(White at the bottom. Uppercase = White, lowercase = Black, . = empty.)",
        ))
        if pos.turn == ai and "result" not in state:
            legal = legal_moves(pos)
            out.extend((
                "",
                f"Your legal moves ({len(legal)}), UCI with SAN in brackets:",
                ", ".join(f"{uci_of(move)} ({san_of(pos, move, legal)})" for move in legal),
                'Reply with one move, e.g. "e2e4"; promotions take a suffix like "e7e8q".',
            ))
        return "\n".join(out)

    def bot(self, state: ChessState, seat: Seat) -> str:
        return chess_bot(state, seat)

    def ranked_moves(self, state: ChessState, seat: Seat) -> list[RankedMove]:
        # The bot port owns the shared bounded cache; views and context never query it.
        return chess_rank(state, seat)

    def threat_summary(self, state: ChessState, seat: Seat) -> str:
        if "result" in state:
            return ""
        pos = to_pos(state)
        who = "己方" if pos.turn == _color_of(seat) else "对方"
        king = chess_square_name(king_sq(pos.board, pos.turn))
        legal = legal_moves(pos)
        if in_check(pos):
            return f"{who}王（{king}）被将军。合法解将（UCI）：" + ", ".join(map(uci_of, legal))
        captures = [uci_of(move) for move in legal if move.flag & EN_PASSANT or pos.board[move.to] != "."]
        return f"{who}王（{king}）未被将军。当前合法吃子（UCI）：" + (", ".join(captures) or "无")

    def chat_context(self, state: ChessState, viewer: Seat | None, names: list[str] | None = None) -> str:
        sides = []
        for seat, label in enumerate(self.seat_labels(state)):
            if names and seat < len(names) and names[seat]:
                label += f"：{names[seat]}"
            if viewer == seat:
                label += "（你）"
            sides.append(label)
        lines = ["国际象棋 · " + " / ".join(sides)]
        pos = to_pos(state)
        if "result" in state:
            result = state["result"]
            winner = result["winner"]
            verdict = "和棋" if winner == "draw" else _COLOR_ZH[winner] + "获胜"
            lines.append(f"终局：{result['text']}（{verdict}）。")
        else:
            status = f"第 {state['fullmove']} 回合 · {_COLOR_ZH[pos.turn]}行棋"
            if in_check(pos):
                status += f" · 王在 {chess_square_name(king_sq(pos.board, pos.turn))} 被将军"
            lines.append(status)
        if "last" in state:
            last = state["last"]
            lines.append(f"上一手：{last['san']}（{last['uci']}）")
        lines.extend((
            "白方在下；大写为白，小写为黑，. 为空格。",
            _board_text(state["board"]),
            f"FEN: {fen_of(state)}",
        ))
        if viewer == _seat_of(pos.turn) and "result" not in state:
            lines.append("合法着法（UCI）：" + ", ".join(chess_legal_moves(state)))
        return "\n".join(lines)

    def key_events(
        self,
        state: ChessState,
        *,
        before: ChessState | None = None,
        seat: Seat | None = None,
    ) -> dict[str, bool]:
        flags = dict.fromkeys((*_KEY_EVENTS, "key"), False)
        last = state.get("last")
        if (
            before is None or "result" in before or not last or last == before.get("last")
            or state["plies"] != before["plies"] + 1 or state["turn"] != opp(before["turn"])
            or state["board"] == before["board"] or (seat is not None and seat != _seat_of(before["turn"]))
        ):
            return flags
        mover = before["turn"]
        flags["check"] = in_check(to_pos(state))
        flags["capture"] = len(state["captured"][mover]) > len(before["captured"][mover])
        flags["castle"] = last["san"].rstrip("+#") in ("O-O", "O-O-O")
        flags["promotion"] = len(last["uci"]) == 5
        flags["mate"] = "result" in state and state["result"]["text"] == "将死"
        flags["key"] = any(flags.values())
        return flags


chess = Chess()

__all__ = ["Chess", "chess", "validate_chess_state"]

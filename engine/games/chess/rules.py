"""Pure chess rules and notation; board index 0 is a8, index 63 is h1.

Adapted from SerenQi/rain-go (06e4b75), under the MIT license (LICENSE.rain-go).
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, TypedDict

ChessColor = Literal["w", "b"]

FILES = "abcdefgh"
START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
VALUE = {"p": 1, "n": 3, "b": 3, "r": 5, "q": 9, "k": 0}

KNIGHT = ((-2, -1), (-2, 1), (-1, -2), (-1, 2), (1, -2), (1, 2), (2, -1), (2, 1))
KING = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))
ORTH = ((-1, 0), (1, 0), (0, -1), (0, 1))
DIAG = ((-1, -1), (-1, 1), (1, -1), (1, 1))
CORNER_RIGHT = {63: "K", 56: "Q", 7: "k", 0: "q"}

DOUBLE_PUSH = 1
EN_PASSANT = 2
CASTLING = 4


ChessLastMove = TypedDict("ChessLastMove", {"from": int, "to": int, "uci": str, "san": str})


class ChessResult(TypedDict):
    winner: Literal["w", "b", "draw"]
    text: str


class _FenFields(TypedDict):
    board: str
    turn: ChessColor
    castling: str
    ep: int | None
    halfmove: int
    fullmove: int


class _StateFields(_FenFields):
    plies: int
    captured: dict[ChessColor, str]
    history: list[str]


class ChessState(_StateFields, total=False):
    last: ChessLastMove
    result: ChessResult


@dataclass(frozen=True, slots=True)
class Pos:
    board: list[str]
    turn: ChessColor
    castling: str
    ep: int | None


@dataclass(frozen=True, slots=True)
class Mv:
    frm: int
    to: int
    promo: str | None = None
    flag: int = 0


def chess_square_name(sq: int) -> str:
    return f"{FILES[sq & 7]}{8 - (sq >> 3)}"


def chess_square(name: str) -> int | None:
    match = re.fullmatch(r"([a-h])([1-8])", name.strip(), re.IGNORECASE | re.ASCII)
    if not match:
        return None
    file, rank = match.groups()
    return (8 - int(rank)) * 8 + FILES.index(file.lower())


def color_of_piece(piece: str) -> ChessColor | None:
    if piece == ".":
        return None
    return "w" if piece < "a" else "b"


def pc(color: ChessColor, piece: str) -> str:
    return piece.upper() if color == "w" else piece.lower()


def opp(color: ChessColor) -> ChessColor:
    return "b" if color == "w" else "w"


def uci_of(move: Mv) -> str:
    return chess_square_name(move.frm) + chess_square_name(move.to) + (move.promo or "")


def attacked(board: Sequence[str], sq: int, by: ChessColor) -> bool:
    """Whether ``sq`` is attacked by any piece of colour ``by``."""
    row, file = divmod(sq, 8)
    pawn_row = row + (1 if by == "w" else -1)
    pawn = pc(by, "p")
    if 0 <= pawn_row < 8 and (
        (file > 0 and board[pawn_row * 8 + file - 1] == pawn)
        or (file < 7 and board[pawn_row * 8 + file + 1] == pawn)
    ):
        return True
    for dirs, piece in ((KNIGHT, pc(by, "n")), (KING, pc(by, "k"))):
        for dr, df in dirs:
            rr, ff = row + dr, file + df
            if 0 <= rr < 8 and 0 <= ff < 8 and board[rr * 8 + ff] == piece:
                return True
    queen = pc(by, "q")
    for dirs, slider in ((ORTH, pc(by, "r")), (DIAG, pc(by, "b"))):
        for dr, df in dirs:
            rr, ff = row + dr, file + df
            while 0 <= rr < 8 and 0 <= ff < 8:
                piece = board[rr * 8 + ff]
                if piece != ".":
                    if piece == slider or piece == queen:
                        return True
                    break
                rr += dr
                ff += df
    return False


def king_sq(board: Sequence[str], color: ChessColor) -> int:
    try:
        return board.index(pc(color, "k"))
    except ValueError:
        return -1


def in_check(pos: Pos) -> bool:
    king = king_sq(pos.board, pos.turn)
    return king >= 0 and attacked(pos.board, king, opp(pos.turn))


def pseudo_moves(pos: Pos, tactical: bool = False) -> list[Mv]:
    """Generate moves before king-safety filtering, in rain-go order.

    Tactical mode keeps captures and queen promotions for quiescence search.
    """
    board, turn = pos.board, pos.turn
    enemy = opp(turn)
    out: list[Mv] = []

    def push(frm: int, to: int, flag: int = 0) -> None:
        if not tactical or flag & EN_PASSANT or board[to] != ".":
            out.append(Mv(frm, to, flag=flag))

    def push_pawn(frm: int, to: int) -> None:
        if (to >> 3) in (0, 7):
            out.extend(Mv(frm, to, promo=promo) for promo in ("q" if tactical else "qrbn"))
        else:
            push(frm, to)

    pawn_step = -1 if turn == "w" else 1
    pawn_start = 6 if turn == "w" else 1
    king_home = 60 if turn == "w" else 4
    for sq, piece in enumerate(board):
        if color_of_piece(piece) != turn:
            continue
        row, file = divmod(sq, 8)
        kind = piece.lower()
        if kind == "p":
            rr = row + pawn_step
            if not 0 <= rr < 8:
                continue
            forward = rr * 8 + file
            if board[forward] == ".":
                push_pawn(sq, forward)
                if row == pawn_start and board[forward + pawn_step * 8] == ".":
                    push(sq, forward + pawn_step * 8, DOUBLE_PUSH)
            for df in (-1, 1):
                if 0 <= file + df < 8:
                    to = forward + df
                    if color_of_piece(board[to]) == enemy:
                        push_pawn(sq, to)
                    elif to == pos.ep:
                        push(sq, to, EN_PASSANT)
        elif kind in ("n", "k"):
            for dr, df in KNIGHT if kind == "n" else KING:
                rr, ff = row + dr, file + df
                if 0 <= rr < 8 and 0 <= ff < 8 and color_of_piece(board[rr * 8 + ff]) != turn:
                    push(sq, rr * 8 + ff)
            if kind == "k" and sq == king_home and pos.castling and not tactical:
                for right, step, rook in (("k", 1, 3), ("q", -1, 4)):
                    if (
                        pc(turn, right) in pos.castling
                        and board[sq + step * rook] == pc(turn, "r")
                        and all(board[sq + step * i] == "." for i in range(1, rook))
                        and not any(attacked(board, sq + step * i, enemy) for i in range(3))
                    ):
                        push(sq, sq + step * 2, CASTLING)
        else:
            dirs = ORTH if kind == "r" else DIAG if kind == "b" else ORTH + DIAG
            for dr, df in dirs:
                rr, ff = row + dr, file + df
                while 0 <= rr < 8 and 0 <= ff < 8:
                    to = rr * 8 + ff
                    target = color_of_piece(board[to])
                    if target == turn:
                        break
                    push(sq, to)
                    if target is not None:
                        break
                    rr += dr
                    ff += df
    return out


def board_after(board: Sequence[str], move: Mv) -> list[str]:
    new_board = list(board)
    piece = new_board[move.frm]
    new_board[move.to] = pc("w" if piece.isupper() else "b", move.promo) if move.promo else piece
    new_board[move.frm] = "."
    if move.flag & EN_PASSANT:
        new_board[(move.frm & ~7) | (move.to & 7)] = "."
    if move.flag & CASTLING:
        if move.to > move.frm:
            rook_from, rook_to = move.frm + 3, move.frm + 1
        else:
            rook_from, rook_to = move.frm - 4, move.frm - 1
        new_board[rook_to], new_board[rook_from] = new_board[rook_from], "."
    return new_board


def is_safe(pos: Pos, move: Mv) -> bool:
    board = board_after(pos.board, move)
    king = king_sq(board, pos.turn)
    return king < 0 or not attacked(board, king, opp(pos.turn))


def legal_moves(pos: Pos) -> list[Mv]:
    return [move for move in pseudo_moves(pos) if is_safe(pos, move)]


def has_legal(pos: Pos) -> bool:
    return any(is_safe(pos, move) for move in pseudo_moves(pos))


def play(pos: Pos, move: Mv) -> Pos:
    piece = pos.board[move.frm]
    castling = pos.castling
    if piece == "K":
        castling = castling.replace("K", "").replace("Q", "")
    elif piece == "k":
        castling = castling.replace("k", "").replace("q", "")
    for sq in (move.frm, move.to):
        if sq in CORNER_RIGHT:
            castling = castling.replace(CORNER_RIGHT[sq], "")
    ep = (move.frm + move.to) >> 1 if move.flag & DOUBLE_PUSH else None
    return Pos(board_after(pos.board, move), opp(pos.turn), castling, ep)


def san_base(pos: Pos, move: Mv, legal: Sequence[Mv]) -> str:
    if move.flag & CASTLING:
        return "O-O" if move.to > move.frm else "O-O-O"
    piece = pos.board[move.frm]
    kind = piece.upper()
    capture = pos.board[move.to] != "." or bool(move.flag & EN_PASSANT)
    dest = chess_square_name(move.to)
    row, file = divmod(move.frm, 8)
    if kind == "P":
        prefix = FILES[file] + "x" if capture else ""
        suffix = "=" + move.promo.upper() if move.promo else ""
        return prefix + dest + suffix

    rivals = [
        other.frm for other in legal
        if other.to == move.to and other.frm != move.frm and pos.board[other.frm] == piece
    ]
    disambiguation = ""
    if rivals:
        if not any((frm & 7) == file for frm in rivals):
            disambiguation = FILES[file]
        elif not any(frm >> 3 == row for frm in rivals):
            disambiguation = str(8 - row)
        else:
            disambiguation = chess_square_name(move.frm)
    return kind + disambiguation + ("x" if capture else "") + dest


def san_of(pos: Pos, move: Mv, legal: Sequence[Mv]) -> str:
    new_pos = play(pos, move)
    suffix = ("+" if has_legal(new_pos) else "#") if in_check(new_pos) else ""
    return san_base(pos, move, legal) + suffix


def insufficient(board: Sequence[str]) -> bool:
    """Whether neither side has any possible mate with the material on the board."""
    minors: list[tuple[str, int]] = []
    for sq, piece in enumerate(board):
        kind = piece.lower()
        if kind in (".", "k"):
            continue
        if kind not in ("b", "n"):
            return False
        minors.append((kind, ((sq >> 3) + (sq & 7)) & 1))
    return len(minors) <= 1 or all(kind == "b" and shade == minors[0][1] for kind, shade in minors)


def material(board: Sequence[str]) -> dict[ChessColor, int]:
    out: dict[ChessColor, int] = {"w": 0, "b": 0}
    for piece in board:
        color = color_of_piece(piece)
        if color is not None:
            out[color] += VALUE[piece.lower()]
    return out


def to_pos(state: ChessState) -> Pos:
    return Pos(list(state["board"]), state["turn"], state["castling"], state["ep"])


def rep_key(pos: Pos, legal: Sequence[Mv]) -> str:
    """Repetition only distinguishes en passant targets that can legally be captured."""
    ep = chess_square_name(pos.ep) if pos.ep is not None and any(m.flag & EN_PASSANT for m in legal) else "-"
    return f"{''.join(pos.board)} {pos.turn} {pos.castling or '-'} {ep}"


def fen_of(state: _FenFields) -> str:
    rows = []
    for start in range(0, 64, 8):
        row = re.sub(r"\.+", lambda match: str(len(match[0])), state["board"][start : start + 8])
        rows.append(row)
    ep = state["ep"]
    return (
        f"{'/'.join(rows)} {state['turn']} {state['castling'] or '-'} "
        f"{'-' if ep is None else chess_square_name(ep)} {state['halfmove']} {state['fullmove']}"
    )


chess_to_fen = fen_of


def chess_from_fen(fen: str) -> ChessState:
    """Build a plain, JSON-compatible game state from FEN (including custom starts)."""
    parts = fen.split()
    rows = (parts[0] if parts else "").split("/")
    if len(rows) != 8:
        raise ValueError(f"Bad FEN: {fen}")

    lines = []
    for row in rows:
        if not re.fullmatch(r"[1-8pnbrqkPNBRQK]+", row):
            raise ValueError(f"Bad FEN: {fen}")
        line = "".join("." * int(ch) if ch in "12345678" else ch for ch in row)
        if len(line) != 8:
            raise ValueError(f"Bad FEN: {fen}")
        lines.append(line)

    def move_number(index: int, default: int) -> int:
        try:
            return int(parts[index]) or default
        except (IndexError, ValueError):
            return default

    rights = parts[2] if len(parts) > 2 else ""
    pos = Pos(
        list("".join(lines)),
        "b" if len(parts) > 1 and parts[1] == "b" else "w",
        "".join(right for right in "KQkq" if right in rights),
        chess_square(parts[3]) if len(parts) > 3 else None,
    )
    legal = legal_moves(pos)
    state: ChessState = {
        "board": "".join(pos.board),
        "turn": pos.turn,
        "castling": pos.castling,
        "ep": pos.ep,
        "halfmove": move_number(4, 0),
        "fullmove": move_number(5, 1),
        "plies": 0,
        "captured": {"w": "", "b": ""},
        "history": [rep_key(pos, legal)],
    }
    result = result_of(pos, legal, state["halfmove"], state["history"])
    if result is not None:
        state["result"] = result
    return state


def result_of(pos: Pos, legal: Sequence[Mv], halfmove: int, history: Sequence[str]) -> ChessResult | None:
    if not legal:
        if in_check(pos):
            return {"winner": opp(pos.turn), "text": "将死"}
        return {"winner": "draw", "text": "逼和"}
    if insufficient(pos.board):
        return {"winner": "draw", "text": "子力不足"}
    if halfmove >= 100:
        return {"winner": "draw", "text": "五十步和棋"}
    if history and history.count(history[-1]) >= 3:
        return {"winner": "draw", "text": "三次重复"}
    return None


def chess_legal_moves(state: ChessState) -> list[str]:
    return [] if state.get("result") else [uci_of(move) for move in legal_moves(to_pos(state))]


def chess_perft(fen: str, depth: int) -> int:
    """Count leaf nodes to depth, ignoring game-ending draw rules."""

    def walk(pos: Pos, remaining: int) -> int:
        moves = legal_moves(pos)
        if remaining == 1:
            return len(moves)
        return sum(walk(play(pos, move), remaining - 1) for move in moves)

    return 1 if depth <= 0 else walk(to_pos(chess_from_fen(fen)), depth)


_CASTLE_RE = re.compile(r"[o0]-?[o0](?:-?[o0])?", re.IGNORECASE)
_LONG_RE = re.compile(r"[KQRBNP]?([a-h][1-8])[-x:]?([a-h][1-8])=?([QRBN])?", re.IGNORECASE | re.ASCII)
_SHORT_RE = re.compile(r"([KQRBN])?([a-h])?([1-8])?[x:]?([a-h][1-8])=?([QRBNqrbn])?")


def parse_move(pos: Pos, legal: Sequence[Mv], raw: str) -> Mv:
    """Resolve UCI or algebraic notation against legal moves; errors are in Chinese."""
    trimmed = raw.strip()
    text = re.sub(r"\s*e\.?p\.?$", "", trimmed, flags=re.IGNORECASE)
    text = re.sub(r"[+#!?]+$", "", text).strip()
    if _CASTLE_RE.fullmatch(text):
        long = len(text.replace("-", "")) == 3
        for move in legal:
            if move.flag & CASTLING and (move.to > move.frm) != long:
                return move
        raise ValueError("现在不能长易位" if long else "现在不能短易位")

    match = _LONG_RE.fullmatch(text)
    if match:
        start, dest, promotion = match.groups()
        frm, to = chess_square(start), chess_square(dest)
        assert frm is not None and to is not None  # Both squares matched the regex.
        piece = pos.board[frm]
        if piece == ".":
            raise ValueError(f"{start.lower()} 上没有棋子")
        if color_of_piece(piece) != pos.turn:
            raise ValueError("那不是你的棋子")
        candidates = [move for move in legal if move.frm == frm and move.to == to]
        if not candidates:
            raise ValueError(why_illegal(pos, frm, to))
        if candidates[0].promo:
            wanted = promotion.lower() if promotion else "q"
            for move in candidates:
                if move.promo == wanted:
                    return move
            raise ValueError("升变只能选 q、r、b、n")
        if promotion:
            raise ValueError("这步不是升变，不用加升变棋子")
        return candidates[0]

    def try_san(notation: str) -> list[Mv] | None:
        short = _SHORT_RE.fullmatch(notation)
        if not short:
            return None
        piece, file, rank, dest, promotion = short.groups()
        to = chess_square(dest)
        promo = promotion.lower() if promotion else None
        return [
            move for move in legal
            if move.to == to
            and pos.board[move.frm].upper() == (piece or "P")
            and (not file or FILES[move.frm & 7] == file)
            and (not rank or str(8 - (move.frm >> 3)) == rank)
            and move.promo == ((promo or "q") if move.promo else promo)
        ]

    found = try_san(text)
    if not found and text and text[0] in "kqrbn":
        alternative = try_san(text[0].upper() + text[1:])
        if alternative is not None and (alternative or found is None):
            found = alternative
    if found is None:
        raise ValueError(f"看不懂这步：{trimmed}")
    if len(found) == 1:
        return found[0]
    if found:
        raise ValueError(f"有不止一枚棋子能这样走，请写清楚起点，如 {uci_of(found[0])}")
    prefix = "正被将军，这步不行" if in_check(pos) else "这步不合规则"
    raise ValueError(f"{prefix}：{trimmed}")


def why_illegal(pos: Pos, frm: int, to: int) -> str:
    checked = in_check(pos)
    if any(move.frm == frm and move.to == to for move in pseudo_moves(pos)):
        return "正被将军，这步解不了将" if checked else "这步会让自己的王被将军"
    if pos.board[frm].lower() == "k" and abs(to - frm) == 2 and frm >> 3 == to >> 3:
        return "现在不能易位"
    if color_of_piece(pos.board[to]) == pos.turn:
        return "不能吃自己的棋子"
    return "正被将军，这步解不了将" if checked else "这枚棋子不能这样走"


def apply_move(state: ChessState, move: str) -> tuple[ChessState, str]:
    """Apply one move for the current colour without mutating the input state."""
    if state.get("result"):
        raise ValueError("对局已经结束")
    pos = to_pos(state)
    legal = legal_moves(pos)
    mv = parse_move(pos, legal, move)
    new_pos = play(pos, mv)
    next_legal = legal_moves(new_pos)
    san = san_base(pos, mv, legal)
    if in_check(new_pos):
        san += "+" if next_legal else "#"

    captured = pc(opp(pos.turn), "p") if mv.flag & EN_PASSANT else pos.board[mv.to]
    captures = state["captured"].copy()
    if captured != ".":
        captures[pos.turn] += captured
    reset = captured != "." or pos.board[mv.frm].lower() == "p"
    key = rep_key(new_pos, next_legal)
    history = [key] if reset else [*state["history"], key]
    halfmove = 0 if reset else state["halfmove"] + 1

    new_state: ChessState = {
        **state,
        "board": "".join(new_pos.board),
        "turn": new_pos.turn,
        "castling": new_pos.castling,
        "ep": new_pos.ep,
        "halfmove": halfmove,
        "fullmove": state["fullmove"] + (pos.turn == "b"),
        "plies": state["plies"] + 1,
        "last": {"from": mv.frm, "to": mv.to, "uci": uci_of(mv), "san": san},
        "captured": captures,
        "history": history,
    }
    result = result_of(new_pos, next_legal, halfmove, history)
    if result is not None:
        new_state["result"] = result
    else:
        new_state.pop("result", None)
    return new_state, san

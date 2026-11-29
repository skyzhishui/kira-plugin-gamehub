"""Deterministic UNO state transitions and persisted-state validation."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

from ...rng import shuffled, to_uint32
from ...types import CreateContext, MoveResult, MoveResultErr, MoveResultOk, Outcome, Seat
from .cards import COLORS, COLOR_ZH, DECK, WILDS, is_card, is_full_deck, is_number, matches

UnoState = dict[str, Any]
_ACTIONS = {
    "draw": "draw", "抽牌": "draw", "抽一张": "draw",
    "end": "end", "不出": "end", "过": "end", "结束": "end",
    "challenge": "challenge", "挑战": "challenge",
    "pass": "pass", "不挑战": "pass", "接受": "pass",
}
_COLOR_ALIASES = {
    alias.casefold(): color
    for color, english in zip(COLORS, ("red", "yellow", "green", "blue"))
    for alias in (color, english, COLOR_ZH[color], COLOR_ZH[color][0])
}
_STATE_KEYS = {
    "seed", "rng", "players", "deck", "discard", "hands", "current", "direction",
    "phase", "top", "drawn", "challenge", "pendingDraw", "winner", "lastMove",
}
_WILD_ERROR = "Wild 需要指定颜色：red/yellow/green/blue"
_DRAW_TIE = "牌堆已空，平局"


def _parse(move: str) -> tuple[str, str]:
    tokens = move.casefold().split() if isinstance(move, str) else []
    if len(tokens) == 1 and tokens[0] in _ACTIONS:
        return _ACTIONS[tokens[0]], ""
    if tokens and tokens[0] in ("play", "出", "出牌"):
        tokens = tokens[1:]
    if tokens:
        card = {"wild": "W", "wild+4": "WD4"}.get(tokens[0], tokens[0].upper())
        if card in WILDS:
            if len(tokens) == 2 and (color := _COLOR_ALIASES.get(tokens[1])):
                return f"play {card} {color}", ""
            if len(tokens) <= 2:
                return "", _WILD_ERROR
        elif is_card(card):
            if len(tokens) == 1:
                return f"play {card}", ""
            return "", "普通牌不能指定颜色"
    return "", "无法识别这个动作"


def normalize_move(move: str) -> str:
    """Return canonical syntax for the outer match log, or empty if invalid."""
    return _parse(move)[0]


def seat_label(seat: Seat) -> str:
    return f"{seat + 1}号位"


def create(ctx: CreateContext) -> UnoState:
    if type(ctx.players) is not int or not 2 <= ctx.players <= 4:
        raise ValueError("UNO 需要 2 到 4 个座位")
    seed = to_uint32(ctx.seed)
    deck, rng = shuffled(list(DECK), seed)
    hands: list[list[str]] = [[] for _ in range(ctx.players)]
    for _ in range(7):
        for hand in hands:
            hand.append(deck.pop())
    # A non-number opener returns to the deck before the next shuffle.
    while not is_number(deck[-1]):
        deck, rng = shuffled(deck, rng)
    card = deck.pop()
    top = {"card": card, "color": card[0]}
    return {
        "seed": seed, "rng": rng, "players": ctx.players, "deck": deck,
        "discard": [top.copy()], "hands": hands, "current": 0, "direction": 1,
        "phase": "play", "top": top, "drawn": None, "challenge": None,
        "pendingDraw": 0, "winner": None, "lastMove": None,
    }


def _next(state: UnoState, seat: Seat, steps: int = 1) -> Seat:
    return (seat + steps * state["direction"]) % state["players"]


def _seat_ok(seat: Any, players: int) -> bool:
    return type(seat) is int and 0 <= seat < players


def waiting_on(state: UnoState) -> list[Seat]:
    return [] if state["phase"] == "over" else [state["current"]]


def counts(state: UnoState) -> list[int]:
    result = [len(hand) for hand in state["hands"]]
    if state["drawn"] is not None:
        result[state["drawn"]["seat"]] += 1
    return result


def legal_moves(state: UnoState, seat: Seat) -> list[str]:
    if not _seat_ok(seat, state["players"]) or seat not in waiting_on(state):
        return []
    if "_view_seat" in state and seat != state["_view_seat"]:
        return []
    if state["phase"] == "challenge":
        return ["challenge", "pass"]
    drawn = state["drawn"]
    cards = [drawn["card"]] if drawn is not None else sorted(set(state["hands"][seat]))
    moves = []
    for card in cards:
        if card in WILDS:
            moves.extend(f"play {card} {color}" for color in COLORS)
        elif matches(card, state["top"]):
            moves.append(f"play {card}")
    return [*moves, "end" if drawn is not None else "draw"]


def _move_error(state: UnoState, seat: Seat, move: str) -> str:
    if state["phase"] == "challenge":
        return "请先选择挑战或接受 +4"
    if move in ("pass", "challenge"):
        return "当前不是挑战阶段"
    if state["drawn"] is not None:
        return "先处理抽到的牌：play <牌> 或 end" if move == "draw" else "抽牌阶段不能出别的牌"
    if move == "end":
        return "当前没有待处理的抽牌"
    card = move.split()[1]
    if card not in state["hands"][seat]:
        return f"你没有 {card}"
    return f"{card} 不能压在 {state['top']['card']} 上"


def _take(state: UnoState, amount: int) -> list[str]:
    cards = []
    for _ in range(amount):
        if not state["deck"]:
            if len(state["discard"]) == 1:
                break
            recyclable = [item["card"] for item in state["discard"][:-1]]
            state["deck"], state["rng"] = shuffled(recyclable, state["rng"])
            state["discard"] = state["discard"][-1:]
        cards.append(state["deck"].pop())
    return cards


def _penalty(state: UnoState, seat: Seat, amount: int) -> str:
    cards = _take(state, amount)
    state["hands"][seat].extend(cards)
    return f"{seat_label(seat)}抽 {len(cards)} 张"


def _any_playable(hands: list[list[str]], top: dict[str, str]) -> bool:
    return any(matches(card, top) for hand in hands for card in hand)


def _challenge(state: UnoState, seat: Seat, move: str) -> str:
    challenge = state["challenge"]
    source, previous_color = challenge["of"], challenge["prevColor"]
    if move == "pass":
        text = f"{seat_label(seat)}接受 +4，{_penalty(state, seat, 4)}并跳过"
        state["current"] = _next(state, seat)
    elif any(card in WILDS or card[0] == previous_color for card in state["hands"][source]):
        text = f"{seat_label(seat)}挑战成功，{_penalty(state, source, 4)}"
    else:
        text = f"{seat_label(seat)}挑战失败，{_penalty(state, seat, 6)}并跳过"
        state["current"] = _next(state, seat)
    state["challenge"] = None
    state["phase"] = "play"
    return text


def _draw(state: UnoState, seat: Seat) -> str:
    cards = _take(state, 1)
    name = seat_label(seat)
    if not cards:
        if not _any_playable(state["hands"], state["top"]):
            state["phase"] = "over"
            return _DRAW_TIE
        state["current"] = _next(state, seat)
        return f"{name}牌堆已空，跳过回合"
    card = cards[0]
    if matches(card, state["top"]):
        state["drawn"] = {"seat": seat, "card": card}
    else:
        state["hands"][seat].append(card)
        state["current"] = _next(state, seat)
    return f"{name}抽 1 张"


def _play(state: UnoState, seat: Seat, move: str) -> str:
    _, card, *chosen = move.split()
    color = chosen[0] if chosen else card[0]
    previous_color = state["top"]["color"]
    top = {"card": card, "color": color}
    state["top"] = top
    state["discard"].append(top.copy())
    hand = state["hands"][seat]
    if state["drawn"] is None:
        hand.remove(card)
    state["drawn"] = None
    name = seat_label(seat)
    text = f"{name}打出 {card}" + (f"，选{COLOR_ZH[color]}" if chosen else "")
    if not hand:
        state["phase"] = "over"
        state["winner"] = seat
        return f"{text}；{name}出完手牌"

    face = card[1:]
    next_seat = _next(state, seat)
    if card == "WD4":
        state["phase"] = "challenge"
        state["challenge"] = {"by": next_seat, "of": seat, "card": card, "prevColor": previous_color}
        state["current"] = next_seat
    elif face == "S" or (face == "R" and state["players"] == 2):
        state["current"] = _next(state, seat, 2)
        text += f"，跳过{seat_label(next_seat)}"
    elif face == "R":
        state["direction"] *= -1
        state["current"] = _next(state, seat)
        text += "，方向反转"
    elif face == "D2":
        text += f"，{_penalty(state, next_seat, 2)}并跳过"
        state["current"] = _next(state, seat, 2)
    else:
        state["current"] = next_seat
    return text


def apply(state: UnoState, seat: Seat, move: str) -> MoveResult:
    if state["phase"] == "over":
        return MoveResultErr("对局已经结束")
    if not _seat_ok(seat, state["players"]) or seat != state["current"]:
        return MoveResultErr("不是你的回合")
    if "_view_seat" in state and seat != state["_view_seat"]:
        return MoveResultErr("没有该座位的私有视图")
    canonical, error = _parse(move)
    if error:
        return MoveResultErr(error)
    if canonical not in legal_moves(state, seat):
        return MoveResultErr(_move_error(state, seat, canonical))
    if "_view_seat" in state:
        # A projected game can validate this action, but cannot resolve the
        # hidden draw pile or a +4 challenge. Do not invent a successor.
        return MoveResultOk(state)

    nxt = deepcopy(state)
    if nxt["phase"] == "challenge":
        text = _challenge(nxt, seat, canonical)
    elif canonical == "draw":
        text = _draw(nxt, seat)
    elif canonical == "end":
        nxt["hands"][seat].append(nxt["drawn"]["card"])
        nxt["drawn"] = None
        nxt["current"] = _next(nxt, seat)
        text = f"{seat_label(seat)}保留抽到的牌"
    else:
        text = _play(nxt, seat, canonical)
        if counts(state)[seat] == 2 and counts(nxt)[seat] == 1:
            text += f"；{seat_label(seat)}只剩 1 张"
    nxt["lastMove"] = text
    return MoveResultOk(nxt, text)


def outcome(state: UnoState) -> Outcome | None:
    if state["phase"] != "over":
        return None
    winner = state["winner"]
    return Outcome([], _DRAW_TIE) if winner is None else Outcome([winner], f"{seat_label(winner)}出完手牌")


def _valid_discard(item: Any) -> bool:
    return (
        isinstance(item, dict) and item.keys() == {"card", "color"}
        and is_card(item["card"]) and item["color"] in COLORS
        and (item["card"] in WILDS or item["card"][0] == item["color"])
    )


def validate_state(state: Any) -> str:
    if not isinstance(state, dict) or state.keys() != _STATE_KEYS:
        return "state 字段非法"
    players, current, phase = state["players"], state["current"], state["phase"]
    if type(players) is not int or not 2 <= players <= 4:
        return "state.players 非法"
    if not _seat_ok(current, players):
        return "state.current 非法"
    direction = state["direction"]
    if type(direction) is not int or direction not in (-1, 1) or (players == 2 and direction != 1):
        return "state.direction 非法"
    if phase not in ("play", "challenge", "over"):
        return "state.phase 非法"
    if type(state["seed"]) is not int or not 0 <= state["seed"] < 2**32:
        return "state.seed 非法"
    if type(state["rng"]) is not int or not -(2**31) <= state["rng"] < 2**32:
        return "state.rng 非法"
    if type(state["pendingDraw"]) is not int or state["pendingDraw"] != 0:
        return "state.pendingDraw 非法"
    if state["lastMove"] is not None and not isinstance(state["lastMove"], str):
        return "state.lastMove 非法"

    deck, discard, hands, top = state["deck"], state["discard"], state["hands"], state["top"]
    if not isinstance(deck, list) or not all(map(is_card, deck)):
        return "state.deck 非法"
    if not isinstance(discard, list) or not discard or not all(map(_valid_discard, discard)):
        return "state.discard 非法"
    if top != discard[-1]:
        return "state.top 非法"
    if not isinstance(hands, list) or len(hands) != players or not all(
        isinstance(hand, list) and all(map(is_card, hand)) for hand in hands
    ):
        return "state.hands 非法"

    drawn, challenge, winner = state["drawn"], state["challenge"], state["winner"]
    if drawn is not None and (
        phase != "play" or not isinstance(drawn, dict) or drawn.keys() != {"seat", "card"}
        or not _seat_ok(drawn["seat"], players) or drawn["seat"] != current
        or not is_card(drawn["card"]) or not matches(drawn["card"], top)
    ):
        return "state.drawn 非法"
    if phase == "challenge":
        if (
            not isinstance(challenge, dict) or challenge.keys() != {"by", "of", "card", "prevColor"}
            or not _seat_ok(challenge["of"], players) or not _seat_ok(challenge["by"], players)
            or challenge["by"] != current or current != _next(state, challenge["of"])
            or challenge["card"] != "WD4" or top["card"] != "WD4"
            or len(discard) < 2 or challenge["prevColor"] != discard[-2]["color"]
        ):
            return "state.challenge 非法"
    elif challenge is not None:
        return "state.challenge 非法"

    if (winner is not None and (
        phase != "over" or not _seat_ok(winner, players) or current != winner
    )) or [i for i, hand in enumerate(hands) if not hand] != ([] if winner is None else [winner]):
        return "state.winner 非法"
    if phase == "over" and winner is None and (
        deck or len(discard) > 1 or _any_playable(hands, top)
    ):
        return "state 平局条件不成立"
    physical = [*deck, *(item["card"] for item in discard), *(card for hand in hands for card in hand)]
    if drawn is not None:
        physical.append(drawn["card"])
    if not is_full_deck(physical):
        return "state 牌组必须为标准 108 张"
    return ""

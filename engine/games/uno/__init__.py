"""GameHub's hidden-hand UNO module."""

from __future__ import annotations

from typing import Any

from ...types import CreateContext, GameModule, MoveResult, Outcome, PlayerSpec, Seat
from . import rules
from .bot import choose_move
from .cards import COLOR_ZH
from .rules import UnoState, normalize_move, seat_label

SEAT_PRESETS: dict[str, dict[str, Any]] = {
    "duel_turn": {
        "label": "1v1 · {host}本人", "players": 2, "seat_drivers": ["human", "turn"],
        "nori_seat": 1, "nori_role": "player", "mode": "nori", "driver": "turn", "difficulty": "",
    },
    "duel_bot": {
        "label": "1v1 · 陪练上桌", "players": 2, "seat_drivers": ["human", "bot"],
        "nori_seat": None, "nori_role": "coach", "mode": "bot", "driver": "bot", "difficulty": "",
    },
    "duel_agent": {
        "label": "1v1 · 当前agent 上桌", "players": 2, "seat_drivers": ["human", "agent"],
        "nori_seat": None, "nori_role": "coach", "mode": "bot", "driver": "agent", "difficulty": "advanced",
    },
    "trio": {
        "label": "3 人 · {host} + 当前agent", "players": 3, "seat_drivers": ["human", "turn", "agent"],
        "nori_seat": 1, "nori_role": "player", "mode": "nori", "driver": "turn", "difficulty": "",
    },
    "four": {
        "label": "4 人 · 默认", "players": 4, "seat_drivers": ["human", "turn", "agent", "bot"],
        "nori_seat": 1, "nori_role": "player", "mode": "nori", "driver": "turn", "difficulty": "",
    },
}
_DISCARD_LIMIT = 8


def _public_card(item: dict[str, str]) -> dict[str, str]:
    return {"card": item["card"], "color": item["color"]}


class Uno(GameModule):
    kind = "uno"
    name = {"zh": "UNO", "en": "UNO"}
    family = "牌"
    blurb = "按颜色或牌面出牌，先出完手牌者胜。"
    players = PlayerSpec(2, 4, 2)
    supports_turn_driver = True
    supports_levels = False
    hidden_information = True
    tempo = "turn"
    ready = True
    seat_presets = SEAT_PRESETS
    rules = "按颜色、数字或动作匹配。万能牌须选色；+4 可以挑战，不叠加罚牌。先出完手牌者胜。"
    move_help = "play R5 / play W R / play WD4 B / draw / end / challenge / pass"

    normalize_move = staticmethod(normalize_move)

    def create(self, ctx: CreateContext) -> UnoState:
        return rules.create(ctx)

    def apply(self, state: UnoState, seat: Seat, move: str) -> MoveResult:
        return rules.apply(state, seat, move)

    def waiting_on(self, state: UnoState) -> list[Seat]:
        return rules.waiting_on(state)

    def outcome(self, state: UnoState) -> Outcome | None:
        return rules.outcome(state)

    def outcome_for_resign(self, state: UnoState, seat: Seat) -> Outcome:
        return Outcome([i for i in range(state["players"]) if i != seat], f"{seat_label(seat)}认输")

    def seat_labels(self, state: UnoState) -> list[str]:
        return [seat_label(i) for i in range(state["players"])]

    def validate_state(self, state: Any) -> str:
        return rules.validate_state(state)

    def view(self, state: UnoState, viewer: Seat | None) -> dict[str, Any]:
        if "_view_seat" in state and viewer != state["_view_seat"]:
            viewer = None
        you = viewer if type(viewer) is int and 0 <= viewer < state["players"] else None
        drawn, challenge = state["drawn"], state["challenge"]
        return {
            "phase": state["phase"],
            "players": state["players"],
            "current": state["current"],
            "direction": state["direction"],
            "top": _public_card(state["top"]),
            "discardTop": [_public_card(item) for item in state["discard"][-_DISCARD_LIMIT:]],
            "counts": rules.counts(state),
            "hand": list(state["hands"][you]) if you is not None else [],
            "drawn": {"seat": drawn["seat"], "card": drawn["card"]} if drawn is not None and drawn["seat"] == you else None,
            "legal": rules.legal_moves(state, you) if you is not None else [],
            "myTurn": you in self.waiting_on(state),
            "you": you,
            "pendingDraw": state["pendingDraw"],
            "challenge": (
                {key: challenge[key] for key in ("by", "of", "card", "prevColor")}
                if challenge is not None else None
            ),
            "winner": state["winner"],
            "lastMove": state["lastMove"],
        }

    def describe(self, state: UnoState, seat: Seat | None, names: list[str]) -> str:
        view = self.view(state, seat)

        def name(i: Seat) -> str:
            return names[i] if i < len(names) and names[i] else seat_label(i)

        top = view["top"]
        lines = [
            f"UNO · 顶牌 {top['card']}（{COLOR_ZH[top['color']]}）",
            "张数：" + "、".join(f"{name(i)} {n} 张" for i, n in enumerate(view["counts"])),
        ]
        if view["phase"] == "over":
            winner = view["winner"]
            lines.append("牌堆已空，平局" if winner is None else f"{name(winner)}出完手牌")
        elif view["phase"] == "challenge":
            challenge = view["challenge"]
            lines.append(f"等待{name(challenge['by'])}决定是否挑战{name(challenge['of'])}的 +4")
        else:
            lines.append(f"轮到{name(view['current'])}")
        if view["lastMove"]:
            lines.append(f"最近动作：{view['lastMove']}")
        if view["you"] is not None:
            lines.append("你的手牌：" + ("、".join(view["hand"]) or "无"))
            if view["drawn"] is not None:
                lines.append(f"你抽到的牌：{view['drawn']['card']}")
            if view["legal"]:
                lines.append("合法动作：" + "、".join(view["legal"]))
        return "\n".join(lines)

    def chat_context(self, state: UnoState, viewer: Seat | None, names: list[str] | None = None) -> str:
        # Chat may be replayed in a shared transcript. Only describe/view are seat-scoped.
        return self.describe(state, None, names or [])

    def key_events(
        self, state: UnoState, *, before: UnoState | None = None, seat: Seat | None = None,
    ) -> dict[str, bool]:
        if before is None or before["phase"] == "over" or (seat is not None and seat != before["current"]):
            return dict.fromkeys(("key", "uno", "challenge", "reverse", "skip"), False)
        actor = before["current"]
        old_count, new_count = rules.counts(before)[actor], rules.counts(state)[actor]
        played = old_count == new_count + 1
        live_play = played and state["phase"] != "over"
        face = state["top"]["card"][1:]
        uno_event = played and new_count == 1
        challenge = (state["phase"] == "challenge") != (before["phase"] == "challenge")
        reverse = live_play and face == "R"
        skip = (
            (live_play and (face in ("S", "D2") or (reverse and state["players"] == 2)))
            or (challenge and before["phase"] == "challenge" and state["current"] != actor)
        )
        return {
            "key": uno_event or challenge or reverse or skip or state["phase"] == "over",
            "uno": uno_event, "challenge": challenge, "reverse": reverse, "skip": skip,
        }

    def bot(self, state: UnoState, seat: Seat) -> str | None:
        return choose_move(state, seat)


uno = Uno()

__all__ = ["Uno", "normalize_move", "uno"]

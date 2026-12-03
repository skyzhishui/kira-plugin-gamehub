"""GameHub module for the 飞行棋 (Aeroplane Chess) port from SerenQi/rain-go (06e4b75, MIT).

规则/视图/棋盘几何/bot 分文件，与 ``chess/`` 同形：

- ``rules.py``：纯规则、宽松动作解析、中文/英文事件与局面文案
- ``board.py``：15×15 格点几何与进度↔全局格换算（前端 JS 独立实现，常量同源）
- ``bot.py``：确定性规则 bot（``choose`` 阶段才选机，否则 ``roll``）
"""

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
from .board import AEROPLANE_CENTRE, AEROPLANE_HANGAR
from .bot import aeroplane_bot
from .rules import (
    COLOUR_EN,
    COLOUR_ZH,
    RULES,
    AeroplaneState,
    aeroplane_choices,
    aeroplane_colours,
    choice_en,
    colour_path_en,
    do_move,
    do_roll,
    event_en,
    home_count,
    parse,
    plan,
    plane_en,
    plane_view,
    threats,
)

_EVENT_KINDS = ("roll", "launch", "move", "jump", "fly", "capture", "sentBack", "pass")
_PUBLIC_STATE_KEYS = (
    "takeoff", "colours", "toMove", "phase", "planes", "roll", "rollBy",
    "sixes", "turn", "events", "prev", "last", "winner",
)

# 席位预设（方案 §0.2）：由游戏模块以能力数据声明，前端按能力渲染。
# 宿主能力层（modes/room）据此归一 seat_drivers/nori_seat/nori_role，
# 不写死 kind；契约见 tests/aeroplane_stub.py 的同构桩。
SEAT_PRESETS: dict[str, dict[str, Any]] = {
    "duel_turn": {
        "label": "1v1 · 诺里本人",
        "players": 2,
        "seat_drivers": ["human", "turn"],
        "nori_seat": 1,
        "nori_role": "player",
        "mode": "nori",
        "driver": "turn",
        "difficulty": "",
    },
    "duel_agent": {
        "label": "1v1 · agent 上桌",
        "players": 2,
        "seat_drivers": ["human", "agent"],
        "nori_seat": None,
        "nori_role": "coach",
        "mode": "bot",
        "driver": "agent",
        "difficulty": "advanced",
    },
    "trio": {
        "label": "3 人 · 诺里 + agent",
        "players": 3,
        "seat_drivers": ["human", "turn", "agent"],
        "nori_seat": 1,
        "nori_role": "player",
        "mode": "nori",
        "driver": "turn",
        "difficulty": "",
    },
    "four": {
        "label": "4 人 · 默认",
        "players": 4,
        "seat_drivers": ["human", "turn", "agent", "bot"],
        "nori_seat": 1,
        "nori_role": "player",
        "mode": "nori",
        "driver": "turn",
        "difficulty": "",
    },
}


def _is_int(value: Any) -> bool:
    return type(value) is int


def _seat_ok(value: Any, total: int) -> bool:
    return _is_int(value) and 0 <= value < total


def _valid_event(event: Any, total: int) -> bool:
    if not isinstance(event, dict) or event.get("k") not in _EVENT_KINDS:
        return False
    if not _seat_ok(event.get("seat"), total):
        return False
    kind = event["k"]
    if kind == "roll":
        return _is_int(event.get("value")) and 1 <= event["value"] <= 6
    if kind in ("launch", "sentBack"):
        return _is_int(event.get("plane")) and 1 <= event["plane"] <= 4
    if kind == "move":
        return (
            _is_int(event.get("plane")) and 1 <= event["plane"] <= 4
            and _is_int(event.get("from")) and _is_int(event.get("to"))
            and isinstance(event.get("bounce"), bool)
        )
    if kind in ("jump", "fly"):
        return (
            _is_int(event.get("plane")) and 1 <= event["plane"] <= 4
            and _is_int(event.get("to"))
        )
    if kind == "capture":
        victims = event.get("victims")
        if not isinstance(victims, list):
            return False
        return all(
            isinstance(v, dict) and _seat_ok(v.get("seat"), total)
            and isinstance(v.get("planes"), list)
            and all(_is_int(n) and 1 <= n <= 4 for n in v["planes"])
            for v in victims
        )
    return isinstance(event.get("again"), bool)  # pass


def validate_aeroplane_state(state: Any) -> str:
    """Check the persisted wire shape without replaying the game."""
    if not isinstance(state, dict):
        return "state 非法"
    for key in (*_PUBLIC_STATE_KEYS, "rng"):
        if key not in state:
            return f"state.{key} 缺失"
    rng = state.get("rng")
    # mulberry32 状态在 JS 里是 32 位整数：初始为 uint32（seed >>> 0），
    # doRoll 之后是 int32（可为负）；两种表示都要接受。
    if not _is_int(rng) or not -(2**31) <= rng < 2**32:
        return "state.rng 非法"
    takeoff = state.get("takeoff")
    if takeoff not in ([6], [5, 6]):
        return "state.takeoff 非法"
    colours = state.get("colours")
    if (
        not isinstance(colours, list) or not 2 <= len(colours) <= 4
        or not all(_is_int(c) and 0 <= c <= 3 for c in colours)
        or any(a >= b for a, b in zip(colours, colours[1:]))
        or colours[0] != 0
    ):
        return "state.colours 非法"
    total = len(colours)
    if not _seat_ok(state.get("toMove"), total):
        return "state.toMove 非法"
    phase = state.get("phase")
    if phase not in ("roll", "choose", "over"):
        return "state.phase 非法"
    planes = state.get("planes")
    if (
        not isinstance(planes, list) or len(planes) != total
        or not all(
            isinstance(ps, list) and len(ps) == 4
            and all(_is_int(p) and -1 <= p <= AEROPLANE_CENTRE for p in ps)
            for ps in planes
        )
    ):
        return "state.planes 非法"
    roll = state.get("roll")
    if roll is not None and (not _is_int(roll) or not 1 <= roll <= 6):
        return "state.roll 非法"
    roll_by = state.get("rollBy")
    if roll_by is not None and not _seat_ok(roll_by, total):
        return "state.rollBy 非法"
    if phase == "choose" and (roll is None or roll_by != state["toMove"]):
        return "state.roll 与 state.rollBy 不符合选机阶段"
    if not _is_int(state.get("sixes")) or not 0 <= state["sixes"] <= 3:
        return "state.sixes 非法"
    if not _is_int(state.get("turn")) or state["turn"] < 1:
        return "state.turn 非法"
    events = state.get("events")
    if not isinstance(events, list) or not all(_valid_event(e, total) for e in events):
        return "state.events 非法"
    prev = state.get("prev")
    if prev is not None and (
        not isinstance(prev, dict) or not _seat_ok(prev.get("seat"), total)
        or not isinstance(prev.get("events"), list)
        or not all(_valid_event(e, total) for e in prev["events"])
    ):
        return "state.prev 非法"
    last = state.get("last")
    if last is not None and (
        not isinstance(last, dict)
        or not _seat_ok(last.get("seat"), total)
        or not _is_int(last.get("plane")) or not 1 <= last["plane"] <= 4
    ):
        return "state.last 非法"
    winner = state.get("winner")
    if winner is not None and not _seat_ok(winner, total):
        return "state.winner 非法"
    if (phase == "over") != (winner is not None):
        return "state.phase 与 state.winner 不一致"
    if winner is not None and home_count(planes[winner]) != 4:
        return "state.winner 的飞机未全部到家"
    return ""


class Aeroplane(GameModule):
    kind = "aeroplane"
    name = {"zh": "飞行棋", "en": "Aeroplane Chess"}
    family = "骰"
    blurb = "掷骰子起飞，四架飞机先回家者胜。"
    ready = True
    players = PlayerSpec(2, 4, 4)
    options: list[OptionSpec] = [
        OptionSpec(
            key="takeoff",
            label="起飞",
            choices=[
                {"value": "6", "label": "掷 6 起飞"},
                {"value": "56", "label": "掷 5 或 6 起飞"},
            ],
            default="6",
        ),
    ]
    rules = RULES
    move_help = '"roll", then "move N" or "launch N" (N = plane 1-4)'
    tempo = "turn"
    supports_turn_driver = True
    supports_levels = False
    seat_presets = SEAT_PRESETS

    def create(self, ctx: CreateContext) -> AeroplaneState:
        colours = aeroplane_colours(ctx.players)
        return {
            "rng": ctx.seed & 0xFFFFFFFF,
            "takeoff": [5, 6] if ctx.options.get("takeoff") == "56" else [6],
            "colours": colours,
            "toMove": 0,
            "phase": "roll",
            "planes": [[AEROPLANE_HANGAR] * 4 for _ in colours],
            "roll": None,
            "rollBy": None,
            "sixes": 0,
            "turn": 1,
            "events": [],
            "prev": None,
            "last": None,
            "winner": None,
        }

    def validate_state(self, state: Any) -> str:
        return validate_aeroplane_state(state)

    def apply(self, state: AeroplaneState, seat: Seat, move: str) -> MoveResult:
        if state["phase"] == "over":
            return MoveResultErr("对局已经结束")
        if seat != state["toMove"]:
            return MoveResultErr("还没轮到你")
        m = parse(move)
        if m is None:
            return MoveResultErr(f"看不懂这步：{move}")
        if m["k"] == "roll":
            if state["phase"] != "roll":
                return MoveResultErr(f"已经掷出 {state['roll']}，先选一架飞机")
            if state["rng"] is None:
                # A rolled value cannot be reconstructed from public history.
                return MoveResultOk(state)
            nxt, log = do_roll(state)
            return MoveResultOk(nxt, log)
        if state["phase"] != "choose" or state["roll"] is None:
            return MoveResultErr("先掷骰子")
        choices = aeroplane_choices(state)
        n = m["n"]
        if n is None:
            pool = [c for c in choices if m["k"] == "any" or c["kind"] == m["k"]]
            if len(pool) == 1:
                n = pool[0]["plane"]
            else:
                return MoveResultErr(
                    "现在没有飞机能起飞"
                    if m["k"] == "launch" and not pool
                    else "要说是几号飞机"
                )
        c = plan(state, state["toMove"], n, state["roll"])
        if isinstance(c, str):
            return MoveResultErr(c)
        if m["k"] == "move" and c["kind"] == "launch":
            return MoveResultErr(f"{n} 号飞机还在机场，用「起飞 {n}」")
        if m["k"] == "launch" and c["kind"] == "move":
            return MoveResultErr(f"{n} 号飞机已经起飞了")
        nxt, log = do_move(state, c)
        return MoveResultOk(nxt, log)

    def waiting_on(self, state: AeroplaneState) -> list[Seat]:
        return [] if state["phase"] == "over" else [state["toMove"]]

    def outcome(self, state: AeroplaneState) -> Outcome | None:
        winner = state["winner"]
        if winner is None:
            return None
        others = [i for i in range(len(state["colours"])) if i != winner]
        if len(others) == 1:
            text = f"4 架全部到家 · 对手到家 {home_count(state['planes'][others[0]])} 架"
        else:
            counts = " · ".join(
                str(home_count(state["planes"][i])) for i in others
            )
            text = f"4 架全部到家 · 其余到家 {counts} 架"
        return Outcome([winner], text)

    def outcome_for_resign(self, state: AeroplaneState, seat: Seat) -> Outcome | None:
        """认输：其余座位共同获胜；两人局与引擎默认一致（另一席胜、文案「认输」）。"""
        others = [i for i in range(len(state["colours"])) if i != seat]
        if len(others) == 1:
            return Outcome(others, "认输")
        return Outcome(others, "其余座位共同获胜")

    def seat_labels(self, state: AeroplaneState) -> list[str]:
        return [COLOUR_ZH[c] for c in state["colours"]]

    def view(self, state: AeroplaneState, viewer: Seat | None) -> dict[str, Any]:
        pub = {k: state[k] for k in _PUBLIC_STATE_KEYS}
        players = [
            {
                "seat": seat,
                "colour": colour,
                "label": COLOUR_ZH[colour],
                "planes": [plane_view(colour, p, i) for i, p in enumerate(planes)],
                "home": home_count(planes),
            }
            for seat, (colour, planes) in enumerate(
                zip(state["colours"], state["planes"], strict=True)
            )
        ]
        you = None if viewer is None else viewer
        if not (isinstance(you, int) and 0 <= you < len(state["colours"])):
            you = None
        return {**pub, "you": you, "players": players, "choices": aeroplane_choices(state)}

    def chat_context(
        self, state: AeroplaneState, viewer: Seat | None, names: list[str] | None = None,
    ) -> str:
        """Render public board facts; legal actions refer to the seat to move."""
        public = self.view(state, viewer)
        names = names or []

        def name(seat: Seat) -> str:
            return names[seat] if seat < len(names) and names[seat] else f"Seat {seat}"

        lines = [
            "飞行棋完整局面 (Aeroplane Chess)",
            f"Take-off roll: {' or '.join(map(str, public['takeoff']))}",
        ]
        for player in public["players"]:
            seat = player["seat"]
            heading = f"Seat {seat}"
            if seat < len(names) and names[seat]:
                heading += f" {names[seat]}"
            colour = f"{COLOUR_EN[player['colour']]} {player['label']}"
            you = " (you)" if public["you"] == seat else ""
            planes = "; ".join(f"{p['n']}: {plane_en(p)}" for p in player["planes"])
            lines.append(f"{heading} · {colour}{you} · {player['home']}/4 home: {planes}")

        current, phase = public["toMove"], public["phase"]
        if phase == "over":
            lines.append(f"Turn {public['turn']} · over")
        else:
            lines.append(f"Turn {public['turn']}: {name(current)} · {phase} (seat {current})")
        if public["roll"] is not None and public["rollBy"] is not None:
            lines.append(f"Last roll: {public['roll']} (by {name(public['rollBy'])})")
        else:
            lines.append("No roll yet")
        lines.append(f"Consecutive sixes this turn: {public['sixes']}")

        def owner(seat: Seat) -> str:
            return f"{name(seat)}'s"

        def event_text(events: list[dict[str, Any]]) -> str:
            return "; ".join(event_en(public, e, name, owner) for e in events)

        prev = public["prev"]
        if prev and prev["events"]:
            lines.append(f"Previous turn ({name(prev['seat'])}): {event_text(prev['events'])}")
        if public["events"]:
            lines.append(f"This turn ({name(current)}): {event_text(public['events'])}")
        last = public["last"]
        if last:
            lines.append(f"Last selected plane: {name(last['seat'])} #{last['plane']}")

        if phase == "over":
            winner = public["winner"]
            lines.append(f"Game over: {name(winner)} won" if winner is not None else "Game over")
        else:
            choices = public["choices"]
            actions = "roll" if phase == "roll" else ", ".join(c["move"] for c in choices)
            lines.append(f"Legal actions: {actions or 'none'}")
            if phase == "choose" and public["sixes"] == 3:
                lines.append("Third 6: the selected plane goes back to the hangar and the turn ends.")
            elif phase == "choose":
                colour = public["colours"][current]
                for c in choices:
                    if c["kind"] == "move":
                        lines.append(choice_en(colour, c, owner))
        return "\n".join(lines)

    def describe(self, state: AeroplaneState, seat: Seat | None, names: list[str]) -> str:
        me = seat
        total = len(state["colours"])

        def display(i: int, fallback: str) -> str:
            if i < len(names) and names[i]:
                return names[i]
            return fallback

        def who(i: int) -> str:
            return "you" if i == me else display(i, f"seat {i}")

        def owner(i: int) -> str:
            return "your" if i == me else f"{display(i, f'seat {i}')}'s"

        def colour_of(i: int) -> str:
            return f"{COLOUR_EN[state['colours'][i]]} {COLOUR_ZH[state['colours'][i]]}"

        out = []
        if me is None:
            out.append(f"{total} players, seat 0 moves first, turns go round in seat order. "
                       "You are a spectator.")
        else:
            out.append(
                f"{total} players, seat 0 moves first, turns go round in seat order. "
                f"You are seat {me}, {colour_of(me)}: {colour_path_en(state['colours'][me])}. "
                f"Take-off roll: {' or '.join(map(str, state['takeoff']))}."
            )
        for i in range(total):
            colour = state["colours"][i]
            if i == me:
                seat_line = f"Seat {i} {display(i, '')} (you)"
            else:
                seat_line = f"Seat {i} {display(i, f'seat {i}')}"
            out.append("")
            out.append(
                f"{seat_line} · {colour_of(i)}"
                + ("" if i == me else f" ({colour_path_en(colour)})")
                + f" · {home_count(state['planes'][i])}/4 home:"
            )
            for j, p in enumerate(state["planes"][i]):
                out.append(f"  plane {j + 1}: {plane_en(plane_view(colour, p, j))}")
        out.append("")
        if state["roll"] is not None and state["rollBy"] is not None:
            out.append(f"Last roll: {state['roll']} (by {who(state['rollBy'])}).")
        else:
            out.append("No roll yet.")
        def ev_text(evs: list[dict[str, Any]]) -> str:
            return "; ".join(event_en(state, e, who, owner) for e in evs)

        prev = state["prev"]
        if prev and prev["events"]:
            out.append(f"Previous turn ({who(prev['seat'])}): {ev_text(prev['events'])}.")
        if state["events"]:
            out.append(f"This turn so far ({who(state['toMove'])}): {ev_text(state['events'])}.")
        if state["phase"] == "over":
            out.append(
                "Game over: "
                + ("you" if state["winner"] == me else display(state["winner"], "seat ?"))
                + " brought all 4 planes home."
            )
            return "\n".join(out)
        if me is not None:
            t = threats(state, me, owner)
            out.append(
                f"Danger (opponents up to 12 squares behind): {'; '.join(t)}."
                if t
                else "Danger: no opponent is within 12 squares behind your planes."
            )
        if state["toMove"] != me:
            if state["phase"] == "roll":
                detail = "to roll"
            else:
                detail = f"choosing a plane for a {state['roll']}"
            out.append(f"{display(state['toMove'], 'seat ?')}'s turn ({detail}).")
            return "\n".join(out)
        if state["phase"] == "roll":
            sixes = state["sixes"]
            extra = ""
            if sixes:
                plural = "es" if sixes > 1 else ""
                extra = (
                    f" You have rolled {sixes} six{plural} in a row this turn"
                    + ("; a third 6 sends the plane you pick back to the hangar" if sixes == 2 else "")
                    + "."
                )
            out.append(f'Your turn: roll the die with "roll".{extra}')
        else:
            out.append(
                f"Your turn: you rolled {state['roll']}"
                + (" (third 6 in a row!)" if state["sixes"] == 3 else "")
                + ". Legal moves:"
            )
            for c in aeroplane_choices(state):
                out.append(f"  {choice_en(state['colours'][me], c, owner)}")
        return "\n".join(out)

    def bot(self, state: AeroplaneState, seat: Seat) -> str:
        return aeroplane_bot(state, seat)


aeroplane = Aeroplane()

__all__ = ["Aeroplane", "aeroplane", "validate_aeroplane_state"]

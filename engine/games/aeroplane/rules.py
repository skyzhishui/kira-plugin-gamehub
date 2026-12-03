"""Pure 飞行棋 (Aeroplane Chess) rules, views and text; adapted from SerenQi/rain-go
``packages/engine/src/games/aeroplane.ts`` (06e4b75, MIT).

飞行棋 for 2-4 players, four planes each. Seats: seat 0 moves first and turns go round in
seat order. Each seat owns one board colour: its hangar, take-off square, home column,
jump squares and fly shortcut. Planes are numbered 1..4 per seat and keep their number.
A turn: ``roll``, then (if any plane can use it) ``move N`` or ``launch N``. A 6 earns
another roll; the plane moved on a third 6 in a row goes back to its hangar and the turn
ends. The first seat with all four planes home wins.
"""

from __future__ import annotations

import re
from typing import Any, TypedDict

from ...rng import random_int
from .board import (
    AEROPLANE_CENTRE,
    AEROPLANE_ENTRY,
    AEROPLANE_FLY_FROM,
    AEROPLANE_FLY_TO,
    AEROPLANE_HANGAR,
    AEROPLANE_LOOP,
    aeroplane_global,
)

COLOUR_ZH = ["粉", "蓝", "金", "紫"]
COLOUR_EN = ["Rose (pink)", "Azure (blue)", "Gold", "Violet (purple)"]


class AeroplaneVictim(TypedDict):
    seat: int
    planes: list[int]


AeroplaneChoice = TypedDict(
    "AeroplaneChoice",
    {
        "move": str,
        "plane": int,
        "kind": str,
        "from": int,
        "land": int,
        "jump": int | None,
        "fly": int | None,
        "to": int,
        "captures": list[AeroplaneVictim],
        "bounce": bool,
        "home": bool,
        "sentBack": bool,
    },
    total=False,
)


class AeroplaneState(TypedDict):
    rng: int
    takeoff: list[int]
    colours: list[int]
    toMove: int
    phase: str
    planes: list[list[int]]
    roll: int | None
    rollBy: int | None
    sixes: int
    turn: int
    events: list[dict[str, Any]]
    prev: dict[str, Any] | None
    last: dict[str, Any] | None
    winner: int | None


def aeroplane_colours(players: int) -> list[int]:
    """Board colours for a table of ``players`` seats, in seat order (clockwise on the board)."""
    if players <= 2:
        return [0, 2]
    return [0, 1, 2, 3][: min(players, 4)]


def home_count(planes: list[int]) -> int:
    return sum(1 for p in planes if p == AEROPLANE_CENTRE)


def on_loop(p: int) -> bool:
    return 1 <= p <= AEROPLANE_LOOP


def aeroplane_where(p: int) -> str:
    if p < 0:
        return "hangar"
    if p == 0:
        return "start"
    if p <= AEROPLANE_LOOP:
        return "loop"
    return "column" if p < AEROPLANE_CENTRE else "done"


def aeroplane_square(colour: int, p: int) -> int | None:
    """Loop square number 1..52 for a colour's progress, or None off the loop."""
    return aeroplane_global(colour, p) + 1 if on_loop(p) else None


def aeroplane_place_zh(colour: int, p: int) -> str:
    """Short Chinese name of a position for a plane of ``colour``."""
    w = aeroplane_where(p)
    if w == "hangar":
        return "机场"
    if w == "start":
        return "起飞点"
    if w == "loop":
        return str(aeroplane_square(colour, p))
    if w == "column":
        return f"跑道第 {p - AEROPLANE_LOOP} 格"
    return "终点"


def place_en(colour: int, p: int) -> str:
    w = aeroplane_where(p)
    if w == "hangar":
        return "the hangar"
    if w == "start":
        return "the take-off square"
    if w == "loop":
        return f"square {aeroplane_square(colour, p)}"
    if w == "column":
        return f"home column step {p - AEROPLANE_LOOP}"
    return "the centre (home)"


def is_own_colour(p: int) -> bool:
    return on_loop(p) and p % 4 == 0


def planes_on(s: AeroplaneState, seat: int, g: int) -> list[AeroplaneVictim]:
    """Planes of every other seat standing on loop square ``g``."""
    out: list[AeroplaneVictim] = []
    for o, ps in enumerate(s["planes"]):
        if o == seat:
            continue
        hit = [
            i + 1
            for i, q in enumerate(ps)
            if on_loop(q) and aeroplane_global(s["colours"][o], q) == g
        ]
        if hit:
            out.append({"seat": o, "planes": hit})
    return out


def plan(s: AeroplaneState, seat: int, n: int, roll: int) -> AeroplaneChoice | str:
    """What using ``roll`` on plane n would do, or an error message."""
    planes = s["planes"][seat]
    if not 1 <= n <= len(planes):
        return "飞机编号是 1 到 4"
    from_ = planes[n - 1]
    if from_ == AEROPLANE_CENTRE:
        return f"{n} 号飞机已经到家了"
    sent_back = roll == 6 and s["sixes"] >= 3
    if from_ == AEROPLANE_HANGAR:
        if roll not in s["takeoff"]:
            return "要掷到 5 或 6 才能起飞" if len(s["takeoff"]) > 1 else "要掷到 6 才能起飞"
        return {
            "move": f"launch {n}", "plane": n, "kind": "launch", "from": from_,
            "land": 0, "jump": None, "fly": None,
            "to": AEROPLANE_HANGAR if sent_back else 0,
            "captures": [], "bounce": False, "home": False, "sentBack": sent_back,
        }
    land = from_ + roll
    bounce = land > AEROPLANE_CENTRE
    if bounce:
        land = 2 * AEROPLANE_CENTRE - land
    to = land
    jump: int | None = None
    fly: int | None = None
    if is_own_colour(land) and land != AEROPLANE_ENTRY:
        if land == AEROPLANE_FLY_FROM:
            fly = AEROPLANE_FLY_TO
        else:
            jump = land + 4
            if jump == AEROPLANE_FLY_FROM:
                fly = AEROPLANE_FLY_TO
        to = fly if fly is not None else jump if jump is not None else land
    captures: list[AeroplaneVictim] = []
    if sent_back:
        to = AEROPLANE_HANGAR
        jump = None
        fly = None
    elif on_loop(to):
        captures = planes_on(s, seat, aeroplane_global(s["colours"][seat], to))
    return {
        "move": f"move {n}", "plane": n, "kind": "move", "from": from_,
        "land": land, "jump": jump, "fly": fly, "to": to, "captures": captures,
        "bounce": bounce, "home": to == AEROPLANE_CENTRE, "sentBack": sent_back,
    }


def aeroplane_choices(s: AeroplaneState) -> list[AeroplaneChoice]:
    """Legal choices for the seat to move with its current roll."""
    if s["phase"] != "choose" or s["roll"] is None:
        return []
    out: list[AeroplaneChoice] = []
    for n in range(1, 5):
        c = plan(s, s["toMove"], n, s["roll"])
        if isinstance(c, dict):
            out.append(c)
    return out


def end_turn(s: AeroplaneState) -> AeroplaneState:
    return {
        **s,
        "prev": {"seat": s["toMove"], "events": s["events"]},
        "events": [],
        "toMove": (s["toMove"] + 1) % len(s["colours"]),
        "phase": "roll",
        "sixes": 0,
        "turn": s["turn"] + 1,
    }


def victim_zh(colours: list[int], v: int) -> str:
    """Chinese name of seat ``v`` as a capture victim, as seen by the mover."""
    return "对手" if len(colours) == 2 else f"{COLOUR_ZH[colours[v]]}方"


def aeroplane_event_zh(e: dict[str, Any], colours: list[int]) -> str:
    """One Chinese clause for an event, from the mover's side (撞回对手 1 号)."""
    colour = colours[e["seat"]] if 0 <= e["seat"] < len(colours) else 0
    k = e["k"]
    if k == "roll":
        return f"掷出 {e['value']}"
    if k == "launch":
        return f"{e['plane']} 号飞机起飞"
    if k == "move":
        if e["to"] == AEROPLANE_CENTRE:
            return f"{e['plane']} 号飞机到家"
        if e["bounce"]:
            return f"{e['plane']} 号飞机到终点反弹，退到{aeroplane_place_zh(colour, e['to'])}"
        if e["to"] > AEROPLANE_LOOP:
            return f"{e['plane']} 号飞机进入{aeroplane_place_zh(colour, e['to'])}"
        return f"{e['plane']} 号飞机前进到 {aeroplane_place_zh(colour, e['to'])}"
    if k == "jump":
        return f"跳到 {aeroplane_place_zh(colour, e['to'])}"
    if k == "fly":
        return f"飞到 {aeroplane_place_zh(colour, e['to'])}"
    if k == "capture":
        return "撞回" + "、".join(
            f"{victim_zh(colours, v['seat'])} {'、'.join(map(str, v['planes']))} 号"
            for v in e["victims"]
        )
    if k == "sentBack":
        return f"连掷三个 6，{e['plane']} 号飞机退回机场"
    return (
        "没有飞机能动，再掷一次"
        if e["again"]
        else f"没有飞机能动，{'轮到对手' if len(colours) == 2 else '轮到下家'}"
    )


def victims_en(vs: list[AeroplaneVictim], owner: Any) -> str:
    return " and ".join(
        f"{owner(v['seat'])} plane{'s' if len(v['planes']) > 1 else ''} "
        f"{', '.join(map(str, v['planes']))}"
        for v in vs
    )


def event_en(
    s: AeroplaneState, e: dict[str, Any], who: Any, owner: Any
) -> str:
    colour = s["colours"][e["seat"]] if 0 <= e["seat"] < len(s["colours"]) else 0
    k = e["k"]
    if k == "roll":
        return f"{who(e['seat'])} rolled {e['value']}"
    if k == "launch":
        return f"{who(e['seat'])} launched plane {e['plane']} to the take-off square"
    if k == "move":
        if e["to"] == AEROPLANE_CENTRE:
            return f"plane {e['plane']} reached home"
        suffix = " (bounced back from the centre)" if e["bounce"] else ""
        return f"plane {e['plane']} moved to {place_en(colour, e['to'])}{suffix}"
    if k == "jump":
        return f"jumped to {place_en(colour, e['to'])}"
    if k == "fly":
        return f"flew the shortcut to {place_en(colour, e['to'])}"
    if k == "capture":
        return f"captured {victims_en(e['victims'], owner)} (sent to hangar)"
    if k == "sentBack":
        return f"third 6 in a row: plane {e['plane']} went back to the hangar"
    return (
        "no plane could move; rolls again"
        if e["again"]
        else "no plane could move; turn passed"
    )


_ROLL_RE = re.compile(r"^(roll|r|掷|掷骰|掷骰子|投骰子|摇骰子)$")
_MOVE_RE = re.compile(
    r"^(move|m|go|走|前进|launch|l|takeoff|take off|起飞|飞)?\s*(?:plane\s*)?([1-4])?\s*(?:号)?(?:飞机)?$"
)


def parse(move: str) -> dict[str, Any] | None:
    """宽松动作解析（照搬上游 ``parse``，``aeroplane.ts:281-289``）。

    注意：上游源码与黄金用例的固定语义是**「飞」归入 launch 动词组**
    （``飞 N`` ≡ ``launch N`` ≡ ``起飞 N``），不是 move 同义词。
    """
    m = re.sub(r"\s+", " ", move.strip().lower())
    if _ROLL_RE.fullmatch(m):
        return {"k": "roll"}
    r = _MOVE_RE.fullmatch(m)
    if not r or (not r.group(1) and not r.group(2)):
        return None
    word = r.group(1) or ""
    k = "move" if word in ("move", "m", "go", "走", "前进") else ("launch" if word else "any")
    return {"k": k, "n": int(r.group(2)) if r.group(2) else None}


def do_roll(s: AeroplaneState) -> tuple[AeroplaneState, str]:
    r, rng = random_int(s["rng"], 6)
    value = r + 1
    seat = s["toMove"]
    sixes = s["sixes"] + 1 if value == 6 else 0
    nxt: AeroplaneState = {
        **s,
        "rng": rng,
        "roll": value,
        "rollBy": seat,
        "sixes": sixes,
        "phase": "choose",
        "events": [*s["events"], {"k": "roll", "seat": seat, "value": value}],
    }
    if aeroplane_choices(nxt):
        log = f"掷出 {value}" + ("（第三个 6）" if sixes == 3 else "")
        return nxt, log
    again = value == 6 and sixes < 3
    ev = {"k": "pass", "seat": seat, "again": again}
    nxt = {**nxt, "phase": "roll", "events": [*nxt["events"], ev]}
    if not again:
        nxt = end_turn(nxt)
    return nxt, f"掷出 {value}，{aeroplane_event_zh(ev, s['colours'])}"


def do_move(s: AeroplaneState, c: AeroplaneChoice) -> tuple[AeroplaneState, str]:
    seat = s["toMove"]
    planes = [ps[:] for ps in s["planes"]]
    ev: list[dict[str, Any]] = []
    if c["sentBack"]:
        ev.append({"k": "sentBack", "seat": seat, "plane": c["plane"]})
    elif c["kind"] == "launch":
        ev.append({"k": "launch", "seat": seat, "plane": c["plane"]})
    else:
        ev.append({
            "k": "move", "seat": seat, "plane": c["plane"],
            "from": c["from"], "to": c["land"], "bounce": c["bounce"],
        })
        if c["jump"] is not None:
            ev.append({"k": "jump", "seat": seat, "plane": c["plane"], "to": c["jump"]})
        if c["fly"] is not None:
            ev.append({"k": "fly", "seat": seat, "plane": c["plane"], "to": c["fly"]})
        if c["captures"]:
            ev.append({
                "k": "capture", "seat": seat, "plane": c["plane"],
                "victims": c["captures"],
            })
    planes[seat][c["plane"] - 1] = c["to"]
    for v in c["captures"]:
        for n in v["planes"]:
            planes[v["seat"]][n - 1] = AEROPLANE_HANGAR
    log = "，".join([f"掷出 {s['roll']}", *(aeroplane_event_zh(e, s["colours"]) for e in ev)])
    nxt: AeroplaneState = {
        **s,
        "planes": planes,
        "events": [*s["events"], *ev],
        "last": {"seat": seat, "plane": c["plane"]},
    }
    if home_count(planes[seat]) == 4:
        return {**nxt, "phase": "over", "winner": seat}, f"{log}，四架全部到家"
    if c["sentBack"] or s["roll"] != 6:
        nxt = end_turn(nxt)
    else:
        nxt = {**nxt, "phase": "roll"}
    return nxt, (f"{log}，再掷一次" if s["roll"] == 6 and not c["sentBack"] else log)


def plane_view(colour: int, p: int, i: int) -> dict[str, Any]:
    where = aeroplane_where(p)
    return {
        "n": i + 1,
        "progress": p,
        "where": where,
        "square": aeroplane_square(colour, p),
        "step": p - AEROPLANE_LOOP if where == "column" else None,
        "toGo": None if p < 0 else AEROPLANE_CENTRE - p,
    }


def plane_en(pv: dict[str, Any]) -> str:
    where = pv["where"]
    if where == "hangar":
        return "in the hangar"
    if where == "start":
        return f"on the take-off square ({pv['toGo']} steps to home)"
    if where == "loop":
        own = ", own-colour square" if is_own_colour(pv["progress"]) else ""
        return (
            f"on square {pv['square']} (own step {pv['progress']}, "
            f"{pv['toGo']} steps to home{own})"
        )
    if where == "column":
        return (
            f"in the home column, step {pv['step']} of 6 "
            f"({pv['toGo']} to the centre, exact roll needed)"
        )
    return "home"


def choice_en(colour: int, c: AeroplaneChoice, owner: Any) -> str:
    if c["sentBack"]:
        return (
            f"{c['move']} → third 6 in a row: plane {c['plane']} goes back to the "
            "hangar and your turn ends"
        )
    if c["kind"] == "launch":
        return f"{c['move']} → takes off to your take-off square"
    parts: list[str] = []
    if c["home"]:
        parts.append("reaches home")
    else:
        parts.append(
            f"{'bounces back to' if c['bounce'] else 'lands on'} {place_en(colour, c['land'])}"
        )
    if c["jump"] is not None:
        parts.append(f"jumps to {place_en(colour, c['jump'])}")
    if c["fly"] is not None:
        parts.append(f"flies to {place_en(colour, c['fly'])}")
    if c["captures"]:
        parts.append(f"captures {victims_en(c['captures'], owner)}")
    return f"{c['move']} → {', '.join(parts)}"


def chasers(
    s: AeroplaneState, seat: int, g: int, max_d: int,
    ignore: list[AeroplaneVictim] | None = None,
) -> list[dict[str, int]]:
    """Opponent planes 1..maxD loop squares behind loop square ``g`` that could still reach it.

    They have not turned into their home column first. Planes on a take-off square count
    from the square before their first loop square. ``ignore`` skips planes about to be
    captured.
    """
    ignore = ignore or []
    out: list[dict[str, int]] = []
    for o, ps in enumerate(s["planes"]):
        if o == seat:
            continue
        colour = s["colours"][o]
        for j, q in enumerate(ps):
            if q < 0 or q > AEROPLANE_LOOP:
                continue
            if any(v["seat"] == o and (j + 1) in v["planes"] for v in ignore):
                continue
            gq = aeroplane_global(colour, 1) - 1 if q == 0 else aeroplane_global(colour, q)
            d = ((g - gq) % AEROPLANE_LOOP + AEROPLANE_LOOP) % AEROPLANE_LOOP
            if 1 <= d <= max_d and q + d <= AEROPLANE_ENTRY:
                out.append({"seat": o, "plane": j + 1, "d": d})
    return out


def threats(s: AeroplaneState, seat: int, owner: Any) -> list[str]:
    """Danger lines for ``seat``'s loop planes: opponents up to 12 squares behind."""
    out: list[str] = []
    colour = s["colours"][seat]
    for i, p in enumerate(s["planes"][seat]):
        if not on_loop(p):
            continue
        near = [
            f"{owner(c['seat'])} plane {c['plane']} is {c['d']} behind"
            for c in chasers(s, seat, aeroplane_global(colour, p), 12)
        ]
        if near:
            out.append(
                f"your plane {i + 1} (square {aeroplane_square(colour, p)}): {', '.join(near)}"
            )
    return out


def colour_path_en(colour: int) -> str:
    """Loop squares and shortcuts of one colour, in English."""
    def sq(p: int) -> int:
        return aeroplane_global(colour, p) + 1
    wrap = "" if sq(1) == 1 else " (wrapping past 52)"
    return (
        f"loop squares {sq(1)} → {sq(52)}{wrap}, "
        f"own-colour squares {sq(4)}, {sq(8)}, ..., {sq(52)}, "
        f"fly square {sq(AEROPLANE_FLY_FROM)} → {sq(AEROPLANE_FLY_TO)}"
    )


RULES = "\n".join((
    "Aeroplane Chess (飞行棋) for 2-4 players, 4 planes each, one six-sided die. Seat 0 moves first; turns go round in seat order.",
    "Colours: each seat owns a board corner and colour. 4 players use all four (Rose, Azure, Gold, Violet); 2 players use opposite corners (Rose, Gold); 3 players use Rose, Azure, Gold (clockwise).",
    "Board: a 52-square loop numbered 1-52 clockwise. Squares cycle through the four colours, so every 4th square has your colour. Each player has a hangar, a take-off square next to it, and a 6-step home column that branches off the loop at the player's own entrance square and leads to the centre.",
    "Progress: a plane on the take-off square is at step 0; your loop squares are your steps 1-52 (step 52 is your entrance square); the home column is steps 53-58; the centre (home) is step 59. Your own-colour loop squares are your steps 4, 8, ..., 52.",
    'Turn: "roll" the die, then pick a plane with "move N" (a plane already out) or "launch N" (take a plane out of the hangar); planes are numbered 1-4. If no plane can use the roll the turn passes automatically.',
    "Take-off: a plane leaves the hangar only on a 6 (or on a 5 or 6 if the game uses that option); launching puts it on the take-off square and uses the roll.",
    "Sixes: a 6 gives another roll after moving. On the third 6 in a row, the plane you pick goes straight back to its hangar and the turn ends.",
    "Jump (跳子): ending a move on a loop square of your own colour jumps 4 more steps to the next own-colour square (not from your entrance square, step 52).",
    "Fly (飞棋): landing on your fly square (your step 20) flies along the dashed shortcut to your step 32. A jump that lands on step 20 then flies; a fly never jumps again. At most one jump and one fly per move. No jumps or flies in the home column.",
    "Capture (撞子): if your plane finishes its move on a loop square with planes of any opponent, all of them go back to their hangars. Your own planes may share squares; nothing blocks. Take-off squares and home columns are safe.",
    "Home: reaching the centre needs the exact number; extra steps bounce back from the centre. The first player to bring all 4 planes home wins.",
    'Moves: "roll", "move 2", "launch 3" (also 掷骰, 走 2, 起飞 3).',
))

"""Deterministic rule bot for 飞行棋, ported from SerenQi/rain-go ``aeroplane.ts`` (06e4b75).

The bot only picks a plane while ``phase == "choose"``; otherwise it rolls. Getting this
condition backwards makes bot seats answer ``roll`` during ``choose``, which every caller
rejects with 「先掷骰子」 and leaves the match stuck (bot_unavailable → stale watchdog).
"""

from __future__ import annotations

from typing import Any

from .board import AEROPLANE_CENTRE, aeroplane_global
from .rules import AeroplaneChoice, AeroplaneState, aeroplane_choices, chasers, on_loop


def bot_score(s: AeroplaneState, seat: int, c: AeroplaneChoice) -> int:
    """Deterministic bot score for one choice; higher is better."""

    # On a third 6 every choice goes back to the hangar: give up the least progress.
    if c["sentBack"]:
        return -c["from"]
    colour = s["colours"][seat]

    def danger(p: int, max_d: int, ignore: list[Any] | None = None) -> int:
        if not on_loop(p):
            return 0
        return len(chasers(s, seat, aeroplane_global(colour, p), max_d, ignore))

    score = 0
    if c["home"]:
        score += 100_000
    if c["captures"]:
        victims = [
            s["planes"][v["seat"]][n - 1] for v in c["captures"] for n in v["planes"]
        ]
        score += 50_000 + len(victims) * 1_000 + sum(victims)
    now_near = danger(c["from"], 6)
    next_near = danger(c["to"], 6, c["captures"])
    if now_near > 0 and next_near == 0:
        # Escape danger: an opponent was close behind and is not after the move.
        score += 20_000 + now_near * 500 + max(0, c["from"])
    if c["kind"] == "launch":
        score += 10_000
    if c["fly"] is not None:
        score += 6_000
    elif c["jump"] is not None:
        score += 5_000
    # Landing just ahead of an opponent is risky; a little risk further back matters less.
    score -= next_near * 3_000 + (danger(c["to"], 12, c["captures"]) - next_near) * 400
    if c["bounce"]:
        score -= 800
    # Advance the plane furthest from home.
    score += (AEROPLANE_CENTRE - max(0, c["from"])) * 10
    return score


def aeroplane_bot(s: AeroplaneState, seat: int) -> str:
    if s["phase"] != "choose" or s["toMove"] != seat:
        return "roll"
    best: AeroplaneChoice | None = None
    best_score = float("-inf")
    for c in aeroplane_choices(s):
        score = bot_score(s, seat, c)
        # Strict >: ties keep the earlier plane, like the upstream bot.
        if score > best_score:
            best_score = score
            best = c
    return best["move"] if best else "roll"

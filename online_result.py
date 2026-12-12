"""Terminal result wording for online snapshots, shared by rooms and tools.

The authority sends machine reason codes, while a locally derived public
position can name a natural finish (for example ``黑连五``). The prior online
room broadcast gave known reasons (resign/forfeit/pause) priority, then used a
derived status only when its winners matched the authoritative list, and
otherwise fell back without guessing a winner. This module keeps that one
decision so the room notice and the static observation cannot drift.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

try:  # production: plugin package
    from .engine import games
    from .engine.match import (
        Match,
        MatchStatus,
        SeatInfo,
        state_from_public_view,
        status_of,
    )
    from .engine.types import Outcome
except ImportError:  # standalone plugin tests import top-level modules
    from engine import games
    from engine.match import (
        Match,
        MatchStatus,
        SeatInfo,
        state_from_public_view,
        status_of,
    )
    from engine.types import Outcome

REASON_TEXT = {"resign": "认输", "forfeit": "超时判负", "pause_expired": "离线超时"}
STATUS_FALLBACK = {"abandoned": "对局已放弃", "archived": "对局已归档"}
DRAW_REASONS = frozenset(("draw", "和局", "和棋", "平局"))


def winners_valid(winners: Any, total: int) -> bool:
    """An authoritative seat list: no bools, non-ints or out-of-range seats."""
    return isinstance(winners, list) and all(
        type(seat) is int and 0 <= seat < total for seat in winners
    )


def fallback_result_line(
    names: Sequence[str], winners: Any, reason: Any, *, status: object = None
) -> str:
    """Neutral line used when no matching derived outcome is available."""
    detail = REASON_TEXT.get(reason) if isinstance(reason, str) else None
    if winners_valid(winners, len(names)):
        if winners:
            label = f"{'、'.join(names[seat] for seat in winners)} 胜"
            return f"{label} · {detail}" if detail else label
        if isinstance(reason, str) and reason in DRAW_REASONS:
            return "和局"
        return f"对局结束 · {detail}" if detail else "对局结束"
    if detail:
        return f"对局结束 · {detail}"
    return (
        STATUS_FALLBACK.get(status, "已结束") if isinstance(status, str) else "已结束"
    )


def derived_status(snapshot: dict, names: Sequence[str]) -> MatchStatus | None:
    """Rebuild a public position for result wording only, never for play.

    Uses the same public-view reconstruction as the live room. Returns None
    when the snapshot cannot be reconstructed; callers then fall back safely.
    """
    view = snapshot.get("view")
    seat = snapshot.get("seat")
    kind = snapshot.get("kind") or (
        view.get("kind") if isinstance(view, dict) else None
    )
    if not isinstance(view, dict) or type(seat) is not int or not isinstance(kind, str):
        return None
    if games.maybe_get(kind) is None:
        return None
    state = state_from_public_view(kind, view, seat)
    if state is None:
        return None
    total = max(len(names), seat + 1)
    seats = [
        SeatInfo(
            kind="human", name=str(names[i]) if i < len(names) else f"座位{i}", token=""
        )
        for i in range(total)
    ]
    version = snapshot.get("version")
    match = Match(
        id=str(snapshot.get("room_id") or ""),
        kind=kind,
        created_at=0,
        updated_at=0,
        version=version if type(version) is int and version >= 0 else 0,
        seats=seats,
        state=state,
        mode_options={},
        group_session_id="",
    )
    return status_of(match)


def terminal_status(
    names: Sequence[str],
    winners: Any,
    reason: Any,
    *,
    derived: MatchStatus | None = None,
    status: object = None,
) -> MatchStatus:
    """The existing online result decision, shared instead of duplicated.

    A known reason takes priority. Without one, ``derived`` is accepted only
    when its winners equal the authoritative list. Everything else degrades to
    a neutral text result; an unknown winner is never turned into a victor.
    """
    if not winners_valid(winners, len(names)):
        return MatchStatus(
            waiting_on=[],
            outcome=None,
            result_text=fallback_result_line(names, winners, reason, status=status),
        )
    mapped = REASON_TEXT.get(reason) if isinstance(reason, str) else None
    if (
        mapped is None
        and derived is not None
        and derived.outcome is not None
        and set(derived.outcome.winners) == set(winners)
    ):
        return derived
    text = fallback_result_line(names, winners, reason, status=status)
    return MatchStatus(
        waiting_on=[],
        outcome=Outcome(winners=list(winners), text=mapped or text),
        result_text=text,
    )

"""TurnDirector: owner of notice-driven action turns (KiraAI port).

A "directed" match (``modes.driver == "turn"``, or a teammate match whose
human seat is under persistent delegation) has its move notice, its temporary
``play_<match>`` grant and its watchdog fallback owned by this module. Table
talk / the local judge / the plugin game agent all step aside.

What changed from nori:

- **Grants are request-scoped.** KiraAI has no ``ctx.session_tools``; the
  grant only remembers the session it was announced to and the next request
  of that session gets the turn surface (``host/prompt.py`` calls it):
  ``state_<match>`` as a native tool via :meth:`TurnDirector.tools_for`, and
  the ``play_<match>`` **root control tag** on the per-request ``tag_set``
  (the tag channel — glm-tier models imitate whatever structured emission
  already sits in the session history, so a native move tool loses the
  channel to the ``<msg>`` envelope's escape conventions; the tag has no
  second channel to slip into). Revocation is implicit: the next request
  without the grant simply registers neither.
- **Notices go through ``host.notices.send_notice``** (``ctx.publish_notice``),
  so there is no dispatcher to wait for: the notice is published and the host
  chat pipeline replies on its own.
- **Identity**: the host persona name wins (``plugin.host_agent_name``, read
  from the active persona by the runtime); ``plugin.settings.agent_name``
  (default ``nori``, the game_agent identifier) is only the fallback.

Discipline (unchanged):

- ``on_event`` only schedules work; it never blocks the room lock;
- one in-flight grant per match; the watchdog re-reads the seat snapshot
  before every fill so a late or duplicate move can never land;
- a grant is bound to ``move_count``; a manual move that wins the race makes
  the grant stale instead of replaying it into a later turn.
"""

from __future__ import annotations

import asyncio
import contextlib
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

try:  # production: plugin package (``<plugin>.director``)
    from . import modes
    from .engine import games
    from .engine.coords import COLUMNS, to_gtp
    from .engine.match import status_of
    from .room import is_gone_move_error, is_stale_move_error, search_bot_move
    from .tools import NOTICE_ACTOR
    from .tools_turn import build_turn_tools, play_tool_name, state_tool_name
except ImportError:  # standalone tests import these modules as top-level
    import modes
    from engine import games
    from engine.coords import COLUMNS, to_gtp
    from engine.match import status_of
    from room import is_gone_move_error, is_stale_move_error, search_bot_move
    from tools import NOTICE_ACTOR
    from tools_turn import build_turn_tools, play_tool_name, state_tool_name

try:  # production: plugin package
    from .host import notices as notice_channel
    from .host.session import GAME_SID
except ImportError:  # standalone tests: host adapter may be absent
    try:
        from host import notices as notice_channel
        from host.session import GAME_SID
    except ImportError:  # pragma: no cover - host-less unit tests
        notice_channel = None  # type: ignore[assignment]
        GAME_SID = "gamehub:gm:room"  # mirrors host/session.py

try:  # production: KiraAI host logging (AGENTS.md)
    from core.plugin import logger
except ImportError:  # standalone tests outside the host: a plain stdlib logger
    import logging

    logger = logging.getLogger(__name__)

try:  # production: plugin package (``<plugin>.context``)
    from .context import move_count_of, note_stage_event as _note_stage_event
except ImportError:  # standalone tests import modules as top-level
    try:
        from context import move_count_of, note_stage_event as _note_stage_event
    except ImportError:  # pragma: no cover - context unavailable
        _note_stage_event = None  # type: ignore[assignment]

        def move_count_of(match):  # pragma: no cover - context unavailable
            return len(getattr(match, "log", None) or ())

# Grant states.
ST_ACTIVE = "active"
ST_PLAYED = "played"
ST_FILLED = "filled"  # the watchdog filled the turn with the rule bot
ST_STALE = "stale"  # the position moved on; the grant is void
ST_CANCELLED = "cancelled"

_RESOLVED = (ST_PLAYED, ST_FILLED, ST_STALE, ST_CANCELLED)

# Grant kinds (also stored in ``event.extra["gamehub_turn"]["kind"]``).
NORI_TURN = "nori_turn"
DELEGATED = "delegated_human"

# Retention of resolved grants in memory (no scheduler; normal path replaces
# them on the next event).
_GRANT_RETENTION_S = 300.0
# A request mark older than this without any response counts as a dead run
# (failed/aborted) and stops marking the session busy (F3 TTL).
_LLM_RUN_TTL_S = 300.0
# How far the one early reminder is re-armed while an LLM run is still open:
# keeps the reminder from being dropped at its point without busy-waiting.
_REMIND_RETRY_S = 1.0
_STAGE_SEEN_LIMIT = 2048

DEFAULT_AGENT_NAME = "nori"


@dataclass
class PlayResult:
    """Typed result of :meth:`TurnDirector.submit_play`.

    - ``ok``: the move was legal and applied (the only success state);
    - ``terminal``: this turn's reply should end (success / lost grant /
      stale); ``False`` for a correctable mistake (illegal move / empty move);
    - ``status``: ``played`` / ``invalid`` / ``stale`` / ``gone`` /
      ``no_grant`` / ``no_room``;
    - ``text`` / ``error``: model-facing text (``error`` only when ``ok`` is
      false);
    - ``move``: the move that was actually applied ("" on failure);
    - ``say``: transport-only table talk; never set on a failed play.

    Legacy unpacking still works: ``text, terminal = result``.
    """

    ok: bool
    terminal: bool
    status: str
    text: str = ""
    error: str = ""
    move: str = ""
    say: str = ""

    def __iter__(self):
        """Backwards compatible ``text, terminal = await submit_play(...)``."""
        yield self.text
        yield self.terminal


@dataclass
class TurnGrant:
    """One action-turn grant (at most one in flight per match)."""

    match_id: str
    seat: int
    key: str
    kind: str = NORI_TURN
    # Session the notice was announced to ("" = no usable target → watchdog).
    session_id: str = ""
    # Synthetic author of the notice turn; matches ``tools.NOTICE_ACTOR``.
    actor: str = NOTICE_ACTOR
    move_count: int = 0
    # Monotonic silence deadline (``turn_play_timeout_s`` window; extended
    # by host progress, capped in F1 short-window mode).
    deadline: float = 0.0
    room: Any = None
    position_key: Any = None
    # Last observed host-side progress (step/tool results); 0 = never.
    last_progress: float = 0.0
    # Last observed *tool* result for the session; distinguishes a mid
    # multi-step turn from a finished text-only reply (F1 arming guard).
    last_tool_progress: float = 0.0
    # When the action notice was delivered (monotonic); responses belonging
    # to runs started before this never saw the notice (F1 arming guard).
    notice_sent_at: float = 0.0
    reason: str = ""
    created: float = field(default_factory=time.monotonic)
    state: str = ST_ACTIVE
    resolved_at: float = 0.0
    notice_sent: bool = False
    notice_session_id: str = ""
    match_kind: str = ""
    # True when the notice target is the shared game session: lifecycle hooks
    # then scope every signal by ``match_id`` (never by the bare session).
    shared_session: bool = False
    # Exact notice texts delivered for this grant. The batch hook only
    # applies the configured model when every message is a notice whose
    # text is in this set (see host/notice_model.py).
    notice_texts: set[str] = field(default_factory=set)
    # One explicit "you have not acted yet" reminder before the bot fill.
    nudged: bool = False
    # F1: corrective nudges for text-only replies (capped, shortened window).
    text_nudges: int = 0
    # Bounded retry notices for rejected play tags (illegal move in the tag;
    # the tag channel has no tool-result lane to report failures in).
    tag_retries: int = 0
    # Last rejected submission as ``(move, error)`` for the *context* block:
    # notices stay short (status + pointer), the details ride the ephemeral
    # ``gamehub_context`` requirements section. Cleared on a successful play.
    last_rejection: tuple[str, str] | None = None
    # A ``play_<match>`` element the model NESTED inside <msg> (core parse_xml
    # invokes the tag's no-op ``handle`` there and produces no RootTagAction).
    # Consumed by the AFTER_XML_PARSE path for explicit format feedback;
    # cleared at every ``note_response`` so stale markers cannot misfire.
    tag_misplaced: str = ""
    tag_misplaced_at: float = 0.0
    text_task: asyncio.Task[Any] | None = None
    # F1 short-window mode: once a corrective nudge fired, progress signals
    # can no longer push the deadline past ``short_deadline`` — only an open
    # LLM run still can, and never past ``short_ceiling``. 0 = normal mode.
    short_deadline: float = 0.0
    short_ceiling: float = 0.0
    # When the server turn clock is shorter, the one reminder fires before
    # the deadline (0 = use the deadline itself).
    remind_at: float = 0.0
    # Set when ``deadline``/``remind_at`` move earlier so a sleeping watchdog
    # recomputes its target instead of oversleeping the shortened window.
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    turn_task: asyncio.Task[Any] | None = None
    watchdog: asyncio.Task[Any] | None = None


def _cfg(plugin: Any, name: str, default: Any) -> Any:
    settings = getattr(plugin, "settings", None)
    value = getattr(settings, name, default)
    return default if value is None else value


def _agent_name(plugin: Any) -> str:
    """Display name of whoever is being driven by the notice.

    Turn notices go to the **host** agent, so its persona name wins; the
    plugin-owned ``game_agent`` name is only the fallback (host unavailable).
    """
    for candidate in (
        getattr(plugin, "host_agent_name", ""),
        getattr(getattr(plugin, "settings", None), "agent_name", ""),
    ):
        text = str(candidate or "").strip()
        if text:
            return text
    return DEFAULT_AGENT_NAME


def _seat_name(seat: Any, index: int, agent: str) -> str:
    name = str(getattr(seat, "name", "") or "").strip()
    if name:
        return name
    if getattr(seat, "kind", "") == "ai":
        return agent
    return f"座位{index}"


def _rooms_of(plugin: Any) -> Any:
    """The room manager, tolerant of host wiring order.

    ``host/runtime.py`` assigns the ``plugin.rooms`` property after
    ``restore_active()`` runs, so ``plugin._rooms`` and the runtime object are
    checked as well; a plugin assembled by tests only has ``rooms``.
    """
    for holder in (plugin, getattr(plugin, "runtime", None)):
        if holder is None:
            continue
        rooms = getattr(holder, "rooms", None)
        if rooms is not None:
            return rooms
        rooms = getattr(holder, "_rooms", None)
        if rooms is not None:
            return rooms
    return None


def _notice_target_of(plugin: Any) -> Any:
    """The async notice-target resolver, tolerant of host wiring order."""
    for holder in (plugin, getattr(plugin, "runtime", None)):
        if holder is None:
            continue
        resolver = getattr(holder, "notice_target", None)
        if callable(resolver):
            return resolver
    return None


def _label(labels: list[str], seat: int | None, fallback: str = "棋手") -> str:
    if seat is None or not 0 <= seat < len(labels) or not labels[seat]:
        return fallback
    return str(labels[seat])


def _seat_labels(match: Any) -> list[str]:
    try:
        return list(games.get(match.kind).seat_labels(match.state) or [])
    except Exception:  # noqa: BLE001 - unknown game → unnamed seats
        return []


def _module_of(kind: str) -> Any:
    try:
        return games.get(kind)
    except Exception:  # noqa: BLE001 - unknown kind → no module
        return None


async def send_notice(plugin: Any, sid: str, text: str, *, match_id: str = "") -> bool:
    """Publish one notice through ``host.notices`` (patchable seam)."""
    sender = getattr(notice_channel, "send_notice", None) if notice_channel else None
    if not callable(sender):
        logger.warning("turn director: notice channel unavailable (sid=%r)", sid)
        return False
    try:
        return bool(await sender(plugin, sid, text, match_id=match_id))
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 - a failed notice must not kill the turn
        logger.warning("turn director: notice publish failed (sid=%s)", sid, exc_info=True)
        return False


def _doudizhu_move_text(cards: Any) -> str:
    """Concrete public card faces for one played combo (engine's own text).

    Falls back to the raw card codes when the engine module is unavailable —
    the notice must show the real public move, never an instruction or only
    a combo name that hides the faces.
    """
    values = list(cards or [])
    if not values:
        return ""
    try:  # production: plugin package
        from .engine.games.doudizhu.cards import move_text
    except ImportError:  # standalone tests import engine as a top-level package
        try:
            from engine.games.doudizhu.cards import move_text
        except ImportError:  # pragma: no cover - engine unavailable
            return " ".join(str(card) for card in values)
    try:
        return str(move_text(values))
    except Exception:  # noqa: BLE001 - cosmetic, never break a notice
        return " ".join(str(card) for card in values)


def _doudizhu_situation(match: Any, names: list[str]) -> str:
    """The public situation that triggered this doudizhu turn — facts only.

    Bidding: first bid / previous bid (with actor and bid) / redeal. Playing:
    the landlord-lead fact, the re-lead fact after two passes, or the most
    recent public action with its actor and concrete card faces (a pass
    reads as ``<actor> 不要``). No action prompts ("压过或不要") — those
    live in the context block; the acting seat is always ``state["turn"]``.
    """
    state = getattr(match, "state", None)
    if not isinstance(state, dict):
        return "轮到你行动"
    phase = str(state.get("phase") or "")
    bids = list(state.get("bids") or [])
    redeals = int(state.get("redeals") or 0)
    trick = state.get("trick")
    plays = list(state.get("plays") or [])
    if phase == "bid":
        if not bids and redeals:
            return "三家都不叫，已重新发牌"
        if not bids:
            return "首次叫分"
        last = bids[-1]
        try:
            index = int(last.get("seat", -1))
            bid = int(last.get("bid") or 0)
        except (TypeError, ValueError):
            index, bid = -1, 0
        prev = names[index] if 0 <= index < len(names) else "上一家"
        return f"上一家 {prev} 叫 {bid} 分" if bid else f"上一家 {prev} 不叫"
    if phase == "play":
        if trick is None:
            if not plays:
                return "地主先出"
            return "两家都不要，重新领出"
        if plays:
            last = plays[-1]
            try:
                actor_index = int(last.get("seat", -1))
            except (TypeError, ValueError):
                actor_index = -1
            actor = names[actor_index] if 0 <= actor_index < len(names) else "上家"
            cards = _doudizhu_move_text(last.get("cards"))
            return f"{actor} 出了 {cards}" if cards else f"{actor} 不要"
        owner_index = trick.get("seat")
        try:
            owner_index = int(owner_index)
        except (TypeError, ValueError):
            owner_index = -1
        owner = names[owner_index] if 0 <= owner_index < len(names) else "上家"
        return f"{owner} 出了 {_doudizhu_move_text(trick.get('cards'))}"
    return "轮到你行动"


def _board_last_move(kind: str, state: dict) -> tuple[int, str] | None:
    """Recover the mover and notation from a logless board projection."""
    last = state.get("last")
    if kind == "chess":
        turn = state.get("turn")
        if isinstance(last, dict) and turn in ("w", "b"):
            for text in (last.get("san"), last.get("uci")):
                if isinstance(text, str) and text.strip():
                    return (1 if turn == "w" else 0), text.strip()
    elif kind in ("gomoku", "reversi"):
        size, to_play = state.get("size"), state.get("toPlay")
        if (type(size) is int and 0 < size <= len(COLUMNS)
                and type(last) is int and 0 <= last < size * size
                and type(to_play) is int and to_play in (1, 2)):
            # After a Reversi auto-pass the mover keeps the turn.
            if kind == "reversi" and state.get("passed") == 3 - to_play:
                return to_play - 1, to_gtp(last, size)
            return 2 - to_play, to_gtp(last, size)
    return None


def _chess_situation(
    match: Any, seat: int, names: list[str]
) -> tuple[str | None, str, str]:
    """The public event that triggered this chess (gomoku/reversi) turn.

    Returns ``(fact, turn_prefix, turn_suffix)``: the optional fact and the
    turn-phrase pieces (``现在``/``仍`` plus an optional suffix such as
    ``先行``), so the notice folds the actor into one
    "…，现在轮到你（<agent>，执<label>）" clause instead of a second
    identity sentence.
    """
    log = list(getattr(match, "log", None) or ())
    state = getattr(match, "state", None)
    auto_pass = bool(state.get("passed")) if isinstance(state, dict) else False
    if log:
        try:
            mover = int(getattr(log[-1], "seat", -1))
        except (TypeError, ValueError):
            mover = -1
        move = str(getattr(log[-1], "move", "") or "")
    else:
        kind = getattr(match, "kind", "")
        move_state = state if isinstance(state, dict) else {}
        previous = _board_last_move(kind, move_state)
        if previous is None or not 0 <= previous[0] < len(names):
            count_key = "plies" if kind == "chess" else "moves"
            count = move_state.get(count_key)
            if type(count) is int and count == 0 and move_state.get("last") is None:
                return "对局开始", "现在", "先行" if seat == 0 else ""
            return None, "现在", ""
        mover, move = previous
    mover_name = names[mover] if 0 <= mover < len(names) else "对手"
    if mover == seat:
        if auto_pass:
            return f"你刚落子 {move}；对手无合法落点已自动过手", "仍", ""
        return f"你刚落子 {move}", "仍", ""
    if auto_pass:
        return f"{mover_name} 刚落子 {move}；对手无合法落点已自动过手", "仍", ""
    return f"{mover_name} 刚落子 {move}", "现在", ""


def build_turn_notice(
    match: Any,
    *,
    seat: int,
    kind: str,
    move_count: int,
    tool_name: str = "play",
    plugin: Any = None,
) -> str:
    """Action-turn notice: short event + actor + fallback pointer, nothing else.

    The notice is persisted history, so it carries ONLY the trigger facts in
    the confirmed template shape:

    - chess: ``[System: 对局通知 · N 手：<mover> 刚落子 <move>，现在轮到你
      （<host agent>, <seat label>）。盘面与规则见本轮 gamehub_context
      注入块；若缺失，先调用 state_<match> 查看局面再行动。]``
    - doudizhu: ``[System: 对局通知 · 斗地主第<N>局：<situation>，现在轮到你
      （…）。局势与规则见本轮 gamehub_context 注入块；…]`` — the situation
      names the most recent public move/pass with its actor (concrete card
      faces via the engine's own move text); the landlord-lead fact stays.
    - a delegated grant folds a short play-for-the-human clause into the
      turn phrase（你（<agent> 代 <human>，<label>））— no seat definition
      is stuffed back into the notice; the full identity lives in the
      context requirements section.

    The action contract (tag syntax, move format + example, feedback
    semantics, speech boundaries), rules and the board ride the ephemeral
    ``gamehub_context`` block (``context.build_game_state_context``), so no
    stale instructions accumulate here.

    ``tool_name`` is accepted for call-site compatibility only: the notice
    never teaches tag syntax any more — the action contract (including the
    tag name and a legal example) lives in the context requirements section.
    """
    agent = _agent_name(plugin)
    # Online rooms have no log mirror; use the board projection's authoritative
    # count instead of the caller's always-zero online snapshot count.
    move_count = move_count_of(match)
    state_tool = state_tool_name(str(getattr(match, "id", "") or ""))
    seats = list(getattr(match, "seats", ()) or ())
    names = [_seat_name(s, i, agent) for i, s in enumerate(seats)]
    labels = _seat_labels(match)
    seat_label = _label(labels, seat)

    def _turn_phrase(prefix: str, *, suffix: str = "") -> str:
        """The folded turn phrase; a delegated grant keeps one short clause."""
        if kind == DELEGATED:
            human = names[seat] if 0 <= seat < len(names) else "玩家"
            who = f"{agent} 代 {human}"
        else:
            who = agent
        return f"{prefix}轮到你（{who}，执{seat_label}）{suffix}"

    if getattr(match, "kind", "") == "doudizhu":
        fallback_line = (
            "局势与规则见本轮 gamehub_context 注入块；"
            f"若缺失，先调用 {state_tool} 查看局面再行动。"
        )
        state = getattr(match, "state", None)
        hand_no = (
            int(state.get("handNo") or 1) if isinstance(state, dict) else 1
        )
        situation = _doudizhu_situation(match, names)
        return (
            f"[System: 对局通知 · 斗地主第{hand_no}局：{situation}，"
            f"{_turn_phrase('现在')}。{fallback_line}]"
        )

    if getattr(match, "kind", "") == "aeroplane":
        public = games.get(match.kind).view(match.state, None)
        phase = "选择飞机" if public.get("phase") == "choose" else "掷骰子"
        roll = public.get("roll")
        roll_fact = f"已掷出 {roll}，" if phase == "选择飞机" and roll is not None else ""
        table = "、".join(
            f"座位{index} {name}（{_label(labels, index)}）"
            for index, name in enumerate(names) if index != seat
        )
        return (
            f"[System: 对局通知 · 飞行棋：{roll_fact}{_turn_phrase('现在', suffix=phase)}。"
            f"同桌：{table}。盘面与规则见本轮 gamehub_context 注入块；"
            f"若缺失，先调用 {state_tool} 查看局面再行动。]"
        )

    if getattr(match, "kind", "") == "uno":
        log = getattr(match, "log", ()) or ()
        situation = f"第{move_count}手：{log[-1].move}" if log else "开局"
        return (
            f"[System: 对局通知 · UNO：{situation}，{_turn_phrase('现在')}。"
            "局势与规则见本轮 gamehub_context 注入块；"
            f"若缺失，先调用 {state_tool} 查看局面再行动。]"
        )

    fallback_line = (
        "盘面与规则见本轮 gamehub_context 注入块；"
        f"若缺失，先调用 {state_tool} 查看局面再行动。"
    )
    situation, prefix, suffix = _chess_situation(match, seat, names)
    turn = _turn_phrase(prefix, suffix=suffix)
    event = f"{situation}，{turn}" if situation else turn
    return (
        f"[System: 对局通知 · {move_count} 手：{event}。{fallback_line}]"
    )


def stage_event_text(match: Any, stage: str, *, plugin: Any = None, result_text: str = "") -> str:
    """The context-side rendering of a start/end event (no pointer, no grant).

    Recorded through ``context.note_stage_event`` right before the notice is
    published, so the turn the event triggers can inject it even when the
    room has already left the active set (end-of-match). Carries the same
    facts as the notice: title, seats and (for the end) the result.
    """
    agent = _agent_name(plugin)
    module = _module_of(getattr(match, "kind", ""))
    title = str((getattr(module, "name", None) or {}).get("zh") or match.kind)
    labels = _seat_labels(match)
    seats = list(getattr(match, "seats", ()) or ())
    names = [_seat_name(s, i, agent) for i, s in enumerate(seats)]
    parts: list[str] = []
    for index, name in enumerate(names):
        label = _label(labels, index)
        if modes.seat_driver_of(match, index) == modes.DRIVER_TURN:
            parts.append(f"你（{agent}）执{label}")
        else:
            parts.append(f"{name} 执{label}")
    seat_desc = "，".join(parts)
    if stage == "start":
        return f"对局开始 · {title}：{seat_desc}。"
    status = status_of(match)
    result = result_text or status.result_text or (
        status.outcome.text if status.outcome is not None else "对局结束"
    )
    return f"对局结束 · {title}：{result}；{seat_desc}。"


def build_stage_notice(match: Any, stage: str, *, plugin: Any = None, result_text: str = "") -> str:
    """Tool-free start/end notice: short event + pointer, no authorization.

    Only used for ``driver=turn`` matches (teammate matches keep table talk).
    The event facts (title/seats/result) also go to the session's
    short-lived stage-event record (see ``stage_event_text``), so the block
    is injectable without an active room. The end notice never grants or
    requests a move — no play tag, no state-tool action guidance beyond the
    read-only pointer.
    """
    event = stage_event_text(match, stage, plugin=plugin, result_text=result_text)
    if stage == "start":
        return (
            f"[System: {event}"
            "盘面与规则见本轮 gamehub_context 注入块；"
            "若缺失，先调用 game_state 查看局面。]"
        )
    return f"[System: {event}对局详情见本轮 gamehub_context 注入块。]"


def build_nudge_notice(
    match: Any,
    *,
    seat: int,
    tool_name: str,
    plugin: Any = None,
    text_only: bool = False,
) -> str:
    """Short retry notice: the state only, plus the pointer to the block.

    The model sometimes replies to the action notice with plain text (the
    decision is right, only the format is wrong). The reminder states the
    fact and points at the per-request ``gamehub_context`` block, which now
    carries the whole action contract — tag syntax, move format and a legal
    example (F2's payload moved into the block so no notice stays long
    enough to accumulate in history). No threat, no duplicated example.

    ``tool_name`` is accepted for call-site compatibility only and is not
    rendered (X-7): the tag name and example live in the context block.
    """
    agent = _agent_name(plugin)
    labels = _seat_labels(match)
    seat_label = _label(labels, seat)
    state_tool = state_tool_name(str(getattr(match, "id", "") or ""))
    opening = (
        f"[System: 你（{agent}，座位{seat}，{seat_label}）刚才只发了文字，"
        "没有提交动作。"
        if text_only
        else f"[System: 你（{agent}，座位{seat}，{seat_label}）还没有提交动作。"
    )
    return (
        opening
        + "盘面与规则见本轮 gamehub_context 注入块"
        f"（含落子标签格式与示例）；若缺失，先调用 {state_tool} 查看局面再行动。]"
    )


class TurnDirector:
    """Grant table + watchdog + notice delivery for one plugin instance.

    Never holds the room lock across network/notice work: every room read goes
    through ``turn_snapshot`` / ``apply_*`` which lock internally.
    """

    def __init__(self, plugin: Any) -> None:
        self._plugin = plugin
        self._grants: dict[str, TurnGrant] = {}
        # Per-match reservation: closes the check → await snapshot → insert
        # window so two concurrent events cannot mint two grants.
        self._reservations: set[str] = set()
        self._tasks: set[asyncio.Task[Any]] = set()
        self._stopping = False
        # Start/end notices: once per (match, stage); inflight prevents
        # concurrent duplicates, and a failed send can be retried.
        self._stage_seen: dict[tuple[str, str], None] = {}
        self._stage_inflight: set[tuple[str, str]] = set()
        # F3: per-session LLM run tracking (request vs last response) so the
        # watchdog can tell "a run is in flight" without any host-side busy
        # API (the core SessionManager exposes none).
        self._llm_req: dict[str, float] = {}
        self._llm_resp: dict[str, float] = {}
        # F4: sid -> match_id of the grant whose play tools were offered on
        # the last request for that session (only that grant can be nudged).
        self._tools_grant: dict[str, str] = {}

    # ------------------------------------------------------------------
    #  Queries
    # ------------------------------------------------------------------
    def grant_of(self, match_id: str) -> TurnGrant | None:
        return self._grants.get(str(match_id or ""))

    def tools_for(self, sid: str, match_id: str | None = None) -> list[Any]:
        """Request-scoped tools for the active grant announced to ``sid``.

        Returns the bound ``state_<match>`` read tool (the move rides the
        ``play_<match>`` tag channel — see ``tools_turn.PlayTurnTag``).
        Returns ``[]`` when this session holds no live grant, which is also
        how a grant is revoked: the tool is simply not added to the next
        request. The mapping is remembered (``_tools_grant``) so F1 corrective
        nudges never blame a grant whose surface the model cannot even see.

        ``match_id`` (``GAME_SID``) scopes the lookup to that one match: no
        session fallback, so an empty/ambiguous scope gets ``[]`` and a
        sibling match's grant is never offered. ``None`` keeps the external
        session-wide behaviour, where several grants sharing one external
        target are NOT isolated: only the first live grant's tool is offered
        and the others are unreachable until it resolves (pre-existing,
        unchanged here).
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return []
        if match_id is not None:
            grant = self.active_grant_for_match(target, match_id)
            if grant is None:
                return []
            self._remember_tools_grant(target, grant)
            return build_turn_tools(
                self._plugin, grant, match_kind=self._match_kind(grant.match_id)
            )
        for grant in list(self._grants.values()):
            if grant.state != ST_ACTIVE:
                continue
            if str(grant.session_id or "") != target:
                continue
            self._remember_tools_grant(target, grant)
            return build_turn_tools(
                self._plugin, grant, match_kind=self._match_kind(grant.match_id)
            )
        return []

    def _remember_tools_grant(self, target: str, grant: TurnGrant) -> None:
        """Record which grant's surface was offered on the last request."""
        self._tools_grant[self._run_key(target, self._grant_scope(grant))] = grant.match_id
        if len(self._tools_grant) > 64:  # hygiene: oldest session evicted;
            # it may then miss a corrective nudge (fail-closed), never
            # nudge a surface it cannot see
            self._tools_grant.pop(next(iter(self._tools_grant)), None)

    def active_grant_for(self, sid: str) -> "TurnGrant | None":
        """The live grant announced to ``sid`` (context-block viewer authority).

        Read-only helper for ``context.build_game_state_context``: the granted
        match gets the full payload and its seat decides the block's viewer.
        ``None`` when this session holds no live grant.
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return None
        for grant in list(self._grants.values()):
            if grant.state == ST_ACTIVE and str(grant.session_id or "") == target:
                return grant
        return None

    def active_grant_for_match(self, sid: str, match_id: str) -> "TurnGrant | None":
        """The live grant for one match, only if it is announced to ``sid``.

        The match-scoped counterpart of :meth:`active_grant_for`: a batch
        that belongs to match A must never resolve match B's grant, even
        when both share the session. ``None`` when ``match_id`` is empty.
        """
        target = str(sid or "").strip()
        wanted = str(match_id or "").strip()
        if not target or not wanted or self._stopping:
            return None
        grant = self._grants.get(wanted)
        if grant is None or grant.state != ST_ACTIVE:
            return None
        if str(grant.session_id or "") != target:
            return None
        return grant

    def notice_texts_for(self, sid: str) -> set[str]:
        """Exact notice texts of every ST_ACTIVE grant announced to ``sid``.

        Read-only view for the notice-model hook. Aggregating is required
        because several matches may share one target session; resolved
        grants drop out implicitly (no separate cleanup state).
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return set()
        texts: set[str] = set()
        for grant in list(self._grants.values()):
            if grant.state == ST_ACTIVE and str(grant.session_id or "") == target:
                texts.update(grant.notice_texts)
        return texts

    def owns(self, match: Any) -> bool:
        """Whether talk/judge must yield this match to the turn director."""
        grant = self._grants.get(str(getattr(match, "id", "") or ""))
        if grant is not None and grant.state == ST_ACTIVE:
            return True
        return modes.is_directed(match) or modes.is_delegated(match)

    def _is_current(self, grant: TurnGrant) -> bool:
        return (
            self._grants.get(grant.match_id) is grant
            and grant.state == ST_ACTIVE
        )

    def _match_kind(self, match_id: str) -> str:
        grant = self.grant_of(match_id)
        if grant is not None and grant.room is not None:
            return grant.room.match.kind
        rooms = _rooms_of(self._plugin)
        getter = getattr(rooms, "get_room", None)
        room = getter(match_id) if callable(getter) else None
        match = getattr(room, "match", None)
        return str(getattr(match, "kind", "") or "")

    def match_kind_of(self, match_id: str) -> str:
        """Public alias of :meth:`_match_kind` (the play tag description)."""
        return self._match_kind(match_id)

    def prune_grants(
        self, *, now: float | None = None, retention_s: float = _GRANT_RETENTION_S
    ) -> list[str]:
        """Drop resolved grants older than ``retention_s`` (active never go)."""
        current = time.monotonic() if now is None else float(now)
        removed: list[str] = []
        for match_id, grant in list(self._grants.items()):
            if grant.state == ST_ACTIVE:
                continue
            resolved = grant.resolved_at or grant.created
            if current - resolved >= max(0.0, float(retention_s)):
                self._grants.pop(match_id, None)
                removed.append(match_id)
        return removed

    # ------------------------------------------------------------------
    #  Entry point (room event hook; sync, never blocks the room lock)
    # ------------------------------------------------------------------
    def on_event(self, room: Any, event: dict[str, Any]) -> None:
        if self._stopping or getattr(self._plugin, "stopping", False):
            return
        event_type = str(event.get("type") or "")
        if event_type not in ("start", "move", "over", "resign"):
            return
        match_id = str(getattr(getattr(room, "match", None), "id", "") or "?")
        task = asyncio.create_task(
            self._handle_event(room, event),
            name=f"gamehub-turn-event-{match_id}",
        )

        def _log_event_failure(done: asyncio.Task[Any]) -> None:
            # ``_handle_event`` only guards its status_of call; without this
            # callback a grant/watchdog failure dies as an unretrieved
            # "Task exception was never retrieved" warning (review P2).
            self._tasks.discard(done)
            if done.cancelled() or done.exception() is None:
                return
            logger.warning(
                "turn director: event task failed (%s)",
                match_id,
                exc_info=done.exception(),
            )

        self._tasks.add(task)
        task.add_done_callback(_log_event_failure)

    @staticmethod
    def _grant_scope(grant: TurnGrant) -> str | None:
        """The match scope a grant's run marks are keyed under (``None`` = session)."""
        return grant.match_id if grant.shared_session else None

    @staticmethod
    def _run_key(sid: str, match_id: str | None) -> str:
        """Run-mark key: the session itself, or ``(sid, match)`` when scoped.

        A shared session may carry several matches; their LLM runs must not
        mark each other in flight. External sessions keep the bare sid.
        """
        if match_id is None:
            return sid
        return f"{sid}\x00{match_id}"

    def _grants_on(self, sid: str, match_id: str | None) -> list[TurnGrant]:
        """Active grants this lifecycle signal may touch.

        ``match_id`` set → only that match's grant on ``sid`` (empty scope
        touches nothing); ``None`` → every active grant on ``sid``.
        """
        if match_id is not None:
            wanted = str(match_id or "").strip()
            if not wanted:
                return []
            grant = self._grants.get(wanted)
            if (
                grant is not None
                and grant.state == ST_ACTIVE
                and str(grant.session_id or "") == sid
            ):
                return [grant]
            return []
        return [
            grant for grant in list(self._grants.values())
            if grant.state == ST_ACTIVE and str(grant.session_id or "") == sid
        ]

    def note_progress(self, sid: str, match_id: str | None = None) -> None:
        """Record host-side activity for a session holding a live grant.

        Called from the plugin's ``@on.step_result`` / ``@on.tool_result`` hooks:
        the host is demonstrably working on the notice turn, so the watchdog
        must not treat the turn as stalled. Cheap, synchronous, never raises.
        ``match_id`` scopes the signal to one match on a shared session.
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return
        now = time.monotonic()
        for grant in self._grants_on(target, match_id):
            timeout_s = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
            candidate = now + max(0.5, timeout_s)
            if grant.short_deadline > 0:
                # F1 short-window mode: progress may still re-arm the watchdog
                # (steps keep arriving), but never past the corrective nudge's
                # shortened deadline — otherwise a text-only reply would
                # re-earn the full silence window and the fast fill is lost.
                candidate = min(candidate, grant.short_deadline)
            grant.deadline = max(grant.deadline, candidate)
            grant.last_progress = now

    def note_llm_request(self, sid: str, match_id: str | None = None) -> None:
        """Mark an LLM run as started for ``sid`` (F3 in-flight signal).

        Paired with :meth:`note_response`; between the two, the watchdog
        treats the session as busy (the model has not even answered yet, so
        "silence" proves nothing about the turn). ``match_id`` keys the mark
        per match on a shared session, so a sibling's run never reads as this
        grant's in-flight turn. An empty scope records nothing.
        """
        target = str(sid or "").strip()
        if not target:
            return
        if match_id is not None and not str(match_id or "").strip():
            return
        self._llm_req[self._run_key(target, match_id)] = time.monotonic()
        self._prune_llm_marks()

    def note_tool_progress(self, sid: str, match_id: str | None = None) -> None:
        """Record real tool activity (``@on.tool_result``) for ``sid``.

        Distinguished from text-delivery progress: a tool result between two
        model steps proves the model is mid multi-step turn, so the
        corrective-nudge arming from the previous response must stand down
        (see :meth:`_text_nudge`). ``match_id`` scopes it to one match.
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return
        now = time.monotonic()
        for grant in self._grants_on(target, match_id):
            grant.last_tool_progress = now

    def note_response(self, sid: str, content: str = "", match_id: str | None = None) -> None:
        """A full LLM response completed for ``sid`` (F1 entry point).

        First the ordinary progress bookkeeping (the host demonstrably
        replied, so the watchdog must not fire mid-flight), then — when the
        turn grant is still unresolved a short grace later — a corrective
        nudge with a shortened deadline. The grace window lets the same
        step's ``AFTER_XML_PARSE`` submission land first; when the tag really
        was parsed, ``submit_play_from_actions`` reports tool progress
        (``note_tool_progress``), which stands the pending nudge down.

        ``content`` is kept for signature compatibility but deliberately NOT
        used for suppression any more: the old ``"<play_…" in content``
        substring check suppressed the corrective whenever the reply *looked*
        like it carried the tag — but core ``parse_xml`` silently no-ops a
        root play tag NESTED inside ``<msg>`` (and an attribute-form tag
        yields an empty body), so a reply can contain the substring without
        ever submitting. The correction then never fired and the turn idled
        to the watchdog fill. The authoritative signals are parse-level:
        ``note_tool_progress`` from the submission path, plus the grant
        resolving on success.

        Arming is conservative (a false "you only talked" nudge wastes the
        budget and can preempt a slow-but-correct model):

        - the completed run must have *started after* the action notice was
          published — otherwise the response belongs to some earlier message
          (the incident's opening-line run) and the model has not even seen
          the notice yet;
        - when several grants share the session, only the grant whose
          surface was actually offered on the last request can be
          nudged — the others cannot submit at all (``tools_for`` exposes one
          grant's turn surface per request).
        """
        target = str(sid or "").strip()
        if not target or self._stopping:
            return
        if match_id is not None and not str(match_id or "").strip():
            return  # unattributable batch on a shared session: touch nothing
        now = time.monotonic()
        key = self._run_key(target, match_id)
        self._llm_resp[key] = now
        self._prune_llm_marks()
        self.note_progress(target, match_id=match_id)
        cap = int(_cfg(self._plugin, "turn_text_retry_max", 2))
        for grant in self._grants_on(target, match_id):
            # New step: last reply's misplaced-tag marker is stale now.
            grant.tag_misplaced = ""
            grant.tag_misplaced_at = 0.0
            if not grant.notice_sent or grant.text_nudges >= max(0, cap):
                continue
            grant_key = self._run_key(target, self._grant_scope(grant))
            run_started_after_notice = self._llm_req.get(grant_key, 0.0)
            if run_started_after_notice <= grant.notice_sent_at:
                continue  # the response predates the notice's own run
            if self._tools_grant.get(grant_key) != grant.match_id:
                # Fail-closed: without a recorded mapping the surface was
                # never offered (the old ``.get(target, grant.match_id)``
                # default made every grant pass, contradicting this
                # docstring — review P2). An evicted session only misses its
                # corrective nudge; the watchdog fill still covers the turn.
                continue
            if grant.text_task is not None and not grant.text_task.done():
                continue  # one corrective in flight is enough
            grant.text_task = asyncio.create_task(
                self._text_nudge(grant, spawned_at=now),
                name=f"gamehub-turn-textnudge-{grant.match_id}",
            )
            self._tasks.add(grant.text_task)
            grant.text_task.add_done_callback(self._tasks.discard)

    def _prune_llm_marks(self, *, keep: int = 64) -> None:
        """Bound the request/response maps (long-lived process hygiene).

        Evicting a live mark fails *open* (the run reads as idle, so the
        watchdog fills instead of wedging) — the safe direction. ``keep``
        comfortably exceeds the realistic concurrent-session count.
        """
        if len(self._llm_req) <= keep and len(self._llm_resp) <= keep:
            return
        for marks in (self._llm_req, self._llm_resp):
            if len(marks) <= keep:
                continue
            for sid in sorted(marks, key=marks.get)[: len(marks) - keep]:
                marks.pop(sid, None)

    def _shorten_window(self, grant: TurnGrant) -> None:
        """Cut the post-failure wait down to ``turn_text_retry_s``.

        Same semantics as the F1 text nudge: ``note_progress`` may still
        re-arm the watchdog but never past ``short_deadline``; only an open
        LLM run can buy more time, and never past ``short_ceiling``.

        A server-clock bound grant keeps its one reminder, re-pointed at the
        shortened deadline with the same lead rule as ``grant_turn``: a stale
        point would either never fire (it sat past the new deadline, so the
        reminder is lost for the whole turn) or fire right after the
        corrective notice (it was parked on an in-flight probe step). Local
        grants carry no reminder point and stay untouched.

        Moving ``deadline``/``remind_at`` earlier wakes a sleeping watchdog so
        it recomputes its target instead of oversleeping a shortened window.
        """
        now = time.monotonic()
        retry_s = max(0.5, float(_cfg(self._plugin, "turn_text_retry_s", 25.0)))
        timeout_s = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
        before = (grant.deadline, grant.remind_at)
        grant.short_deadline = now + retry_s
        grant.short_ceiling = now + max(retry_s, timeout_s)
        grant.deadline = min(grant.deadline, grant.short_deadline)
        if grant.remind_at > 0:
            probe = self._probe_deadline(grant)
            remaining = probe - now
            if remaining > 0:
                grant.remind_at = probe - min(retry_s, remaining / 2)
            else:
                grant.remind_at = 0.0  # past the deadline: nothing is deliverable
        if (grant.deadline, grant.remind_at) != before:
            grant.wake.set()

    def _probe_deadline(self, grant: TurnGrant) -> float:
        """Earliest of the silence deadline and the live online turn deadline.

        ``grant.deadline`` is a *silence* timeout that ``note_progress`` keeps
        extending, while an online notice is only deliverable while the server
        turn is still current (``turn_is_current()`` drops it afterwards).
        Scheduling the one reminder must therefore be bounded by the live
        online deadline; the local silence window itself stays untouched.
        """
        room = getattr(grant, "room", None)
        online = float(getattr(room, "deadline", 0.0) or 0.0)
        if online > 0.0:
            return min(grant.deadline, online)
        return grant.deadline

    async def _text_nudge(self, grant: TurnGrant, *, spawned_at: float) -> None:
        """Corrective nudge after a text-only reply (F1); shortens the window.

        ``spawned_at`` is the arming instant captured by ``note_response``
        (before the task's first slice): the same step's parse/submit always
        happens after it, so a tag that really was parsed stands the nudge
        down via ``last_tool_progress > spawned_at`` — deterministically,
        even when the submission raced ahead of this coroutine's start.

        Aborts (without consuming the budget) when the turn resolved during
        the grace period, the grant went stale, real tool work started (the
        model is mid multi-step turn, not "only talking"), or a newer
        turn-level run opened (e.g. the model already answering the notice).
        On send it cuts ``grant.deadline`` down to ``turn_text_retry_s`` so a
        still-silent model is filled quickly instead of waiting out the full
        turn timeout; an open run can still extend afterwards, but never
        past ``short_ceiling`` (corrective time + full silence window).
        """
        sid = str(grant.session_id or "")
        run_key = self._run_key(sid, self._grant_scope(grant))
        grace = max(0.0, float(_cfg(self._plugin, "turn_text_grace_s", 4.0)))
        if grace:
            await asyncio.sleep(grace)
        if self._stopping or not self._is_current(grant):
            return
        if grant.last_tool_progress > spawned_at:
            return  # real tool work since the reply: a multi-step turn
        if self._llm_req.get(run_key, 0.0) > spawned_at:
            return  # a newer run opened; its own response re-arms if needed
        if grant.nudged and grant.text_nudges == 0:
            # The watchdog already spent this grant's one reminder; a reply to
            # that reminder must not earn a second notice for the same grant.
            return
        rooms = _rooms_of(self._plugin)
        getter = getattr(rooms, "get_room", None)
        room = getter(grant.match_id) if callable(getter) else None
        match = getattr(room, "match", None)
        if match is None:
            return
        try:
            text = build_nudge_notice(
                match,
                seat=grant.seat,
                tool_name=play_tool_name(grant.match_id),
                plugin=self._plugin,
                text_only=True,
            )
        except Exception:  # noqa: BLE001 - a failed nudge must not block the fill
            logger.warning(
                "turn director: corrective nudge build failed (%s seat %s)",
                grant.match_id, grant.seat, exc_info=True,
            )
            return
        if not await send_notice(self._plugin, grant.session_id, text, match_id=grant.match_id):
            return
        grant.notice_texts.add(text)
        if not self._is_current(grant):  # resolved while the notice was in flight
            return
        grant.text_nudges += 1
        # NOT setting last_progress here on purpose: a fresh last_progress
        # would make _turn_in_flight true for a full timeout window and the
        # watchdog would extend right past the shortened deadline. The nudge
        # itself triggers a new run, which registers progress on its own
        # (note_llm_request / note_response) if the model actually answers.
        # ``nudged`` is consumed too: this IS the grant's one reminder, so the
        # shortened deadline must lead straight to the fill, not to a second
        # generic reminder that re-arms the full window.
        grant.nudged = True
        self._shorten_window(grant)
        logger.info(
            "turn director: text-only reply, corrective nudge sent (%s seat %s, %s/%s)",
            grant.match_id,
            grant.seat,
            grant.text_nudges,
            int(_cfg(self._plugin, "turn_text_retry_max", 2)),
        )

    async def note_tag_rejected(
        self,
        sid: str,
        grant: TurnGrant,
        move: str,
        error: str,
        *,
        reason: str = "invalid",
    ) -> None:
        """Bounded corrective notice for a rejected play tag.

        The tag channel has no tool-result lane to report failures in, so an
        illegal or malformed move would otherwise sit silently until the
        watchdog fill. The notice stays short — status + pointer to the
        per-request ``gamehub_context`` block — while the specifics (the
        move, the error, the required format) are recorded on the grant and
        ride the block's requirement section on the retry request. Budgeted
        like the text nudges (``turn_text_retry_max``) so a confused model
        cannot loop unnoticed; past the budget the rejection is still
        recorded, so the context keeps carrying the feedback.

        ``reason="format"`` marks a syntactic rejection (tag nested in
        ``<msg>``, attribute-form / empty body) versus an illegal action.

        Every rejection also shortens the wait to ``turn_text_retry_s`` (the
        F1 window), so a model that exhausts the budget or loses the notice
        send cannot sit out the full silence timeout.
        """
        if self._stopping or not self._is_current(grant):
            return
        # Record first: even a budgeted-out rejection keeps its context trail.
        if (grant.match_kind or self._match_kind(grant.match_id)) != "uno":
            grant.last_rejection = (str(move or "").strip(), str(error or "").strip())
        # Every failed submission shortens the wait (same F1 window), including
        # an exhausted budget and a failed notice send: the model must not sit
        # out the full silence timeout before the rule bot takes over.
        # ``nudged`` stays untouched on purpose — the watchdog's one reminder
        # is still available.
        self._shorten_window(grant)
        cap = int(_cfg(self._plugin, "turn_text_retry_max", 2))
        if grant.tag_retries >= max(0, cap):
            return
        state_tool = state_tool_name(grant.match_id)
        hint = "格式错误" if reason == "format" else "动作无效"
        text = (
            "[System: 你这一回合的落子提交没有生效（"
            + hint
            + "）。盘面与规则见本轮 gamehub_context 注入块"
            f"（含反馈与格式）；若缺失，先调用 {state_tool} 查看局面再行动。]"
        )
        if not await send_notice(self._plugin, str(sid or ""), text, match_id=grant.match_id):
            return
        grant.notice_texts.add(text)
        # Count only delivered notices — the same contract as ``_text_nudge``
        # (a failed send consumed budget but the model never saw anything,
        # review P2).
        grant.tag_retries += 1
        logger.info(
            "turn director: play tag rejected, retry notice sent (%s seat %s, %s/%s, %s)",
            grant.match_id, grant.seat, grant.tag_retries, cap, hint,
        )

    async def _handle_event(self, room: Any, event: dict[str, Any]) -> None:
        match = event.get("match") or getattr(room, "match", None)
        if match is None:
            return
        match_id = str(getattr(match, "id", "") or "")
        event_type = str(event.get("type") or "")
        self.prune_grants()
        try:
            status = status_of(match)
        except Exception:  # noqa: BLE001 - unknown/broken match: nothing to own
            logger.debug("turn director: status unavailable (%s)", match_id, exc_info=True)
            return
        options = modes.options_of(match)
        grant = self._grants.get(match_id)
        # A finish closes the grant first (its tools disappear with it), then
        # the result notice goes out — never a notice next to a live grant.
        if (
            grant is not None
            and grant.state == ST_ACTIVE
            and (event_type in ("over", "resign") or status.outcome is not None)
        ):
            self._finish(grant, ST_CANCELLED, "match_over")
            self._grants.pop(match_id, None)
            grant = None
        await self._stage_notice(room, match, event_type, status, options)

        if grant is not None and grant.state == ST_ACTIVE:
            # In-flight grant: no stacked duplicates.
            return

        seat, kind = self._pending_seat(match, options)
        if seat is None:
            return
        if grant is not None:
            self._grants.pop(match_id, None)
        await self.grant_turn(room, seat, kind, reason=f"event:{event_type}")

    async def _stage_notice(
        self,
        room: Any,
        match: Any,
        event_type: str,
        status: Any,
        options: dict[str, Any],
        *, result_text: str = "",
    ) -> None:
        """One tool-free notice per (match, start|over) for directed matches."""
        drivers = options.get("seat_drivers")
        directed = (
            modes.DRIVER_TURN in drivers if isinstance(drivers, list)
            else options.get("driver") == modes.DRIVER_TURN
        )
        if not directed:
            return
        if event_type == "start":
            stage = "start"
        elif event_type in ("over", "resign") or status.outcome is not None:
            stage = "over"
        else:
            return
        match_id = str(getattr(match, "id", "") or "")
        key = (match_id, stage)
        if key in self._stage_seen or key in self._stage_inflight:
            return
        self._stage_inflight.add(key)
        try:
            session_id = await self._resolve_session(room, match_id)
            if not session_id:
                logger.info("turn director: no target for %s notice (%s)", stage, match_id)
                return
            try:
                text = build_stage_notice(match, stage, plugin=self._plugin, result_text=result_text)
                # Record before publishing: the triggered reply's request
                # must already see the event (the room may not be in the
                # active set any more, especially after a match ends).
                recorder = _note_stage_event
                if callable(recorder):
                    recorder(
                        self._plugin,
                        session_id,
                        str(getattr(match, "id", "") or ""),
                        getattr(match, "version", 0),
                        stage_event_text(match, stage, plugin=self._plugin, result_text=result_text),
                    )
            except Exception:  # noqa: BLE001 - losing one notice is acceptable
                logger.warning(
                    "turn director: stage notice build failed (%s)", match_id,
                    exc_info=True,
                )
                return
            if callable(getattr(notice_channel, "send_table_notice", None)):
                if not await notice_channel.send_table_notice(send_notice, self._plugin, session_id, text,
                                                              match_id=match_id):
                    return
            elif not await send_notice(self._plugin, session_id, text, match_id=match_id):
                return
            self._stage_seen[key] = None
            while len(self._stage_seen) > _STAGE_SEEN_LIMIT:
                self._stage_seen.pop(next(iter(self._stage_seen)))
        finally:
            self._stage_inflight.discard(key)

    async def notify_stage(self, room: Any, event: dict[str, Any]) -> None:
        if self._stopping or event["type"] not in ("start", "over", "resign"):
            return
        match = event["match"]
        await self._stage_notice(room, match, event["type"], status_of(match), modes.options_of(match),
                                 result_text=event.get("result_text", ""))

    def _pending_seat(
        self, match: Any, options: dict[str, Any]
    ) -> tuple[int | None, str]:
        """Which seat owes a move now, and which grant kind it needs."""
        try:
            status = status_of(match)
        except Exception:  # noqa: BLE001 - broken view: no pending seat
            return None, ""
        if status.outcome is not None:
            return None, ""
        waiting = set(status.waiting_on or [])
        if isinstance(options.get("seat_drivers"), list):
            for seat in status.waiting_on:
                if modes.seat_driver_of(match, seat) == modes.DRIVER_TURN:
                    return seat, NORI_TURN
        elif options.get("driver") == modes.DRIVER_TURN:
            seat = modes.nori_seat_index(match)
            if seat is not None and seat in waiting:
                return seat, NORI_TURN
            return None, ""
        if (
            options.get("mode") == modes.MODE_BOT
            and options.get("role") == modes.ROLE_TEAMMATE
            and options.get("delegation")
        ):
            seat = modes.human_seat_index(match)
            if seat is not None and seat in waiting:
                return seat, DELEGATED
        return None, ""

    # ------------------------------------------------------------------
    #  Notice target
    # ------------------------------------------------------------------
    async def _resolve_session(self, room: Any, match_id: str = "") -> str:
        """Resolve the notice target; "" when there is no usable session.

        ``plugin.notice_target(room) -> (session_id, is_page) | None`` is the
        runtime's contract; ``is_page`` only decides page vs chat delivery on
        the host side and is not needed here.
        """
        if getattr(room, "session_id", None):
            return room.session_id
        resolver = _notice_target_of(self._plugin)
        if not callable(resolver):
            logger.warning("turn director: plugin.notice_target missing (%s)", match_id)
            return ""
        try:
            target = resolver(room)
            if asyncio.iscoroutine(target) or asyncio.isfuture(target):
                target = await target
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - unresolvable target = no notice
            logger.warning(
                "turn director: notice target resolution failed (%s)", match_id,
                exc_info=True,
            )
            return ""
        if not target:
            return ""
        try:
            session_id, _is_page = target
        except (TypeError, ValueError):
            return ""
        return str(session_id or "").strip()

    # ------------------------------------------------------------------
    #  Grant lifecycle
    # ------------------------------------------------------------------
    async def grant_turn(
        self,
        room: Any,
        seat: int,
        kind: str,
        *,
        reason: str = "",
    ) -> TurnGrant | None:
        """Mint one grant and announce it (no target → watchdog only)."""
        if self._stopping or getattr(self._plugin, "stopping", False):
            return None
        match_id = str(getattr(getattr(room, "match", None), "id", "") or "")
        if not match_id:
            return None
        existing = self._grants.get(match_id)
        if match_id in self._reservations or (
            existing is not None and existing.state == ST_ACTIVE
        ):
            return None
        # The reservation is synchronous (atomic on the event loop): every
        # await below is guarded against a second mint.
        self._reservations.add(match_id)
        try:
            if existing is not None:
                self._grants.pop(match_id, None)
            snap = await room.turn_snapshot(seat)
            if not snap.get("active"):
                return None
            if match_id in self._grants:  # defensive re-check after the await
                return None
            timeout_s = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
            grant = TurnGrant(
                match_id=match_id,
                seat=int(seat),
                key=secrets.token_hex(8),
                kind=kind,
                move_count=int(snap.get("move_count", 0) or 0),
                reason=reason,
                deadline=time.monotonic() + max(0.5, timeout_s),
                match_kind=room.match.kind,
                room=room if getattr(room, "session_id", None) else None,
                position_key=snap.get("position_key"),
            )
            if snap.get("deadline") is not None:
                grant.deadline = min(grant.deadline, float(snap["deadline"]))
                # The server turn clock is shorter: fire the one reminder just
                # before that deadline, while ``turn_is_current()`` still holds
                # (online notices are dropped once the deadline has passed).
                # The lead is capped at half of what is left, so a server clock
                # shorter than ``turn_text_retry_s`` cannot arm the reminder at
                # "now" and burn it before the model ever answered.
                now = time.monotonic()
                remaining = grant.deadline - now
                if remaining > 0:
                    retry_s = max(
                        0.5, float(_cfg(self._plugin, "turn_text_retry_s", 25.0))
                    )
                    grant.remind_at = grant.deadline - min(retry_s, remaining / 2)
            grant.session_id = await self._resolve_session(room, match_id)
            grant.shared_session = grant.session_id == GAME_SID
            self._grants[match_id] = grant
            grant.watchdog = asyncio.create_task(
                self._watchdog(grant, room),
                name=f"gamehub-turn-watchdog-{match_id}",
            )
            self._tasks.add(grant.watchdog)
            grant.watchdog.add_done_callback(self._tasks.discard)
            grant.turn_task = asyncio.create_task(
                self._run_turn(grant, room),
                name=f"gamehub-turn-notice-{match_id}",
            )
            self._tasks.add(grant.turn_task)
            grant.turn_task.add_done_callback(self._tasks.discard)
            return grant
        finally:
            self._reservations.discard(match_id)

    async def _run_turn(self, grant: TurnGrant, room: Any) -> None:
        """Build and publish the mandatory action notice (no gate, no cooldown).

        The notice is header-only: rules / board / move syntax ride the
        per-request ``gamehub_context`` block
        (``context.build_game_state_context``), so persisted history never
        accumulates stale boards or private cards. A failed send leaves the
        grant to the watchdog.
        """
        match = getattr(room, "match", None)
        try:
            text = build_turn_notice(
                match,
                seat=grant.seat,
                kind=grant.kind,
                move_count=grant.move_count,
                tool_name=play_tool_name(grant.match_id),
                plugin=self._plugin,
            )
        except Exception:  # noqa: BLE001 - no text → the watchdog still fills
            logger.warning(
                "turn director: action notice build failed (%s seat %s)",
                grant.match_id, grant.seat, exc_info=True,
            )
            return
        if not self._is_current(grant):
            return
        if not grant.session_id:
            logger.warning(
                "turn director: no target for %s; the watchdog will fill",
                grant.match_id,
            )
            return
        grant.notice_sent = True
        grant.notice_session_id = grant.session_id
        if not await send_notice(self._plugin, grant.session_id, text, match_id=grant.match_id):
            # The grant stays: the watchdog is the documented fallback.
            logger.warning(
                "turn director: action notice delivery failed (%s → %s)",
                grant.match_id, grant.session_id,
            )
            return
        grant.notice_texts.add(text)
        grant.notice_sent_at = time.monotonic()

    # ------------------------------------------------------------------
    #  play submission (the only backend of the request-scoped play tool)
    # ------------------------------------------------------------------
    async def submit_play(
        self,
        match_id: str,
        grant_key: str,
        move: str,
        say: str | None = None,
        *,
        persist_say: bool = False,
    ) -> PlayResult:
        """Submit one move inside the grant (typed result, legacy unpackable).

        - legal move → ``ok=True, terminal=True, status="played"``;
        - illegal / empty → ``ok=False, terminal=False, status="invalid"`` (the
          model may correct itself; the watchdog is still armed);
        - missing/finished grant, or a position that moved on (a late or
          manually-played move won the race) → ``terminal=True``, no move.
        """
        grant = self._grants.get(str(match_id or ""))
        if grant is None or grant.key != str(grant_key or ""):
            return PlayResult(
                ok=False,
                terminal=True,
                status="no_grant",
                text="本回合没有有效的落子授权（可能已被停止或已结束）。",
            )
        if not self._is_current(grant):
            return PlayResult(
                ok=False,
                terminal=True,
                status="no_grant",
                text="这一手的授权已经结束，不能再落子。",
            )
        text = str(move or "").strip()
        if not text:
            return PlayResult(
                ok=False,
                terminal=False,
                status="invalid",
                text="缺少 move 参数；请按本局 move_help 给出动作字符串。",
            )
        rooms = _rooms_of(self._plugin)
        loader = getattr(rooms, "get_or_load", None)
        room = grant.room or (await loader(grant.match_id) if callable(loader) else None)
        if room is None:
            self._finish(grant, ST_CANCELLED, "no_room")
            return PlayResult(
                ok=False,
                terminal=True,
                status="no_room",
                text="对局已不存在，本轮结束。",
            )
        if not self._is_current(grant):
            return PlayResult(
                ok=False,
                terminal=True,
                status="no_grant",
                text="这一手的授权已经结束，不能再落子。",
            )
        snap = await room.turn_snapshot(grant.seat)
        if not self._is_current(grant):
            return PlayResult(
                ok=False,
                terminal=True,
                status="no_grant",
                text="这一手的授权已经结束，不能再落子。",
            )
        if (not snap.get("active") or int(snap.get("move_count", -1)) != grant.move_count
                or snap.get("position_key") != grant.position_key):
            self._finish(grant, ST_STALE, "stale_snapshot")
            return PlayResult(
                ok=False,
                terminal=True,
                status="stale",
                text="局面已经变化（等待期间已有人落子），本手作废。",
            )
        match = snap.get("match")
        seat_kind = self._seat_kind(match, grant.seat)
        if seat_kind == "":
            self._finish(grant, ST_CANCELLED, "bad_seat")
            return PlayResult(
                ok=False,
                terminal=True,
                status="gone",
                text="没有这个座位。本轮结束。",
                error="没有这个座位",
            )
        say_text = str(say or "").strip()
        if seat_kind == "human":
            apply_move = getattr(room, "apply_delegated_move", None)
            if not callable(apply_move):
                self._finish(grant, ST_CANCELLED, "no_delegated_path")
                return PlayResult(
                    ok=False,
                    terminal=True,
                    status="gone",
                    text="当前对局不能代下，本轮结束。",
                )
            applied, error = await apply_move(
                grant.seat,
                text,
                expected_move_count=grant.move_count,
                grant_key=grant.key,
                say=say_text or None,
                persist_say=persist_say,
            )
        else:
            apply_move = getattr(room, "apply_ai_move", None)
            if not callable(apply_move):
                self._finish(grant, ST_CANCELLED, "no_ai_path")
                return PlayResult(
                    ok=False,
                    terminal=True,
                    status="gone",
                    text="当前对局不能落子，本轮结束。",
                )
            applied, error = await apply_move(
                grant.seat,
                text,
                expected_move_count=grant.move_count,
                say=say_text or None,
                persist_say=persist_say,
            )
        if applied is None:
            if grant.state != ST_ACTIVE:
                return PlayResult(
                    ok=False,
                    terminal=True,
                    status="no_grant",
                    text="这一手的授权已经结束，不能再落子。",
                )
            # Error classification lives beside the canonical texts
            # (room.is_gone_move_error / is_stale_move_error) so a wording
            # tweak can never silently flip the verdict (review D-4).
            if is_gone_move_error(error):
                self._finish(grant, ST_CANCELLED, "gone")
                return PlayResult(
                    ok=False,
                    terminal=True,
                    status="gone",
                    text=f"落子失败：{error}。本轮结束。",
                    error=error,
                )
            if is_stale_move_error(error):
                self._finish(grant, ST_STALE, "stale_apply")
                return PlayResult(
                    ok=False,
                    terminal=True,
                    status="stale",
                    text=f"落子失败：{error}。本轮结束。",
                    error=error,
                )
            return PlayResult(
                ok=False,
                terminal=False,
                status="invalid",
                text=(f"落子失败：{error}。不要重复同样的非法落子。" if grant.match_kind == "uno"
                      else f"落子 {text} 失败：{error}。不要重复同样的非法落子。"),
                error=error,
            )
        log = getattr(applied, "log", None) or ()
        applied_move = str(getattr(log[-1], "move", "") or text) if log else text
        self._finish(grant, ST_PLAYED, "played")
        return PlayResult(
            ok=True,
            terminal=True,
            status="played",
            text=f"已落子 {applied_move}。本回合完成。",
            move=applied_move,
            say=say_text,
        )

    @staticmethod
    def _seat_kind(match: Any, seat: int) -> str:
        seats = list(getattr(match, "seats", None) or ())
        if not isinstance(seat, int) or not 0 <= seat < len(seats):
            return ""
        return str(getattr(seats[seat], "kind", "") or "")

    # ------------------------------------------------------------------
    #  Watchdog (rule-bot fallback)
    # ------------------------------------------------------------------
    async def _nudge(self, grant: TurnGrant, match: Any) -> bool:
        """Send one "you have not acted yet" reminder; ``False`` if impossible."""
        sid = str(getattr(grant, "session_id", "") or "")
        if not sid or not grant.notice_sent:
            return False
        if not self._is_current(grant):
            return False
        try:
            text = build_nudge_notice(
                match,
                seat=grant.seat,
                tool_name=play_tool_name(grant.match_id),
                plugin=self._plugin,
            )
        except Exception:  # noqa: BLE001 - a failed reminder must not block the fill
            logger.warning(
                "turn director: nudge build failed (%s seat %s)",
                grant.match_id, grant.seat, exc_info=True,
            )
            return False
        if not await send_notice(self._plugin, sid, text, match_id=grant.match_id):
            return False
        grant.notice_texts.add(text)
        return True

    async def _recover_without_bot(self, room: Any, grant: TurnGrant) -> None:
        """Manual recovery when the game has no rule bot to fill with.

        Delegated seats get their delegation switched off (back to manual
        play); a nori turn just closes (the next human move re-enters the
        normal flow).
        """
        if grant.kind != DELEGATED:
            return
        disable = getattr(room, "disable_delegation", None)
        if not callable(disable):
            return
        try:
            changed = await disable(reason="no_bot_fallback")
        except Exception:  # noqa: BLE001 - the grant is already closed
            logger.warning(
                "turn director: disabling delegation failed (%s)",
                grant.match_id, exc_info=True,
            )
            return
        if changed:
            logger.warning(
                "turn director: no rule bot — delegation disabled (%s seat %s)",
                grant.match_id, grant.seat,
            )

    async def _watchdog(self, grant: TurnGrant, room: Any) -> None:
        """Wait for the turn to resolve; fill with the rule bot only if it stalls.

        The deadline is a **silence timeout**, not a hard cap: a turn that is
        visibly progressing (the host is still streaming, tools are running)
        is not a stalled turn and must never be overwritten by a bot move.
        Iterative (not recursive) so a long match cannot grow the stack.
        """
        try:
            while True:
                await self._wait_deadline(grant)
                if not self._is_current(grant):
                    return
                if self._stopping or getattr(self._plugin, "stopping", False):
                    return
                in_flight = await self._turn_in_flight(grant)
                if (
                    grant.remind_at > 0
                    and not grant.nudged
                    and time.monotonic() >= grant.remind_at
                ):
                    if not in_flight:
                        grant.remind_at = 0.0  # one attempt only: never busy-wait
                        match = getattr(room, "match", None)
                        if match is not None and await self._nudge(grant, match):
                            grant.nudged = True
                            logger.info(
                                "turn director: server-clock bound, reminded "
                                "before the deadline (%s seat %s)",
                                grant.match_id, grant.seat,
                            )
                        continue
                    # A run is still answering: keep the one reminder armed
                    # instead of dropping it, but step the point forward so the
                    # loop never busy-waits. The probe bound is the earlier of
                    # the silence deadline and the live online turn deadline:
                    # past the online one nothing can be delivered at all
                    # (``turn_is_current()`` is already False), so the point is
                    # dropped and the normal in-flight handling below takes over.
                    now = time.monotonic()
                    probe = self._probe_deadline(grant)
                    if probe - now > 0.5:
                        # Step forward, but never onto the probe bound itself: a
                        # point equal to the deadline wakes with the fallback
                        # grace attached and lands past it, where an online
                        # notice can no longer be delivered.
                        grant.remind_at = now + min(
                            _REMIND_RETRY_S, (probe - now) / 2
                        )
                        continue
                    # Brink: an open run that never answers (request mark
                    # without a response, valid for ``_LLM_RUN_TTL_S``) would
                    # otherwise push the point past the deadline and lose the
                    # reminder for the whole turn. Spend it here — the last
                    # moment an online notice is still deliverable — instead of
                    # dropping it. One attempt only; the fill path below is
                    # untouched.
                    grant.remind_at = 0.0
                    if now < probe and not grant.nudged:
                        match = getattr(room, "match", None)
                        if match is not None and await self._nudge(grant, match):
                            grant.nudged = True
                            logger.info(
                                "turn director: server-clock bound, reminded at "
                                "the brink of the deadline (%s seat %s)",
                                grant.match_id, grant.seat,
                            )
                    continue
                if in_flight:
                    # Progress observed: extend the silence window and keep
                    # waiting. In F1 short-window mode the extension is capped
                    # at the corrective nudge's ``short_deadline``; past it,
                    # only an LLM run that is still open buys more time — in
                    # ``retry_s`` steps up to ``short_ceiling`` — because the
                    # model may genuinely be mid-answer to the corrective
                    # (the incident's failover tier took 100s for 25 tokens).
                    # Real silence (no open run) fills right at short_deadline.
                    now = time.monotonic()
                    window = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
                    candidate = now + max(0.5, window)
                    exhausted = False
                    if grant.short_deadline > 0:
                        candidate = min(candidate, grant.short_deadline)
                        if candidate <= now + 0.05:
                            # Past the short deadline: only a still-open run
                            # (the strong signal — see _turn_in_flight) can
                            # buy bounded extra time for a slow answer.
                            retry_s = max(
                                0.5,
                                float(_cfg(self._plugin, "turn_text_retry_s", 25.0)),
                            )
                            candidate = min(now + retry_s, grant.short_ceiling)
                            exhausted = candidate <= now + 0.05
                    if not exhausted and candidate > now + 0.05:
                        grant.deadline = max(grant.deadline, candidate)
                        logger.info(
                            "turn director: turn still in flight, extending "
                            "(%s seat %s)",
                            grant.match_id, grant.seat,
                        )
                        continue
                    logger.info(
                        "turn director: short window exhausted despite activity "
                        "(%s seat %s)",
                        grant.match_id, grant.seat,
                    )
                elif time.monotonic() < grant.deadline:
                    # The window moved while we were checking: a rejection (or
                    # the F1 corrective) re-pointed the reminder into the future
                    # and shortened the deadline, so this wake was for the old
                    # reminder point. Never fill before the deadline — the model
                    # keeps the retry window it was just given.
                    continue
                snap = await room.turn_snapshot(grant.seat)
                if not self._is_current(grant):
                    return
                if (not snap.get("active") or int(snap.get("move_count", -1)) != grant.move_count
                        or snap.get("position_key") != grant.position_key):
                    self._finish(grant, ST_STALE, "watchdog_stale")
                    return
                match = snap.get("match")
                module = _module_of(str(getattr(match, "kind", "") or ""))
                if module is None:
                    self._finish(grant, ST_CANCELLED, "no_module")
                    return
                # The host went quiet without acting: ask once, explicitly,
                # before the rule bot takes the move. Bounded to one reminder
                # per grant (the F1 corrective consumes it too).
                if not grant.nudged and await self._nudge(grant, match):
                    grant.nudged = True
                    window = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
                    grant.deadline = time.monotonic() + window
                    logger.info(
                        "turn director: turn stalled without a move, reminded "
                        "(%s seat %s)",
                        grant.match_id, grant.seat,
                    )
                    continue
                # Engine's canonical entry (bot_move keeps the level-based
                # perturbation, exactly like paced room stepping — D-20).
                # no-bot and empty-move share one recovery path, so the old
                # ``type(module).bot is GameModule.bot`` re-check is gone.
                try:
                    move = await search_bot_move(match, grant.seat)
                except Exception:  # noqa: BLE001 - a broken module must not stall
                    logger.warning(
                        "turn director: watchdog bot_move failed (%s seat %s)",
                        grant.match_id, grant.seat, exc_info=True,
                    )
                    move = ""
                if match.kind == "chess":
                    # Chess search yielded without the room lock. Recheck before
                    # either filling or disabling delegation for an empty result.
                    latest = await room.turn_snapshot(grant.seat)
                    if (not self._is_current(grant) or self._stopping
                            or getattr(self._plugin, "stopping", False)):
                        return
                    if (not latest.get("active") or int(latest.get("move_count", -1)) != grant.move_count
                            or latest.get("position_key") != grant.position_key):
                        self._finish(grant, ST_STALE, "watchdog_stale")
                        return
                    # If the host resumed, let the usual silence logic run
                    # again, without extending an exhausted F1 window.
                    now = time.monotonic()
                    if grant.deadline > now or (
                        (grant.short_deadline <= 0 or now + 0.05 < grant.short_ceiling)
                        and await self._turn_in_flight(grant)
                    ):
                        continue
                if not move:
                    self._finish(grant, ST_CANCELLED, "no_bot")
                    await self._recover_without_bot(room, grant)
                    return
                applied = await self._fill(room, grant, match, str(move))
                if applied is None:
                    self._finish(grant, ST_STALE, "watchdog_lost_race")
                    return
                self._finish(grant, ST_FILLED, "watchdog_fallback")
                logger.info(
                    "turn director: watchdog filled the turn (%s seat %s ← %s)",
                    grant.match_id, grant.seat, move,
                )
                return
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - a failed fill must not stall the match
            logger.warning(
                "turn director: watchdog failed (%s seat %s)",
                grant.match_id, grant.seat, exc_info=True,
            )
            with contextlib.suppress(Exception):
                self._finish(grant, ST_CANCELLED, "watchdog_error")

    async def _turn_in_flight(self, grant: TurnGrant) -> bool:
        """True while the host is visibly still working on this turn.

        Signals, cheapest first:

        - ``grant.last_progress``: a host step/tool result was observed within
          the silence window (``note_progress`` from the plugin's hooks);
        - an LLM run for the grant's session started but has not answered
          yet (``note_llm_request`` newer than ``note_response``). This is the
          plugin's own in-flight signal (F3): the core SessionManager exposes
          no ``is_busy`` capability, so an earlier revision probed one that
          never existed and silently always returned "idle". A run mark older
          than ``_LLM_RUN_TTL_S`` (failed run that never answered) is
          ignored — otherwise one dead run would wedge the turn forever.

        Past the F1 short deadline (``short_deadline``), only the open-run
        signal counts: text deliveries keep ticking ``last_progress``, but a
        reply that keeps not submitting must not keep re-arming the watchdog.
        The watchdog turns that open-run signal into bounded extensions up to
        ``short_ceiling`` — past the ceiling the fill proceeds even mid-run
        (a late correct submission is rejected as stale by the room layer,
        which is the documented race-safe outcome).

        A turn that is visibly progressing must never be overwritten by a bot
        move; only real silence (no step, no tool, no open run) counts.
        """
        window = float(_cfg(self._plugin, "turn_play_timeout_s", 90.0))
        sid = str(getattr(grant, "session_id", "") or "")
        key = self._run_key(sid, self._grant_scope(grant))
        requested = self._llm_req.get(key)
        answered = self._llm_resp.get(key)
        open_run = (
            requested is not None
            and (answered is None or requested > answered)
            and time.monotonic() - requested < _LLM_RUN_TTL_S
        )
        if open_run:
            return True
        last = float(getattr(grant, "last_progress", 0.0) or 0.0)
        if not last:
            return False
        if grant.short_deadline > 0 and time.monotonic() >= grant.short_deadline:
            return False  # weak signals no longer block the fill
        return time.monotonic() - last < window

    async def _wait_deadline(self, grant: TurnGrant) -> None:
        """Sleep until the turn resolves or the silence window elapses.

        ``grant.deadline`` is a *silence* deadline: ``note_progress`` pushes it
        forward whenever the host does real work on the turn, and the watchdog
        loop re-arms itself instead of filling a live turn. A pending
        ``grant.remind_at`` (server-clock bound grant) wakes the loop earlier
        so the one reminder can still be delivered while the turn is current.
        ``grant.wake`` short-circuits the sleep when ``_shorten_window`` moves
        the deadline/reminder point earlier than the current target.

        The fallback grace only belongs to the *deadline*: waking early for the
        reminder must not add it, or a short server clock (lead < grace) would
        push the reminder past the deadline, where online notices are dropped.
        """
        woke_for_reminder = False
        while True:
            if self._stopping or getattr(self._plugin, "stopping", False):
                return
            if grant.state != ST_ACTIVE:
                return
            grant.wake.clear()
            target = grant.deadline
            if grant.remind_at > 0 and not grant.nudged:
                target = min(target, grant.remind_at)
            remaining = target - time.monotonic()
            if remaining <= 0:
                woke_for_reminder = target < grant.deadline
                break
            try:
                await asyncio.wait_for(grant.wake.wait(), timeout=min(remaining, 5.0))
            except asyncio.TimeoutError:
                pass  # target reached (or the 5s re-check slice elapsed)
        if woke_for_reminder:
            # The deadline has not passed yet: handle the reminder now. A later
            # wake on the deadline itself still gets the grace before any fill.
            return
        grace = float(_cfg(self._plugin, "turn_fallback_delay_s", 1.0))
        if grace <= 0:
            return
        end = time.monotonic() + grace
        while True:
            if self._stopping or getattr(self._plugin, "stopping", False):
                return
            if grant.state != ST_ACTIVE:
                return
            remaining = end - time.monotonic()
            if remaining <= 0:
                return
            await asyncio.sleep(min(remaining, 5.0))

    async def _fill(
        self, room: Any, grant: TurnGrant, match: Any, move: str
    ) -> Any:
        """Apply one rule-bot move for the grant seat (``None`` when it lost)."""
        seat_kind = self._seat_kind(match, grant.seat)
        if seat_kind == "human":
            apply_move = getattr(room, "apply_delegated_move", None)
            if callable(apply_move):
                applied, _error = await apply_move(
                    grant.seat,
                    move,
                    expected_move_count=grant.move_count,
                    grant_key=grant.key,
                )
                return applied
        else:
            apply_move = getattr(room, "apply_ai_move", None)
            if callable(apply_move):
                applied, _error = await apply_move(
                    grant.seat, move, expected_move_count=grant.move_count
                )
                return applied
        # Last resort: the room's own rule-bot step (re-validates under lock).
        step = getattr(room, "ai_step", None)
        if callable(step):
            return await step(grant.seat)
        return None

    # ------------------------------------------------------------------
    #  Close / restore / stop
    # ------------------------------------------------------------------
    def _finish(self, grant: TurnGrant, state: str, reason: str) -> None:
        if grant.state in _RESOLVED:
            return
        grant.state = state
        grant.resolved_at = time.monotonic()
        self._log_grant(grant, reason)
        # ``turn_task`` too: without it a resolve landing during the in-flight
        # ``send_notice`` left the notice task running and could still publish
        # after the grant closed (narrow race, review P2).
        for task in (grant.watchdog, grant.text_task, grant.turn_task):
            if task is not None and task is not asyncio.current_task():
                task.cancel()

    def _log_grant(self, grant: TurnGrant, reason: str) -> None:
        logger.debug(
            "turn grant %s (%s seat %s mc=%s) -> %s (%s)",
            grant.key,
            grant.match_id,
            grant.seat,
            grant.move_count,
            grant.state,
            reason,
        )

    async def restore_active(self) -> int:
        """Re-arm turns for restored matches whose turn seat is waiting."""
        rooms = _rooms_of(self._plugin)
        lister = getattr(rooms, "active_rooms", None)
        if not callable(lister):
            return 0
        self.prune_grants()
        count = 0
        for room in list(lister() or []):
            try:
                count += bool(await self.refresh_turn(room, reason="restore"))
            except Exception:  # noqa: BLE001 - one match must not block others
                logger.warning("turn director: restore failed", exc_info=True)
        return count

    async def refresh_turn(self, room: Any, *, reason: str = "refresh") -> bool:
        """Mint a turn if the pending seat owes one (delegation/mode switches)."""
        if self._stopping or getattr(self._plugin, "stopping", False):
            return False
        match = getattr(room, "match", None)
        if match is None:
            return False
        options = modes.options_of(match)
        seat, kind = self._pending_seat(match, options)
        if seat is None:
            return False
        grant = await self.grant_turn(room, seat, kind, reason=reason)
        return grant is not None

    def cancel_match(self, match_id: str, reason: str = "cancel") -> None:
        grant = self._grants.get(str(match_id or ""))
        if grant is None:
            return
        self._finish(grant, ST_CANCELLED, reason)

    async def stop(self) -> None:
        """Stop: cancel watchdogs/notices, close grants without playing."""
        self._stopping = True
        for grant in list(self._grants.values()):
            grant.state = ST_CANCELLED
            grant.resolved_at = time.monotonic()
        self._grants.clear()
        self._reservations.clear()
        tasks = [task for task in list(self._tasks) if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._stage_inflight.clear()


__all__ = [
    "DEFAULT_AGENT_NAME",
    "DELEGATED",
    "NORI_TURN",
    "PlayResult",
    "TurnDirector",
    "TurnGrant",
    "build_stage_notice",
    "build_turn_notice",
    "send_notice",
    "stage_event_text",
]

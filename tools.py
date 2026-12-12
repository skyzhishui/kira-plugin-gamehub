"""Chat-facing local game and online room tools (KiraAI port).

``main.py`` registers the local and online tools with ``@register.tool``::

    game_list(plugin, event, **kwargs) -> str
    game_new(plugin, event, kind, mode=None, role=None, difficulty=None,
             opponent=None, **kwargs) -> str
    game_state(plugin, event, match_id=None, **kwargs) -> str
    game_resign(plugin, event, match_id=None, **kwargs) -> str

``GameStateTool`` keeps the ``BaseTool`` shape because ``tools_turn.py``
binds the same logic per turn (``state_<match_id>``) through
``ToolSet``/``req.tool_set``.

``game_plan`` is intentionally absent (the "write a plan" behaviour is
deferred): the old tool would write strategy into ``kind == "ai"`` seats,
which are the *opponent* seat in teammate matches. Historic plan data stays
readable (``plan.py`` helpers are still used for display only).

``game_move`` / ``play`` are not global tools: human moves go through the
page/WS, and the notice-turn move is a request-scoped root control tag
(``play_<match>``, built by ``tools_turn.py``, bound to one seat/grant, never
registered globally).

Conventions carried over from nori:

- every mutation goes through ``RoomManager``; the engine is never touched
  directly;
- seats are resolved by the session id (``actor``), one active match per
  actor;
- **viewer perspective**: a plain chat session only ever sees its own seat
  (in doudizhu that is its own private hand); a session without a seat gets
  the spectator view (no hands, no plan/guidance). The grant-bound turn view
  is the one exception — it shows the seat the director authorized;
- **resign authorization**: ``game_resign(match_id=...)`` requires the caller
  to occupy a seat of that match; the (public) match id alone never
  authorizes an action, and an unowned match fails closed;
- **notice-turn safety**: a synthetic notice message (``is_notice``) or a
  bound ``gamehub_turn`` context disables ``game_new`` / ``game_resign`` and
  answers ``game_state`` explicitly instead of doing an actor lookup that
  could hit somebody else's match;
- no hard-coded game rules: seat labels / describe / rules / move help come
  from the game module.
"""

from __future__ import annotations

import time
from typing import Any

try:  # production: KiraAI host primitive
    from core.utils.tool_utils import BaseTool
except ImportError:  # standalone tests outside the host: minimal equivalent
    from abc import ABC, abstractmethod

    class BaseTool(ABC):  # type: ignore[no-redef]
        def __init__(self, *args, ctx=None, **kwargs):
            self.ctx = ctx
            self.args = args
            self.kwargs = kwargs

        name = None
        description = None
        parameters = None

        @abstractmethod
        async def execute(self, *args, **kwargs) -> str:
            ...

        @classmethod
        def get_schema(cls) -> dict[str, Any]:
            return {
                "name": cls.name,
                "description": cls.description,
                "parameters": cls.parameters,
            }


try:  # production: plugin package (``<plugin>.tools``)
    from . import modes
    from .engine import describe_match, games, status_of, view_match
    from .engine.match import SOURCE_CHAT
    from .modes import ROLE_TEAMMATE, bound_seat, role_of
    from .naming import host_agent_name
    from .host.session import LOBBY_SID, ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID
    from .observation import local_observation, observation_summary, observation_text
    from .online import OnlineError
    from .room import resolve_seat_preset
    from .plan import (
        ai_seat_index,
        normalize_plan_text,
        plan_move_count,
        plan_summary,
    )
    from .targets import is_private_session
except ImportError:  # standalone tests import this module as top-level
    import modes
    from engine import describe_match, games, status_of, view_match
    from engine.match import SOURCE_CHAT
    from modes import ROLE_TEAMMATE, bound_seat, role_of
    from naming import host_agent_name
    from host.session import LOBBY_SID, ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID
    from observation import local_observation, observation_summary, observation_text
    from online import OnlineError
    from room import resolve_seat_preset
    from plan import ai_seat_index, normalize_plan_text, plan_move_count, plan_summary
    from targets import is_private_session

# Synthetic trigger of notice messages (talk / notice_judge / turn tools share
# this spelling). Kept for parity with nori even though KiraAI notices are
# detected through ``message.is_notice`` first.
NOTICE_ACTOR = "nori_notice"

# Key of the bound turn context injected into ``event.extra`` for the current
# request (see ``tools_turn.build_turn_context``).
TURN_KEY = "gamehub_turn"

# KiraAI plugin id; the match page lives under the plugin's own page route.
PLUGIN_ID = "kira-plugin-gamehub"
MATCH_PAGE_PATH = f"page/plugin/{PLUGIN_ID}/hub/match.html"

GAME_STATE_DESCRIPTION = (
    "查看当前对局的局面：完整盘面/棋盘、完整规则、已发生落子与最近走子、"
    "轮到谁、你的执色与可用走法；若座位上有打法（plan）还会给出摘要与剩余 TTL。"
    "普通聊天回合里用户问「现在什么局面」「轮到谁了」时使用；回答具体落点、"
    "复盘或任何棋子坐标前，先调用本工具读取当前局面，"
    "不要凭聊天历史或最近几手猜测盘面。没有座位的观战视图只含公开信息，不含私牌。"
    "行动通知回合本工具不可用（盘面已随本轮注入块给出），"
    "请使用本回合绑定的 state_<对局ID> 视图。"
    "落子不在本工具里：行动回合须在回复末尾输出 play_<对局ID> 根控制标签，"
    "不使用旧的文本 MOVE 行；具体坐标规则与可用走法以结果中的游戏说明为准。"
    "本地跨会话默认观战唯一活跃对局；scope=online 查询自己（agent）的游戏房间完整公开局面及最近 10 条公开动作；"
    "scope=rooms 列出在线大厅房间与可加入状态。普通聊天默认查询本地，在线大厅或游戏房间聊天默认查询在线状态。"
)

GAME_SCREENSHOT_DESCRIPTION = (
    "仅在用户想看局面图片时使用：在当前聊天发送完整公开棋盘或牌桌截图，不含私牌或聊天。"
    "scope=local 截取本地对局，online 截取自己（agent）的当前在线房间；解读局面或复盘使用 game_state。"
)

_PUBLIC_BOARD_UNAVAILABLE = "公开盘面暂不可用，请稍后重试。"
_OBSERVABLE_ONLINE = ("playing", "settled", "archived", "abandoned")

_ONLINE_LOGIN = "尚未登录。"
_ONLINE_STATUS = {
    "waiting": "等待中", "starting": "开局中", "playing": "进行中",
    "settled": "已结束", "archived": "已归档", "abandoned": "已解散",
}

ROOM_TOOL_SPECS = {
    "create": (
        "以自己的 agent 身份创建游戏房间。用户明确请你开在线游戏房间时使用；不代用户入席，登录在 WebUI 完成。",
        {"kind": {"type": "string", "pattern": "^[a-z0-9_]{1,32}$",
                  "description": "游戏标识，如 gomoku（五子棋）；可用 game_list 查看标识"}},
    ),
    "join": (
        "以自己的 agent 身份加入指定游戏房间。用户请你去某个游戏房间时使用；不代用户入席。",
        {"room_id": {"type": "string", "pattern": "^[a-z2-7]{16}$",
                     "description": "房间 ID；可用 game_state(scope=rooms) 查看房间列表"}},
    ),
    "leave": (
        "以 agent 身份退出自己当前等待中的游戏房间。用户请你离开未开局的房间时使用，不用于认输。",
        {},
    ),
}


def room_tool_params(op: str) -> dict[str, Any]:
    props = ROOM_TOOL_SPECS[op][1]
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}

# Bound turn view (``state_<match_id>``): a read-only snapshot scoped to the
# grant that created this turn. Deliberately separate from
# ``GAME_STATE_DESCRIPTION``: the bound path has no plan/TTL section, is not
# ``game_state`` (which is rejected during notice turns) and cannot retarget a
# match, so the global description would misdescribe it.
BOUND_STATE_DESCRIPTION = (
    "查看本轮行动所绑定对局的最新局面（只读）：盘面/棋盘、你的执色、"
    "已发生落子与最近走子、轮到谁、当前可用的走法。视图固定为本回合授权的座位，"
    "不能切换对局或座位。落子请在本轮回复末尾输出 play_<对局ID> 根控制标签"
    "（动作写在标签正文，不在本工具里提交）；规则、格式与示例见本轮 "
    "gamehub_context 注入块。"
)

_EMPTY_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "additionalProperties": False,
}


# ----------------------------------------------------------------------
#  Small helpers (kept from nori)
# ----------------------------------------------------------------------
def _now() -> int:
    """Match timestamps use epoch milliseconds (same unit as engine/room)."""
    return int(time.time() * 1000)


def _bot_name(plugin: Any) -> str:
    """Host agent display name; neutral fallback, never hard-coded persona."""
    return host_agent_name(plugin, "她")


def _opponent_name(match: Any) -> str:
    """Display name of the AI/opponent seat; no persona name is hard-coded."""
    seat = ai_seat_index(match)
    if seat is None:
        return "对手"
    name = str(getattr(match.seats[seat], "name", "") or "").strip()
    return name or "对手"


def _agent_configured_name(plugin: Any) -> str:
    """Configured ``game_agent`` name (default ``nori``); never a persona guess."""
    settings = getattr(plugin, "settings", None)
    return str(getattr(settings, "agent_name", "") or "").strip() or "nori"


def _view_text(match: Any, seat: int | None) -> str:
    """Board view for a tool result (the engine never emits ``MOVE:`` lines)."""
    if seat is None:
        return _spectator_text(match)
    return describe_match(match, seat)


def _seat_of_caller(match: Any, caller: str) -> int | None:
    """Seat attributed to the caller by actor **or** session id.

    Chat matches store both as the session id; page matches store the WebUI
    actor plus the shared page session, so the page session is still seated.
    """
    if not caller:
        return None
    for index, seat in enumerate(match.seats):
        if getattr(seat, "actor", "") == caller:
            return index
        if getattr(seat, "session_id", "") == caller:
            return index
    return None


def _human_seat_of(match: Any) -> int | None:
    for index, seat in enumerate(match.seats):
        if seat.kind == "human":
            return index
    return None


def _tempo(match: Any) -> str:
    try:
        return str(games.get(match.kind).tempo or "turn")
    except KeyError:
        return "turn"


def _plan_guidance(match: Any, seat: int | None) -> str:
    """Dynamic strategy guidance of the game module (optional hook)."""
    if seat is None:
        return ""
    try:
        module = games.get(match.kind)
    except KeyError:
        return ""
    prompt = getattr(module, "plan_prompt", None)
    if not callable(prompt):
        return ""
    try:
        return str(prompt(match.state, seat) or "").strip()
    except Exception:  # noqa: BLE001 - guidance is advisory only
        return ""


def _plan_lines(match: Any, *, role: str = "opponent") -> list[str]:
    """Current plan summary per seat (expired plans are shown but flagged).

    Teammate matches return nothing: a leftover plan on a seat belongs to the
    *opponent* there, so it must not be presented as the bot's own strategy.
    """
    if role == ROLE_TEAMMATE:
        return []
    lines: list[str] = []
    tempo = _tempo(match)
    now = _now()
    move_count = plan_move_count(match)
    for index, seat in enumerate(match.seats):
        plan = getattr(seat, "plan", None)
        if not isinstance(plan, dict) or not normalize_plan_text(plan.get("text")):
            continue
        label = seat.name or f"座位 {index}"
        lines.append(
            plan_summary(
                plan,
                tempo=tempo,
                move_count=move_count,
                now=now,
                label=label,
            )
        )
    return lines


def _spectator_text(match: Any) -> str:
    if games.hides_private_hand(match.kind):
        return games.get(match.kind).describe(
            match.state, None, [s.name for s in match.seats]
        )
    view = view_match(match, None)
    status = view["status"]
    lines = [
        f"对局 {match.id}（{games.get(match.kind).name['zh']}）",
        "座位：" + "、".join(seat["name"] for seat in view["seats"]),
        f"最近走子：{len(match.log)} 手",
    ]
    if status["resultText"]:
        lines.append(f"已结束：{status['resultText']}")
    elif status["waitingOn"]:
        lines.append(
            "等待：" + "、".join(view["seats"][s]["name"] for s in status["waitingOn"])
        )
    return "\n".join(lines)


# ----------------------------------------------------------------------
#  Event / turn-context resolution
# ----------------------------------------------------------------------
def _event_sid(event: Any) -> str:
    """Current session id (the KiraAI actor key)."""
    try:
        return str(getattr(event, "sid", "") or "").strip()
    except Exception:  # noqa: BLE001 - malformed fake events fall back to ""
        return ""


def _resolve(event: Any) -> tuple[str, str]:
    """Resolve ``(actor, session_id)`` from the request event.

    KiraAI has no per-message user id in the tool signature: the session id is
    the actor key (one active match per session). Page/admin matches use the
    dedicated ``gamehub:gm:room`` session, which therefore acts as their
    actor too.
    """
    sid = _event_sid(event)
    if not sid:
        raise ValueError("缺少会话身份，无法操作对局")
    return sid, sid


def _bound_from_event(event: Any) -> dict[str, Any] | None:
    """Bound turn context injected into ``event.extra`` (``gamehub_turn``)."""
    extra = getattr(event, "extra", None)
    if not isinstance(extra, dict):
        return None
    bound = extra.get(TURN_KEY)
    if isinstance(bound, dict) and str(bound.get("match_id") or "").strip():
        return bound
    return None


def _is_notice_event(event: Any) -> bool:
    """Whether this request was triggered by a synthetic notice message."""
    message = None
    try:
        message = getattr(event, "message", None)
    except Exception:  # noqa: BLE001 - events without messages are fine
        message = None
    if message is None:
        messages = getattr(event, "messages", None) or ()
        return any(getattr(item, "is_notice", False) for item in messages)
    return bool(getattr(message, "is_notice", False))


def _is_notice_turn(
    event: Any,
    *,
    actor: str = "",
    bound: dict[str, Any] | None = None,
) -> bool:
    """Is this a notice turn (bound context, notice message or notice actor)?

    A notice message's author is the synthetic trigger, so an actor lookup can
    never hit a real seat: this flag makes the tools answer explicitly and
    closes every write path that would otherwise rely on an actor lookup.
    """
    if bound is not None or _bound_from_event(event) is not None:
        return True
    if _is_notice_event(event):
        return True
    return bool(actor) and actor == NOTICE_ACTOR


def _notice_turn_reply(tool: str) -> str:
    return (
        f"当前是行动通知回合，{tool} 不可用（通知回合只处理本局行动，"
        "不做开局/认输/策略写入）。"
    )


def _entry_text(plugin: Any, match: Any, seat: int) -> str:
    """Seat link: only in private chats; groups get the bare match id."""
    settings = getattr(plugin, "settings", None)
    base = str(getattr(settings, "site_base_url", "") or "").rstrip("/")
    if not base:
        return f"对局 ID：{match.id}"
    token = match.seats[seat].token
    if not token:
        return f"对局 ID：{match.id}"
    return f"对局 ID：{match.id}\n页面：{base}/{MATCH_PAGE_PATH}?id={match.id}&t={token}"


def _viewer_seat(match: Any, actor: str) -> int | None:
    """Seat whose view the caller may see (one rule for every tool entry point).

    The caller's **own seat** is the only seat a plain chat session may read:
    in doudizhu that is its own private hand. An unseated caller gets the
    spectator view, which carries no hands at all — the host AI's private
    cards must never reach an arbitrary group member through their session.
    The grant-bound turn tools keep the authorized perspective separately
    (``_bound_state_text`` uses the grant's seat).

    Teammate (practice) matches keep standing with the human side for an
    unseated caller in games without hidden information; doudizhu has no such
    fallback because every hand is private.
    """
    if match.kind == "uno":
        return None
    seat = _seat_of_caller(match, actor)
    if seat is not None:
        return seat
    if not games.hides_private_hand(match.kind) and role_of(match) == ROLE_TEAMMATE:
        return _human_seat_of(match)
    return None


def _state_text(plugin: Any, match: Any, seat: int | None) -> str:
    """Full state answer: view + plan summary + module strategy guidance."""
    if seat is None:
        # Spectator: the board view without hands, and no internal tactics —
        # plan/guidance are for the acting side, never for an outside caller.
        return _spectator_text(match)
    parts = [_view_text(match, seat)]
    plan_lines = _plan_lines(match, role=role_of(match))
    if plan_lines:
        parts.append("\n".join(plan_lines))
    if role_of(match) != ROLE_TEAMMATE:
        guidance_seat = ai_seat_index(match)
        if guidance_seat is None:
            guidance_seat = seat
        guidance = _plan_guidance(match, guidance_seat)
        if guidance:
            parts.append("当前游戏指导：" + guidance)
    return "\n\n".join(parts)


async def _bound_state_text(plugin: Any, bound: dict[str, Any], event: Any) -> str:
    """Read-only view for a bound notice turn (no actor lookup)."""
    rooms = plugin.rooms
    match_id = str(bound.get("match_id") or "")
    loader = getattr(rooms, "get_or_load", None)
    director = getattr(plugin, "_director", None)
    grant = director.grant_of(match_id) if director else None
    if _event_sid(event) == ONLINE_ROOM_SID or getattr(grant, "session_id", None) == ONLINE_ROOM_SID:
        try:
            from .host.prompt import online_request_grant
        except ImportError:
            from host.prompt import online_request_grant

        if (grant is None or online_request_grant(plugin, event) is not grant
                or grant.key != bound.get("grant") or grant.seat != bound.get("seat")):
            return "本局视角授权已结束，请等待下一次行动回合。"
    room = getattr(grant, "room", None) or (await loader(match_id) if callable(loader) else None)
    if room is None:
        return "通知回合绑定的对局不存在或已结束。"
    match = room.match
    if games.hides_private_hand(match.kind):
        director = getattr(plugin, "_director", None)
        grant = director.grant_of(match.id) if director is not None else None
        if (
            grant is None
            or grant.state != "active"
            or grant.key != bound.get("grant")
            or grant.seat != bound.get("seat")
        ):
            return "本局私有视角授权已结束，请等待下一次行动回合。"
        if match.kind == "uno" and (
            not _event_sid(event) or grant.session_id != _event_sid(event)
            or not grant.notice_sent or time.monotonic() >= grant.deadline
            or grant.match_id != match.id or grant.move_count != len(match.log)
            or grant.seat not in status_of(match).waiting_on
        ):
            return "本局私有视角授权已结束，请等待下一次行动回合。"
    seat = bound_seat(bound, match)
    return _view_text(match, seat)


# ----------------------------------------------------------------------
#  Global tools
# ----------------------------------------------------------------------
async def game_list(plugin: Any, event: Any, **kwargs: Any) -> str:
    """List playable games with their move syntax."""
    lines = ["可玩的游戏："]
    host_name = str(getattr(plugin, "host_agent_name", "") or "").strip()
    for game in games.catalog(host_name, _agent_configured_name(plugin)):
        if not game["ready"]:
            continue
        players = game["players"]
        lines.append(
            f"- {game['kind']}：{game['name']['zh']}（{game['family']}，"
            f"{players['min']}-{players['max']} 人）{game['blurb']}"
        )
        lines.append(f"  走子写法：{game['move_help']}")
    lines.append("")
    lines.append("本地开局用 game_new()；开在线游戏房间用 game_room_create。走子请在对局页面进行（聊天不代你落子）。")
    return "\n".join(lines)


async def game_new(
    plugin: Any,
    event: Any,
    kind: str = "gomoku",
    mode: str | None = None,
    role: str | None = None,
    difficulty: str | None = None,
    opponent: str | None = None,
    **kwargs: Any,
) -> str:
    """Open a match for the current session (one active match per actor)."""
    bound = _bound_from_event(event)
    if _is_notice_turn(event, bound=bound):
        return _notice_turn_reply("game_new")
    actor, session_id = _resolve(event)
    rooms = plugin.rooms

    kind = str(kind or "gomoku").strip()
    opponent = str(opponent or "").strip().lower()
    explicit_opponent = opponent
    mode = str(mode or "").strip().lower()
    role = str(role or "").strip().lower()
    if opponent == "nori":
        opponent = "ai"
    if not opponent:
        # Derive from the newer knobs when only mode/role were supplied.
        opponent = (
            "bot"
            if (mode == modes.MODE_BOT or role == modes.ROLE_TEAMMATE)
            else "ai"
        )
    difficulty = str(difficulty or "").strip().lower()
    if difficulty not in ("", "easy", "advanced"):
        return "difficulty 只能是 easy 或 advanced（仅 opponent=bot 时有效）。"
    if opponent not in ("ai", "bot"):
        return f"对手只能是{_bot_name(plugin)}本人或陪练。"
    module = games.maybe_get(kind)
    if module is None:
        return f"没有这个游戏：{kind}。可以用 game_list 查看。"
    presets = modes.seat_presets_of(module)
    seat_args: dict[str, Any] = {}
    preset_options: dict[str, Any] | None = None
    if presets:
        if kind == "uno" and (difficulty or explicit_opponent == "bot" or role == modes.ROLE_TEAMMATE):
            return "UNO 的对手由 preset 决定；规则陪练请使用 preset=duel_bot。"
        if kind != "uno" and (
            opponent == "bot" or difficulty or mode == modes.MODE_BOT
            or role == modes.ROLE_TEAMMATE
        ):
            return (
                f"{module.name['zh']}没有仅规则陪练的阵容，不使用 bot/difficulty 或 teammate。"
                f"请确认需要的阵容后用 preset 开局：{'、'.join(presets)}。"
            )
        if kind == "uno" and mode == modes.MODE_BOT and (
            kwargs.get("players") is None or type(kwargs.get("players")) is int
        ):
            # mode=bot 只在存在同人数 bot 预设时才有意义；不能静默落到
            # turn 预设（players=3/4 + mode=bot 曾被无声忽略）。
            raw_players = kwargs.get("players")
            wanted_preset = str(kwargs.get("preset") or "")
            total_players = (
                int(raw_players)
                if type(raw_players) is int
                else int(presets[wanted_preset]["players"])
                if wanted_preset in presets
                else int(module.players.default)
            )
            if not any(
                int(spec.get("players") or 0) == total_players
                and spec.get("mode") == modes.MODE_BOT
                for spec in presets.values()
            ):
                return (
                    "UNO 的规则陪练阵容只有两人的 duel_bot；"
                    f"{total_players} 人请改用 preset 开局（trio/four）。"
                )
        try:
            players, preset_options = resolve_seat_preset(
                module,
                presets,
                kwargs.get("players"),
                {"preset": kwargs.get("preset", ""), **({"mode": mode} if kind == "uno" else {})},
            )
        except ValueError as exc:
            return f"开局失败：{exc}"
        seat_args["players"] = players
    if kind == "doudizhu" and difficulty:
        # Doudizhu difficulty is derived from the lineup (agent/bot seats);
        # a difficulty knob would silently contradict the chosen lineup.
        return (
            "斗地主不用 difficulty：对手强度由 lineup 决定"
            "（nori_agent / nori_bot / agent_bot / bot_bot）。"
        )
    if opponent == "ai" and difficulty:
        return "difficulty 只在 opponent=bot（陪练）时有意义。"

    existing = rooms.find_by_actor(actor)
    if existing is not None:
        seat = _seat_of_caller(existing.match, actor)
        if seat is None:
            return (
                f"你已有一局未结束（{existing.match.id}），但当前会话不在该局座位上；"
                "可用 game_state 查看。"
            )
        text = "你已经有一局未结束了，先下完或认输吧。\n" + _view_text(
            existing.match, _viewer_seat(existing.match, actor)
        )
        if is_private_session(session_id):
            text += "\n" + _entry_text(plugin, existing.match, seat)
        return text

    if opponent == "bot" and difficulty == "advanced":
        mode_options: dict[str, Any] = {"mode": "bot", "difficulty": "advanced"}
    elif opponent == "bot":
        mode_options = {"mode": "bot", "difficulty": "easy"}
    else:
        # Default: play against the bot herself (notice-turn driven; persisted).
        mode_options = {"mode": "nori"}
    # Advanced practice seat display name = the configured agent name (absent
    # keeps the RoomManager default); the bot's own seat name is untouched.
    opponent_display_name = ""
    if getattr(module, "supports_levels", False):
        level = str(kwargs.get("level") or "intermediate")
        mode_options["level"] = level
    if kind == "doudizhu":
        # The lineup is the single source of truth for the three seats; an
        # explicit ``opponent=bot`` request maps to the all-bot table instead
        # of being silently dropped by the lineup default.
        lineup = str(kwargs.get("lineup") or "").strip()
        if not lineup:
            lineup = "bot_bot" if opponent == "bot" else "nori_agent"
        mode_options = {"lineup": lineup}
    if preset_options is not None:
        mode_options = preset_options
        if modes.DRIVER_TURN in mode_options["seat_drivers"]:
            runtime = getattr(plugin, "_runtime", None)
            refresh = getattr(runtime, "refresh_host_name", None)
            if callable(refresh):
                await refresh()
    if (
        mode_options.get("difficulty") == "advanced"
        or modes.DRIVER_AGENT in mode_options.get("seat_drivers", ())
        or kind == "doudizhu"
    ):
        opponent_display_name = _agent_configured_name(plugin)

    try:
        room, seat, _token = await rooms.create(
            kind=kind,
            actor=actor,
            session_id=session_id,
            opponent=opponent,
            **seat_args,
            name=str(kwargs.get("name") or "").strip() or None,
            source=SOURCE_CHAT,
            now=_now(),
            mode_options=mode_options,
            opponent_name=opponent_display_name or None,
            options=(
                {"hands": str(kwargs.get("hands", 1))}
                if kind == "doudizhu"
                else {}
            ),
        )
    except Exception as exc:  # noqa: BLE001 - RoomError & friends answer the model
        return f"开局失败：{getattr(exc, 'message', None) or exc}"

    module = games.get(kind)
    lines = [f"已开局：{module.name['zh']}。"]
    # Seat identity / colour / move order all come from the module
    # (seat_labels/describe); no game-specific text is hard-coded here.
    seat_label = ""
    try:
        labels = list(module.seat_labels(room.match.state) or [])
        seat_label = labels[seat] if 0 <= seat < len(labels) else ""
    except Exception:  # noqa: BLE001 - a missing label only drops one line
        seat_label = ""
    if seat_label:
        lines.append(f"你执{seat_label}。")
    if is_private_session(session_id):
        lines.append(_entry_text(plugin, room.match, seat))
    else:
        lines.append(f"对局 ID：{room.match.id}（群聊里不发行棋链接）")
    lines.append("")

    # The opening view is the caller's own seat (their own hand in doudizhu);
    # ``seat`` was just assigned to this actor by ``rooms.create``.
    lines.append(_view_text(room.match, _viewer_seat(room.match, actor)))
    guidance = _plan_guidance(room.match, ai_seat_index(room.match))
    if guidance:
        lines.append("")
        lines.append(f"{_opponent_name(room.match)}的当前游戏指导：" + guidance)
    return "\n".join(lines)


async def game_state(
    plugin: Any, event: Any, match_id: str | None = None, *, scope: str | None = None, **kwargs: Any
) -> str:
    """State of the current match (or of ``match_id``) from the caller's seat."""
    if scope not in (None, "local", "online", "rooms"):
        return "scope 只能是 local、online 或 rooms。"
    sid = _event_sid(event)
    online = scope in ("online", "rooms") or (scope is None and (sid == LOBBY_SID or sid.startswith(ONLINE_ROOM_PREFIX)))
    if online and _is_notice_turn(event):
        return _NOTICE_TURN_GAME_STATE_REPLY
    if _stale_online_room(plugin, event):
        return "该游戏房间会话已失效。"
    if online:
        return await _online_state(plugin, list_rooms=scope == "rooms")
    bound = _bound_from_event(event)
    if bound is not None:
        return await _bound_state_text(plugin, bound, event)
    if _is_notice_turn(event):
        return _NOTICE_TURN_GAME_STATE_REPLY
    actor, _session_id = _resolve(event)
    rooms = plugin.rooms

    target = str(match_id or "").strip()
    if target:
        loader = getattr(rooms, "get_or_load", None)
        room = await loader(target) if callable(loader) else None
        if room is None:
            return "找不到这局对局（可能已结束或不存在）。"
        seat = _viewer_seat(room.match, actor)
        if seat is None:
            try:
                return observation_text(local_observation(room.match))
            except (ValueError, KeyError, TypeError):
                return _PUBLIC_BOARD_UNAVAILABLE
        return _state_text(plugin, room.match, seat)

    room = rooms.find_by_actor(actor)
    if room is not None:
        return _state_text(plugin, room.match, _viewer_seat(room.match, actor))
    room, problem = _unique_local_room(rooms)
    if room is None:
        return problem
    try:
        return observation_text(local_observation(room.match))
    except (ValueError, KeyError, TypeError):
        return _PUBLIC_BOARD_UNAVAILABLE


def _unique_local_room(rooms, *, screenshot=False):
    active_rooms = getattr(rooms, "active_rooms", None)
    active = active_rooms() if callable(active_rooms) else []
    if not active:
        return None, "你现在没有进行中的对局。可以用 game_new 开一局。"
    if len(active) != 1:
        detail = "无法确定截图对象" if screenshot else "请指定对局 ID 查看"
        return None, f"当前本地对局不唯一，{detail}。"
    return active[0], ""


def _online_inactive(state):
    return "当前离线。" if state.get("configured") else _ONLINE_LOGIN


def _stale_online_room(plugin, event):
    sid = _event_sid(event)
    if not sid.startswith(ONLINE_ROOM_PREFIX):
        return False
    try:
        from .host.prompt import live_online_batch
    except ImportError:
        from host.prompt import live_online_batch
    return sid != ONLINE_ROOM_SID or not live_online_batch(plugin, event)


async def _online_state(plugin, *, list_rooms):
    link = getattr(plugin, "online_link", None)
    if link is None:
        return "在线大厅暂不可用。"
    state = link.state(allow_write=False)
    if not state.get("active"):
        return _online_inactive(state)
    if not list_rooms:
        room = state.get("agent_room")
        if not room:
            if link.lobby_agent_scope() is None:
                return "agent 尚未连接在线大厅，请稍后重试。"
            return "当前没有可查询的 agent 游戏房间；可以用 game_state(scope=rooms) 查看游戏房间列表。"
        status = _ONLINE_STATUS.get(room.get("status"), "状态未知")
        summary = (f"agent 游戏房间：{room['id']}（{room['kind']}，{status}）"
                   f"\n{'你是房主' if room['owned'] else '你已入席'}。")
        if room.get("status") in ("waiting", "starting"):
            return summary + "\n尚未开局。"
        if room.get("status") not in _OBSERVABLE_ONLINE:
            return summary
        try:
            observation = await link.agent_observation(include_actions=True)
            if observation is not None:
                return summary + "\n\n" + observation_text(observation)
        except (OnlineError, ValueError, KeyError, TypeError):
            return summary + "\n公开盘面或动作记录暂不可用，请稍后重试。"
        return summary + "\n" + _PUBLIC_BOARD_UNAVAILABLE
    lobby = state.get("lobby")
    if lobby is None:
        return "在线大厅房间列表暂不可用，请稍后重试或在 GameHub WebUI 查看。"
    rooms = lobby.get("rooms") or []
    if not rooms:
        return "在线大厅暂无房间。"
    lines = ["在线大厅房间（可用 game_room_join 按 ID 入房）："]
    for room in sorted(rooms, key=lambda room: not room["joinable"])[:30]:
        status = _ONLINE_STATUS.get(room.get("status"), "状态未知")
        admission = "可加入" if room["joinable"] else "不可加入"
        lines.append(f"- {room['room_id']}：{room['kind']}（{status}，{admission}）")
    if len(rooms) > 30:
        lines.append(f"共 {len(rooms)} 个房间，其余请在 GameHub WebUI 查看。")
    return "\n".join(lines)


async def game_screenshot(plugin: Any, event: Any, *, scope: str | None = None, **kwargs: Any) -> str:
    """Capture one detached observation and deliver its PNG in the current turn."""
    if scope not in ("local", "online") or kwargs:
        return "请指定 scope=local 或 online。"
    if _is_notice_turn(event):
        return "当前是行动通知回合，请只处理本局行动。"
    if _stale_online_room(plugin, event):
        return "该游戏房间会话已失效。"

    if __package__:
        from .host.screenshot_delivery import delivery_target, send_screenshot
        from .screenshot import ScreenshotError, render_screenshot
    else:
        from host.screenshot_delivery import delivery_target, send_screenshot
        from screenshot import ScreenshotError, render_screenshot

    try:
        target = delivery_target(plugin, event)
        if scope == "local":
            rooms = plugin.rooms
            if rooms is None:
                return "本地对局服务暂不可用。"
            if target.match_id:
                # The shared local chat belongs to its trigger, not an ambient match.
                room = await rooms.get_or_load(target.match_id)
                if room is None:
                    return "本轮没有可查询的对局。"
            else:
                room = rooms.find_by_actor(_event_sid(event))
                if room is None:
                    room, problem = _unique_local_room(rooms, screenshot=True)
                    if room is None:
                        return problem
            observation = local_observation(room.match)
        else:
            link = getattr(plugin, "online_link", None)
            if link is None:
                return "在线大厅暂不可用。"
            state = link.state(allow_write=False)
            if not state.get("active"):
                return _online_inactive(state)
            room = state.get("agent_room")
            if room is None:
                return "当前没有可查询的 agent 游戏房间。"
            if room.get("status") in ("waiting", "starting"):
                return "尚未开局。"
            if room.get("status") not in _OBSERVABLE_ONLINE:
                return _PUBLIC_BOARD_UNAVAILABLE
            observation = await link.agent_observation(include_actions=False)
            if observation is None:
                return _PUBLIC_BOARD_UNAVAILABLE
        summary = observation_summary(observation)
        image = await render_screenshot(observation)
        await send_screenshot(plugin, event, target, image)
    except ScreenshotError as exc:
        return str(exc)
    except (OnlineError, ValueError, KeyError, TypeError):
        return _PUBLIC_BOARD_UNAVAILABLE
    return "已发送观战截图。\n" + summary


async def game_room_control(plugin, event, op, args):
    tool = f"game_room_{op}"
    if _is_notice_turn(event):
        return f"当前是行动通知回合，{tool} 不可用；请只处理本局行动。"
    if _stale_online_room(plugin, event):
        return "该游戏房间会话已失效。"
    if args.keys() != ROOM_TOOL_SPECS[op][1].keys():
        return "游戏房间参数不正确，请检查工具要求。"
    link = getattr(plugin, "online_link", None)
    if link is None:
        return "在线大厅暂不可用。"
    request = {"op": op}
    if op == "create":
        request["payload"] = {"kind": args["kind"]}
        success = "已创建"
    elif op == "join":
        request["room"] = args["room_id"]
        success = "已加入"
    else:
        state = link.state(allow_write=False)
        if not state.get("active"):
            return _online_inactive(state)
        if link.lobby_agent_scope() is None:
            return "agent 尚未连接在线大厅，请稍后重试。"
        room = state.get("agent_room")
        if room is None or room.get("status") not in ("waiting", "starting"):
            return "当前没有可退出的等待中 agent 游戏房间。"
        request["room"] = room["id"]
        success = "已退出"
    try:
        result = await link.control_agent(request)
    except OnlineError as exc:
        if exc.code == "not_configured":
            return _online_inactive(link.state(allow_write=False))
        if exc.code == "unauthorized":
            return _ONLINE_LOGIN
        if exc.code == "already_in_room":
            room = f"（{exc.room_id}）" if exc.room_id else ""
            return f"本机已有游戏房间{room}，请先结束或退出原房间。"
        detail = {
            "installation_seated": "本机已有另一身份在该房间入席，不能再占一席。",
            "invalid_request": "房间参数不正确，请检查游戏标识或房间 ID。",
            "invalid_kind": "线上服务不支持该游戏。",
            "room_not_found": "找不到该游戏房间。",
            "room_full": "房间已满。",
            "room_not_joinable": "当前房间状态不允许此操作。",
            "not_in_room": "agent 不在该游戏房间。",
            "not_connected": "agent 尚未连接在线大厅，请稍后重试。",
        }.get(exc.code, "在线大厅暂时无法完成该操作，请在 GameHub WebUI 查看。")
        return f"游戏房间操作失败：{detail}"
    return f"{success}游戏房间：{result['room_id']}（agent 身份）。"


_NOTICE_TURN_GAME_STATE_REPLY = (
    "当前是行动通知回合：本回合的对局上下文已通过 gamehub_context 注入块给出，"
    "本回合绑定的 state_<对局ID> 视图可用；game_state 暂不可用（通知回合不做 actor 反查）。"
)


def _resign_denied(plugin: Any, reason: str) -> str:
    """Fail-closed refusal for a resign the caller cannot authorize."""
    return f"认输失败：{reason}（{_bot_name(plugin)}只会认输自己的座位）。"


def _can_resign_by_id(room: Any, actor: str) -> bool:
    """Whether ``actor`` may make the host AI resign *this* match.

    A match id is public (it is printed verbatim in group chats), so the id
    alone is never an authorization. The caller must be attributed to a seat
    of the match — by actor (chat) or by session id (the WebUI page session
    owns its matches through the shared page session). Everything else —
    outsiders, a match with no attribution, a missing owner — fails closed.
    The configured notice target is deliberately *not* consulted: it is a
    delivery route, not an ownership record, and would let an unrelated chat
    resign any match.
    """
    return _seat_of_caller(room.match, actor) is not None


async def game_resign(
    plugin: Any, event: Any, match_id: str | None = None, **kwargs: Any
) -> str:
    """Let the bot resign her own seat (never the user's / practice seat)."""
    bound = _bound_from_event(event)
    if _is_notice_turn(event, bound=bound):
        return _notice_turn_reply("game_resign")
    actor, _session_id = _resolve(event)
    rooms = plugin.rooms
    target = str(match_id or "").strip()
    try:
        if target:
            loader = getattr(rooms, "get_or_load", None)
            room = await loader(target) if callable(loader) else None
            if room is None:
                return "找不到这局对局（可能已结束或不存在）。"
            if not _can_resign_by_id(room, actor):
                return _resign_denied(plugin, "当前会话不是这局对局的归属方")
            if role_of(room.match) == ROLE_TEAMMATE:
                return (
                    f"当前对局里没有{_bot_name(plugin)}的座位"
                    f"（她是你的队友，不占座位），不能由{_bot_name(plugin)}认输。"
                )
            seat = modes.nori_seat_index(room.match)
            if (
                seat is None
                or not 0 <= seat < len(room.match.seats)
                or room.match.seats[seat].kind != "ai"
            ):
                return (
                    f"当前对局里没有{_bot_name(plugin)}的座位"
                    "（对手是规则陪练或真人），不能由她认输。"
                )
            match = await room.apply(seat, {"type": "resign"})
            # Same cleanup discipline as ``rooms.resign_ai``: a resigned match
            # must not keep a drive/bot task in flight.
            cancel = getattr(room, "cancel_drive_tasks", None)
            if callable(cancel):
                cancel()
        else:
            match = await rooms.resign_ai(actor)
    except Exception as exc:  # noqa: BLE001 - errors are answered, not raised
        return f"认输失败：{getattr(exc, 'message', None) or exc}"

    status = status_of(match)
    winners = [
        match.seats[i].name
        for i in (status.outcome.winners if status.outcome else [])
        if 0 <= i < len(match.seats)
    ]
    if winners:
        return f"你认输了，{'、'.join(winners)} 获胜"
    return f"你认输了。{status.result_text or ''}".strip()


# ----------------------------------------------------------------------
#  BaseTool shape (reused by tools_turn.BoundStateTool)
# ----------------------------------------------------------------------
class GameStateTool(BaseTool):
    """``game_state`` as a ``BaseTool`` (global and per-turn bound variants)."""

    name = "game_state"
    description = GAME_STATE_DESCRIPTION
    parameters = _EMPTY_PARAMS

    def __init__(
        self,
        plugin: Any = None,
        *,
        bound: dict[str, Any] | None = None,
        ctx: Any = None,
    ) -> None:
        super().__init__(ctx=ctx)
        self._plugin = plugin
        self._bound = bound

    async def execute(
        self, event: Any = None, match_id: str | None = None, **kwargs: Any
    ) -> str:
        plugin = self._plugin
        if plugin is None:
            return "对局服务未就绪，无法查看对局。"
        bound = _bound_from_event(event) or self._bound
        if bound is not None:
            return await _bound_state_text(plugin, bound, event)
        return await game_state(plugin, event, match_id, **kwargs)


__all__ = [
    "BOUND_STATE_DESCRIPTION",
    "BaseTool",
    "GAME_STATE_DESCRIPTION",
    "GAME_SCREENSHOT_DESCRIPTION",
    "GameStateTool",
    "MATCH_PAGE_PATH",
    "NOTICE_ACTOR",
    "PLUGIN_ID",
    "ROOM_TOOL_SPECS",
    "TURN_KEY",
    "game_list",
    "game_new",
    "game_resign",
    "game_screenshot",
    "game_state",
    "room_tool_params",
]

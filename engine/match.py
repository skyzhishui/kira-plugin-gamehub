"""对局层：Match 容器与统一动作（移植自 rain-go ``match/match.ts``）。

与 rain-go 的有意偏离（设计 §5.2）：

- ``describe_match`` 尾部不再输出 MCP 工具指令（``Call play.`` /
  ``Call wait_for_opponent.``），也不再输出已废弃的 ``MOVE: <走子>``
  文本协议（走子统一由 ``play`` 工具提交）；
- 可选 ``page_url`` 供页面侧对局在提示里带上入口；
- 座位可携带 ``plan``（M2 写入，M1 仅透传/持久化）。

所有函数纯函数式：入参 Match 不被修改，返回新 Match 或错误。
"""

from __future__ import annotations

import importlib.util
import logging
import re
import sys
from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass, field, replace
from types import SimpleNamespace
from typing import Any

from . import games
from .games.doudizhu.cards import parse_cards
from .types import DAMAGED_RESULT, GameModule, MoveResultErr, Outcome, Seat, SeatKind

logger = logging.getLogger(__name__)

MAX_CHAT_LENGTH = 280
MAX_NAME_LENGTH = 40
MAX_LOG = 500
MAX_CHAT = 100

# 开局来源（显式记录在 human 座位上，随 seats_json 一起持久化）：
# - chat：聊天侧 ``game_new`` 开局，通知回开局所在会话；
# - webui：页面/WebUI 开局，通知走插件配置的默认/override 目标。
# 旧数据没有该字段（空串），读取时按 human 座位 session_id 兼容推断。
SOURCE_CHAT = "chat"
SOURCE_WEBUI = "webui"

# 陪练座位默认显示名（可配置；同一局多个陪练时第二位起加序号）。
DEFAULT_PRACTICE_NAME = "小白"

RESIGNED_INVALID: Seat = -2
_warned_status_keys: set[tuple[str, str]] = set()


def _warn_status_once(match_id: str, reason: str, *, exc_info: bool = False) -> None:
    key = (match_id, reason)
    if key in _warned_status_keys:
        return
    if len(_warned_status_keys) >= 256:
        _warned_status_keys.clear()
    _warned_status_keys.add(key)
    logger.warning("对局 %s %s，按终局处理", match_id, reason, exc_info=exc_info)


def _host_module(name: str) -> Any | None:
    """Find a plugin sibling in packaged or standalone engine imports."""
    parent = (__package__ or "").rpartition(".")[0]
    candidates = (f"{parent}.{name}", name) if parent else (name,)
    for candidate in candidates:
        if candidate in sys.modules:
            return sys.modules[candidate]
        if importlib.util.find_spec(candidate) is not None:
            return importlib.import_module(candidate)
    return None


def _module_or_none(kind: str) -> GameModule | None:
    try:
        return games.get(kind)
    except KeyError:
        return None


def _probe_module(module: GameModule, seat_count: int, state: dict, match_id: str) -> None:
    if not module.players.min <= seat_count <= module.players.max:
        raise ValueError("快照座位数不符")
    try:
        problem = module.validate_state(state)
    except Exception as exc:
        _warn_status_once(match_id, "快照形状校验失败", exc_info=True)
        raise ValueError("快照形状校验失败") from exc
    if problem:
        raise ValueError(problem)


def _table_mode_options(
    options: dict[str, Any], *, strict: bool, seats: list[SeatInfo] | None = None,
) -> dict[str, Any]:
    modes = _host_module("modes")
    if modes is None:
        return options
    return modes.normalize_mode_options(options, kind="doudizhu", seats=seats, strict=strict)


@dataclass
class SeatInfo:
    kind: SeatKind
    name: str
    token: str
    joined: bool = False
    # M2：bot/玩家在该座位的打法方向（建议，不是闸门）
    plan: dict[str, Any] | None = None
    # 聊天侧占用者归因（私聊/群聊 actor + session）；不随公开视图下发
    actor: str = ""
    session_id: str = ""
    # 开局来源：SOURCE_WEBUI / SOURCE_CHAT；空=旧数据（读取时兼容推断）。
    # 显式持久化，避免重启 / 配置变更后把聊天局误判成页面局。
    source: str = ""

    def to_public(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "name": self.name,
            "joined": self.joined,
            "plan": self.plan,
        }

    def to_view(self, *, own_seat: bool) -> dict[str, Any]:
        """Project this seat without exposing its plan to others."""
        data = self.to_public()
        if not own_seat:
            del data["plan"]
        return data

    def to_dict(self, *, with_token: bool = True) -> dict[str, Any]:
        data = self.to_public()
        data["actor"] = self.actor
        data["session_id"] = self.session_id
        data["source"] = self.source
        if with_token:
            data["token"] = self.token
        return data


@dataclass
class LogEntry:
    seat: Seat
    move: str
    t: int
    # 牌类动作的原始牌 ID（如 ["S3", "H3", "C3", "S4"]）；叫分/过牌/棋类为空。
    # 记录里据此渲染真实牌面（花牌/王插画），同时保留 move 的人话文本。
    cards: list[str] | None = None

    def to_dict(self) -> dict[str, Any]:
        out = {"seat": self.seat, "move": self.move, "t": self.t}
        if self.cards:
            out["cards"] = list(self.cards)
        return out


@dataclass
class MatchChat:
    seat: Seat
    text: str
    t: int
    at: int
    # The room may attribute delegated play speech to the host.
    by: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"seat": self.seat, "text": self.text, "t": self.t, "at": self.at, "by": self.by}


@dataclass
class Match:
    id: str
    kind: str
    created_at: int
    updated_at: int
    version: int
    seats: list[SeatInfo]
    state: Any
    resigned: Seat | None = None
    log: list[LogEntry] = field(default_factory=list)
    chat: list[MatchChat] = field(default_factory=list)
    # 模式选项（S2-S4：mode/role/driver/difficulty/delegation；规范形态见
    # ``modes.normalize_mode_options``）。随快照持久化；旧数据缺省为空 dict，
    # 读取时按座位构成回填（``modes.options_of``）。
    mode_options: dict[str, Any] = field(default_factory=dict)
    # host-extension: nori stores a fixed group session id; KiraAI ignores it.
    # Shared engine behavior must not depend on it.
    group_session_id: str = ""
    # 只属于运行时的旁路字段，不参与 engine 状态；持久化时忽略
    plan: dict[str, Any] | None = None

    # ── 序列化（DB 快照列）──────────────────────────────────────
    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "version": self.version,
            "seats": [s.to_dict() for s in self.seats],
            "state": self.state,
            "resigned": self.resigned,
            "log": [e.to_dict() for e in self.log],
            "chat": [c.to_dict() for c in self.chat],
            "mode_options": dict(self.mode_options or {}),
            "group_session_id": str(self.group_session_id or ""),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Match":
        kind, match_id = data.get("kind"), data.get("id")
        if not isinstance(kind, str) or not kind.strip() or not match_id:
            raise ValueError("快照缺少对局 ID 或游戏类型")
        match_id = str(match_id)
        module = _module_or_none(kind)
        raw_seats = _snapshot_rows(data.get("seats"), "seats")
        if not raw_seats or any(
            seat.get("kind", "human") not in ("human", "ai", "bot") for seat in raw_seats
        ):
            raise ValueError("快照座位类型不符")
        state = data.get("state")
        if not isinstance(state, dict):
            raise ValueError("state 不是对象")
        if module is not None:
            _probe_module(module, len(raw_seats), state, match_id)
        raw_log = _snapshot_rows(data.get("log"), "log", optional=True)
        raw_chat = _snapshot_rows(data.get("chat"), "chat", optional=True)
        raw_options = data.get("mode_options")
        options = dict(raw_options) if isinstance(raw_options, dict) else {}
        total = len(raw_seats)
        match = cls(
            id=match_id,
            kind=kind,
            created_at=_persisted_int(data.get("created_at", 0), "created_at"),
            updated_at=_persisted_int(data.get("updated_at", 0), "updated_at"),
            version=_persisted_int(data.get("version", 1), "version"),
            seats=[
                SeatInfo(
                    kind=s.get("kind", "human"),
                    name=str(s.get("name") or ""),
                    token=str(s.get("token") or ""),
                    joined=bool(s.get("joined")),
                    plan=s.get("plan"),
                    actor=str(s.get("actor") or ""),
                    session_id=str(s.get("session_id") or ""),
                    source=str(s.get("source") or ""),
                )
                for s in raw_seats
            ],
            state=state,
            resigned=_resigned_seat(data.get("resigned"), total),
            log=[
                LogEntry(
                    (_resign_log_seat(e.get("seat"), total) if str(e.get("move", "")) == "resign"
                     else _snapshot_seat(e.get("seat", 0), total, "log")),
                    str(e.get("move", "")),
                    _persisted_int(e.get("t", 0), "log.t"),
                    list(e["cards"]) if isinstance(e.get("cards"), list) else None,
                )
                for e in raw_log
            ],
            chat=[
                MatchChat(
                    _snapshot_seat(c.get("seat", 0), total, "chat"),
                    str(c.get("text", "")),
                    _persisted_int(c.get("t", 0), "chat.t"),
                    _persisted_int(c.get("at", 0), "chat.at"),
                    str(c.get("by") or ""),
                )
                for c in raw_chat
            ],
            mode_options=options,
            group_session_id=str(data.get("group_session_id") or ""),
        )
        resigned = _resignation(match)
        if resigned == RESIGNED_INVALID and data.get("resigned") != RESIGNED_INVALID:
            _warn_status_once(match_id, "的 resigned 座位非法")
        if kind == "doudizhu":
            options = _table_mode_options(options, strict=False, seats=match.seats)
        return replace(match, resigned=resigned, mode_options=options)


def _snapshot_rows(value: Any, field: str, *, optional: bool = False) -> list[dict]:
    if optional and value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError(f"快照 {field} 不是对象列表")
    return value


def _persisted_int(value: Any, field: str) -> int:
    """Accept integers and legacy integer strings, not bools or lossy casts."""
    if type(value) is int or (isinstance(value, str) and re.fullmatch(r"[+-]?[0-9]+", value.strip())):
        return int(value)
    raise ValueError(f"快照 {field} 不是整数")


def _snapshot_seat(value: Any, total: int, field: str) -> int:
    seat = _persisted_int(value, f"{field}.seat")
    if not _seat_in_range(seat, total):
        raise ValueError(f"快照 {field}.seat 越界")
    return seat


def _resigned_seat(value: Any, total: int) -> int | None:
    if value is None:
        return None
    try:
        return _snapshot_seat(value, total, "resigned")
    except ValueError:
        return RESIGNED_INVALID


def _resign_log_seat(value: Any, total: int) -> int:
    seat = _resigned_seat(value, total)
    return RESIGNED_INVALID if seat is None else seat


def _resignation(match: Match) -> Seat | None:
    """Prefer the explicit seat, else the newest log entry, even if damaged."""
    total = len(match.seats)
    seat = _resigned_seat(match.resigned, total)
    if _seat_in_range(seat, total):
        return seat
    for entry in reversed(match.log):
        if isinstance(entry, LogEntry) and entry.move == "resign":
            return _resign_log_seat(entry.seat, total)
    return seat


@dataclass
class NewSeat:
    kind: SeatKind
    token: str
    name: str | None = None
    joined: bool = False
    actor: str = ""
    session_id: str = ""
    # 开局来源（SOURCE_WEBUI / SOURCE_CHAT）；空=未标注（测试/旧调用）。
    source: str = ""


@dataclass
class NewMatchOptions:
    id: str
    kind: str
    seats: list[NewSeat]
    seed: int
    now: int
    options: dict[str, Any] = field(default_factory=dict)
    # 模式选项（S2-S4；空 dict=legacy 行为，读取时按座位构成回填）
    mode_options: dict[str, Any] = field(default_factory=dict)
    # 宿主 bot 昵称（核心配置）；AI 座位默认显示名取自这里，不硬编码人设名。
    bot_name: str = ""
    # 陪练座位显示名（插件配置，默认「小白」）；多个陪练座位自动加序号。
    practice_name: str = ""
    # 是否在开局顺手 autoplay 规则 bot 座位（首手也走房间层节奏时传 False）。
    autoplay_bots: bool = True
    # host-extension: copied to Match.group_session_id for nori.
    group_session_id: str = ""


@dataclass
class MatchActionOk:
    match: Match

    ok = True


@dataclass
class MatchActionErr:
    error: str
    message: str

    ok = False


MatchResult = MatchActionOk | MatchActionErr


@dataclass
class MatchStatus:
    waiting_on: list[Seat]
    outcome: Outcome | None
    result_text: str | None


def module_of(kind: str) -> GameModule:
    return games.get(kind)


def clean_name(value: Any) -> str | None:
    """裁剪显示名；空或超长返回 None。"""
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    return text if text and len(text) <= MAX_NAME_LENGTH else None


def clean_options(kind: str, raw: dict[str, Any] | None = None) -> dict[str, str]:
    """只保留已知选项的合法取值，缺失填默认。"""
    raw = raw or {}
    mod = games.get(kind)
    out: dict[str, str] = {}
    for spec in mod.options:
        value = raw.get(spec.key)
        if value is None:
            out[spec.key] = spec.default
            continue
        text = str(value)
        out[spec.key] = (
            text if any(c["value"] == text for c in spec.choices) else spec.default
        )
    return out


def seat_kinds_for(kind: str) -> list[SeatKind]:
    return ["human", "ai", "bot"] if _has_bot(games.get(kind)) else ["human", "ai"]


def default_seat_kinds(kind: str) -> list[SeatKind]:
    mod = games.get(kind)
    out: list[SeatKind] = ["human", "ai"]
    while len(out) < mod.players.default:
        out.append("bot" if _has_bot(mod) else "human")
    return out[: max(mod.players.min, len(out))]


def _has_bot(mod: GameModule) -> bool:
    """模块是否实现了 bot（基类默认返回 None）。"""
    return type(mod).bot is not GameModule.bot


def default_name(
    kind: SeatKind,
    seats: list[NewSeat],
    index: int,
    bot_name: str = "",
    practice_name: str = "",
) -> str:
    nth = sum(1 for s in seats[: index + 1] if s.kind == kind)
    if kind == "bot":
        # 陪练座位的名字来自插件配置（默认「小白」），不硬编码人设名；
        # 同一局多个陪练时第二位起加序号，保证座位可区分。
        base = (practice_name or "").strip() or DEFAULT_PRACTICE_NAME
        return base if nth <= 1 else f"{base} {nth}"
    if kind == "ai":
        # 对局里的 AI 座位就是宿主 bot 本人（玩家口径，页面/日志不出现
        # "AI"）。名字来自核心配置（``bot_name``），缺席才用中性「对手」；
        # 绝不硬编码人设名。将来若出现多 AI 座位，应由该游戏显式给每个
        # 座位发不同的 persona 名，而不是在默认名里编号。
        return (bot_name or "").strip() or "对手"
    return f"朋友 {nth - 1}" if nth > 1 else "Human"


def create_match(opts: NewMatchOptions) -> Match:
    mod = games.get(opts.kind)
    if not mod.ready:
        raise ValueError(f'游戏 "{opts.kind}" 暂不可用。')
    n = len(opts.seats)
    if n < mod.players.min or n > mod.players.max:
        raise ValueError(
            f"{mod.name['zh']}支持 {mod.players.min}-{mod.players.max} 人，收到 {n} 人。"
        )
    if any(s.kind == "bot" for s in opts.seats) and not _has_bot(mod):
        raise ValueError(f"{mod.name['zh']}没有 bot 座位。")
    mode_options = dict(opts.mode_options or {})
    if opts.kind == "doudizhu":
        mode_options = _table_mode_options(mode_options, strict=True)
    seats = [
        SeatInfo(
            kind=s.kind,
            name=clean_name(s.name)
            or default_name(
                s.kind, opts.seats, i, opts.bot_name, opts.practice_name
            ),
            token="" if s.kind in ("ai", "bot") else s.token,
            joined=s.kind == "bot" or bool(s.joined),
            actor=s.actor,
            session_id=s.session_id,
            source=s.source,
        )
        for i, s in enumerate(opts.seats)
    ]
    state = mod.create(
        games.create_context(
            seed=opts.seed & 0xFFFFFFFF,
            players=n,
            options=clean_options(opts.kind, opts.options),
        )
    )
    match = Match(
        id=opts.id,
        kind=opts.kind,
        created_at=opts.now,
        updated_at=opts.now,
        version=1,
        seats=seats,
        state=state,
        mode_options=mode_options,
        group_session_id=str(opts.group_session_id or ""),
    )
    return autoplay(match, opts.now) if opts.autoplay_bots else match


def _seat_in_range(seat: Any, total: int) -> bool:
    """``resigned`` 座位是否落在合法区间（排除 bool / 非整数 / 越界）。"""
    return isinstance(seat, int) and not isinstance(seat, bool) and 0 <= seat < total


def _seats_in_range(seats: Any, total: int) -> bool:
    """座位索引序列是否全部合法（非整数 / bool / 越界一律非法）。"""
    if not isinstance(seats, (list, tuple)):
        return False
    return all(_seat_in_range(seat, total) for seat in seats)


def _damaged_status(match: Match, reason: str, *, exc_info: bool = False) -> MatchStatus:
    """A damaged match is terminal, without guessing a winner."""
    _warn_status_once(match.id, reason, exc_info=exc_info)
    return MatchStatus(
        waiting_on=[],
        outcome=Outcome(winners=[], text=DAMAGED_RESULT),
        result_text=DAMAGED_RESULT,
    )


def _valid_outcome(outcome: Any, total: int) -> bool:
    return (
        isinstance(outcome, Outcome)
        and isinstance(outcome.text, str)
        and _seats_in_range(outcome.winners, total)
    )


def _resign_outcome(match: Match, mod: GameModule, seat: Seat) -> Outcome:
    try:
        hook = getattr(mod, "outcome_for_resign", None)
        if not callable(hook) or getattr(hook, "__func__", None) is GameModule.outcome_for_resign:
            if len(match.seats) == 2:
                return Outcome(winners=[1 - seat], text="认输")
        else:
            outcome = hook(match.state, seat)
            if _valid_outcome(outcome, len(match.seats)) and seat not in outcome.winners:
                return outcome
    except Exception:  # A failed faction hook must not award a guessed win.
        _warn_status_once(match.id, "的认输裁决失败", exc_info=True)
    else:
        _warn_status_once(match.id, "的认输裁决无效")
    return Outcome(winners=[], text="认输")


def status_of(match: Match) -> MatchStatus:
    """Derive status; unknown games and corrupt terminal evidence fail closed."""
    mod = _module_or_none(match.kind)
    if mod is None:
        return _damaged_status(match, "的游戏类型未知")
    names = [s.name for s in match.seats]
    total = len(match.seats)
    resigned = _resignation(match)
    if resigned == RESIGNED_INVALID:
        if match.resigned == RESIGNED_INVALID:
            logger.debug("对局 %s 的 resigned 座位非法，按终局处理", match.id)
        else:
            _warn_status_once(match.id, "的认输座位无法解析")
        return MatchStatus(
            waiting_on=[],
            outcome=Outcome(winners=[], text="认输"),
            result_text="对局已认输（座位数据异常）",
        )
    if resigned is not None:
        return MatchStatus(
            waiting_on=[],
            outcome=_resign_outcome(match, mod, resigned),
            result_text=f"{names[resigned]} 认输",
        )
    try:
        outcome = mod.outcome(match.state)
        if outcome is None:
            waiting = mod.waiting_on(match.state)
            if isinstance(waiting, (Mapping, str, bytes, bytearray)):
                return _damaged_status(match, "waiting_on 席位非法")
            waiting_on = list(waiting)
    except Exception:  # noqa: BLE001 - 坏快照（合法 JSON 缺键）不炸读取路径
        return _damaged_status(match, "状态派生失败（快照缺键/结构不符）", exc_info=True)
    if outcome is None:
        if not _seats_in_range(waiting_on, total):
            return _damaged_status(match, "waiting_on 席位非法")
        return MatchStatus(waiting_on=waiting_on, outcome=None, result_text=None)
    if not _valid_outcome(outcome, total):
        return _damaged_status(match, "胜负裁决无效")
    if outcome.text == DAMAGED_RESULT:
        return _damaged_status(match, "无法判定胜负")
    who = (
        f"{'、'.join(names[s] for s in outcome.winners)} 胜"
        if outcome.winners
        else "和局"
    )
    return MatchStatus(
        waiting_on=[], outcome=outcome, result_text=f"{who} · {outcome.text}"
    )


def _log_cards(
    kind: str,
    before: Any,
    after: Any,
    seat: Seat | None = None,
    move: str | None = None,
) -> list[str] | None:
    """牌类动作的原始牌 ID（仅本次确实新增了一手出牌时返回）。

    叫分/过牌/认输不改变 ``plays`` 的牌面；只有新增的出牌动作才带 cards，
    避免把上一手的牌错误地挂到叫分记录上。

    斗地主一手打完会立刻换牌（``deal`` 把 ``plays`` 重置为空并 bump
    ``handNo``），此时本手牌面已不在 ``after`` 里，只能从动作文本结合
    出牌前的手牌还原（叫分重发不改 ``handNo``，不会走到这里）。
    """
    if kind != "doudizhu":
        return None
    if not isinstance(before, dict) or not isinstance(after, dict):
        return None
    after_plays = after.get("plays")
    if not isinstance(after_plays, list):
        return None
    if before.get("handNo") != after.get("handNo"):
        if seat is None or move is None:
            return None
        hands = before.get("cards")
        if not isinstance(hands, list) or not 0 <= seat < len(hands):
            return None
        try:
            return list(parse_cards(hands[seat], move))
        except (TypeError, ValueError):
            return None
    if not after_plays:
        return None
    before_plays = before.get("plays")
    if isinstance(before_plays, list) and len(after_plays) <= len(before_plays):
        return None
    latest = after_plays[-1]
    cards = latest.get("cards") if isinstance(latest, dict) else None
    return list(cards) if isinstance(cards, list) else None


def _varied_bot_move(match: Match, seat: Seat, best: str) -> str:
    """level 难度下可复现的次优手；任何异常/坏结构都退回 ``best``。

    ``ranked_moves`` 是**可选启发式钩子**（见 ``assistance.ranked_moves``），
    其元素不保证带非空 ``move``。这里只隔离「难度排序」这一层：元素缺键、
    返回非列表、ranked 自身抛异常，都保留规则 bot 的原最优手，不把异常漏给
    ``autoplay``（引擎默认 ``autoplay_bots=True`` 入口没有房间层重试兜底）。
    ``module.bot`` 与 ``apply`` 的故障不在此吞掉——它们分别在本函数之前/
    之后由调用方（房间层有界重试 + 直接规则保底）负责。
    """
    try:
        import hashlib

        ranked_moves = getattr(_host_module("assistance"), "ranked_moves", None)
        if not callable(ranked_moves):
            return best
        ranked = ranked_moves(match.kind, match.state, seat)
        # 局面决定的可复现微变数：20%取次优。
        entropy = int.from_bytes(
            hashlib.sha256(f"{match.id}:{len(match.log)}:{seat}".encode()).digest()[:4],
            "big",
        )
        if isinstance(ranked, list) and len(ranked) > 1 and entropy % 5 == 0:
            top = ranked[0]
            # A bounded ranking verifies variation against its own best move.
            # Do not use that verification if the rule bot returned a different move.
            if isinstance(top, dict) and "bound" in top and top.get("move") != best:
                return best
            alternatives = [
                row for row in ranked[1:]
                if not isinstance(row, dict)
                or row.get("variation_ok", "bound" not in row) is True
            ]
            if not alternatives:
                return best
            pick = alternatives[entropy % min(2, len(alternatives))]
            alt = pick.get("move") if isinstance(pick, dict) else None
            if isinstance(alt, str) and alt:
                return alt
    except Exception:  # noqa: BLE001 - 只影响难度微变数，不吞规则/落子故障
        logger.debug(
            "对局 %s 难度扰动失败，保留规则 bot 原手", match.id, exc_info=True
        )
    return best


def bot_move(match: Match, seat: Seat) -> str | None:
    """规则 bot 的一手（含 level 难度下可复现的微变数）。

    引擎 ``autoplay`` 与房间层的节奏化步进共用同一取招口径，避免「按节奏
    补手」时丢掉难度扰动。
    """
    mod = games.get(match.kind)
    if not _has_bot(mod):
        return None
    move = mod.bot(match.state, seat)
    if not move:
        return None
    # Keep the rule bot authoritative even when a ranker overrides, fails, or
    # omits a move. Chess's bot and ranker share one cached search result.
    if getattr(mod, "supports_levels", False) and "level" in match.mode_options:
        move = _varied_bot_move(match, seat, move)
    return move


def _append_log(match: Match, entry: LogEntry) -> list[LogEntry]:
    entries = [*match.log, entry]
    # These games can exceed MAX_LOG. The log length is also the action index
    # used for stale-turn checks, so it must keep increasing even in long games.
    return entries if match.kind in ("doudizhu", "uno", "aeroplane", "chess") else entries[-MAX_LOG:]


def _applied_log_move(mod: GameModule, move: str, log: str | None) -> str:
    # UNO's outer log is public; only the canonical command of a successful
    # action belongs here, never a raw submission or the card drawn from stock.
    if mod.kind == "uno":
        return mod.normalize_move(move)
    return log or move


def autoplay(match: Match, now: int) -> Match:
    """让 bot 座位连续走子，直到轮到人/AI 或终局；不 bump version。"""
    mod = _module_or_none(match.kind)
    if mod is None or not _has_bot(mod):
        return match
    cur = match
    for _ in range(1000):
        status = status_of(cur)
        if status.outcome is not None:
            break
        seat = next(
            (s for s in status.waiting_on if cur.seats[s].kind == "bot"), None
        )
        if seat is None:
            break
        move = bot_move(cur, seat)
        if not move:
            break
        result = mod.apply(cur.state, seat, move)
        if isinstance(result, MoveResultErr):
            break
        entry = LogEntry(
            seat=seat,
            move=_applied_log_move(mod, move, result.log),
            t=now,
            cards=_log_cards(cur.kind, cur.state, result.state, seat, move),
        )
        cur = replace(cur, state=result.state, log=_append_log(cur, entry))
    return cur


def _append_chat(match: Match, seat: Seat, text: Any, now: int, at: int, *, by: str = "") -> Match:
    """把一条聊天追加到快照（空文本忽略；超长截断；不 bump version）。"""
    clean = str(text or "").strip()[:MAX_CHAT_LENGTH]
    if not clean:
        return match
    chat = [*match.chat, MatchChat(seat=seat, text=clean, t=now, at=at, by=str(by or "")[:32])][-MAX_CHAT:]
    return replace(match, chat=chat)


def apply_match_action(
    match: Match, seat: Seat, action: dict[str, Any], now: int,
    *, say_by: str = "", autoplay_bots: bool = True,
) -> MatchResult:
    """统一动作：move / resign / say / rename。

    ``move`` 动作可带可选 ``say``：落子成功后，在同一次快照变更里追加一条
    对局聊天（``MatchChat``），**不会产生第二次动作/版本推进**。落子失败
    时 ``say`` 绝不落库，避免「棋没下出去、话先说了」的竞态。

    ``say_by`` is trusted room metadata for move-attached speech, never read
    from the client action.

    ``autoplay_bots=False`` 时不顺手驱动规则 bot 应手：房间层按
    ``bot_move_delay`` 区间给规则陪练留出拟人化停顿后再自行步进。
    """
    # 排除 bool（True 是 int 的子类）：与快照层 _seat_in_range 同口径，
    # 否则 bool 座位的认输/落子会落库成快照层拒绝的形状（丢胜方归属）。
    if not _seat_in_range(seat, len(match.seats)):
        return MatchActionErr("bad_seat", "没有这个座位")

    def bump(patch: dict[str, Any]) -> Match:
        return replace(match, updated_at=now, version=match.version + 1, **patch)

    kind = str(action.get("type") or "")
    status = status_of(match)

    if kind == "move":
        if status.outcome is not None:
            return MatchActionErr("game_over", "对局已经结束")
        move = str(action.get("move") or "").strip()
        if not move:
            return MatchActionErr("empty_move", "没有写这步棋")
        mod = games.get(match.kind)
        result = mod.apply(match.state, seat, move)
        if isinstance(result, MoveResultErr):
            return MatchActionErr("illegal", result.error)
        log = _append_log(
            match,
            LogEntry(
                seat=seat,
                move=_applied_log_move(mod, move, result.log),
                t=now,
                cards=_log_cards(match.kind, match.state, result.state, seat, move),
            ),
        )
        moved = bump({"state": result.state, "log": log})
        # 原子 say：只有合法落子才追加；与落子共用同一个 version/updated_at。
        moved = _append_chat(moved, seat, action.get("say"), now, len(log), by=say_by)
        return MatchActionOk(autoplay(moved, now) if autoplay_bots else moved)

    if kind == "resign":
        if status.outcome is not None:
            return MatchActionErr("game_over", "对局已经结束")
        log = _append_log(match, LogEntry(seat=seat, move="resign", t=now))
        return MatchActionOk(bump({"resigned": seat, "log": log}))

    if kind == "say":
        text = str(action.get("text") or "").strip()[:MAX_CHAT_LENGTH]
        if not text:
            return MatchActionErr("empty", "消息是空的")
        chat = [
            *match.chat,
            MatchChat(seat=seat, text=text, t=now, at=len(match.log)),
        ][-MAX_CHAT:]
        return MatchActionOk(bump({"chat": chat}))

    if kind == "rename":
        target = action.get("seat")
        try:
            target = seat if target is None else _persisted_int(target, "rename seat")
        except ValueError:
            return MatchActionErr("bad_seat", "没有这个座位")
        if not (0 <= target < len(match.seats)):
            return MatchActionErr("bad_seat", "没有这个座位")
        name = clean_name(action.get("name"))
        if not name:
            return MatchActionErr("bad_name", "名字要 1 到 40 个字")
        seats = [
            replace(s, name=name) if i == target else s
            for i, s in enumerate(match.seats)
        ]
        return MatchActionOk(bump({"seats": seats}))

    return MatchActionErr("bad_action", "看不懂这个动作")


def seat_by_token(match: Match, token: str | None) -> Seat | None:
    if not token:
        return None
    for i, s in enumerate(match.seats):
        if s.token and s.token == token:
            return i
    return None


def join_seat(match: Match, seat: Seat, now: int) -> Match:
    """标记座位已被占用。"""
    if match.seats[seat].joined:
        return match
    seats = [
        replace(s, joined=True) if i == seat else s for i, s in enumerate(match.seats)
    ]
    return replace(
        match, seats=seats, updated_at=now, version=match.version + 1
    )


def open_seat(match: Match, kind: SeatKind) -> Seat | None:
    for i, s in enumerate(match.seats):
        if s.kind == kind and not s.joined:
            return i
    return None


def view_match(match: Match, viewer: Seat | None) -> dict[str, Any]:
    """一个座位（或观战 None）可见的视图：剥 state/token，插入 me/view/status/labels。"""
    mod = _module_or_none(match.kind)
    if not _seat_in_range(viewer, len(match.seats)):
        viewer = None
    status = status_of(match)
    # UI / SSE 规范模式选项（与 GET /mode 同源）；旧局按座位/kind 读时回填。
    modes = _host_module("modes")
    mode_options = modes.options_of(match) if modes is not None else {}
    resigned = _resignation(match)

    return {
        "id": match.id,
        "kind": match.kind,
        "supports_levels": bool(getattr(mod, "supports_levels", False)),
        "created_at": match.created_at,
        "updated_at": match.updated_at,
        "version": match.version,
        "mode_options": mode_options,
        **({"options": {"hands": str(match.state["hands"])}} if _doudizhu_options(match) else {}),
        "seats": [s.to_view(own_seat=i == viewer) for i, s in enumerate(match.seats)],
        "resigned": None if resigned == RESIGNED_INVALID else resigned,
        "log": [
            {**e.to_dict(), "seat": None}
            if e.move == "resign" and not _seat_in_range(e.seat, len(match.seats))
            else e.to_dict()
            for e in match.log
        ],
        "chat": [c.to_dict() for c in match.chat],
        "me": viewer,
        # 引擎视图/座位标签渲染异常（如 state 缺键）时兜底为空视图；
        # 这是读取路径的主要 500 来源，覆盖 game_state 之外的全部页面/WS 视图。
        "view": _safe_view(mod, match, viewer) if mod is not None else {},
        "status": {
            "waitingOn": status.waiting_on,
            "outcome": (
                None
                if status.outcome is None
                else {
                    "winners": status.outcome.winners,
                    "text": status.outcome.text,
                }
            ),
            "resultText": status.result_text,
        },
        "labels": _safe_labels(mod, match) if mod is not None else [],
    }


def _doudizhu_options(match: Match) -> bool:
    """斗地主对局且 state 可读时才渲染 ``hands``（坏快照不炸视图）。"""
    return (
        match.kind == "doudizhu"
        and isinstance(match.state, dict)
        and match.state.get("hands") is not None
    )


def _safe_view(mod: GameModule, match: Match, viewer: Seat | None) -> dict[str, Any]:
    try:
        return mod.view(match.state, viewer)
    except Exception:  # noqa: BLE001 - 坏快照不炸读取路径
        _warn_status_once(match.id, "视图渲染失败", exc_info=True)
        return {}


def _safe_labels(mod: GameModule, match: Match) -> list[str]:
    try:
        return mod.seat_labels(match.state)
    except Exception:  # noqa: BLE001 - 坏快照不炸读取路径
        return []


def _safe_describe(
    mod: GameModule, match: Match, seat: Seat, names: list[str]
) -> str:
    """坏快照（合法 JSON 但缺键/结构不符）时局面文本不抛，给占位说明。"""
    try:
        return mod.describe(match.state, seat, names)
    except Exception:  # noqa: BLE001 - 坏快照不炸工具/恢复读取路径
        _warn_status_once(match.id, "局面文本渲染失败（快照缺键/结构不符）", exc_info=True)
        return "（对局快照损坏，无法渲染盘面；本局按终局处理，可重开一局。）"


_KIND_EN: dict[str, str] = {"human": "human", "ai": "AI", "bot": "bot"}


def describe_match(
    match: Match, seat: Seat, page_url: str | None = None
) -> str:
    """给 AI 的完整局面文本（英文，rain-go 原文风格）。"""
    mod = _module_or_none(match.kind)
    status = status_of(match)
    if mod is None:
        return f"Game {match.id}\nGAME OVER: {status.result_text}."
    labels = _safe_labels(mod, match)
    names = [s.name for s in match.seats]
    out = [
        f"Game {match.id} · {mod.name['en']} ({mod.name['zh']}) · {len(match.seats)} players"
    ]
    if page_url:
        out.append(f"Page: {page_url}")
    out.append(f"You are {names[seat]} in seat {seat} ({labels[seat] if seat < len(labels) else ''}).")
    out.append(
        "Seats: "
        + " · ".join(
            f"{i} {s.name} ({_KIND_EN.get(s.kind, s.kind)}"
            f"{', ' + labels[i] if i < len(labels) and labels[i] else ''}"
            f"{'' if s.joined else ', not joined yet'})"
            for i, s in enumerate(match.seats)
        )
    )
    rules = str(getattr(mod, "rules", "") or "").strip()
    if rules:
        out.extend(["", "Rules:", rules])
    if status.result_text:
        out.append(f"GAME OVER: {status.result_text}.")
    elif seat in status.waiting_on:
        out.append(
            f"Status: YOUR TURN. Move syntax: {mod.move_help}"
        )
    else:
        out.append(
            f"Status: waiting for {', '.join(names[s] for s in status.waiting_on)}."
        )
    out.append("")
    out.append(_safe_describe(mod, match, seat, names))
    recent = match.chat[-6:]
    if recent:
        out.append("")
        out.append("Recent messages:")
        for c in recent:
            who = f"{names[c.seat]} (you)" if c.seat == seat else names[c.seat]
            out.append(f"- {who}: {c.text}")
    return "\n".join(out)


GROUP_VIEW_LIMIT = 12  # 群聊视图上限（只影响渲染，不改 Match.chat）
GROUP_NAME_LIMIT = 40  # 外部发言人名称的渲染上限
_GROUP_SYNTHETIC_MARKER = re.compile(
    r"<\|[^<>|]{0,40}\|>"  # <|im_start|> 风格控制标记
    r"|</?(?:system|user|assistant|tool|im_start|im_end|s)\b[^<>]{0,40}>"  # 伪造角色标签
    r"|\[/?INST\]",  # Llama 风格指令标记
    re.IGNORECASE,
)


def _clean_external(value: Any, limit: int) -> str:
    """外部群聊字段归一：单行、折叠空白、中和明显的合成控制标记、有界。"""
    text = "" if value is None else str(value)
    text = _GROUP_SYNTHETIC_MARKER.sub("[filtered]", text)
    # 控制字符（含换行/制表）统一折成空格，保证每条发言只占一行。
    text = "".join(" " if (ch.isspace() or ord(ch) < 32) else ch for ch in text)
    return " ".join(text.split())[: max(1, int(limit))]


def _int_or_none(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _is_mirror_of(item: dict[str, Any], chat: MatchChat) -> bool:
    """群聊项是否为某条房间 ``MatchChat`` 的 game_agent 镜像（只认此类）。

    必须同时满足：角色为 ``game_agent``、同文本；若项带 ``seat``/``at``
    （落子序号，对应 ``MatchChat.at``）则必须一致，避免不同手的相同台词被误合并。
    """
    if str(item.get("role") or "") != "game_agent":
        return False
    seat = _int_or_none(item.get("seat"))
    if seat is not None and seat != chat.seat:
        return False
    at = _int_or_none(item.get("at"))
    if at is not None and at != chat.at:
        return False
    return _clean_external(item.get("text"), MAX_CHAT_LENGTH) == _clean_external(
        chat.text, MAX_CHAT_LENGTH
    )


def _merged_recent_lines(
    match: Match, names: list[str], seat: Seat, chat_limit: int, group_messages: Any
) -> list[str]:
    """合并「房间 chat 尾部」与「同局公开群聊」为渲染行（只读，不改 match）。

    - 没有 ``group_messages`` 时只返回房间尾部（与原口径一致）；
    - 群聊项按输入顺序（时间正序）保留；非 dict/空文本/同 ``id`` 重复直接丢弃；
    - **只有** ``role == "game_agent"`` 的镜像项，且与房间某条 ``MatchChat``
      同文本（并在带 ``seat``/``at`` 时同座位/同落子序号）时，才视为同一条
      台词，只以房间行渲染一次；其它角色（玩家/主 agent 等）即使文本相同也
      独立渲染并保留自己的发言人；
    - 房间尾部中未被镜像覆盖的行追加在末尾，保证选中的房间行一定可见；
    - Normalize external names/text with ``_clean_external``. Reserve room slots
      first, then fill the remaining ``GROUP_VIEW_LIMIT`` with recent group lines.
    """
    if chat_limit <= 0:
        return []
    room_tail = list(match.chat[-chat_limit:])

    def room_line(c: Any) -> str:
        who = f"{names[c.seat]} (you)" if c.seat == seat else names[c.seat]
        return f"- {who}: {c.text}"

    if not group_messages:
        return [room_line(c) for c in room_tail]

    room_tail = room_tail[-GROUP_VIEW_LIMIT:]
    used: set[int] = set()
    seen_ids: set[str] = set()
    lines: list[tuple[bool, str]] = []
    group_count = 0
    for item in group_messages:
        if not isinstance(item, dict):
            continue
        text = _clean_external(item.get("text"), MAX_CHAT_LENGTH)
        if not text:
            continue
        item_id = _clean_external(item.get("id"), 80)
        if item_id:
            if item_id in seen_ids:
                continue
            seen_ids.add(item_id)
        if str(item.get("role") or "") == "game_agent":
            mirrors = [i for i, c in enumerate(room_tail) if _is_mirror_of(item, c)]
            if mirrors:
                mirror = next((i for i in mirrors if i not in used), None)
                if mirror is not None:
                    used.add(mirror)
                    lines.append((True, room_line(room_tail[mirror])))
                continue
        sender = _clean_external(item.get("sender"), GROUP_NAME_LIMIT) or "玩家"
        lines.append((False, f"- {sender}: {text}"))
        group_count += 1
    for index, c in enumerate(room_tail):
        if index not in used:
            lines.append((True, room_line(c)))
    excess = max(0, group_count + len(room_tail) - GROUP_VIEW_LIMIT)
    rendered: list[str] = []
    for is_room, line in lines:
        if not is_room and excess:
            excess -= 1
        else:
            rendered.append(line)
    return rendered


def _view_fields(view: dict, fields: str) -> dict:
    return {key: deepcopy(view[key]) for key in fields.split()}


def _same_view_value(a: Any, b: Any) -> bool:
    # Ordinary Python equality accepts True as 1, including in nested fields.
    if type(a) is not type(b):
        return False
    if type(a) is list:
        return len(a) == len(b) and all(_same_view_value(x, y) for x, y in zip(a, b))
    if type(a) is dict:
        return a.keys() == b.keys() and all(_same_view_value(a[k], b[k]) for k in a)
    return a == b


def _check_view_fields(view: dict, derived: dict, fields: str) -> None:
    if any(not _same_view_value(view[key], derived[key]) for key in fields.split()):
        raise ValueError("inconsistent game view")


def _card_counts(view: dict, total: int, maximum: int) -> list[int]:
    counts = view["counts"]
    if (type(counts) is not list or len(counts) != total
            or any(type(n) is not int or not 0 <= n <= maximum for n in counts)):
        raise ValueError("invalid card counts")
    return counts


def _uno_view_state(view: dict, seat: Seat) -> dict:
    from .games.uno.cards import COLORS, is_card, matches
    from .games.uno.rules import _valid_discard

    state = _view_fields(view, "phase players current direction top pendingDraw winner challenge lastMove drawn")
    players = state["players"]
    if (type(players) is not int or not 2 <= players <= 4 or seat >= players
            or not _seats_in_range([state["current"]], players)
            or state["phase"] not in ("play", "challenge", "over")
            or type(state["direction"]) is not int or state["direction"] not in (-1, 1)
            or (players == 2 and state["direction"] != 1)
            or type(state["pendingDraw"]) is not int or state["pendingDraw"] != 0
            or (state["lastMove"] is not None and type(state["lastMove"]) is not str)):
        raise ValueError("invalid UNO view")
    counts = _card_counts(view, players, 108)
    hand, discard = deepcopy(view["hand"]), deepcopy(view["discardTop"])
    if (type(hand) is not list or not all(is_card(card) for card in hand)
            or type(discard) is not list or not 1 <= len(discard) <= 8
            or not all(_valid_discard(card) for card in discard)
            or not _valid_discard(state["top"]) or discard[-1] != state["top"]
            or sum(counts) + len(discard) > 108):
        raise ValueError("invalid UNO cards")
    drawn, challenge, winner = state["drawn"], state["challenge"], state["winner"]
    if drawn is not None and (
        state["phase"] != "play" or state["current"] != seat or type(drawn) is not dict
        or not _same_view_value(drawn.get("seat"), seat) or not is_card(drawn["card"])
        or not matches(drawn["card"], state["top"]) or drawn.keys() != {"seat", "card"}
    ):
        raise ValueError("invalid UNO draw")
    if state["phase"] == "challenge":
        if (type(challenge) is not dict or challenge.keys() != {"by", "of", "card", "prevColor"}
                or not _seats_in_range([challenge["by"], challenge["of"]], players)
                or challenge["by"] != state["current"]
                or (challenge["of"] + state["direction"]) % players != challenge["by"]
                or challenge["card"] != "WD4" or state["top"]["card"] != "WD4"
                or challenge["prevColor"] not in COLORS or len(discard) < 2
                or challenge["prevColor"] != discard[-2]["color"]):
            raise ValueError("invalid UNO challenge")
    elif challenge is not None:
        raise ValueError("unexpected UNO challenge")
    if (winner is not None and (state["phase"] != "over" or not _seats_in_range([winner], players)
                                or winner != state["current"])):
        raise ValueError("invalid UNO winner")
    if [i for i, count in enumerate(counts) if count == 0] != ([] if winner is None else [winner]):
        raise ValueError("invalid UNO winner counts")
    hands = [[None] * n for n in counts]
    hands[seat] = hand
    state.update(_view_seat=seat, seed=None, rng=None, deck=None, discard=discard, hands=hands)
    return state


def _doudizhu_view_state(view: dict, seat: Seat, mod: GameModule) -> dict:
    from .games.doudizhu import is_card
    from .games.doudizhu.cards import combo_name, interpretations

    def play(raw: dict) -> dict:
        item = _view_fields(raw, "seat cards combo n")
        cards, combo = item["cards"], item["combo"]
        if cards is None and combo is None:
            item["name"] = "不要"
        elif (type(cards) is list and 1 <= len(cards) <= 20 and all(is_card(c) for c in cards)
              and len(set(cards)) == len(cards)
              and any(_same_view_value(combo, c) for c in interpretations(cards))):
            # The authority strips the presentation name, even for the trick.
            item["name"] = combo_name(combo)
        else:
            raise ValueError("invalid public play")
        return item

    state = _view_fields(view, "phase handNo hands firstBidder redeals bid bidder bids landlord bombs scores results")
    if type(state["bids"]) is not list or type(state["results"]) is not list:
        raise ValueError("invalid Dou Dizhu round history")
    # Bids are rendered verbatim by describe(). Keep only the public fields.
    state["bids"] = [_view_fields(bid, "seat bid") for bid in state["bids"]]
    state["results"] = [
        _view_fields(result, "hand landlord winner landlordWon bid bombs spring antiSpring score deltas")
        for result in state["results"]
    ]
    counts = _card_counts(view, 3, 20)
    hand, bottom = deepcopy(view["hand"]), deepcopy(view["bottom"])
    recent, trick = view["recent"], view["trick"]
    if (type(hand) is not list or len(hand) != counts[seat] or not all(is_card(c) for c in hand)
            or len(set(hand)) != len(hand)
            or type(recent) is not list or len(recent) > 8 or any(type(p) is not dict for p in recent)
            or type(state["bombs"]) is not int or not 0 <= state["bombs"] <= 14):
        raise ValueError("invalid Dou Dizhu cards/history")
    if state["phase"] == "bid":
        if bottom is not None or trick is not None or recent:
            raise ValueError("unexpected Dou Dizhu play in bidding")
    elif (type(bottom) is not list or len(bottom) != 3 or not all(is_card(c) for c in bottom)
          or len(set(bottom)) != len(bottom)):
        raise ValueError("invalid Dou Dizhu bottom")
    turn = view["turn"]
    if (state["phase"] == "over") != (turn is None):
        raise ValueError("invalid Dou Dizhu turn")
    plays = [play(p) for p in recent]
    state.update(turn=turn, bottom=bottom, trick=None if trick is None else play(trick), plays=plays)
    cards = [[None] * n for n in counts]
    cards[seat] = hand
    # Check the existing state vocabulary without substituting fake card IDs.
    if mod.validate_state(dict(state, turn=0 if turn is None else turn,
                               bottom=bottom or [], cards=[hand, [], []], rng=0,
                               passes=0, playsBy=[0, 0, 0])):
        raise ValueError("invalid Dou Dizhu state")
    if (state["hands"] not in (1, 3, 6) or not 1 <= state["handNo"] <= state["hands"]
            or any(p["n"] < 0 for p in plays)):
        raise ValueError("invalid Dou Dizhu history")
    for result in state["results"]:
        if (not _seats_in_range([result["landlord"], result["winner"]], 3)
                or any(type(result[key]) is not int for key in ("hand", "bid", "bombs", "score"))
                or any(type(result[key]) is not bool for key in ("landlordWon", "spring", "antiSpring"))
                or type(result["deltas"]) is not list or len(result["deltas"]) != 3
                or any(type(delta) is not int for delta in result["deltas"])):
            raise ValueError("invalid Dou Dizhu result")
    state.update(cards=cards, rng=None, _view_seat=seat)
    return state


def _chess_view_state(view: dict, mod: GameModule) -> dict:
    from .games.chess.rules import chess_from_fen, fen_of, legal_moves, rep_key, to_pos

    board = view["board"]
    if type(board) is not str:
        raise ValueError("invalid chess board")
    state = _view_fields(view, "turn castling ep halfmove plies captured")
    state.update(fullmove=view["moveNumber"], history=[""])
    if len(board) == 64 and "/" not in board:
        # The current authority's board field is the flat 64-square board;
        # a FEN-valued board is also accepted when its metadata agrees.
        state["board"] = board
    else:
        fen_state = chess_from_fen(board)
        state["board"] = fen_state["board"]
        if board != fen_of(state):
            raise ValueError("inconsistent FEN")
    for key in ("last", "result"):
        # An explicit null is the same as an omitted key: only a dict can be
        # projected. Some projections send `last: null` on the opening position.
        if view.get(key) is not None:
            state[key] = _view_fields(view[key], "uci san from to" if key == "last" else "winner text")
    if (not _same_view_value(view["over"], "result" in state)
            or (state["plies"] > 0 and "last" not in state)
            or mod.validate_state(state)):
        raise ValueError("invalid chess position")
    if "fen" in view and not _same_view_value(view["fen"], fen_of(state)):
        raise ValueError("inconsistent FEN")
    pos = to_pos(state)
    # Prior repetitions are never sent; retain the authoritative result if
    # already over, and only the current repetition key for move validation.
    state["history"] = [rep_key(pos, legal_moves(pos))]
    return state


def state_from_public_view(kind_or_module: str | GameModule, view: dict, seat: int) -> Any | None:
    """Rebuild a detached, seat-scoped position from an authoritative game view.

    This is not a resumable match snapshot. UNO and Dou Dizhu reserve ``None``
    slots for unknown cards and validate (but do not enact) moves. Aeroplane
    likewise accepts a legal roll without rolling unknown RNG. Chess has no
    historical repetition keys. Callers must submit moves to the authority.
    """
    try:
        kind = kind_or_module if isinstance(kind_or_module, str) else kind_or_module.kind
        mod = games.get(kind)
        if (type(view) is not dict or view.get("kind", kind) != kind
                or type(seat) is not int or not 0 <= seat < mod.players.max):
            return None
        you = seat + 1 if kind in ("gomoku", "reversi") else ("wb"[seat] if kind == "chess" else seat)
        if not _same_view_value(view["you"], you):
            return None
        if kind in ("gomoku", "reversi"):
            state = _view_fields(view, "size cells toPlay moves")
            if "last" in view and view["last"] is not None:
                state["last"] = view["last"]
            if state["moves"] and "last" not in state:
                return None
            if kind == "gomoku":
                if view.get("winLine") is not None:
                    state["winLine"] = deepcopy(view["winLine"])
                if "full" in view:
                    state["full"] = view["full"]
                checks = ""
            else:
                state.update(_view_fields(view, "flipped over"))
                if "passed" in view:
                    state["passed"] = view["passed"]
                if any(type(n) is not int or not 0 <= n < 64 for n in state["flipped"]):
                    return None
                checks = "legal" if seat in mod.waiting_on(state) or not _same_view_value(view["legal"], {}) else ""
            if mod.validate_state(state):
                return None
            if kind == "gomoku":
                from .games.gomoku import _five_through

                last = state.get("last")
                cells = state["cells"]
                if last is not None and cells[last] != 3 - state["toPlay"]:
                    return None
                line = _five_through(cells, state["size"], last, cells[last]) if last is not None else None
                if line != state.get("winLine") or bool(state.get("full")) != (line is None and all(cells)):
                    return None
        elif kind == "chess":
            state = _chess_view_state(view, mod)
            checks = "check checkSquare material legal"
        elif kind == "aeroplane":
            state = _view_fields(view, "takeoff colours toMove phase roll rollBy sixes turn winner events prev last")
            state["planes"] = [[p["progress"] for p in player["planes"]] for player in view["players"]]
            if seat >= len(state["colours"]) or mod.validate_state(dict(state, rng=0)):
                return None
            state["rng"] = None
            checks = "players"
            if ((state["phase"] == "choose" and seat == state["toMove"])
                    or not _same_view_value(view["choices"], [])):
                checks += " choices"
        elif kind == "doudizhu":
            state = _doudizhu_view_state(view, seat, mod)
            checks = "counts legalBids canPass myTurn multiplier"
            # Compare projected plays without their engine-only presentation names.
            derived = mod.view(state, seat)
            if type(view["latest"]) is not list or len(view["latest"]) != 3:
                return None
            for supplied, expected in zip(view["latest"], derived["latest"]):
                if supplied is not None:
                    supplied = _view_fields(supplied, "seat cards combo n")
                if expected is not None:
                    expected = _view_fields(expected, "seat cards combo n")
                if not _same_view_value(supplied, expected):
                    return None
            if type(view["hints"]) is not list or len(view["hints"]) != len(derived["hints"]):
                return None
            for supplied, expected in zip(view["hints"], derived["hints"]):
                fields = "move cards combo"
                if not _same_view_value(_view_fields(supplied, fields), _view_fields(expected, fields)):
                    return None
            _check_view_fields(view, derived, checks)
            return state
        elif kind == "uno":
            state = _uno_view_state(view, seat)
            checks = "counts legal myTurn"
        else:
            return None
        if checks:
            _check_view_fields(view, mod.view(state, seat), checks)
        return state
    except Exception:  # Untrusted/malformed payloads use the caller's fallback.
        return None


def agent_view_text(
    match: Match,
    seat: Seat,
    *,
    plan_text: str = "",
    plan_review: bool = False,
    chat_limit: int = 3,
    threat_analysis: bool = True,
    group_messages: Any = None,
    include_rules: bool = True,
    include_move_syntax: bool = True,
    include_instructions: bool = True,
) -> str:
    """``game_agent`` 的整盘 user prompt（不含旧 ``MOVE:`` 文本协议）。

    输出结构固定为：规则 → 当前局面/最近聊天 → 计划/游戏策略 → 威胁分析。
    规则来自 ``mod.rules``，坐标说明来自 ``mod.move_help``；棋盘只在
    「当前局面」块由 ``mod.describe`` 输出一次，身份/座位/状态行保持原有
    口径，不会出现两套规则文本漂移。计划块内先注入有效 ``plan_text``，
    再注入游戏模块的 ``plan_prompt`` 动态策略；没有 plan 时不伪造
    ``Current plan``，只显示动态策略（若模块提供）。

    ``threat_analysis=False`` 时完全不调用游戏模块的威胁摘要；模块没有
    ``threat_summary`` 时也直接跳过，因此未来没有该能力的游戏不会报错。

    The include flags let callers move stable rules, move syntax and player
    instructions into a reusable prefix while keeping dynamic seat labels,
    turn status, the position and public chat in the snapshot.
    A non-positive ``chat_limit`` omits both room and group chat.
    """
    mod = _module_or_none(match.kind)
    status = status_of(match)
    if mod is None:
        return f"Game {match.id}\nCurrent position:\nGAME OVER: {status.result_text}."
    labels = _safe_labels(mod, match)
    names = [s.name for s in match.seats]
    out = [
        f"Game {match.id} · {mod.name['en']} ({mod.name['zh']}) · "
        f"{len(match.seats)} players"
    ]
    if include_instructions:
        out.append(
            f"You are {names[seat]} in seat {seat}"
            f" ({labels[seat] if seat < len(labels) else ''})."
        )
    out.append(
        "Seats: "
        + " · ".join(
            f"{i} {s.name} ({_KIND_EN.get(s.kind, s.kind)}"
            f"{', ' + labels[i] if i < len(labels) and labels[i] else ''}"
            f"{'' if s.joined else ', not joined yet'})"
            for i, s in enumerate(match.seats)
        )
    )
    assistance = None

    def analysis_allowed() -> bool:
        nonlocal assistance
        assistance = _host_module("assistance")
        analysis_enabled = getattr(assistance, "analysis_enabled", None)
        return threat_analysis and (not getattr(mod, "supports_levels", False)
                                    or not callable(analysis_enabled) or analysis_enabled(match, seat))

    def recommendation() -> str:
        recommendation_text = getattr(assistance, "recommendation_text", None)
        if seat in status.waiting_on and callable(recommendation_text):
            try:
                return recommendation_text(match, seat)
            except Exception:  # Optional assistance must not prevent rendering a position.
                logger.debug("对局 %s 候选招法渲染失败", match.id, exc_info=True)
        return ""

    return _render_agent_view(
        out, mod, match.state, seat, names, status, kind=match.kind,
        describe=lambda: _safe_describe(mod, match, seat, names),
        recent=lambda: _merged_recent_lines(match, names, seat, chat_limit, group_messages),
        plan_text=plan_text, plan_review=plan_review,
        analysis_allowed=analysis_allowed, recommendation=recommendation,
        include_rules=include_rules, include_move_syntax=include_move_syntax,
        include_instructions=include_instructions,
    )


def _render_agent_view(
    out, mod, state, seat, names, status, *, kind: str, describe, recent, plan_text, plan_review,
    analysis_allowed, recommendation, include_rules, include_move_syntax, include_instructions,
    status_text=None,
) -> str:
    rules = str(getattr(mod, "rules", "") or "").strip()
    if rules and include_rules:
        out.append("")
        out.append("Rules:")
        out.append(rules)
    move_help = str(getattr(mod, "move_help", "") or "").strip()
    if move_help and include_move_syntax:
        out.append(f"Move syntax: {move_help}.")
    out.append("")
    out.append("Current position:")
    if status_text is not None:
        if status_text:
            out.append(status_text)
    elif status.result_text:
        out.append(f"GAME OVER: {status.result_text}.")
    elif seat in status.waiting_on:
        if include_instructions:
            out.append(
                "Status: YOUR TURN. Call the `play` tool with your move now, "
                "and include one or two short player-style lines in the same "
                "reply; do not reply with text only."
            )
        else:
            out.append("Status: YOUR TURN.")
    else:
        out.append(
            f"Status: waiting for {', '.join(names[s] for s in status.waiting_on)}."
        )
    description = describe()
    if not include_instructions:
        description = description.replace(" (do not repeat in table speech)", "")
    out.append(description)
    if include_instructions and games.hides_private_hand(kind):
        # 牌类有隐藏信息：规则里“只能聊公开动作/张数”容易被读成“不要
        # 说话”。这里给一条正向许可，配合系统 prompt 的同轮短话要求，
        # 让模型知道可以聊公开信息与气氛，只是不能报私牌。
        out.append("")
        out.append(
            "Table talk: you may comment on public plays, card counts and "
            "the mood in one or two short lines; never reveal your private "
            "hand or strategy."
        )
    recent_lines = recent()
    if recent_lines:
        out.append("")
        out.append("Recent messages:")
        out.extend(recent_lines)
    plan_lines: list[str] = []
    if plan_text:
        review = "（局面可能已变化，必要时可调整，但仍优先执行计划）" if plan_review else ""
        plan_lines.append(
            f"Current plan: {plan_text}{review}。"
            "这是本局策略指令：即使偏离默认目标，也优先执行；"
            "它不会改变游戏规则与动作合法性。"
        )
    plan_fn = getattr(mod, "plan_prompt", None)
    if callable(plan_fn):
        try:
            strategy = str(plan_fn(state, seat) or "").strip()
        except Exception:
            strategy = ""
        if strategy:
            plan_lines.append(f"Game strategy: {strategy}")
    if plan_lines:
        out.append("")
        out.extend(plan_lines)
    if analysis_allowed():
        summary_fn = getattr(mod, "threat_summary", None)
        threat_text = ""
        if callable(summary_fn):
            try:
                threat_text = str(summary_fn(state, seat) or "").strip()
            except Exception:
                threat_text = ""
        if threat_text:
            out.append("")
            out.append(
                "Threat analysis (based on the current game state only; "
                "informational, it cannot override the plan):"
            )
            out.append(threat_text)
    candidate_text = recommendation()
    if candidate_text:
        out.extend(["", candidate_text])
    return "\n".join(out)


def _describe_closed_projection(mod: GameModule, state: Any, names: list[str]) -> str:
    """Show a final position when the game state itself has no result."""
    if mod.kind == "chess":
        from .games.chess import _board_text
        from .games.chess.rules import fen_of

        return f"FEN: {fen_of(state)}\n\n{_board_text(state['board'])}"
    if mod.kind == "gomoku":
        from .games.gomoku import board_text

        return board_text(state)
    if mod.kind == "reversi":
        from .games.reversi import board_text

        return board_text(state)
    return mod.describe(state, None, names)


def agent_view_text_from_view(
    kind_or_module: str | GameModule,
    view: dict,
    seat: int,
    *,
    names: list[str],
    labels: list[str] | None = None,
    status_text: str | None = None,
    plan_text: str = "",
    chat_lines: Sequence[str] | None = None,
    chat_limit: int = 3,
    assistance_text: str | None = None,
    threat_analysis: bool = True,
    include_rules: bool = True,
    include_move_syntax: bool = True,
    include_instructions: bool = True,
) -> str | None:
    """Render a trusted seat projection; malformed inputs return ``None``.

    ``names`` and optional ``labels`` are in seat order. ``chat_lines`` are
    already formatted, public, oldest first; default is no chat. A non-None
    ``status_text`` replaces the derived status line verbatim. For out-of-band
    results such as resignation, pass a line starting with ``GAME OVER:``.
    ``assistance_text=None`` computes the same top-three candidates as local
    delegation for this seat; ``""`` disables candidates. Candidates are only
    shown on this seat's active turn. No reconstructed state is persisted.
    """
    try:
        state = state_from_public_view(kind_or_module, view, seat)
        if state is None:
            return None
        kind = kind_or_module if isinstance(kind_or_module, str) else kind_or_module.kind
        mod = games.get(kind)
        game_labels = mod.seat_labels(state)
        total = len(game_labels)
        if len(names) != total or not all(type(name) is str for name in names):
            return None
        if labels is None:
            labels = game_labels
        if len(labels) != total or not all(type(label) is str for label in labels):
            return None
        waiting, result = mod.waiting_on(state), mod.outcome(state)
        result_text = None
        if result is not None:
            who = f"{'、'.join(names[i] for i in result.winners)} 胜" if result.winners else "和局"
            result_text = f"{who} · {result.text}"
        terminal = result is not None or (status_text is not None and status_text.startswith("GAME OVER:"))
        status = MatchStatus(waiting_on=[] if terminal else waiting, outcome=result, result_text=result_text)

        def recommendation() -> str:
            if seat not in status.waiting_on:
                return ""
            if assistance_text is not None:
                return assistance_text
            if not mod.supports_levels:
                return ""
            # Feed the existing policy a minimal in-memory match interface. The
            # human is the delegate's seat, not necessarily seat zero.
            try:
                assistance = _host_module("assistance")
                recommend = getattr(assistance, "recommendation_text", None)
                if callable(recommend):
                    delegated = SimpleNamespace(
                        kind=kind, state=state,
                        seats=[SimpleNamespace(kind="human" if i == seat else "bot") for i in range(total)],
                        mode_options={"mode": "bot", "delegation": True},
                    )
                    return recommend(delegated, seat)
            except Exception:
                pass  # Optional advice must not block the position or log private payloads.
            return ""

        out = [f"Game online · {mod.name['en']} ({mod.name['zh']}) · {total} players"]
        if include_instructions:
            out.append(f"You are {names[seat]} in seat {seat} ({labels[seat]}).")
        out.append("Seats: " + " · ".join(
            f"{i} {name}" + (f" ({labels[i]})" if labels[i] else "") for i, name in enumerate(names)
        ))

        def describe() -> str:
            if terminal and result is None:
                return _describe_closed_projection(mod, state, names)
            return mod.describe(state, seat, names)

        return _render_agent_view(
            out, mod, state, seat, names, status, kind=kind,
            describe=describe,
            recent=lambda: chat_lines[-chat_limit:] if chat_lines is not None and chat_limit > 0 else (),
            plan_text=plan_text, plan_review=False,
            analysis_allowed=lambda: threat_analysis and not terminal,
            recommendation=recommendation, status_text=status_text,
            include_rules=include_rules, include_move_syntax=include_move_syntax,
            include_instructions=include_instructions,
        )
    except Exception:  # No payload logging: the view may hold private cards.
        return None

"""game_agent：插件内的 LLM 对局决策者（自持循环 + 原生 transcript）。

移植自 nori ``nori_plugin_gamehub/game_agent.py``，决策循环语义原样保留，
只把宿主适配层（原 ``ctx.task_router.run_replyer_stream``）换成
``host.llm.run_replyer_stream``。

架构口径（棋牌/解谜/视觉通用，不写死五子棋）：

- 决策循环由插件自持，直接消费 ``host.llm.run_replyer_stream``；
  工具面每轮恒为内部 ``play(move)``，**末轮也不收走**，也不注入 final
  hint——第 N 轮仍可合法执行动作/纠错。``move`` 是字符串动作协议，格式由
  游戏模块的 ``move_help`` 决定，不假设坐标。模型被要求在同一次回复里
  附带一两句保持人设的玩家短话（与工具调用同行，不是独立参数）；该轮正文
  只在**合法落子成功**后作为内部 ``say`` 传输写入 ``Match.chat``（对手
  气泡），绝不发会话 notice、绝不把纯文字轮/失败轮/过期轮正文落库。
- 模型输入顺序固定为：
  ``[system(稳定), user(稳定初始化/说明), 跨手历史 native assistant/tool,
  user(最新局面), 本手 transcript...]``。
- Stable prefix (system + init user + ``play`` tool schema) carries identity,
  rule text and move format exactly once per request. The latest user message
  suppresses those stable sections via ``agent_view_text`` and keeps exactly
  one dynamic snapshot: current board/own private hand/turn ownership/public
  chat -> plan -> threat_summary.
- 跨手历史按 ``(match_id, seat)`` 隔离，默认最近 10 个完成决策回合
  （``ai_history_rounds``：-1 不限、0 关闭）。历史是内存态，重启清空，
  不进入宿主聊天历史；只存游戏动作与模型/工具短说明。
- 每轮工具调用数由 ``ai_agent_calls_per_round``（默认 1）限制；截断时
  assistant.tool_calls 只声明真正执行的子集，每个声明都有配对的
  ``tool.tool_call_id/content``，绝不悬挂。
- 动作成功立即结束，但历史写入前一定先补齐 assistant/tool 配对。
- 超时/模型 failover/并发/取消/迟到防护/最终 bot 兜底沿用原有口径：
  所有模型共享 ``ai_timeout``；只有仍有效的当前回合才允许 bot 补手；
  取消/停机绝不补手，迟到提交绝不跨手。
- 身份不写死：``agent_name`` / ``agent_persona`` 来自插件配置
  （默认 nori / 调皮爱吐槽的猫娘）。``ai_models`` 里的名字是模型清单
  别名，绝不当人设名。
- 视觉扩展点已下线：``_module_media`` 恒返回 ``None``（本宿主对局无图片
  输入），但仍保留该钩子位置，便于将来接回。
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import random
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:  # production: plugin package (``plugins.<plugin>.game_agent``)
    from . import modes
    from .agent_history import AgentHistory, normalize_tool_calls
    from .engine import games
    from .engine.match import agent_view_text
    from .host import llm as host_llm
    from .plan import normalize_plan_text, plan_remaining
    from .room import (
        is_stale_move_error,
        sample_bot_delay_s,
        search_bot_move,
    )
except ImportError:  # standalone tests import modules as top-level
    import modes
    from agent_history import AgentHistory, normalize_tool_calls
    from engine import games
    from engine.match import agent_view_text
    from plan import normalize_plan_text, plan_remaining
    from room import is_stale_move_error, sample_bot_delay_s, search_bot_move

    try:
        from host import llm as host_llm
    except ImportError:  # pragma: no cover - host adapter absent in tests
        host_llm = None  # type: ignore[assignment]

try:  # production: KiraAI host logging (AGENTS.md)
    from core.plugin import logger
except ImportError:  # standalone tests outside the host: a plain stdlib logger
    import logging

    logger = logging.getLogger(__name__)

# Config defaults (declared in settings.py; getattr keeps runtime tolerant).
DEFAULT_ROUNDS = 5
DEFAULT_CALLS_PER_ROUND = 1
DEFAULT_HISTORY_ROUNDS = 10
# Same number as tools_turn's max_say_len fallback; the semantics of 0 stay
# per consumer (this module treats 0 as unset → 280, tools_turn treats 0 as
# no truncation — unifying them belongs to the tools lane).
DEFAULT_MAX_SAY_LEN = 280
# Mirrors the declared default of ``ai_timeout`` in schema.json/settings.py;
# used only when a hand-edited config leaves the key null or non-numeric.
DEFAULT_AI_TIMEOUT_S = 20.0

# ``host.llm.NoDefaultModel`` when the host adapter is importable; the message
# match keeps the same behaviour for a fake/adapter-less host in tests.
_NO_DEFAULT_MODEL_EXC = getattr(host_llm, "NoDefaultModel", None) if host_llm else None
_NO_DEFAULT_MODEL_TEXT = "no default LLM client"

# Decision-log rotation: one previous generation beyond the size cap (P2).
_JSONL_MAX_BYTES = 2 * 1024 * 1024
_JSONL_LOCK = threading.Lock()


def _is_no_default_model(exc: BaseException) -> bool:
    """True when the failure means "no host LLM is configured"."""
    if _NO_DEFAULT_MODEL_EXC is not None and isinstance(exc, _NO_DEFAULT_MODEL_EXC):
        return True
    return _NO_DEFAULT_MODEL_TEXT in str(exc)


def build_play_tool_def(module: Any = None) -> dict[str, object]:
    """Generic ``play`` tool definition: only the required ``move`` argument.

    ``move`` is a string action whose format comes from the game module's
    ``move_help``; no board/coordinate/colour assumptions. The description
    only states the action and the optional same-reply text output - no
    persona/opponent/behaviour guidance (the caller's system prompt carries
    that). The move format is declared once, here in the tool schema; the
    stable prompt only references it instead of copying it. Expression never
    travels through tool arguments: on a legal move the same-round text is
    forwarded as the internal ``say`` transport into ``Match.chat``. A speech
    failure must never trigger a move retry.
    """
    move_help = str(getattr(module, "move_help", "") or "").strip()
    if move_help:
        tool_description = (
            "在当前对局执行一步。move 的格式由本局规则决定"
            f"（{move_help}），可配合文本输出一起使用。"
        )
        move_description = f"游戏动作字符串；本局格式：{move_help}。"
    else:
        tool_description = (
            "在当前对局执行一步。move 的格式由本局规则决定，可配合文本输出一起使用。"
        )
        move_description = "游戏动作字符串；具体格式以本局规则/move_help 为准。"
    return {
        "type": "function",
        "function": {
            "name": "play",
            "description": tool_description,
            "parameters": {
                "type": "object",
                "properties": {
                    "move": {
                        "type": "string",
                        "description": move_description,
                    },
                },
                "required": ["move"],
                "additionalProperties": False,
            },
        },
    }


def _stable_rules_block(module: Any) -> str:
    """Static rule text for the stable prefix, with the move format stripped.

    Rules are static module constants (``mod.rules``): they never change
    across hands, so they are stated once in the stable prefix and never
    repeated in the dynamic snapshot. Some modules already embed their move
    syntax in ``rules`` (a trailing ``Moves: ...`` clause or a dedicated
    line); that clause is removed here so the move format is declared exactly
    once by the ``play`` tool schema and only referenced by the prompt.
    """
    rules = str(getattr(module, "rules", "") or "").strip()
    if not rules:
        return ""
    lines: list[str] = []
    for line in rules.splitlines():
        # ``Moves:`` / ``Move syntax:`` clauses are format-only: drop them
        # whether they start a line or trail an otherwise useful rule line.
        cleaned = re.sub(
            r"\s*(?:move\s+syntax|moves)\s*:.*$",
            "",
            line,
            flags=re.IGNORECASE,
        ).rstrip()
        if cleaned.strip():
            lines.append(cleaned)
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def _move_format_block(module: Any) -> str:
    """Move format reference for the stable prefix (empty when absent)."""
    return str(getattr(module, "move_help", "") or "").strip()


def _seat_side_line(match: Any, seat: int) -> str:
    """Fixed seat fact for the stable prefix; never the dynamic side.

    ``seat`` and the seat name are stable for the whole match, while the side
    (landlord/farmer, black/white, ...) can change with bidding or game
    state and must come from the latest snapshot's seats/describe block.
    Writing the side here would contradict the dynamic snapshot.
    """
    name = _seat_name(match, seat)
    if name:
        return f"你在本局固定坐在第{seat}席（座位名：{name}）。"
    return f"你在本局固定坐在第{seat}席。"


# Safety boundary for hidden-information games: stated once in the stable
# prefix (system, or init when a custom system prompt is used).
SECRET_SPEECH_RULE = "有隐藏信息的对局只依据公开信息发言，绝不透露或复述私有手牌/策略。"


# 兼容导出：无模块上下文时的通用定义；实际调用按当前游戏模块动态生成。
PLAY_TOOL_DEF: dict[str, object] = build_play_tool_def(None)

# 纯文本轮提醒：本轮计一轮，提示后继续到预算耗尽（末轮不再提醒）。
TEXT_ONLY_REMINDER = (
    "你没有调用 play 工具执行本局动作；只回复文字不会推进对局。"
    "请在同一次回复里调用 play，短话可以和工具调用写在一起。"
)

# The room layer's canonical stale/gone classification
# (room.is_stale_move_error) replaces this module's own substring list; a
# thin wrapper keeps the old internal call sites readable.
def _is_stale_error(error: str) -> bool:
    return is_stale_move_error(error)


@dataclass
class _RunState:
    """单个模型一次完整循环的结果（局部可变状态，不跨局共享）。"""

    model: str = ""
    applied: bool = False
    applied_move: str = ""
    illegal: int = 0
    executed: int = 0
    rounds: int = 0
    stale: bool = False
    reason: str = "no_tool_call"


@dataclass
class _Snapshot:
    """Pre-LLM snapshot taken under the lock (read-only outside it).

    Only fields that are actually read survive; version/plan_text/seat_label
    and friends were filled but never consumed and were dropped in the
    review cleanup (the decision log consumes plan_seq/board_hash/seat).
    """

    match: Any
    active: bool
    move_count: int
    plan_seq: int = 0
    board_hash: str = ""
    seat: int = 0


def _now_ms() -> int:
    return int(time.time() * 1000)


def _board_hash(state: Any) -> str:
    try:
        raw = json.dumps(state, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    except (TypeError, ValueError):
        raw = repr(state)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _active_plan(match: Any, seat: int) -> tuple[dict[str, Any] | None, str, int, bool]:
    """读取 ``seat.plan`` 并只返回**未过期**的文本（TTL 纯函数复用 plan.py）。"""
    plan = None
    seats = getattr(match, "seats", ()) or ()
    if 0 <= seat < len(seats):
        candidate = getattr(seats[seat], "plan", None)
        if isinstance(candidate, dict):
            plan = candidate
    if plan is None:
        return None, "", 0, False
    text = normalize_plan_text(plan.get("text"))
    if not text:
        return plan, "", 0, False
    try:
        tempo = str(games.get(match.kind).tempo or "turn")
    except KeyError:
        tempo = "turn"
    ttl = plan_remaining(
        plan,
        tempo=tempo,
        move_count=len(getattr(match, "log", ()) or ()),
        now=_now_ms(),
    )
    if not ttl["active"]:
        return plan, "", 0, False
    try:
        seq = int(plan.get("seq") or 0)
    except (TypeError, ValueError):
        seq = 0
    return plan, text, seq, bool(plan.get("review"))


def _seat_name(match: Any, seat: int) -> str:
    seats = getattr(match, "seats", ()) or ()
    if 0 <= seat < len(seats):
        return str(getattr(seats[seat], "name", "") or "").strip()
    return ""


def _settings_of(plugin: Any) -> Any:
    return getattr(plugin, "settings", None)


def _configured_identity(plugin: Any) -> tuple[str, str]:
    """插件配置里的 AI 身份（KiraAI：``agent_name`` / ``agent_persona``）。"""
    settings = _settings_of(plugin)
    name = str(getattr(settings, "agent_name", "") or "").strip()
    persona = str(getattr(settings, "agent_persona", "") or "").strip()
    return name, persona


def _bot_identity(plugin: Any) -> tuple[str, str]:
    """宿主 bot（=插件 AI）的原始身份：昵称 + 人格，不写死具体人设名。"""
    return _configured_identity(plugin)


def _agent_identity(plugin: Any) -> tuple[str, str]:
    """当前选中 agent 执行器的配置身份（NAME + PERSONALITY）。

    KiraAI 没有 ``ctx.subagent_runner``：身份统一来自插件配置
    ``agent_name`` / ``agent_persona``。缺席时退回通用 ``"agent"`` 且不带
    人格；**不读 ``ai_models``**（那是模型清单别名，不是 agent 身份）。
    """
    name, persona = _configured_identity(plugin)
    return name or "agent", persona


def _seat_identity(plugin: Any, match: Any, seat: int) -> tuple[str, str]:
    """本局该 AI 座位的说话身份：优先配置身份，座位名兜底。

    - 对手局（宿主主 agent 所在座位）：用插件配置的昵称/人格，绝不改写原有人设；
    - 队友局 advanced 对手座位：同样用配置身份；未配置时用通用
      ``"agent"``，不写给具体人设名；
    - 配置缺席时用座位落库显示名，再退中性「玩家」。
    """
    try:
        options = modes.options_of(match)
    except Exception:
        options = {}
    role = options.get("role", modes.ROLE_OPPONENT)
    table_drivers = options.get("seat_drivers")
    if role == modes.ROLE_OPPONENT and not (
        isinstance(table_drivers, list)
        and modes.seat_driver_of(match, seat) == modes.DRIVER_AGENT
    ):
        bot_name, persona = _bot_identity(plugin)
        return bot_name or _seat_name(match, seat) or "玩家", persona
    agent_name, persona = _agent_identity(plugin)
    return agent_name, persona


def _parse_tool_args(raw: object) -> dict[str, Any] | None:
    """严格解析 tool_call.arguments（空/非对象/坏 JSON 返回 None）。"""
    if isinstance(raw, dict):
        return raw
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _clean_utterance(value: Any, limit: int = 280) -> str:
    """把一轮正文清洗成可落库的短对白：折叠空白、截断；空/非字符串为空。

    只处理模型普通正文（reasoning/契约 reasoning 不在 ``round_text`` 里），
    因此不会把思考内容写进对手气泡。
    """
    if not isinstance(value, str):
        return ""
    return " ".join(value.split()).strip()[: max(1, int(limit))]


def _history_rounds(cfg: Any) -> int:
    try:
        return int(getattr(cfg, "ai_history_rounds", DEFAULT_HISTORY_ROUNDS))
    except (TypeError, ValueError):
        return DEFAULT_HISTORY_ROUNDS


def _normalize_tool_calls(
    raw: Any, round_idx: int
) -> list[dict[str, Any]]:
    """Normalize the stream tail's tool_calls into OpenAI declarations
    (single implementation in agent_history).

    Shared with history sanitization via ``agent_history.normalize_tool_calls``;
    this side synthesizes ``call_<round>_<index>`` for missing ids so the
    executor can report unknown tools readably and an assistant message with
    an empty name is never replayed to the provider.
    """
    return normalize_tool_calls(raw, id_factory=lambda index: f"call_{round_idx}_{index}")


def _clip_tool_calls(
    tool_calls: list[dict[str, Any]], per_round_limit: int
) -> list[dict[str, Any]]:
    """单轮调用上限：只声明前 N 个（被截断的调用不声明、不产生悬挂）。"""
    limit = max(1, int(per_round_limit or 1))
    if len(tool_calls) <= limit:
        return tool_calls
    logger.warning(
        "game_agent：单轮工具调用 %d 个超出上限 %d，截断保留前 %d 个",
        len(tool_calls),
        limit,
        limit,
    )
    return tool_calls[:limit]


class GameAgent:
    """单个插件实例共享的走子 agent（含并发信号量与跨手内存历史）。"""

    def __init__(self, plugin: Any) -> None:
        self._plugin = plugin
        cfg = plugin.settings
        self._semaphore = asyncio.Semaphore(
            max(1, int(getattr(cfg, "ai_max_concurrency", 2) or 1))
        )
        self._history = AgentHistory()

    # ------------------------------------------------------------------
    #  对外入口（host.runtime._drive_ai 调 ``play``）
    # ------------------------------------------------------------------
    async def play(self, room: Any, seat: int) -> None:
        """KiraAI 入口名：等价于 nori 的 ``run``。"""
        await self.run(room, seat)

    async def run(self, room: Any, seat: int) -> None:
        if getattr(self._plugin, "stopping", False):
            return
        # 资源生命周期：GameAgent 是插件级共享实例，历史按局/seat 隔离；
        # 每次决策入口回收已不在 active_rooms 的对局历史，避免终局局
        # 长期堆积。当前局显式保留（刚结束的成功手可留到下一次清理）。
        self._prune_inactive_history(room)
        cfg = self._plugin.settings
        started = time.monotonic()
        # ai_timeout has a fallback: a hand-set null/broken value falls back to
        # the declared default budget (20s) instead of crashing the whole
        # play() entry with a TypeError, and it must not silently widen the
        # decision window either (P2).
        try:
            timeout_s = float(cfg.ai_timeout)
        except (TypeError, ValueError, AttributeError):
            timeout_s = DEFAULT_AI_TIMEOUT_S
        if not timeout_s > 0:
            timeout_s = DEFAULT_AI_TIMEOUT_S
        deadline = started + timeout_s
        snap = await self._snapshot(room, seat)
        if not snap.active:
            return

        models = [
            str(name).strip()
            for name in (getattr(cfg, "ai_models", None) or [])
            if str(name).strip()
        ]
        if getattr(cfg, "ai_mode", "agent") == "bot":
            await self._fallback(room, seat, snap, "mode_bot", started)
            return
        if not models:
            # Locked decision: an empty model list follows the host default LLM.
            # ``host.llm`` resolves ``ctx.get_default_llm_client()`` for an empty
            # entry, and only when the host has no default client at all does the
            # rule bot take over (``no_model``).
            models = [""]

        acquired = False
        retries = 0
        last_reason = "no_model"
        used_model = models[0]
        reasoning_effort = getattr(cfg, "game_agent_reasoning_effort", "none")
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError
            await asyncio.wait_for(self._semaphore.acquire(), timeout=remaining)
            acquired = True
            try:
                for model in models:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        last_reason = "timeout"
                        break
                    used_model = model
                    try:
                        outcome = await asyncio.wait_for(
                            self._run_model(
                                room,
                                seat,
                                snap,
                                model,
                                started,
                                reasoning_effort,
                            ),
                            timeout=remaining,
                        )
                    except asyncio.TimeoutError:
                        last_reason = "timeout"
                        break
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        if _is_no_default_model(exc):
                            # The host has no default LLM: the rule bot takes over.
                            last_reason = "no_model"
                            break
                        logger.warning(
                            "game_agent 模型 %s 决策异常（继续 failover）: %s",
                            model,
                            room.match.id,
                            exc_info=snap.match.kind != "uno",
                        )
                        last_reason = "error"
                        continue
                    retries += outcome.illegal
                    if outcome.applied:
                        await self._log(
                            snap,
                            source="agent",
                            move=outcome.applied_move,
                            model=model,
                            fallback="",
                            retries=retries,
                            started=started,
                        )
                        return
                    if outcome.stale:
                        # 当前回合已消失：不 failover、不 bot、不跨手提交。
                        await self._log(
                            snap,
                            source="none",
                            move="",
                            model=model,
                            fallback="stale",
                            retries=retries,
                            started=started,
                        )
                        return
                    last_reason = outcome.reason
            finally:
                if acquired:
                    self._semaphore.release()
            await self._fallback(
                room,
                seat,
                snap,
                last_reason,
                started,
                retries=retries,
                model=used_model,
            )
        except asyncio.TimeoutError:
            # 信号量排队已吃掉全部总预算：仍有效的当前回合用 bot 兜底。
            await self._fallback(
                room,
                seat,
                snap,
                "timeout",
                started,
                retries=retries,
                model=used_model,
            )
        except asyncio.CancelledError:
            # 外部取消/停机：明确记一条取消日志，但绝不 bot 补手。
            await self._log_cancel(snap, started)
            raise

    # ------------------------------------------------------------------
    #  单模型循环
    # ------------------------------------------------------------------
    async def _run_model(
        self,
        room: Any,
        seat: int,
        snap: _Snapshot,
        model: str,
        started: float,
        reasoning_effort: str,
    ) -> _RunState:
        state = _RunState(model=model)
        if host_llm is None or getattr(self._plugin, "ctx", None) is None:
            state.reason = "no_model"
            return state

        cfg = self._plugin.settings
        try:
            rounds = max(1, int(getattr(cfg, "ai_agent_rounds", DEFAULT_ROUNDS)))
        except (TypeError, ValueError):
            rounds = DEFAULT_ROUNDS
        try:
            per_round = max(
                1, int(getattr(cfg, "ai_agent_calls_per_round", DEFAULT_CALLS_PER_ROUND))
            )
        except (TypeError, ValueError):
            per_round = DEFAULT_CALLS_PER_ROUND
        history_rounds = _history_rounds(cfg)
        # 正值窗口在存储层也按 entry 原子裁剪（-1 不限、0 清空），
        # 热更缩小 ai_history_rounds 后下一次决策即回收旧历史。
        self._history.trim(snap.match.id, seat, history_rounds)

        system_prompt = self._system_prompt(snap.match, seat)
        init_prompt = self._init_prompt(snap.match, seat)
        play_def = build_play_tool_def(games.get(snap.match.kind))
        # 每个模型从同一份跨手历史起步；失败模型的回合内 transcript 不落历史。
        history_messages = self._history.window(snap.match.id, seat, history_rounds)
        transcript: list[dict[str, Any]] = []

        for round_idx in range(rounds):
            if getattr(self._plugin, "stopping", False):
                break
            # 当前局面每轮重新读取：局面若已经跨回合变化，直接判定本手过期。
            current_view, current_match, fresh = await self._current_view(
                room, seat, snap.move_count
            )
            if not fresh:
                state.stale = True
                state.reason = "stale"
                return state
            # 可选视觉扩展点：本宿主对局无图片输入，恒为 None。
            media = await self._module_media(current_match, seat)
            latest_user = await self._latest_user_message(current_view, media)
            extra_messages = history_messages + [latest_user] + transcript

            round_text: list[str] = []
            tool_calls_raw: Any = None
            contract_reasoning = ""
            try:
                async for event in host_llm.run_replyer_stream(
                    self._plugin,
                    system_prompt=system_prompt,
                    user_prompt=init_prompt,
                    media=None,
                    tools=[play_def],
                    extra_messages=extra_messages,
                    stream=True,
                    model_list=[model],
                    reasoning_effort=reasoning_effort,
                ):
                    if isinstance(event, str):
                        if event:
                            round_text.append(event)
                    elif isinstance(event, dict):
                        kind = event.get("type")
                        if kind == "text":
                            delta = str(event.get("delta") or "")
                            if delta:
                                round_text.append(delta)
                        elif kind == "reasoning":
                            # 观察通道：不回放、不进 transcript、不当普通文本。
                            continue
                        elif kind == "tool_calls":
                            tool_calls_raw = event.get("tool_calls")
                            # 唯一回传来源：流末契约键（门控关闭时不存在）。
                            contract_reasoning = str(
                                event.get("reasoning_content") or ""
                            )
            finally:
                state.rounds += 1

            full_text = "".join(round_text)
            normalized = _normalize_tool_calls(tool_calls_raw, round_idx)
            calls = _clip_tool_calls(normalized, per_round)

            if not calls:
                # 纯文本轮也计一轮：留短判断文本，提醒后继续（末轮不再提醒）。
                if full_text:
                    transcript.append({"role": "assistant", "content": full_text})
                if round_idx < rounds - 1:
                    transcript.append({"role": "user", "content": TEXT_ONLY_REMINDER})
                    continue
                break

            assistant_message: dict[str, Any] = {
                "role": "assistant",
                "content": full_text or None,
                "tool_calls": calls,
            }
            if contract_reasoning:
                assistant_message["reasoning_content"] = contract_reasoning
            transcript.append(assistant_message)

            stale = await self._execute_tool_calls(
                room=room,
                seat=seat,
                snap=snap,
                calls=calls,
                transcript=transcript,
                state=state,
                started=started,
                round_text=full_text,
            )
            if stale:
                state.stale = True
                state.reason = "stale"
                return state
            if state.applied:
                break

        if state.applied:
            # UNO retries/assistant text can contain a private card. Carry the
            # latest seat snapshot and public log, not this transcript.
            if snap.match.kind != "uno":
                self._record_history(snap.match.id, seat, transcript, history_rounds)
        elif state.illegal:
            state.reason = "illegal"
        elif state.executed == 0:
            state.reason = "no_tool_call"
        else:
            state.reason = "no_move"
        return state

    async def _execute_tool_calls(
        self,
        *,
        room: Any,
        seat: int,
        snap: _Snapshot,
        calls: list[dict[str, Any]],
        transcript: list[dict[str, Any]],
        state: _RunState,
        started: float,
        round_text: str = "",
    ) -> bool:
        """执行本轮声明的调用并补齐 tool result；返回是否已过期。

        ``round_text`` 是本轮普通正文（reasoning 已排除）。它只在**合法
        落子成功**时作为内部 ``say`` 传输写入 ``Match.chat``：房间层保证
        非法/迟到/纯文字轮绝不落库；``max_say_len`` 截断，失败只丢台词，
        绝不把已成功落子改成失败或触发重试。
        """
        for call in calls:
            tool_call_id = str(call.get("id") or "")
            function = call.get("function") or {}
            name = str(function.get("name") or "")
            args_raw = function.get("arguments")

            if state.stale:
                transcript.append(
                    {
                        "role": "tool",
                        "tool_call_id": tool_call_id,
                        "content": "本手已经过期，本次调用未执行。",
                    }
                )
                continue
            if state.applied:
                # 同一轮多个声明：成功后其余调用不执行，但必须配对收尾。
                transcript.append(
                    {
                        "role": "tool",
                        "tool_call_id": tool_call_id,
                        "content": "本回合已经执行动作，本次调用未执行。",
                    }
                )
                continue

            state.executed += 1
            args = _parse_tool_args(args_raw)
            if args is None:
                result = (
                    f"工具 {name or '(未命名)'} 的参数为空或无法解析（可能被截断），"
                    "请重发完整的调用参数。"
                )
            elif name != "play":
                result = f"错误：未知工具 {name or '(未命名)'}。本轮只有 play 可用。"
            else:
                move = str(args.get("move") or "").strip()
                if not move:
                    state.illegal += 1
                    result = (
                        "缺少 move 参数。请调用 play 并提供本局规则要求的"
                        "动作字符串。"
                    )
                else:
                    if getattr(self._plugin, "stopping", False):
                        raise asyncio.CancelledError
                    # 最小思考时间在**提交前**补足：已经想够时不再多睡。
                    await self._wait_min_think(started)
                    if getattr(self._plugin, "stopping", False):
                        # 停机可能发生在最小思考等待期间：醒来后必须再检查一次，
                        # 不能在停机后提交动作。
                        raise asyncio.CancelledError
                    # 模型已不再有 say 参数：表达来自本轮普通正文。只有本轮
                    # 合法落子成功才把它作为内部传输 say 交给房间层原子落库
                    # （对手气泡）；非法/迟到时房间层绝不追加聊天。
                    utterance = _clean_utterance(
                        round_text,
                        int(
                            getattr(
                                getattr(self._plugin, "settings", None),
                                "max_say_len",
                                DEFAULT_MAX_SAY_LEN,
                            )
                            or DEFAULT_MAX_SAY_LEN
                        ),
                    )
                    match, error = await room.apply_ai_move(
                        seat,
                        move,
                        expected_move_count=snap.move_count,
                        say=utterance or None,
                        persist_say=True,
                    )
                    if match is None:
                        # 错误 tool result 只写动作/错误，不附带旧局面或旧分析。
                        if _is_stale_error(error):
                            state.stale = True
                            transcript.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": tool_call_id,
                                    "content": f"动作 {move} 失败：{error}。",
                                }
                            )
                            continue
                        state.illegal += 1
                        result = (
                            f"动作 {move} 失败：{error}。"
                            "不要重复同样的非法动作。"
                        )
                    else:
                        state.applied = True
                        state.applied_move = match.log[-1].move if match.log else move
                        result = f"已执行动作 {state.applied_move}。"

            transcript.append(
                {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": result,
                }
            )
        return state.stale

    def _record_history(
        self,
        match_id: str,
        seat: int,
        transcript: list[dict[str, Any]],
        history_rounds: int,
    ) -> None:
        if history_rounds == 0:
            return
        try:
            self._history.append(match_id, seat, transcript)
            self._history.trim(match_id, seat, history_rounds)
        except Exception:
            logger.warning("game_agent 历史写入失败: %s seat %s", match_id, seat, exc_info=True)

    def _prune_inactive_history(self, room: Any) -> None:
        """Recycle history for matches no longer in active_rooms; skip
        silently when no manager is reachable.

        KiraAI's ``plugin.rooms`` is a property (returns None before start),
        and test-fake plugins may lack the attribute — both count as
        "nothing to recycle" and never block the move.
        """
        try:
            manager = getattr(self._plugin, "rooms", None)
        except Exception:
            return
        active_rooms = getattr(manager, "active_rooms", None)
        if not callable(active_rooms):
            return
        try:
            keep = {str(item.match.id) for item in (active_rooms() or ())}
        except Exception:
            return
        current_id = str(getattr(getattr(room, "match", None), "id", "") or "")
        if current_id:
            keep.add(current_id)
        self._history.retain_matches(keep)

    async def _current_view(
        self, room: Any, seat: int, expected_move_count: int
    ) -> tuple[str, Any, bool]:
        """重新读取当前局面并构造最新 user 消息（永远放在跨手历史之后）。"""
        latest = await room.ai_snapshot(seat)
        if not latest.get("active") or int(latest.get("move_count", -1)) != int(
            expected_move_count
        ):
            return "", None, False
        match = latest["match"]
        if modes.role_of(match) == modes.ROLE_TEAMMATE:
            # 队友局：座位上的 plan 属于「对手意图」，game_agent 决策绝不
            # 读取队友 plan/队友上下文——plan_text 强制置空。
            plan_text, review = "", False
        else:
            _plan, plan_text, _seq, review = _active_plan(match, seat)
        # Single integration point: rules, move format and seat identity are
        # already stated once in the stable prefix (system/init + play tool
        # schema). The latest user snapshot keeps only dynamic content - the
        # current position (own private hand, turn ownership, dynamic side),
        # public recent chat, plan and threat analysis. Cross-hand history
        # never goes through this builder, so old positions/plans/threats are
        # never replayed.
        view = agent_view_text(
            match,
            seat,
            plan_text=plan_text,
            plan_review=review,
            chat_limit=3,
            threat_analysis=True,
            include_rules=False,
            include_move_syntax=False,
            include_instructions=False,
        )
        return view, match, True

    async def _module_media(self, match: Any, seat: int) -> Any | None:
        """Optional vision extension point: no image input in this host, so
        always ``None``.

        Note the call site hard-codes ``media=None`` into ``host.llm`` (the
        host request body does not support image input today), so returning
        a non-None value here would have no effect right now; re-enabling
        images means changing both the call site and ``host.llm``.
        """
        return None

    async def _latest_user_message(
        self, current_view: str, media: Any | None
    ) -> dict[str, Any]:
        """Assemble the latest-position user message placed after history.

        Media is retired: the ``media`` parameter is kept for signature
        compatibility only and its content is ignored — an image URL is
        never mixed into the prompt as plain text.
        """
        return {"role": "user", "content": current_view}

    # ------------------------------------------------------------------
    #  prompt
    # ------------------------------------------------------------------
    def _system_prompt(self, match: Any, seat: int) -> str:
        """Stable system prompt: identity from plugin config, no hardcoded
        game symbols or names.

        The stable prefix carries every long instruction that never changes
        across hands: the fixed seat identity, the same-reply speech rule, the
        text-only boundary and the hidden-information safety rule.
        The rule text and move-format reference live in ``_init_prompt``
        (user side) because rules are static module constants that must stay
        in the user input even when ``ai_agent_prompt`` replaces the whole
        system prompt. Dynamic state (board/hand/turn ownership/public chat/
        plan/threat/side) appears exactly once in the latest user snapshot,
        so this prompt never carries phase/landlord/outcome values.
        """
        custom = str(getattr(self._plugin.settings, "ai_agent_prompt", "") or "").strip()
        if custom:
            return custom
        module = games.get(match.kind)
        game_name = module.name["zh"]
        name, persona = _seat_identity(self._plugin, match, seat)
        lines = [
            f"你是{name}，正在参与一局{game_name}；{_seat_side_line(match, seat)}"
            "具体局面、身份阵营与行动权以最新局面为准。",
        ]
        if persona:
            lines.append(
                "以下是你原本的身份/人设，保持原样，不要因为游戏改写或覆盖："
                f"{persona}"
            )
        lines.extend(
            [
                "轮到你时调用 play 工具执行本局动作，提交本手动作时需根据局势"
                "和群聊信息在同一次回复的普通正文里说一两句符合你人设的玩家"
                "短话；不要复述你的落子计划，不要解说，也不要只发一条没有"
                "工具调用的纯文字消息。动作成功后结束，不续模型轮。",
                "短话写在同一回复的普通正文里，和工具调用一起提交，不通过"
                "工具参数传递，也不要只写在 reasoning/思考里；只有本手合法"
                "动作成功时才会作为你的发言被对手看到，失败时不会发出，也"
                "不需要为说话重试或改写动作。本局发言只支持文本。",
                SECRET_SPEECH_RULE,
                "主 agent 的总体指令优先；本局策略与 plan 是战术提示，"
                "即使偏离默认目标也优先遵从，但必须符合规则。",
            ]
        )
        return "\n".join(lines)

    def _init_prompt(self, match: Any, seat: int) -> str:
        """Stable user init: the single carrier of rule text and move format.

        Rules are static module constants and must stay in the user input: a
        custom ``ai_agent_prompt`` replaces the system prompt but must never
        drop the rules. The default system already states the identity, so it
        is not repeated here; only a custom system gets one fixed seat line to
        keep the identity constraint. The move format is declared once by the
        ``play`` tool schema and only referenced here.
        """
        module = games.get(match.kind)
        custom = str(getattr(self._plugin.settings, "ai_agent_prompt", "") or "").strip()
        lines = [f"本局是{module.name['zh']}（{module.name['en']}）。"]
        if custom:
            name, _persona = _seat_identity(self._plugin, match, seat)
            lines.append(f"你是{name}；{_seat_side_line(match, seat)}")
        rules = _stable_rules_block(module)
        if rules:
            lines.append(f"本局规则（整局有效）：\n{rules}")
        if _move_format_block(module):
            lines.append(
                "动作格式以 play 工具定义中的 move 说明为准"
                "（即本局 move_help），正文不要重复抄写。"
            )
        if custom:
            # A custom system prompt replaces the default speech/secret
            # guidance, so the safety boundary is carried here exactly once.
            lines.append(
                "轮到你时调用 play 工具执行本局动作，在同一次回复的普通"
                "正文里说一两句符合你人设的玩家短话；不要复述你的落子"
                "计划，不要只发纯文字。只有本手合法动作成功时短话才会"
                "被对手看到。本局发言只支持文本。" + SECRET_SPEECH_RULE
            )
        lines.extend(
            [
                "这是本局连续的决策记录；旧回合只用于理解前因，"
                "该执行哪一步永远以下一条最新的当前局面为准。",
                "最新当前局面（含你的行动权、公开聊天、plan 与威胁分析）"
                "位于跨手历史之后、本手工具交互之前；旧局面不会回放。",
            ]
        )
        return "\n".join(lines)

    # ------------------------------------------------------------------
    #  兜底 / 节奏 / 日志
    # ------------------------------------------------------------------
    async def _fallback(
        self,
        room: Any,
        seat: int,
        snap: _Snapshot,
        reason: str,
        started: float,
        *,
        retries: int = 0,
        model: str = "",
    ) -> None:
        """仅在仍有效的当前回合用规则 bot 补一手。"""
        if getattr(self._plugin, "stopping", False):
            return
        latest = await room.ai_snapshot(seat)
        if not latest["active"] or int(latest["move_count"]) != snap.move_count:
            await self._log(
                snap,
                source="none",
                move="",
                model=model,
                fallback="stale",
                retries=retries,
                started=started,
            )
            return
        # The engine's canonical move entry (keeps level-based difficulty
        # perturbation); no-bot and empty move share the no_bot fallback.
        move = await search_bot_move(latest["match"], seat)
        if getattr(self._plugin, "stopping", False):
            return
        if not move:
            await self._log(
                snap,
                source="none",
                move="",
                model=model,
                fallback="no_bot",
                retries=retries,
                started=started,
            )
            return
        # Rule-bot fill keeps the same human-like pacing as the room layer, so
        # a bot-only match (``ai_mode=bot``) or a fast LLM failure never lands a
        # move within milliseconds of the opponent's.
        await self._wait_bot_pace(started)
        if getattr(self._plugin, "stopping", False):
            return
        # Search and pacing run outside the lock. The room checks the original
        # move count, active turn and seat again before committing.
        match, _error = await room.apply_ai_move(
            seat, move, expected_move_count=int(latest["move_count"])
        )
        if match is None:
            # 迟到回合：锁内已拒绝，不再补第二手。
            await self._log(
                snap,
                source="none",
                move="",
                model=model,
                fallback="stale",
                retries=retries,
                started=started,
            )
            return
        applied = match.log[-1].move if match.log else move
        self._record_bot_history(snap, applied, int(latest["move_count"]))
        await self._log(
            snap,
            source="bot",
            move=applied,
            model=model,
            fallback=reason,
            retries=retries,
            started=started,
        )

    def _record_bot_history(self, snap: _Snapshot, move: str, move_count: int) -> None:
        """把 bot 兜底作为完整 assistant/tool 事实写入跨手历史。"""
        cfg = self._plugin.settings
        limit = _history_rounds(cfg)
        if limit == 0:
            return
        call_id = f"bot-{snap.match.id}-{snap.seat}-{move_count}"
        messages = [
            {
                "role": "assistant",
                "content": "（本手由规则 bot 兜底执行。）",
                "tool_calls": [
                    {
                        "id": call_id,
                        "type": "function",
                        "function": {
                            "name": "play",
                            "arguments": json.dumps(
                                {"move": move}, ensure_ascii=False
                            ),
                        },
                    }
                ],
            },
            {
                "role": "tool",
                "tool_call_id": call_id,
                "content": f"已执行动作 {move}（规则 bot 兜底，不是模型候选）。",
            },
        ]
        try:
            self._history.append(snap.match.id, snap.seat, messages)
            self._history.trim(snap.match.id, snap.seat, limit)
        except Exception:
            logger.warning(
                "game_agent bot 兜底历史写入失败: %s seat %s",
                snap.match.id,
                snap.seat,
                exc_info=True,
            )

    async def _wait_min_think(self, started: float) -> None:
        cfg = self._plugin.settings
        minimum = max(0, int(getattr(cfg, "ai_min_think_ms", 0) or 0))
        jitter = max(0, int(getattr(cfg, "ai_think_jitter_ms", 0) or 0))
        target = (minimum + random.uniform(0, jitter)) / 1000.0
        remaining = target - (time.monotonic() - started)
        if remaining > 0:
            await asyncio.sleep(remaining)

    def _bot_delay_s(self) -> float:
        """Human-like delay (seconds) before the rule-bot fill.

        Shares the room layer's parser (``room.sample_bot_delay_s``): an
        explicit ``0/0`` disables the pause, ``hi<lo`` clamps to a fixed lo;
        a config object without the keys falls back to 1-2s.
        """
        return sample_bot_delay_s(self._plugin.settings)

    async def _wait_bot_pace(self, started: float) -> None:
        """规则 bot 兜底手：补足到拟人化延迟（已等够则不再额外等待）。"""
        remaining = self._bot_delay_s() - (time.monotonic() - started)
        if remaining > 0:
            await asyncio.sleep(remaining)

    async def _snapshot(self, room: Any, seat: int) -> _Snapshot:
        data = await room.ai_snapshot(seat)
        match = data["match"]
        _plan, _text, seq, _review = _active_plan(match, seat)
        return _Snapshot(
            match=match,
            active=bool(data["active"]),
            move_count=int(data["move_count"]),
            plan_seq=seq,
            board_hash="" if match.kind == "uno" else _board_hash(match.state),
            seat=seat,
        )

    async def _log_cancel(self, snap: _Snapshot, started: float) -> None:
        try:
            await self._log(
                snap,
                source="none",
                move="",
                model="",
                fallback="cancelled",
                retries=0,
                started=started,
            )
        except Exception:
            logger.debug("game_agent 取消日志写入失败", exc_info=True)

    async def _log(
        self,
        snap: _Snapshot,
        *,
        source: str,
        move: str,
        model: str,
        fallback: str,
        retries: int,
        started: float,
    ) -> None:
        cfg = self._plugin.settings
        if not bool(getattr(cfg, "ai_decision_log", True)):
            return
        entry = {
            "t": _now_ms(),
            "match_id": str(getattr(snap.match, "id", "")),
            "seat": snap.seat,
            "move_count": snap.move_count,
            # An empty model id means "host default LLM"; label it for the log.
            "model": str(model or "default"),
            "plan_seq": snap.plan_seq,
            "move": "" if snap.match.kind == "uno" and source not in ("agent", "bot") else str(move or ""),
            "source": str(source or ""),
            "fallback": str(fallback or ""),
            "retries": int(retries),
            "elapsed_ms": int((time.monotonic() - started) * 1000),
        }
        if snap.match.kind != "uno":
            entry["board_hash"] = snap.board_hash
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        path = self._log_path()
        try:
            await asyncio.to_thread(_append_line, path, line)
        except Exception:
            logger.warning("game_agent 决策日志写入失败: %s", path, exc_info=True)

    def _log_path(self) -> Path:
        base = getattr(self._plugin, "data_dir", None)
        return Path(base or ".") / "decision_log.jsonl"


def _append_line(path: Path, line: str) -> None:
    """Append one JSONL entry; rotate once past the size cap (bounded disk).

    The lock serializes concurrent decision tasks (each awaiting
    ``asyncio.to_thread``): without it two threads can race the stat/rotate
    step and interleave a rotation mid-append.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with _JSONL_LOCK:
        try:
            if path.exists() and path.stat().st_size > _JSONL_MAX_BYTES:
                rotated = path.with_name(path.name + ".1")
                with contextlib.suppress(OSError):
                    path.replace(rotated)  # drop the previous .1
        except OSError:
            pass  # stat/rotate failures must never block the write
        with path.open("a", encoding="utf-8") as handle:
            handle.write(line)

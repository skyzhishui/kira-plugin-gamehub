"""对局模式选项（S2-S4）：``role`` / ``driver`` / ``difficulty`` / ``delegation``。

把「game_agent 在这局里的身份、对手由谁驱动、难度、人类座位是否委托」建模为
**随对局快照持久化的模式选项**（``Match.mode_options``），旧数据（无选项
行）按座位构成做合理回填，行为与历史完全一致：

- 旧 ``ai`` 座位局 → ``{mode: nori, role: opponent, driver: agent}``：
  继续由 ``game_agent`` 驱动该座位走子（S2 之前的行为）；
- 旧 ``bot`` 座位局 → ``{mode: bot, role: teammate, driver: bot, difficulty: easy}``：
  纯规则陪练 + game_agent 队友视角发言（与历史一致）。

新开局默认 ``{mode: nori, driver: turn}``：禁用 game_agent 对手驱动，人类
每手合法落子触发**强制行动通知**，宿主主 agent 在回复回合内用会话级临时 ``play``
工具出招（S2）；``bot`` 模式下宿主主 agent 是队友（只发言不落子），对手 ``advanced``
由 game_agent 驱动、``easy`` 仅规则 bot（S3）；``bot`` 模式可把人类座位
持久化委托给宿主主 agent 代走（S4）。

纪律：

- 座位 kind 沿用引擎内部名（``human``/``ai``/``bot``），不在任何文案里
  露出「AI」字样；宿主主 agent 座位的显示名仍是宿主名，bot 座位是陪练名；
- 本模块是纯函数（不依赖房间层/引擎状态），供 main/room/talk/judge/
  context/tools/web_api 共用；
- 未知的选项键/取值一律归一到安全默认，绝不让坏数据炸掉读取路径。
- Explicit write entry points (``strict=True``, new matches) still raise
  ``ValueError`` for an invalid dou-dizhu lineup; read paths (``options_of``,
  including already-persisted bad lineups) normalise with ``strict=False``: no
  exception, but not silent either — one warning is logged and the
  default/inferable lineup is used.
"""

from __future__ import annotations

import logging
from typing import Any

# Standalone stdlib logger: this module is imported by host-independent tests
# and by the engine-facing read paths, so it must not require the host package.
logger = logging.getLogger(__name__)

# 模式：对宿主主 agent 本人（S2 行动回合） / 对陪练（宿主主 agent 队友视角）
MODE_NORI = "nori"
MODE_BOT = "bot"

# 宿主主 agent 角色：opponent=对手（S2）；teammate=队友（S3/S4，不落子，委托时除外）
ROLE_OPPONENT = "opponent"
ROLE_TEAMMATE = "teammate"

# 对手座位驱动：turn=行动通知回合（S2）；agent=game_agent（旧/S3 advanced）；
# bot=规则 bot（S3 easy / 引擎兜底）
DRIVER_TURN = "turn"
DRIVER_AGENT = "agent"
DRIVER_BOT = "bot"

# 外部席位驱动（§6.4 契约预留）：本批不进入有效取值，归一函数遇到时明确报错，
# 入口与持久化数据都不能悄悄落到误驱动。
DRIVER_EXTERNAL_HUMAN = "external_human"
DRIVER_EXTERNAL_AI = "external_ai"
_EXTERNAL_DRIVERS = (DRIVER_EXTERNAL_HUMAN, DRIVER_EXTERNAL_AI)

# 难度：nori 模式固定 standard；bot 模式 easy（纯 bot）/ advanced（game_agent）
DIFF_STANDARD = ""
DIFF_EASY = "easy"
DIFF_ADVANCED = "advanced"

# 选项白名单（读取时归一）
_MODES = (MODE_NORI, MODE_BOT)
_DRIVERS = (DRIVER_TURN, DRIVER_AGENT, DRIVER_BOT)
_DIFFS = (DIFF_STANDARD, DIFF_EASY, DIFF_ADVANCED)
LEVELS = ("beginner", "intermediate", "advanced")

# 全席位对齐（含人类），绝不以 kind=ai 猜测宿主主 agent 身份。
LINEUPS = {
    "nori_agent": ["human", "turn", "agent"],
    "nori_bot": ["human", "turn", "bot"],
    "agent_bot": ["human", "agent", "bot"],
    "bot_bot": ["human", "bot", "bot"],
}

# New matches and unknown data both fall back to this lineup (the single
# "room host + action-notification turn" default).
DEFAULT_LINEUP = "nori_agent"

# Persisted bad lineups are warned about only once, so reading options does not
# spam the log every time.
_warned_lineups: set[str] = set()


def _lineup_from_seats(seat_list: list[Any]) -> str | None:
    """Best-effort lineup recovery from the actual seat kinds.

    Dou-dizhu seats are built from the lineup's drivers (``bot`` driver ->
    ``bot`` seat kind, any other -> ``ai``), so the kind sequence identifies
    most lineups. ``["human", "ai", "bot"]`` is ambiguous (``nori_bot`` and
    ``agent_bot`` share it); it resolves to ``nori_bot`` — the host stays the
    active player and the practice seat is the opponent, which keeps a running
    game playable instead of silently handing the host seat to the assistant.
    """
    kinds = [str(getattr(seat, "kind", "")) for seat in seat_list]
    if len(kinds) != 3 or kinds[0] != "human":
        return None
    if kinds[1:] == ["bot", "bot"]:
        return "bot_bot"
    if kinds[1:] == ["ai", "ai"]:
        return "nori_agent"
    if kinds[1:] == ["ai", "bot"]:
        return "nori_bot"
    return None


def _table_options(raw: Any, *, seats: Any = None, strict: bool = True) -> dict[str, Any]:
    source = raw if isinstance(raw, dict) else {}
    lineup = source.get("lineup", DEFAULT_LINEUP)
    if not isinstance(lineup, str) or lineup not in LINEUPS:
        seat_list = _seats_of(seats)
        fallback = _lineup_from_seats(seat_list) or DEFAULT_LINEUP
        if strict:
            raise ValueError("不支持的斗地主阵容")
        # Persisted bad lineup: normalise to a playable default, never crash a
        # read path. Bound the diagnostic and never stringify malformed objects.
        label = repr(lineup[:80]) if isinstance(lineup, str) else f"<{type(lineup).__name__}>"
        lineage = f"{label}->{fallback}"
        if lineage not in _warned_lineups:
            if len(_warned_lineups) >= 256:
                _warned_lineups.clear()
            _warned_lineups.add(lineage)
            logger.warning("斗地主阵容 %s 非法，按 %s 读取", label, fallback)
        lineup = fallback
    drivers = list(LINEUPS[lineup])
    nori = next((i for i, driver in enumerate(drivers) if driver == "turn"), None)
    coach = nori is None
    return {
        "schema": 2,
        "lineup": lineup,
        "seat_drivers": drivers,
        "nori_seat": nori,
        "nori_role": "coach" if coach else "player",
        "mode": MODE_BOT if coach else MODE_NORI,
        "role": ROLE_TEAMMATE if coach else ROLE_OPPONENT,
        "driver": (
            DRIVER_TURN if not coach
            else DRIVER_AGENT if "agent" in drivers else DRIVER_BOT
        ),
        "difficulty": (
            DIFF_ADVANCED if coach and "agent" in drivers
            else DIFF_EASY if coach else DIFF_STANDARD
        ),
        "delegation": source.get("delegation") is True and coach,
    }


# ── 席位预设（能力声明，§6.1） ────────────────────────────────────────
#
# 游戏模块可声明 ``seat_presets``（``{id: spec}``）替代单 ``driver`` 模型：
# 每个预设给出固定座位数与全席驱动列表（``human``/``turn``/``agent``/``bot``），
# 以及宿主主 agent 的身份位（``nori_seat``/``nori_role``）与顶层
# ``mode``/``driver``/``difficulty``。spec 支持 dict 或对象属性两种形态；
# 未声明/非法条目直接忽略（无预设游戏保持原路径，零回归）。


def seat_presets_of(module: Any) -> dict[str, dict[str, Any]]:
    """模块声明的席位预设表（空 dict = 该游戏走原 mode/driver 路径）。"""
    raw = getattr(module, "seat_presets", None)
    if not isinstance(raw, dict) or not raw:
        return {}
    table: dict[str, dict[str, Any]] = {}
    for pid, spec in raw.items():
        if not isinstance(pid, str) or not pid:
            continue
        drivers = (
            spec.get("seat_drivers") if isinstance(spec, dict)
            else getattr(spec, "seat_drivers", None)
        )
        if not isinstance(drivers, list) or not drivers:
            continue
        if isinstance(spec, dict):
            table[pid] = spec
        else:
            table[pid] = {
                key: getattr(spec, key, None)
                for key in (
                    "players", "seat_drivers", "nori_seat", "nori_role",
                    "mode", "driver", "difficulty",
                )
            }
    return table


def default_seat_preset(
    table: dict[str, dict[str, Any]], total: int, *, mode: str = ""
) -> str:
    """单点默认预设选择（§0.9）：先按人数筛，再按模式偏好取一个。

    返回 "" 表示该人数没有可用预设（由调用方报可读错误）。同一人数有
    多个预设时，``mode=bot``（陪练/队友局）优先取 bot 模式预设，其余
    优先取 nori 模式预设；都不命中按声明顺序取第一个。
    """
    candidates = [
        (pid, spec)
        for pid, spec in table.items()
        if int(spec.get("players") or 0) == int(total)
    ]
    if not candidates:
        return ""
    wanted = MODE_BOT if mode == MODE_BOT else MODE_NORI
    for pid, spec in candidates:
        if spec.get("mode") == wanted:
            return pid
    return candidates[0][0]


# Persisted bad preset data is warned about only once per lineage, mirroring
# the dou-dizhu lineup recovery discipline.
_warned_presets: set[str] = set()


def _preset_warn_once(lineage: str) -> None:
    if lineage in _warned_presets:
        return
    if len(_warned_presets) >= 256:
        _warned_presets.clear()
    _warned_presets.add(lineage)
    logger.warning("席位预设数据非法，按 %s 读取", lineage)


def _preset_result(
    spec: dict[str, Any],
    preset_id: str,
    source: dict[str, Any],
) -> dict[str, Any]:
    """把白名单预设 spec 归一为 schema:2 模式选项。

    seat_drivers/nori_seat/mode/driver/difficulty **只来自服务端白名单
    预设声明**；客户端不得指定驱动（冗余字段由
    ``_preset_redundancy_conflict`` 逐字核对）。
    """
    seat_drivers = [str(d) for d in spec["seat_drivers"]]
    nori_seat = spec.get("nori_seat")
    nori_role = _option_text(spec.get("nori_role"))
    mode = str(spec.get("mode") or MODE_NORI)
    driver = str(spec.get("driver") or "")
    difficulty = str(spec.get("difficulty") or DIFF_STANDARD)
    if mode not in _MODES:
        mode = MODE_NORI
    if nori_role not in ("player", "coach"):
        nori_role = "player" if nori_seat is not None else "coach"
    return {
        "schema": 2,
        "preset": preset_id,
        "seat_drivers": seat_drivers,
        "nori_seat": nori_seat,
        "nori_role": nori_role,
        "mode": mode,
        "role": ROLE_OPPONENT if nori_role == "player" else ROLE_TEAMMATE,
        "driver": driver,
        "difficulty": difficulty,
        "delegation": source.get("delegation") is True and mode == MODE_BOT,
    }


def _preset_redundancy_conflict(
    preset_id: str, spec: dict[str, Any], source: dict[str, Any]
) -> str:
    """冗余驱动字段与白名单预设声明逐项核对（§6.3）。

    预设游戏的 seat_drivers/nori_seat 由**服务端**从白名单预设派生；payload
    若额外携带这些字段，必须与预设声明逐字一致才被接受——不能由客户端
    任意指定驱动。返回冲突说明（空串=一致或缺省）。
    """
    declared_drivers = [str(d) for d in spec["seat_drivers"]]
    raw_drivers = source.get("seat_drivers")
    if isinstance(raw_drivers, list) and [str(d) for d in raw_drivers] != declared_drivers:
        return f"seat_drivers 与预设 {preset_id} 的白名单声明不一致"
    if "players" in source:
        raw_players = source.get("players")
        declared_players = int(spec.get("players") or 0)
        if isinstance(raw_players, bool) or not isinstance(raw_players, int) or (
            raw_players <= 0 or raw_players != declared_players
        ):
            return f"预设 {preset_id} 是 {declared_players} 人阵容，与请求人数不一致"
    if "nori_seat" in source:
        raw_nori_seat = source.get("nori_seat")
        declared_nori_seat = spec.get("nori_seat")
        valid = raw_nori_seat is None or (
            isinstance(raw_nori_seat, int) and not isinstance(raw_nori_seat, bool)
        )
        if not valid or raw_nori_seat != declared_nori_seat:
            return f"nori_seat 与预设 {preset_id} 的白名单声明不一致"
    if "nori_role" in source:
        raw_role = _option_text(source.get("nori_role"))
        declared_role = _option_text(spec.get("nori_role")) or (
            "player" if spec.get("nori_seat") is not None else "coach"
        )
        if raw_role != declared_role:
            return f"nori_role 与预设 {preset_id} 的白名单声明不一致"
    return ""


def _preset_options(
    source: dict[str, Any],
    *,
    table: dict[str, dict[str, Any]],
    seats: Any,
    strict: bool,
) -> dict[str, Any]:
    """席位预设游戏的模式选项归一（schema:2，含 ``preset``/全席驱动）。

    输入以白名单预设为唯一驱动来源：``preset``（预设 id）直接解析；旧
    冗余载荷只带 ``seat_drivers`` 时必须**精确命中唯一**白名单预设，否则
    报错——不保留自定义驱动路径（任意内部驱动可伪造多 ``turn`` 死座）。
    冗余 ``players``/``nori_seat``/``nori_role`` 与预设声明不一致同样报错；
    显式 ``players`` 非法（bool/字符串/≤0）或与实际座位数冲突不悄悄回退。
    ``external_human``/``external_ai`` 明确报错（§6.4）。``strict=True``
    （新开局写入路径）对非法输入抛 ``ValueError``；``strict=False``（读取
    路径）按**实际 seats** 恢复同人数预设并告警；没有对应预设时仍可读取
    对局，但不指派驱动或授权。
    """
    seat_list = _seats_of(seats)
    explicit_players = "players" in source
    raw_players = source.get("players")
    players_valid = (
        isinstance(raw_players, int)
        and not isinstance(raw_players, bool)
        and raw_players > 0
    )
    if explicit_players and not players_valid:
        # 显式非法人数：写入拒绝；读取路径告警后按实际座位数读取。
        if strict:
            raise ValueError("players 必须是正整数")
        _preset_warn_once("players 非法->按实际座位数读取")
    players = raw_players if players_valid else len(seat_list)
    if players_valid and seats is not None and len(seat_list) != players:
        # 显式人数与实际座位数冲突：写入拒绝；读取以实际 seats 为准。
        if strict:
            raise ValueError(f"players={players} 与实际座位数 {len(seat_list)} 不符")
        _preset_warn_once(f"players 与实际座位数不符({players}->{len(seat_list)})")
        players = len(seat_list)
    mode_hint = _option_text(source.get("mode"))

    def reject(message: str) -> dict[str, Any]:
        if strict:
            raise ValueError(message)
        # 读路径兜底：实际座位数优先（persisted 数据必须按真实 seats 派生）。
        count = len(seat_list) if seats is not None else players
        preset_id = default_seat_preset(
            {pid: spec for pid, spec in table.items() if len(spec["seat_drivers"]) == count},
            count, mode=mode_hint,
        )
        if preset_id:
            _preset_warn_once(f"{message}->{preset_id}")
            return _preset_result(table[preset_id], preset_id, source)
        _preset_warn_once(f"{message}->无 {count or '未知'} 人预设，仅读取对局")
        return {"schema": 2, "preset": "", "driver": "", "nori_seat": None, "delegation": False}

    def check(spec: dict[str, Any], preset_id: str) -> str:
        problem = _preset_redundancy_conflict(preset_id, spec, source)
        if problem:
            return problem
        if seats is not None and (
            len(seat_list) != len(spec["seat_drivers"])
            or len(seat_list) != int(spec.get("players") or 0)
        ):
            return f"预设 {preset_id} 与实际座位数不符"
        return ""

    raw_drivers = source.get("seat_drivers")
    if "seat_drivers" in source and not isinstance(raw_drivers, list):
        return reject("seat_drivers 必须是列表")

    requested = _option_text(source.get("preset"))
    if requested:
        spec = table.get(requested)
        if spec is None:
            return reject(f"不支持的席位预设：{requested}")
        problem = check(spec, requested)
        if problem:
            return reject(problem)
        return _preset_result(spec, requested, source)

    if isinstance(raw_drivers, list):
        drivers = [_option_text(d) for d in raw_drivers]
        if any(d in _EXTERNAL_DRIVERS for d in drivers):
            return reject("外部席位接入尚未开放")
        if not drivers or any(d not in ("human", *_DRIVERS) for d in drivers):
            return reject("座位驱动列表非法")
        # 白名单唯一匹配：旧冗余载荷（只带 seat_drivers、无 preset id）精确
        # 解析回预设；不匹配任何预设（含多 ``turn`` 伪造等任意内部驱动）
        # 一律拒绝，绝不保留自定义驱动路径。
        matches = [
            pid
            for pid, spec in table.items()
            if [str(d) for d in spec["seat_drivers"]] == drivers
        ]
        if len(matches) > 1:
            return reject("座位驱动列表命中多个白名单预设，请显式指定 preset")
        if not matches:
            return reject("座位驱动列表不匹配任何白名单预设")
        problem = check(table[matches[0]], matches[0])
        if problem:
            return reject(problem)
        return _preset_result(table[matches[0]], matches[0], source)

    preset_id = default_seat_preset(table, players or 0, mode=mode_hint)
    if not preset_id:
        return reject(f"没有支持 {players or '未知'} 人的席位预设")
    problem = check(table[preset_id], preset_id)
    if problem:
        return reject(problem)
    return _preset_result(table[preset_id], preset_id, source)


def seat_driver_of(match: Any, seat: int) -> str:
    options = options_of(match)
    drivers = options.get("seat_drivers")
    if isinstance(drivers, list) and 0 <= seat < len(drivers):
        return drivers[seat]
    seats = _seats_of(match)
    if 0 <= seat < len(seats):
        kind = getattr(seats[seat], "kind", "")
        if kind in ("human", "bot"):
            return kind
    if options.get("preset") == "":
        # The room drive task catches this before invoking an arbitrary agent.
        raise ValueError("没有与实际座位数匹配的席位预设，无法指派驱动")
    return str(options["driver"])


def nori_seat_index(match: Any) -> int | None:
    options = options_of(match)
    if "nori_seat" in options:
        return options["nori_seat"]
    return ai_seat_index(match) if options["mode"] == MODE_NORI else None


def _seats_of(match_or_seats: Any) -> list[Any]:
    """座位列表：接受 match 对象、座位列表或 ``{"seats": [...]}`` 字典。"""
    if match_or_seats is None:
        return []
    if isinstance(match_or_seats, dict):
        match_or_seats = match_or_seats.get("seats")
    if isinstance(match_or_seats, (list, tuple)):
        return list(match_or_seats)
    try:
        return list(getattr(match_or_seats, "seats", None) or [])
    except TypeError:
        return []


def _has_kind(seats: list[Any], kind: str) -> bool:
    return any(getattr(s, "kind", "") == kind for s in seats)


def _option_text(value: Any) -> str:
    # Do not stringify malformed option values, which may be nested JSON.
    return value.strip().lower() if isinstance(value, str) else ""


def _game_module(kind: str | None) -> Any:
    """Resolve optional capabilities without requiring a loaded registry."""
    text = str(kind or "").strip().lower()
    if not text:
        return None
    try:
        from .engine.games import maybe_get
    except ImportError:
        # Standalone tests import this module as a top-level module (no package).
        try:
            from engine.games import maybe_get
        except Exception:  # noqa: BLE001 - 引擎未就绪按无能力处理
            return None
    except Exception:  # noqa: BLE001 - 引擎未就绪按无能力处理
        return None
    try:
        return maybe_get(text)
    except Exception:  # noqa: BLE001 - 注册表异常按无能力处理
        return None


def normalize_mode_options(
    raw: Any = None,
    *,
    seats: Any = None,
    kind: str | None = None,
    strict: bool = True,
) -> dict[str, Any]:
    """把任意输入归一为规范模式选项（dict，可 JSON 持久化）。

    ``raw`` 为空（旧数据/未指定）时按座位构成推断；给了 ``raw`` 则逐键
    校验，缺驱动时按 ``kind`` 决定默认。**kind 划界（按游戏能力声明）**：

    - 模块声明 ``supports_turn_driver=True``：legacy
      （无选项行）的 ai 座位局迁移为 ``driver=turn``（用户口径「与宿主主 agent 对战
      不再有 game_agent 参与」，重启后既有 active 局即得新语义）；新开局
      缺驱动同样默认 turn；
    - 其他/未知 kind：保持通用旧行为——legacy 回填 ``agent``，缺驱动保守
      ``agent``，绝不把棋类的 S2 角色/触发器外溢到未来游戏。

    座位构成（``seats``）只在推断时使用。

    模块声明 ``seat_presets``（席位预设，如飞行棋）时走 ``_preset_options``：
    输出 schema:2 的 ``preset``/``seat_drivers``/``nori_seat``/``nori_role``，
    顶层 ``mode``/``driver``/``difficulty`` 从 ``seat_drivers[1]``（或预设
    声明）派生；``external_human``/``external_ai`` 明确报错。

    ``strict=True`` rejects invalid lineups and seat presets on writes.
    ``False`` recovers a usable default where possible and otherwise leaves a
    preset match unassigned so it remains readable without guessing drivers.
    """
    if kind == "doudizhu":
        return _table_options(raw, seats=seats, strict=strict)
    seat_list = _seats_of(seats)
    has_bot = _has_kind(seat_list, "bot")
    has_ai = _has_kind(seat_list, "ai")
    source = raw if isinstance(raw, dict) and raw else None
    module = _game_module(kind)
    # 席位预设游戏（能力声明，§6.1）：按 preset/seat_drivers 归一，
    # 不走单一 driver 模型；无预设的游戏保持原路径。
    presets = seat_presets_of(module)
    if presets:
        return _preset_options(source or {}, table=presets, seats=seats, strict=strict)
    # S2（turn 驱动/行动通知回合）按能力声明生效，不写死具体棋种。
    s2_kind = bool(getattr(module, "supports_turn_driver", False))

    raw_mode = _option_text((source or {}).get("mode"))
    if raw_mode not in (MODE_NORI, MODE_BOT):
        # 旧数据回填：bot 座位局是陪练局；ai 座位局是宿主主 agent 局。
        raw_mode = MODE_BOT if (has_bot and not has_ai) else MODE_NORI
    mode = raw_mode

    role = ROLE_OPPONENT if mode == MODE_NORI else ROLE_TEAMMATE

    raw_diff = _option_text((source or {}).get("difficulty"))
    if raw_diff not in _DIFFS:
        raw_diff = ""

    raw_driver = _option_text((source or {}).get("driver"))
    if raw_driver not in _DRIVERS:
        # 缺驱动：
        # - legacy（无选项行）：ai 座位局按历史行为回退——**声明
        #   supports_turn_driver 的棋种迁移为 turn**（S2 语义），其他 kind
        #   保守 agent；bot 局回退 bot；
        # - 非 legacy（部分写入）：声明能力的棋种默认 turn；其他 kind 保守
        #   agent（bot 局按显式难度推导 advanced=agent / easy=bot）。
        if mode == MODE_BOT:
            raw_driver = (
                DRIVER_AGENT if raw_diff == DIFF_ADVANCED else DRIVER_BOT
            )
        elif s2_kind:
            raw_driver = DRIVER_TURN
        else:
            raw_driver = DRIVER_AGENT
    driver = raw_driver
    if mode == MODE_NORI and driver == DRIVER_BOT:
        # nori 模式没有规则 bot 对手座位；防御归一到 turn。
        driver = DRIVER_TURN
    if mode == MODE_BOT and driver == DRIVER_TURN:
        # bot 模式的对手座位不由行动通知回合驱动（宿主主 agent 是队友）。
        driver = DRIVER_BOT

    if mode == MODE_NORI:
        difficulty = DIFF_STANDARD
    elif driver == DRIVER_AGENT:
        difficulty = DIFF_ADVANCED
    else:
        difficulty = DIFF_EASY
    if mode == MODE_BOT and raw_diff in (DIFF_EASY, DIFF_ADVANCED):
        # 显式难度与驱动一致才保留（冗余校验以驱动为准）。
        if driver == DRIVER_AGENT and raw_diff == DIFF_ADVANCED:
            difficulty = DIFF_ADVANCED
        if driver == DRIVER_BOT and raw_diff == DIFF_EASY:
            difficulty = DIFF_EASY
    delegation = bool((source or {}).get("delegation")) and mode == MODE_BOT

    result = {
        "mode": mode,
        "role": role,
        "driver": driver,
        "difficulty": difficulty,
        "delegation": delegation,
    }
    level = (source or {}).get("level")
    if getattr(module, "supports_levels", False):
        result["level"] = level if level in LEVELS else "intermediate"
    elif module is None and level in LEVELS:
        # Preserve a valid persisted value if the game cannot be resolved yet.
        result["level"] = level
    return result


def options_of(match: Any) -> dict[str, Any]:
    """读对局的规范模式选项（``Match.mode_options``；缺失按旧数据回填）。

    kind 从对局本身读取：legacy 且模块声明 ``supports_turn_driver``（如
    gomoku/reversi）的 ai 座位局迁移为 turn（S2 语义，重启恢复即得新行为）；
    其他 kind 保守保持 agent/bot 历史行为。

    An already-persisted invalid dou-dizhu lineup is normalised here (warning
    + playable default); a read path never raises.
    """
    raw = getattr(match, "mode_options", None)
    return normalize_mode_options(
        raw,
        seats=match,
        kind=getattr(match, "kind", None),
        strict=False,
    )


def mode_of(match: Any) -> str:
    return str(options_of(match).get("mode") or MODE_NORI)


def role_of(match: Any) -> str:
    return str(options_of(match).get("role") or ROLE_OPPONENT)


def driver_of(match: Any) -> str:
    options = options_of(match)
    return "" if options.get("preset") == "" else str(options.get("driver") or DRIVER_AGENT)


def difficulty_of(match: Any) -> str:
    return str(options_of(match).get("difficulty") or DIFF_STANDARD)


def delegation_of(match: Any) -> bool:
    return bool(options_of(match).get("delegation"))


def is_directed(match: Any) -> bool:
    """是否由「行动通知回合」驱动（S2）。

    directed 局的走子通知、watchdog 与 play 授权全部归 TurnDirector 所有，
    table_talk / notice judge / game_agent 驱动必须跳过。
    """
    return driver_of(match) == DRIVER_TURN


def is_delegated(match: Any) -> bool:
    """人类座位是否处于持久化委托状态（S4；仅 teammate 模式）。"""
    return delegation_of(match)


def human_seat_index(match: Any) -> int | None:
    for index, seat in enumerate(_seats_of(match)):
        if getattr(seat, "kind", "") == "human":
            return index
    return None


def ai_seat_index(match: Any) -> int | None:
    for index, seat in enumerate(_seats_of(match)):
        if getattr(seat, "kind", "") == "ai":
            return index
    return None


def bot_seat_index(match: Any) -> int | None:
    for index, seat in enumerate(_seats_of(match)):
        if getattr(seat, "kind", "") == "bot":
            return index
    return None


def opponent_seat_index(match: Any) -> int | None:
    """对手座位：human 座位之外的非 human 座位（ai 或 bot）。"""
    human = human_seat_index(match)
    for index, seat in enumerate(_seats_of(match)):
        if index == human:
            continue
        if getattr(seat, "kind", "") in ("ai", "bot"):
            return index
    return None


def last_mover(match: Any, event: Any = None) -> int:
    """The seat that actually made the latest move.

    The event's ``seat`` is the seat that **initiated the action**; the rule
    practice seat's reply may already have been filled in by the engine within
    the same apply (a pure engine call), or it may be played by the room layer
    in a separate apply afterwards. In both shapes the latest log entry is the
    truly latest move, so notification triggering and viewpoint attribution
    always follow the latest log; with an empty log we fall back to the event
    seat.
    """
    log = getattr(match, "log", None) or ()
    if log:
        try:
            return int(getattr(log[-1], "seat", -1))
        except (TypeError, ValueError):
            pass
    try:
        return int(event.get("seat", -1))
    except (TypeError, ValueError, AttributeError):
        return -1


def trigger_seat(match: Any, event: Any = None) -> int:
    """评论触发判据用的座位（角色感知）。

    - Teammate matches: the true latest move (the practice seat's reply may be
      inlined by the engine or land in a separate apply by the room layer; the
      event seat is always the seat that initiated the apply, so it cannot show
      whether the practice seat has replied yet);
    - Opponent matches (incl. legacy): follow the event seat (consistent with
      the historical criterion; in opponent matches the ai seat's move event
      carries the real seat, and there is no inlined reply).
    """
    if role_of(match) == ROLE_TEAMMATE:
        return last_mover(match, event)
    try:
        return int(event.get("seat", -1))
    except (TypeError, ValueError, AttributeError):
        return last_mover(match, event)


def is_wanted_trigger(match: Any, mover: int) -> bool:
    """该局的评论触发是否落在 mover 上（角色感知）。

    - 对手局（宿主主 agent 参战）：人类落子触发（人类应手后轮到宿主主 agent/评论）；
    - 队友局：对手应手触发（宿主主 agent 站人类一边，评论对手的回应）。
    终局/开局由调用方单独放行，不经过本判据。
    """
    seats = _seats_of(match)
    if not (0 <= mover < len(seats)):
        return False
    mover_kind = getattr(seats[mover], "kind", "")
    if role_of(match) == ROLE_TEAMMATE:
        return mover_kind != "human"
    return mover_kind == "human"


def bound_seat(bound: Any, match: Any) -> int | None:
    """绑定回合上下文 → 该回合的座位（通知工具的视角）。

    显式 ``seat`` 优先；缺省按角色取默认（对手局取宿主主 agent 座位，队友局取
    人类座位）。解析不出返回 None（观战视图）。
    """
    try:
        seat = int(bound.get("seat"))
    except (AttributeError, TypeError, ValueError):
        seat = -1
    if 0 <= seat < len(_seats_of(match)):
        return seat
    if role_of(match) == ROLE_TEAMMATE:
        return human_seat_index(match)
    return ai_seat_index(match)


def seat_kind_compatible(mode: str, difficulty: str, seats: Any) -> bool:
    """模式/难度与既有座位构成是否兼容（切换校验用）。

    - ``nori`` 模式：对手座位必须是 ``ai``（turn/agent 都驱动 ai 座位）；
    - ``bot`` + advanced：对手座位必须是 ``ai``（game_agent 只驱动 ai）；
    - ``bot`` + easy：对手座位必须是 ``bot``（纯规则陪练）。
    """
    seat_list = _seats_of(seats)
    if not seat_list:
        return True
    opponent = opponent_seat_index({"seats": seat_list})
    if opponent is None:
        return False
    kind = getattr(seat_list[opponent], "kind", "")
    if mode == MODE_NORI or (mode == MODE_BOT and difficulty == DIFF_ADVANCED):
        return kind == "ai"
    return kind == "bot"


def validate_mode_switch(
    match: Any, *, mode: str, difficulty: str
) -> tuple[dict[str, Any] | None, str]:
    """校验对局中途的模式/难度切换；返回 ``(新选项, 错误)``。

    座位构成在开局时固定：切到与座位不兼容的模式一律拒绝（返回明确错误
    文案），避免「easy 请求落到 ai 座位却被静默改成 advanced」这类语义
    漂移。委托位不受切换影响（原值保留）。

    省略项按 **当前值** 继承（delegation-only / 只切 mode / 无变化都
    不降级当前难度）：``difficulty`` 为空且 mode 未变（或未给）时保留
    ``current.difficulty``，例如 advanced 陪练局只切委托仍保持 advanced。
    """
    current = options_of(match)
    if getattr(match, "kind", "") == "doudizhu":
        if (mode and mode != current["mode"]) or (difficulty and difficulty != current["difficulty"]):
            return None, "斗地主阵容开局后不可切换，请重开一局"
        return current, ""
    if seat_presets_of(_game_module(getattr(match, "kind", None))):
        if not current.get("preset"):
            return None, "没有与本局座位数匹配的席位预设，请重开一局"
        # 席位预设游戏：阵容与 mode/difficulty 在开局时固定，中途只允许
        # 切委托。当前选项**原样返回**（含 seat_drivers/nori_seat/preset）：
        # 若按 mode/difficulty 重建 raw，``room.set_mode_options`` 会把全席
        # 驱动抹掉，多 ``ai`` 座位局要么漏驱（座位 2 变 turn）要么双驱
        # （座位 1 变 agent，game_agent 与 TurnDirector 同驱）。
        if (
            (mode and mode != current.get("mode"))
            or (difficulty and difficulty != current.get("difficulty"))
        ):
            return None, (
                "席位阵容在开局时已固定，中途只能切换委托，"
                "不能改模式/难度；请重开一局"
            )
        return current, ""
    seats = match
    requested = str(mode or "").strip().lower()
    requested_mode = requested or str(current.get("mode") or "")
    requested_diff = str(difficulty or "").strip().lower()
    if not requested_diff and requested_mode == current.get("mode"):
        # no-op / 只改委托：继承当前难度，绝不由驱动推断降级。
        requested_diff = str(current.get("difficulty") or "")
    normalized = normalize_mode_options(
        {
            "mode": requested_mode,
            "difficulty": requested_diff,
            "delegation": current.get("delegation"),
            "level": current.get("level"),
        },
        seats=seats,
        kind=getattr(match, "kind", None),
    )
    if requested and requested != normalized["mode"]:
        return None, f"不支持的模式：{requested}"
    if (
        requested_diff
        and normalized["mode"] == MODE_BOT
        and requested_diff != normalized["difficulty"]
    ):
        return None, (
            f"难度 {requested_diff} 与对手驱动不一致"
            "（advanced=对手由棋手驱动，easy=纯规则陪练）"
        )
    if not seat_kind_compatible(
        normalized["mode"], normalized["difficulty"], seats
    ):
        return None, (
            "该模式与本局座位构成不匹配"
            "（对 bot 本人/进阶对手需要对手执 ai 座位，规则陪练需要 bot 座位），"
            "不能在对局中途切换"
        )
    return normalized, ""

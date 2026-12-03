"""游戏注册表：游戏模块在此登记，对局层/大厅/工具只依赖 registry。

新增游戏 = 写 ``engine/games/<kind>.py``（或非公共代码/资源独立的
``engine/games/<kind>/`` 包）+ 在 ``_BUILDERS`` 加一行 + 页面
``web/games/<kind>.js`` + 注册表一行（设计 §5.2）。
"""

from __future__ import annotations

from typing import Any

from ..types import CreateContext, GameModule

from .gomoku import gomoku
from .reversi import reversi
from .doudizhu import doudizhu
from .chess import chess
from .aeroplane import aeroplane
from .uno import uno

_MODULES: dict[str, GameModule] = {}


def register(module: GameModule) -> None:
    _MODULES[module.kind] = module


def get(kind: str) -> GameModule:
    module = _MODULES.get(kind)
    if module is None:
        raise KeyError(f"未知游戏: {kind}")
    return module


def maybe_get(kind: str) -> GameModule | None:
    return _MODULES.get(kind)


def hides_private_hand(kind: str) -> bool:
    return bool(getattr(maybe_get(kind), "hidden_information", False))


def all_modules() -> list[GameModule]:
    return list(_MODULES.values())


def create_context(*, seed: int, players: int, options: dict[str, str]) -> CreateContext:
    return CreateContext(seed=seed, players=players, options=options)


def _module_seat_presets(module: GameModule) -> list[dict[str, Any]]:
    """Project the internal preset table to the public catalog list."""
    raw = getattr(module, "seat_presets", None)
    if not isinstance(raw, dict):
        return []
    default = next((key for key, spec in raw.items()
                    if spec["players"] == module.players.default), None)
    return [{**spec, "id": key, "default": key == default} for key, spec in raw.items()]


NEUTRAL_HOST_NAME = "对手"
NEUTRAL_AGENT_NAME = "搭档"


def lineup_labels(host_name: str = "", agent_name: str = "") -> list[dict[str, str]]:
    """Render the three-seat lineups using the supplied host and agent names."""
    host = str(host_name or "").strip() or NEUTRAL_HOST_NAME
    agent = str(agent_name or "").strip() or NEUTRAL_AGENT_NAME
    return [
        {"value": "nori_agent", "label": f"{host} + {agent}"},
        {"value": "nori_bot", "label": f"{host} + 陪练"},
        {"value": "agent_bot", "label": f"{host}支招 · {agent}与陪练上桌"},
        {"value": "bot_bot", "label": f"{host}支招 · 两位陪练上桌"},
    ]


def catalog(host_name: str = "", agent_name: str = "") -> list[dict[str, Any]]:
    """棋牌目录（不含规则长文）；主机游戏由独立的 ROM 库提供。"""
    return [
        {
            "kind": m.kind,
            "name": m.name,
            "family": m.family,
            "category": "board",
            "blurb": m.blurb,
            "ready": m.ready,
            "players": {
                "min": m.players.min,
                "max": m.players.max,
                "default": m.players.default,
            },
            "options": [
                {
                    "key": o.key,
                    "label": o.label,
                    "choices": o.choices,
                    "default": o.default,
                }
                for o in m.options
            ],
            "move_help": m.move_help,
            "tempo": m.tempo,
            "has_bot": type(m).bot is not GameModule.bot,
            "has_key_events": type(m).key_events is not GameModule.key_events,
            "has_chat_context": type(m).chat_context is not GameModule.chat_context,
            # 能力声明：前端/模式据此决定是否支持「行动通知回合」等模式，
            # 不再维护 ``kind === "gomoku"`` 白名单。
            "supports_turn": bool(getattr(m, "supports_turn_driver", False)),
            "supports_levels": bool(getattr(m, "supports_levels", False)),
            # 席位预设（能力声明）：有预设的游戏下发整表，前端按能力渲染
            # 预设选择器并隐藏 1v1 modeBlock。
            **(
                {"seat_presets": presets, "seat_join": {"supported": False}}
                if (presets := _module_seat_presets(m))
                else {}
            ),
            **({"lineups": lineup_labels(host_name, agent_name)} if m.kind == "doudizhu" else {}),
        }
        for m in all_modules()
        if m.ready
    ]


register(gomoku)
register(reversi)
register(doudizhu)
register(chess)
register(aeroplane)
register(uno)

__all__ = [
    "all_modules",
    "catalog",
    "create_context",
    "get",
    "hides_private_hand",
    "maybe_get",
    "register",
]

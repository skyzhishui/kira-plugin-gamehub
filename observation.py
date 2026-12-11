"""Detached public observations shared by text queries and screenshot rendering."""

from __future__ import annotations

import json
from copy import deepcopy
from typing import Any

try:  # production: plugin package
    from .engine import games, view_match
    from .engine.games.chess import _board_text as chess_board_text
    from .engine.games.gomoku import board_text as gomoku_board_text
    from .engine.games.reversi import board_text as reversi_board_text
    from .online_result import REASON_TEXT, derived_status, winners_valid
    from .online_result import terminal_status as online_terminal_status
    from .public_view import public_log, public_match
except ImportError:  # standalone plugin tests import top-level modules
    from engine import games, view_match
    from engine.games.chess import _board_text as chess_board_text
    from engine.games.gomoku import board_text as gomoku_board_text
    from engine.games.reversi import board_text as reversi_board_text
    from online_result import REASON_TEXT, derived_status, winners_valid
    from online_result import terminal_status as online_terminal_status
    from public_view import public_log, public_match

RECENT_ACTIONS = 10


def local_observation(match: Any) -> dict:
    view = view_match(match, None)
    # Chat and older actions are not part of this observation. A legacy row in
    # either must not invalidate an otherwise usable public board.
    view.pop("chat", None)
    log = view.pop("log")[-RECENT_ACTIONS:]
    result = public_match(view)
    return with_public_log(result, log)


def with_public_log(observation: dict, rows: list) -> dict:
    """Keep optional action history from invalidating a usable public board."""
    return {**observation, "log": public_log(observation["kind"], rows)}


def online_observation(snapshot: dict) -> dict:
    """Do not hand a player snapshot to either renderer, even for card games."""
    kind = snapshot["kind"]
    module = games.get(kind)
    source = snapshot["view"]
    chairs = snapshot.get("chairs", [])
    chairs = [
        row
        for row in chairs
        if isinstance(row, dict)
        and type(row.get("seat")) is int
        and 0 <= row["seat"] < module.players.max
    ]
    total = max(
        module.players.min,
        min(len(source.get("counts", [])), module.players.max),
        max(
            (row["seat"] + 1 for row in chairs if type(row.get("seat")) is int),
            default=0,
        ),
    )
    seats = [
        {"name": f"座位 {i + 1}", "kind": "human", "joined": False}
        for i in range(total)
    ]
    for chair in chairs:
        index = chair.get("seat")
        if type(index) is int and 0 <= index < total:
            profile = chair.get("profile")
            if not isinstance(profile, dict):
                profile = {}
            seats[index] = {
                "name": str(profile.get("display") or seats[index]["name"]),
                "kind": "ai" if profile.get("kind") == "agent" else "human",
                "joined": chair.get("occupied") is True,
            }
    # Labels are game-defined. No private state is needed for these public identities.
    labels = module.seat_labels(source)
    turn = snapshot.get("turn") or {}
    outcome = snapshot.get("outcome")
    terminal = isinstance(outcome, dict) or snapshot.get("status") in (
        "settled",
        "archived",
        "abandoned",
    )
    reason = outcome.get("reason") if isinstance(outcome, dict) else None
    reason = reason if isinstance(reason, str) else ""
    winners = outcome.get("winners") if isinstance(outcome, dict) else None
    # An explicit [] is an authoritative no-winner result. An absent or
    # malformed list is not; preserve the terminal reason without inventing one.
    has_winners = winners_valid(winners, total)
    names = [seat["name"] for seat in seats]
    result_text = None
    if terminal:
        derived = (
            derived_status(snapshot, names)
            if has_winners and reason not in REASON_TEXT
            else None
        )
        result_status = online_terminal_status(
            names,
            winners,
            reason,
            derived=derived,
            status=snapshot.get("status"),
        )
        result_text = result_status.result_text
    envelope = {
        "id": snapshot["room_id"],
        "kind": kind,
        "version": snapshot["version"],
        "seats": seats,
        "labels": labels,
        "view": deepcopy(source),
        # Online agents are independent public identities, not the
        # local host assistant. Explicit per-seat drivers prevent the
        # renderer's legacy ai -> nori fallback from impersonating them.
        "mode_options": {
            "schema": 2,
            "seat_drivers": [
                "agent" if seat["kind"] == "ai" else "human" for seat in seats
            ],
        },
        "status": {
            "waitingOn": [turn["seat"]]
            if not terminal and type(turn.get("seat")) is int
            else [],
            "outcome": {"winners": winners, "text": reason} if has_winners else None,
            "resultText": result_text,
        },
    }
    return public_match(envelope)


def _players_text(observation: dict) -> str:
    names = [seat["name"] for seat in observation["seats"]]
    labels = observation.get("labels", [])
    return "、".join(
        f"{name}（{labels[i]}）" if i < len(labels) else name
        for i, name in enumerate(names)
    )


def _status_text(observation: dict) -> str:
    status = observation["status"]
    if status.get("resultText"):
        return "结果：" + status["resultText"]
    names = [seat["name"] for seat in observation["seats"]]
    waiting = [names[i] for i in status.get("waitingOn", []) if 0 <= i < len(names)]
    return "进行中，等待：" + "、".join(waiting) if waiting else "进行中"


def observation_summary(observation: dict) -> str:
    """Match, players and result only; no board JSON, action history or chat."""
    module = games.get(observation["kind"])
    return "\n".join(
        [
            f"对局 {observation['id']}（{module.name['zh']}，观战视角，版本 {observation['version']}）",
            "玩家：" + _players_text(observation),
            _status_text(observation),
        ]
    )


def observation_text(observation: dict) -> str:
    """Public wire fields are authoritative; never reconstruct hidden engine state."""
    module = games.get(observation["kind"])
    names = [seat["name"] for seat in observation["seats"]]
    lines = [
        f"对局 {observation['id']}（{module.name['zh']}，观战视角，版本 {observation['version']}）",
        "玩家：" + _players_text(observation),
        _status_text(observation),
    ]
    view = observation["view"]
    if observation["kind"] == "gomoku":
        lines.extend(["棋盘（X黑 O白 .空；坐标列跳过 I）：", gomoku_board_text(view)])
    elif observation["kind"] == "reversi":
        lines.extend(
            ["棋盘（X黑 O白 .空）：", reversi_board_text(view, mark_color=None)]
        )
    elif observation["kind"] == "chess":
        lines.extend(
            [
                "棋盘（大写白方、小写黑方、.为空；a-h 从左到右）：",
                chess_board_text(view["board"]),
            ]
        )
    lines.extend(
        [
            "完整公开局面（游戏字段；不含私牌）：",
            json.dumps(view, ensure_ascii=False),
            f"最近公开动作（最多 {RECENT_ACTIONS} 条，按发生顺序；不是聊天）：",
        ]
    )
    for entry in observation.get("log", [])[-RECENT_ACTIONS:]:
        seat = entry.get("seat")
        who = names[seat] if type(seat) is int and 0 <= seat < len(names) else "系统"
        cards = entry.get("cards")
        lines.append(
            f"- {who}：{entry['move']}"
            + ("；公开牌：" + " ".join(cards) if cards else "")
        )
    # No log means no history was loaded; an empty log is a successful read.
    if "log" not in observation:
        lines.append("动作记录暂不可用。")
    elif not observation.get("log"):
        lines.append("暂无动作记录。")
    return "\n".join(lines)

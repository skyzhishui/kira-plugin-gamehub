"""Shared seat/color conversion and snapshot validation for board games."""

from ..types import Seat


def color_of(seat: Seat) -> int:
    return 1 if seat == 0 else 2


def seat_of(color: int) -> Seat:
    return color - 1


def validate_board(state: object, expected_size: int | None = None) -> str:
    """校验棋类快照盘面；``expected_size`` 为该游戏的固定边长。

    gomoku / reversi 均不支持可配置棋盘（``options`` 为空，``create`` 写死
    15/8），因此边长不符的快照一律拒绝，避免「形状自洽的错误棋盘」溜进
    读取路径后再由渲染/bot 产生错乱的盘面。
    """
    if not isinstance(state, dict):
        return "state 不是对象"
    size, cells = state.get("size"), state.get("cells")
    if type(size) is not int or size < 1:
        return "state.size 非法"
    if expected_size is not None and size != expected_size:
        return "state.size 与游戏不符"
    if not isinstance(cells, list) or len(cells) != size * size:
        return "state.cells 长度不符"
    if any(type(value) is not int or value not in (0, 1, 2) for value in cells):
        return "state.cells 取值非法"
    if type(state.get("toPlay")) is not int or state["toPlay"] not in (1, 2):
        return "state.toPlay 非法"
    if type(state.get("moves")) is not int or state["moves"] < 0:
        return "state.moves 非法"
    return ""

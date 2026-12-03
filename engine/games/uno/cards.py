"""UNO wire card IDs and the classic 108-card multiset."""

from collections import Counter

COLORS = ("R", "Y", "G", "B")
COLOR_ZH = dict(zip(COLORS, ("红色", "黄色", "绿色", "蓝色")))
WILDS = ("W", "WD4")
DECK = tuple(
    color + face
    for color in COLORS
    for face in ("0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "S", "R", "D2")
    for _ in range(1 if face == "0" else 2)
) + WILDS * 4
_DECK_COUNTS = Counter(DECK)


def is_card(value: object) -> bool:
    return isinstance(value, str) and value in _DECK_COUNTS


def is_full_deck(cards) -> bool:
    """Compare all physical cards, including duplicate IDs across zones."""
    return Counter(cards) == _DECK_COUNTS


def is_number(card: str) -> bool:
    return card not in WILDS and card[1:].isdigit()


def matches(card: str, top: dict[str, str]) -> bool:
    return (
        card in WILDS or card[0] == top["color"]
        or (top["card"] not in WILDS and card[1:] == top["card"][1:])
    )

"""Board geometry for 飞行棋 (Aeroplane Chess). Pure data, shared by the rules module and the UI.

Ported verbatim from SerenQi/rain-go (06e4b75) ``packages/engine/src/games/aeroplane-board.ts``
under the MIT license.

Grid: a 15x15 lattice of cell centres ``(x, y)``, x to the right, y downward, the board
centre at ``(7, 7)``. The cross has four arms three cells wide (columns/rows 6..8);
the 6x6 corners hold the hangars.

Colours: 0..3. Colour 0 owns the bottom arm and the bottom-left hangar; colours 1, 2, 3 are
colour 0 rotated 90°, 180°, 270° clockwise about the centre (left arm / top-left hangar,
top arm / top-right hangar, right arm / bottom-right hangar). Seats take colours in seat
order (see ``aeroplane_colours`` in ``rules.py``): two players use the opposite colours 0
and 2, three use 0, 1, 2 and four use all four. Unused colours are only square colours on
the loop.

Loop: 52 squares, global index g = 0..51 (shown to players as square g + 1), running
clockwise on screen. g 0..12 is: bottom arm left column going up (6,14)..(6,9), the left
arm bottom row going left (5,8)..(0,8), the left arm tip (0,7). g 13..25, 26..38, 39..51
are that run rotated 90°, 180°, 270°. The square colour of g is ``(g + 1) mod 4``, so every
4th square has the same colour and each colour's arm tip (g = 13c + 12) has that colour.

Progress of one plane of colour c (what the state stores):

-  ``-1``    hangar (机场)
-  ``0``     take-off square (起飞点), next to the hangar, just before the plane's first loop square
-  ``1..52`` loop square g = (13c + p - 1) mod 52; p = 52 is the colour's own arm tip, the entrance
-  ``53..58`` home column (终点跑道) steps 1..6 up the colour's own arm toward the centre
-  ``59``    the centre (终点): the plane is home

Own-colour loop squares are the progresses divisible by 4 (4, 8, ..., 52).
Fly (飞棋): progress 20 -> 32, a straight dashed line across the innermost row of the
opposite arm, crossing that arm's home column right next to the centre.
"""

from __future__ import annotations

AEROPLANE_LOOP = 52
AEROPLANE_ENTRY = 52
AEROPLANE_COLUMN_FIRST = 53
AEROPLANE_CENTRE = 59
AEROPLANE_FLY_FROM = 20
AEROPLANE_FLY_TO = 32
AEROPLANE_HANGAR = -1
AEROPLANE_START = 0

Point = tuple[int, int]


def aeroplane_rotate(p: Point, k: int) -> Point:
    """Rotates a lattice point k quarter turns clockwise about the centre."""
    x, y = p
    for _ in range(k % 4):
        x, y = 14 - y, x
    return (x, y)


_SEGMENT: list[Point] = [
    *((6, 14 - i) for i in range(6)),
    *((5 - i, 8) for i in range(6)),
    (0, 7),
]

"""Cell centre of every loop square, indexed by global index g."""
AEROPLANE_LOOP_CELLS: list[Point] = [
    aeroplane_rotate(p, k) for k in range(4) for p in _SEGMENT
]


def aeroplane_square_colour(g: int) -> int:
    """Colour (0..3) of loop square g."""
    return (g + 1) % 4


def aeroplane_global(colour: int, p: int) -> int:
    """Global loop index for colour c at loop progress p (1..52)."""
    return (13 * colour + p - 1) % AEROPLANE_LOOP


def aeroplane_hangar(colour: int) -> dict[str, float]:
    """Hangar box (centre and half-size) for colour c."""
    cx, cy = aeroplane_rotate((2, 12), colour)
    return {"cx": cx, "cy": cy, "half": 2.35}


def aeroplane_hangar_spot(colour: int, n: int) -> Point:
    """Parking spot of plane n (1..4) inside its hangar."""
    i = n - 1
    return aeroplane_rotate(
        (2 + (1.05 if i % 2 else -1.05), 12 + (-1.05 if i < 2 else 1.05)), colour
    )


def aeroplane_start_cell(colour: int) -> Point:
    return aeroplane_rotate((5, 14), colour)


def aeroplane_column_cell(colour: int, step: int) -> Point:
    """Home column step s (1..6) for colour c."""
    return aeroplane_rotate((7, 14 - step), colour)


def aeroplane_done_cell(colour: int) -> Point:
    """Where colour c's finished planes gather: the free corner of the centre."""
    return aeroplane_rotate((6, 8), colour)


def aeroplane_cell(colour: int, p: int, n: int = 1) -> Point:
    """Cell centre for a plane of colour c at progress p (hangar spots need the plane number)."""
    if p < 0:
        return aeroplane_hangar_spot(colour, n)
    if p == 0:
        return aeroplane_start_cell(colour)
    if p <= AEROPLANE_LOOP:
        return AEROPLANE_LOOP_CELLS[aeroplane_global(colour, p)]
    if p < AEROPLANE_CENTRE:
        return aeroplane_column_cell(colour, p - AEROPLANE_LOOP)
    return aeroplane_done_cell(colour)


def aeroplane_fly_line(colour: int) -> tuple[Point, Point]:
    """The dashed fly shortcut of colour c: from/to cells."""
    return (aeroplane_cell(colour, AEROPLANE_FLY_FROM), aeroplane_cell(colour, AEROPLANE_FLY_TO))

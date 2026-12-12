"""Explicit projection of queued match views onto the spectator wire format."""

from __future__ import annotations

import re
from typing import Any

try:  # production: plugin package
    from .engine.games.doudizhu import is_card
    from .engine.games.uno.cards import is_card as is_uno_card
except ImportError:  # standalone plugin tests import top-level modules
    from engine.games.doudizhu import is_card
    from engine.games.uno.cards import is_card as is_uno_card


def _choose(value: Any, schema: dict) -> dict:
    if not isinstance(value, dict):
        raise ValueError("expected an object in the match view")
    result = {}
    for key, reader in schema.items():
        if key in value:
            result[key] = _read(value[key], reader)
    return result


def _read(value: Any, schema: Any) -> Any:
    if isinstance(schema, tuple):
        return None if value is None else _read(value, schema[0])
    if isinstance(schema, dict):
        return _choose(value, schema)
    if isinstance(schema, list):
        if not isinstance(value, (list, tuple)):
            raise ValueError("expected an array in the match view")
        return [_read(item, schema[0]) for item in value]
    if schema in (int, str, bool):
        if type(value) is not schema:
            raise ValueError("unexpected scalar in the match view")
        return value
    return schema(value)


def _card(value: Any) -> str:
    if not is_card(value):
        raise ValueError("invalid public card")
    return value


def _uno_card(value: Any) -> str:
    if not is_uno_card(value):
        raise ValueError("invalid public UNO card")
    return value


def _uno_color(value: Any) -> str:
    if type(value) is not str or value not in ("R", "Y", "G", "B"):
        raise ValueError("invalid public UNO color")
    return value


def _uno_move(value: Any) -> str:
    # Shape/type guard only. Canonical syntax is already guaranteed on write
    # (``engine.match._applied_log_move``); re-parsing here would turn one
    # legacy or sentinel log row into a 503 for the whole spectator view.
    if type(value) is not str:
        raise ValueError("invalid public UNO move")
    return value


def _legal(value: Any) -> dict[str, int]:
    if not isinstance(value, dict):
        raise ValueError("expected public legal moves")
    return {
        key: n
        for key, n in value.items()
        if isinstance(key, str)
        and key.isascii()
        and key.isdecimal()
        and len(key) <= 2
        and int(key) < 64
        and type(n) is int
    }


def _uci_legal(value: Any) -> list[str]:
    if not isinstance(value, list):
        raise ValueError("expected public legal moves")
    return [
        move
        for move in value
        if isinstance(move, str) and re.fullmatch(r"[a-h][1-8][a-h][1-8][qrbn]?", move)
    ]


_PLAY = {
    "seat": int,
    "n": int,
    "name": str,
    "cards": ([_card],),
    "combo": ({"type": str, "key": int, "len": int, "size": int},),
}
_AEROPLANE_PLANE = {
    "n": int,
    "progress": int,
    "where": str,
    "square": (int,),
    "step": (int,),
    "toGo": (int,),
}
_AEROPLANE_VICTIM = {"seat": int, "planes": [int]}
_AEROPLANE_CHOICE = {
    "move": str,
    "plane": int,
    "kind": str,
    "from": int,
    "land": int,
    "jump": (int,),
    "fly": (int,),
    "to": int,
    "captures": [_AEROPLANE_VICTIM],
    "bounce": bool,
    "home": bool,
    "sentBack": bool,
}
_AEROPLANE_PLAYER = {
    "seat": int,
    "colour": int,
    "label": str,
    "planes": [_AEROPLANE_PLANE],
    "home": int,
}
_AEROPLANE_EVENT = {"k": str, "seat": int}
_AEROPLANE_PLANE_EVENT = {**_AEROPLANE_EVENT, "plane": int}
_AEROPLANE_EVENTS = {
    "roll": {**_AEROPLANE_EVENT, "value": int},
    "launch": _AEROPLANE_PLANE_EVENT,
    "move": {**_AEROPLANE_PLANE_EVENT, "from": int, "to": int, "bounce": bool},
    "jump": {**_AEROPLANE_PLANE_EVENT, "to": int},
    "fly": {**_AEROPLANE_PLANE_EVENT, "to": int},
    "capture": {**_AEROPLANE_PLANE_EVENT, "victims": [_AEROPLANE_VICTIM]},
    "sentBack": _AEROPLANE_PLANE_EVENT,
    "pass": {**_AEROPLANE_EVENT, "again": bool},
}


def _aeroplane_events(value: Any) -> list[dict]:
    if not isinstance(value, (list, tuple)):
        raise ValueError("expected public aeroplane events")
    events = []
    for event in value:
        if not isinstance(event, dict) or type(event.get("k")) is not str:
            raise ValueError("invalid public aeroplane event")
        schema = _AEROPLANE_EVENTS.get(event["k"])
        if schema is not None:
            events.append(_choose(event, schema))
    return events


_BOARD = {"size": int, "cells": [int], "toPlay": int, "moves": int, "last": (int,)}
_UNO_CARD = {"card": _uno_card, "color": _uno_color}
_GAMES = {
    "gomoku": {**_BOARD, "winLine": ([int],), "full": bool},
    "reversi": {
        **_BOARD,
        "flipped": [int],
        "passed": (int,),
        "over": bool,
        "legal": _legal,
    },
    "chess": {
        "board": str,
        "turn": str,
        "castling": str,
        "ep": (int,),
        "fen": str,
        "plies": int,
        "moveNumber": int,
        "halfmove": int,
        "last": ({"from": int, "to": int, "uci": str, "san": str},),
        "check": bool,
        "checkSquare": (int,),
        "legal": _uci_legal,
        "captured": {"w": str, "b": str},
        "material": {"w": int, "b": int},
        "result": ({"winner": str, "text": str},),
        "over": bool,
    },
    "doudizhu": {
        "phase": str,
        "handNo": int,
        "hands": int,
        "firstBidder": int,
        "redeals": int,
        "bid": int,
        "bidder": (int,),
        "bids": [{"seat": int, "bid": int}],
        "landlord": (int,),
        "trick": (_PLAY,),
        "bombs": int,
        "scores": [int],
        "results": [
            {
                "hand": int,
                "landlord": int,
                "winner": int,
                "landlordWon": bool,
                "bid": int,
                "bombs": int,
                "spring": bool,
                "antiSpring": bool,
                "score": int,
                "deltas": [int],
            }
        ],
        "counts": [int],
        "bottom": ([_card],),
        "turn": (int,),
        "latest": [(_PLAY,)],
        "recent": [_PLAY],
        "multiplier": int,
    },
    "uno": {
        "phase": str,
        "players": int,
        "current": int,
        "direction": int,
        "top": _UNO_CARD,
        "discardTop": [_UNO_CARD],
        "counts": [int],
        "pendingDraw": int,
        "winner": (int,),
        "lastMove": (str,),
        "challenge": (
            {"by": int, "of": int, "card": _uno_card, "prevColor": _uno_color},
        ),
    },
    # Aeroplane: public board, dice and battle log only; extra state/event
    # fields (for example the RNG) are never passed through.
    "aeroplane": {
        "takeoff": [int],
        "colours": [int],
        "toMove": int,
        "phase": str,
        "planes": [[int]],
        "roll": (int,),
        "rollBy": (int,),
        "sixes": int,
        "turn": int,
        "events": _aeroplane_events,
        "prev": ({"seat": int, "events": _aeroplane_events},),
        "last": ({"seat": int, "plane": int},),
        "winner": (int,),
        "choices": [_AEROPLANE_CHOICE],
        "players": [_AEROPLANE_PLAYER],
    },
}
_MATCH = {
    "id": str,
    "kind": str,
    "created_at": int,
    "updated_at": int,
    "version": int,
    "supports_levels": bool,
    "mode_options": {
        "schema": int,
        "mode": str,
        "role": str,
        "driver": str,
        "difficulty": str,
        "level": str,
        "lineup": str,
        "preset": (str,),
        "delegation": bool,
        "seat_drivers": [str],
        "nori_seat": (int,),
        "nori_role": str,
    },
    "options": {"hands": str},
    "resigned": (int,),
    "labels": [str],
    "seats": [{"kind": str, "name": str, "joined": bool}],
    "log": [{"seat": (int,), "move": str, "t": int, "cards": [_card]}],
    "chat": [{"seat": int, "text": str, "t": int, "at": int, "by": str}],
    "status": {
        "waitingOn": [int],
        "outcome": ({"winners": [int], "text": str},),
        "resultText": (str,),
    },
}


def public_log(kind: str, rows: list) -> list:
    """Project optional history independently of the strict board projection."""
    schema = {"seat": (int,), "move": str, "t": int}
    if kind != "uno":
        schema["cards"] = [_card]
    result = []
    for row in rows:
        try:
            projected = _choose(row, schema)
        except ValueError:
            if not isinstance(row, dict) or "cards" not in row:
                continue
            try:
                projected = _choose(
                    {k: v for k, v in row.items() if k != "cards"}, schema
                )
            except ValueError:
                continue
        if isinstance(projected.get("move"), str):
            result.append(projected)
    return result


def public_match(view: dict[str, Any]) -> dict[str, Any]:
    """Project the supplied view, never reread live state or trust viewer fields."""
    schema = _MATCH
    if view.get("kind") == "uno":
        schema = {**_MATCH, "log": [{"seat": (int,), "move": _uno_move, "t": int}]}
    projected = _choose(view, schema)
    kind = projected["kind"]
    # Per-seat driver identity (SeatInfo.to_view has no driver field): derive it
    # from the persisted seat_drivers so spectators and pages can tell the
    # turn/agent/bot seats apart.
    drivers = (projected.get("mode_options") or {}).get("seat_drivers")
    if isinstance(drivers, list):
        for index, seat in enumerate(projected.get("seats") or []):
            if 0 <= index < len(drivers):
                seat["driver"] = str(drivers[index])
    source = view["view"]
    schema = _GAMES[kind]
    hidden_bottom = (
        kind == "doudizhu"
        and isinstance(source, dict)
        and source.get("landlord") is None
    )
    if hidden_bottom:
        schema = {key: reader for key, reader in schema.items() if key != "bottom"}
    game = _choose(source, schema)
    if not game:
        raise ValueError("missing public game state")
    if kind == "doudizhu":
        # Bottom cards are still hidden before a landlord has been chosen.
        if hidden_bottom:
            game["bottom"] = None
        game.update(
            viewer=None, hand=[], legalBids=[], hints=[], myTurn=False, canPass=False
        )
    game["you"] = None
    projected.update(me=None, view=game)
    return projected

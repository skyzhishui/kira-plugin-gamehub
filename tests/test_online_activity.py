"""Lobby presence retains the optional in-play activity projection."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from online import OnlineLink, _Role, _lobby_row, _roster_row

ROOM = "a" * 16
OTHER = "b" * 16
HUMAN = "id_" + "h" * 22
FRIEND = "id_" + "f" * 22


def _profile(uid: str, *, activity=...):
    row = {
        "identity_id": uid,
        "kind": "human",
        "display": "Player",
        "avatar_url": None,
        "client_family": None,
    }
    if activity is not ...:
        row["activity"] = activity
    return row


def _link(tmp_path) -> tuple[OnlineLink, _Role]:
    link = OnlineLink(tmp_path)
    role = _Role("human", HUMAN, socket=SimpleNamespace(closed=False))
    role.ready.set()
    link._roles = {"human": role}
    link._lobby = None
    return link, role


def _lobby_state(roster: list[dict]) -> dict:
    return {
        "type": "lobby.state",
        "seq": 1,
        "payload": {"seq": 1, "rooms": [], "roster": roster},
    }


def _presence(uid: str, profile: dict) -> dict:
    return {
        "type": "presence",
        "payload": {"identity_id": uid, "online": True, "profile": profile},
    }


def _roster(link: OnlineLink) -> list[dict]:
    return link.state()["lobby"]["roster"]


def test_roster_row_keeps_a_valid_activity_projection():
    person = _lobby_row(
        _profile(
            FRIEND, activity={"room_id": ROOM, "kind": "gomoku", "status": "playing"}
        )
    )
    assert person["activity"] == {
        "room_id": ROOM,
        "kind": "gomoku",
        "status": "playing",
    }


@pytest.mark.parametrize(
    "activity",
    [
        None,
        {},
        {"room_id": ROOM, "kind": "gomoku"},
        {"room_id": "BAD", "kind": "gomoku", "status": "playing"},
        {"room_id": ROOM, "kind": "BAD KIND", "status": "playing"},
        {"room_id": ROOM, "kind": "gomoku", "status": "waiting"},
        {"room_id": 3, "kind": "gomoku", "status": "playing"},
        "playing",
    ],
)
def test_roster_row_drops_a_malformed_activity(activity):
    person = _lobby_row(_profile(FRIEND, activity=activity))
    assert person is not None and "activity" not in person


def test_roster_row_ignores_extra_activity_fields():
    person = _lobby_row(
        _profile(
            FRIEND,
            activity={
                "room_id": ROOM,
                "kind": "gomoku",
                "status": "playing",
                "token": "secret",
            },
        )
    )
    assert person["activity"] == {
        "room_id": ROOM,
        "kind": "gomoku",
        "status": "playing",
    }


def test_activity_hint_never_pollutes_the_profile_projection():
    """The cached profile shape (``_roster_row``) stays activity-free."""
    profile = _profile(
        FRIEND, activity={"room_id": ROOM, "kind": "gomoku", "status": "playing"}
    )
    assert "activity" not in _roster_row(profile)
    # Projection must also not mutate the caller's dict in place.
    assert profile["activity"]["room_id"] == ROOM
    assert _lobby_row(profile)["activity"]["room_id"] == ROOM


@pytest.mark.asyncio
async def test_lobby_state_caches_activity(tmp_path):
    link, role = _link(tmp_path)
    await link._on_frame(
        role,
        _lobby_state(
            [
                _profile(
                    FRIEND,
                    activity={"room_id": ROOM, "kind": "uno", "status": "playing"},
                )
            ]
        ),
    )
    assert _roster(link)[0]["activity"] == {
        "room_id": ROOM,
        "kind": "uno",
        "status": "playing",
    }


@pytest.mark.asyncio
async def test_presence_updates_activity_and_clears_it_when_absent(tmp_path):
    link, role = _link(tmp_path)
    await link._on_frame(role, _lobby_state([_profile(FRIEND)]))
    assert "activity" not in _roster(link)[0]

    await link._on_frame(
        role,
        _presence(
            FRIEND,
            _profile(
                FRIEND, activity={"room_id": ROOM, "kind": "chess", "status": "playing"}
            ),
        ),
    )
    roster = _roster(link)
    assert len(roster) == 1 and roster[0]["activity"] == {
        "room_id": ROOM,
        "kind": "chess",
        "status": "playing",
    }

    await link._on_frame(
        role,
        _presence(
            FRIEND,
            _profile(
                FRIEND,
                activity={"room_id": OTHER, "kind": "reversi", "status": "playing"},
            ),
        ),
    )
    assert _roster(link)[0]["activity"]["room_id"] == OTHER

    # Absence means the identity is no longer in a playing room.
    await link._on_frame(role, _presence(FRIEND, _profile(FRIEND)))
    assert "activity" not in _roster(link)[0]


@pytest.mark.asyncio
async def test_presence_activity_sibling_is_accepted(tmp_path):
    link, role = _link(tmp_path)
    await link._on_frame(role, _lobby_state([_profile(FRIEND)]))
    frame = _presence(FRIEND, _profile(FRIEND))
    frame["payload"]["activity"] = {
        "room_id": ROOM,
        "kind": "doudizhu",
        "status": "playing",
    }
    await link._on_frame(role, frame)
    assert _roster(link)[0]["activity"] == {
        "room_id": ROOM,
        "kind": "doudizhu",
        "status": "playing",
    }


@pytest.mark.asyncio
async def test_presence_activity_keeps_roster_position(tmp_path):
    other = "id_" + "g" * 22
    link, role = _link(tmp_path)
    await link._on_frame(role, _lobby_state([_profile(FRIEND), _profile(other)]))
    assert [row["identity_id"] for row in _roster(link)] == [FRIEND, other]

    await link._on_frame(
        role,
        _presence(
            FRIEND,
            _profile(
                FRIEND,
                activity={"room_id": ROOM, "kind": "gomoku", "status": "playing"},
            ),
        ),
    )
    assert [row["identity_id"] for row in _roster(link)] == [FRIEND, other]
    assert _roster(link)[0]["activity"]["kind"] == "gomoku"

    # Clearing the activity must not move the row to the end either.
    await link._on_frame(role, _presence(FRIEND, _profile(FRIEND)))
    assert [row["identity_id"] for row in _roster(link)] == [FRIEND, other]
    assert "activity" not in _roster(link)[0]

    # A new identity appends; an offline one is removed in place.
    await link._on_frame(role, _presence(other, _profile(other)))
    assert [row["identity_id"] for row in _roster(link)] == [FRIEND, other]
    offline = _presence(FRIEND, _profile(FRIEND))
    offline["payload"]["online"] = False
    await link._on_frame(role, offline)
    assert [row["identity_id"] for row in _roster(link)] == [other]


@pytest.mark.asyncio
async def test_presence_waiting_room_never_advertises_activity(tmp_path):
    """Only a ``playing`` room surfaces; a waiting hint is dropped entirely."""
    link, role = _link(tmp_path)
    await link._on_frame(role, _lobby_state([_profile(FRIEND)]))
    await link._on_frame(
        role,
        _presence(
            FRIEND,
            _profile(
                FRIEND,
                activity={"room_id": ROOM, "kind": "gomoku", "status": "waiting"},
            ),
        ),
    )
    row = _roster(link)[0]
    assert row["identity_id"] == FRIEND and "activity" not in row
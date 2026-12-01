from unittest.mock import AsyncMock

import pytest

from test_waiting_seat_transfer import AGENT, FOREIGN, OTHER_ROOM, ROOM, make_link, occupant


TARGET = {"seat": 0, "expected_chair_epoch": 2}


async def watch(link, human, *, preview=None, status="playing", seq=2):
    human.spectator_id = ROOM
    await link._on_frame(human, {"type": "room.state", "room": ROOM, "seq": seq, "payload": {
        "status": status, "viewer_role": "spectator", "seat": None, "chair_epoch": None, "chairs": [],
        "takeover": preview, "takeover_available": True, "chat": {"seq": 0, "events": []},
        "view": {"kind": "uno", "hand": ["private"]},
    }}, ws=human.socket)


async def follow_agent(link, agent, *, room=ROOM, uid=AGENT, epoch=2, seat=0, viewer_role="player"):
    agent.room_id = room
    await link._on_frame(agent, {"type": "room.state", "room": room, "seq": 1, "payload": {
        "status": "playing", "viewer_role": viewer_role, "seat": seat,
        "chair_epoch": epoch if seat is not None else None, "view": {"kind": "uno"},
        "chairs": [{"seat": 0, "occupied": True, "profile": occupant(uid)["profile"]}],
    }}, ws=agent.socket)


@pytest.mark.asyncio
async def test_hint_matches_live_agent_even_when_spectator_update_arrives_first(tmp_path):
    link, human, agent = make_link(tmp_path)
    link._request = AsyncMock()
    await watch(link, human, preview=TARGET)
    assert "takeover_available" not in link.state()["spectator_room"]
    await follow_agent(link, agent)
    for _ in range(2):
        state = link.state()
        watched = state["spectator_room"]
        assert watched["takeover_available"] is True
        assert "takeover" not in watched and watched["chat"]["events"] == [] and "hand" not in watched["view"]
        assert "takeover_available" not in state["agent_room"]
    link._request.assert_not_awaited()

    await watch(link, human, seq=3)  # An authority that omits the preview grants nothing.
    await watch(link, human, preview=TARGET, seq=2)  # Older frames cannot resurrect the offer.
    assert "takeover_available" not in link.state()["spectator_room"]
    await watch(link, human, preview=TARGET, seq=4)
    assert link.state()["spectator_room"]["takeover_available"] is True
    agent.socket.closed = True
    assert "takeover_available" not in link.state()["spectator_room"]
    agent.socket.closed = False
    await link._on_frame(agent, {"type": "chair.revoked", "room": ROOM, "payload": {"seat": 0}}, ws=agent.socket)
    assert "takeover_available" not in link.state()["spectator_room"]


@pytest.mark.asyncio
@pytest.mark.parametrize("preview,status,agent_fields", [
    ({"seat": True, "expected_chair_epoch": 2}, "playing", {}),
    ({"seat": 0, "expected_chair_epoch": "2"}, "playing", {}),
    ({"seat": 0, "expected_chair_epoch": 2, "identity_id": AGENT}, "playing", {}),
    ({"seat": 1, "expected_chair_epoch": 2}, "playing", {}),
    (TARGET, "waiting", {}),
    (TARGET, "playing", {"room": OTHER_ROOM}),
    (TARGET, "playing", {"uid": FOREIGN}),
    (TARGET, "playing", {"seat": None, "viewer_role": "spectator"}),
])
async def test_hint_fails_closed_for_unverified_preview_or_agent_view(tmp_path, preview, status, agent_fields):
    link, human, agent = make_link(tmp_path)
    await follow_agent(link, agent, **agent_fields)
    await watch(link, human, preview=preview, status=status)
    assert "takeover_available" not in link.state()["spectator_room"]

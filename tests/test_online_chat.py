"""Spectators can observe an authority match without gaining player access."""

import asyncio

import pytest

from test_online_kira import _bind, _plugin, authority, kira
from test_online_link import _wait_for


@pytest.mark.asyncio
async def test_spectator_projection_is_private_and_read_only(kira, authority, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    player = await _plugin(kira, tmp_path / "player", monkeypatch, None)
    spectator = await _plugin(kira, tmp_path / "spectator", monkeypatch, None)
    app, auth, url = _bind(kira, spectator)
    try:
        origin, fixed = authority
        link = player.online_link
        await link.login(origin, fixed)
        await link.wait_connected()
        room = (await link.command("room.create", payload={"kind": "uno"}))["room_id"]
        await link.command("room.join", room=room, kind="agent")
        for kind in ("human", "agent"):
            await link.command("room.ready", room=room, payload={"ready": True}, kind=kind)
        await link.command("room.start", room=room)
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as watch:
            agent = await _wait_for(lambda: (v := link.role_view("agent"))
                                    and v["status"] == "playing" and v)
            assert agent["view"]["hand"]
            assert (await watch.post(f"{url}/login", json={"url": origin, "token": fixed})).status_code == 200
            assert (await watch.post(f"{url}/command", json={
                "type": "spectate.subscribe", "room": room,
            })).status_code == 200
            state = (await watch.get(url)).json()["data"]
            spec = state["spectator_room"]
            assert state["room"] is None and spec["viewer_role"] == "spectator" and spec["status"] == "playing"
            assert not {"chat", "notice", "seat", "chair_epoch", "takeover"} & spec.keys()
            assert not {"hand", "hands", "legal", "drawn", "deck", "rng"} & spec["view"].keys()
            rejected = await watch.post(f"{url}/command", json={
                "type": "room.chat", "room": room, "payload": {"text": "forbidden"},
            })
            assert rejected.status_code == 403 and rejected.json()["code"] == "spectator_readonly"
    finally:
        await asyncio.gather(player._stop_online(), spectator._stop_online())

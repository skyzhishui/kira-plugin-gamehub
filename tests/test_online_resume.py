"""Subscription intent survives a host restart; the authority still rules.

The resume record is advisory: these tests pin that a fresh link re-subscribes
to the recorded room/spectator selection and delegation, and that a denied
recorded room drops back to the lobby and clears the record instead of
looping or resurrecting stale state.
"""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import pytest
from aiohttp import WSMsgType
from online import EgressPolicy, OnlineLink, _read_resume, _write_local_json
from secure_store import write_advisory_json

ROOM = "a" * 16
HUMAN = "id_" + "h" * 22
AGENT = "id_" + "a" * 22
OTHER = "id_" + "o" * 22


def envelope(typ, payload, *, room=None, seq=None, rid=None):
    frame = {"v": 1, "type": typ, "payload": payload}
    if room is not None:
        frame["room"] = room
    if rid is not None:
        frame["rid"] = rid
    if seq is not None:
        frame["seq"] = seq
    return frame


def lobby_state():
    return envelope(
        "lobby.state", {"rooms": [], "roster": [], "events": [], "seq": 1}, seq=1
    )


def welcome(uid):
    return envelope("welcome", {"identity_id": uid, "resume_token": "r" * 32})


def player_view():
    return envelope(
        "room.state",
        {
            "room_id": ROOM,
            "status": "playing",
            "viewer_role": "player",
            "seat": 0,
            "chair_epoch": 7,
            "version": 3,
            "host_identity": HUMAN,
            "chairs": [
                {
                    "seat": 0,
                    "occupied": True,
                    "ready": True,
                    "profile": {
                        "identity_id": HUMAN,
                        "kind": "human",
                        "display": "Human",
                    },
                },
                {
                    "seat": 1,
                    "occupied": True,
                    "ready": True,
                    "profile": {
                        "identity_id": OTHER,
                        "kind": "human",
                        "display": "Other",
                    },
                },
            ],
            "turn": {
                "seat": 0,
                "turn_id": 4,
                "deadline": time.time() + 60,
                "phase": "active",
            },
            "view": {"kind": "gomoku", "size": 15, "cells": [], "moves": 4, "you": 1},
        },
        room=ROOM,
        seq=5,
    )


def spectator_view():
    return envelope(
        "room.state",
        {
            "room_id": ROOM,
            "status": "playing",
            "viewer_role": "spectator",
            "version": 3,
            "chairs": [
                {"seat": 0, "occupied": True, "ready": True},
                {"seat": 1, "occupied": True, "ready": True},
            ],
            "turn": {
                "seat": 0,
                "turn_id": 4,
                "deadline": time.time() + 60,
                "phase": "active",
            },
            "view": {"kind": "gomoku", "size": 15, "cells": [], "moves": 4},
        },
        room=ROOM,
        seq=6,
    )


class FakeSocket:
    def __init__(self, uid, frames):
        self.uid = uid
        self._frames = list(frames)
        self.sent = []
        self.closed = False
        self._idle = asyncio.Event()

    async def send_json(self, frame):
        self.sent.append(frame)

    async def receive(self, timeout=None):
        if not self._frames:
            raise asyncio.TimeoutError
        return SimpleNamespace(
            type=WSMsgType.TEXT, data=json.dumps(self._frames.pop(0))
        )

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._frames:
            return SimpleNamespace(
                type=WSMsgType.TEXT, data=json.dumps(self._frames.pop(0))
            )
        await self._idle.wait()
        raise StopAsyncIteration

    async def close(self):
        self.closed = True


class FakeTransport:
    origin = "https://authority.example"

    def __init__(self, sockets):
        self.sockets = {
            kind: (list(sock) if isinstance(sock, (list, tuple)) else [sock])
            for kind, sock in sockets.items()
        }

    async def json(self, path, token, *, body=None, rid=None, query=None):
        return {}

    async def socket(self, ticket):
        kind = "human" if "human" in ticket else "agent"
        queue = self.sockets[kind]
        return queue[0] if len(queue) == 1 else queue.pop(0)

    async def close(self):
        return None


async def wait_for(check, timeout=5):
    async def _wait():
        while not (result := check()):
            await asyncio.sleep(0.01)
        return result

    return await asyncio.wait_for(_wait(), timeout)


def start_link(tmp_path, monkeypatch, resume, sockets, *, auto_login=True):
    from online import _Install

    install = _Install(
        "https://authority.example",
        "install:" + "i" * 22,
        {"human": HUMAN, "agent": AGENT},
        "ghn_" + "n" * 43,
    )
    install.persist(tmp_path / "online-install.json")
    if auto_login:
        _write_local_json(tmp_path / "online-preferences.json", {"auto_login": True})
    write_advisory_json(tmp_path / "online-resume.json", resume)
    link = OnlineLink(tmp_path, EgressPolicy(dev_loopback=True))
    transport = FakeTransport(sockets)

    async def fake_request(role, path, **kwargs):
        await asyncio.sleep(0)
        return {"ticket": "ght_" + (role.kind * 9)[:43]}

    monkeypatch.setattr(link, "_request", fake_request)
    return link, transport


async def activate(link, transport):
    await link.start()
    link._transport = transport


@pytest.mark.asyncio
@pytest.mark.parametrize("auto_login", [True, False])
async def test_restart_resubscribes_both_drivers_and_migrates_local_mode(
    tmp_path, monkeypatch, auto_login
):
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), player_view()])
    agent = FakeSocket(AGENT, [welcome(AGENT), player_view()])
    link, transport = start_link(
        tmp_path,
        monkeypatch,
        {"rooms": {"human": ROOM, "agent": ROOM}, "delegation": [ROOM, 0, 7]},
        {"human": human, "agent": agent},
        auto_login=auto_login,
    )
    try:
        await link.start()
        if not auto_login:
            assert not link.state()["active"]
            await link.connect()
        link._transport = transport
        for socket in (human, agent):
            await wait_for(
                lambda s=socket: any(
                    f["type"] == "room.subscribe" and f.get("room") == ROOM
                    for f in s.sent
                )
            )
        assert [f["type"] for f in agent.sent] == ["room.subscribe"]
        await wait_for(
            lambda: (
                link.role_view("agent") is not None
                and link.role_view("human") is not None
            )
        )
        record = json.loads((tmp_path / "online-resume.json").read_text())
        assert "delegation" not in record
        assert record["control"] == {
            "room_id": ROOM,
            "seat": 0,
            "chair_epoch": 7,
            "agent_driving": True,
        }
        assert link.role_view("agent")["agent_driving"] is True
        assert link.role_view("agent")["seat"] == 0
        assert link.agent_move_mode(link.role_view("agent")) == "teammate"
        # The record survives close(): a restart is exactly what it is for.
        assert (tmp_path / "online-resume.json").is_file()
    finally:
        await link.close()
    assert (tmp_path / "online-resume.json").is_file()


async def test_manual_reconnect_keeps_resume_intent_after_a_write_failure(
    tmp_path, monkeypatch
):
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state()])
    agent = FakeSocket(AGENT, [welcome(AGENT)])
    human2 = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), player_view()])
    agent2 = FakeSocket(AGENT, [welcome(AGENT)])
    link, transport = start_link(
        tmp_path, monkeypatch, {}, {"human": [human, human2], "agent": [agent, agent2]}
    )
    events = []
    link.subscribe_room("human", events.append)

    def fail_write(*args, **kwargs):
        raise OSError("resume write failed")

    try:
        await activate(link, transport)
        for kind in ("human", "agent"):
            await link.wait_connected(kind=kind)
        old_role = link._roles["human"]
        old_generation = old_role.lobby_generation
        assert old_generation is not None
        old_role.room_id = ROOM
        link._set_room(old_role, {"room_id": ROOM})
        with monkeypatch.context() as patch:
            patch.setattr("online.secure_store.write_advisory_json", fail_write)
            link._remember_resume()
        assert _read_resume(tmp_path / "online-resume.json") == {}

        events.clear()
        await link.disconnect()
        # The real reader's finally has also run when disconnect returns.
        assert (
            old_role.task.done() and old_role.lobby_generation is None and human.closed
        )
        assert events == [None]
        await link.connect()
        link._transport = transport
        await wait_for(lambda: link.role_view("human"))
        new_generation = link._roles["human"].lobby_generation
        assert new_generation and new_generation != old_generation
        assert not link.lobby_ingress_live("human", old_generation)
        assert any(
            frame["type"] == "room.subscribe" and frame["room"] == ROOM
            for frame in human2.sent
        )
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_clear_bypasses_the_write_retry_cooldown(tmp_path, monkeypatch):
    """A failed write's retry gate must not swallow a later clear."""
    link, _ = start_link(
        tmp_path,
        monkeypatch,
        {"rooms": {"human": ROOM}},
        {"human": FakeSocket(HUMAN, []), "agent": FakeSocket(AGENT, [])},
    )
    assert (tmp_path / "online-resume.json").is_file()
    link._resume_last = {"rooms": {"human": ROOM}}
    link._resume_retry_at = time.monotonic() + 5.0  # simulate a recent write failure
    link._remember_resume()
    assert not (tmp_path / "online-resume.json").exists()
    assert link._resume == {} and link._resume_last == {"rooms": {}}


@pytest.mark.asyncio
async def test_denied_recorded_room_drops_and_clears_the_record(tmp_path, monkeypatch):
    denial = envelope("room.error", {"code": "not_in_room"}, room=ROOM)
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), denial, lobby_state()])
    agent = FakeSocket(AGENT, [welcome(AGENT)])
    link, transport = start_link(
        tmp_path,
        monkeypatch,
        {"rooms": {"human": ROOM}},
        {"human": human, "agent": agent},
    )
    try:
        await activate(link, transport)
        await wait_for(
            lambda: any(
                f["type"] == "room.subscribe" and f.get("room") == ROOM
                for f in human.sent
            )
        )
        await wait_for(lambda: link.role_view("human") is None)
        await wait_for(lambda: not (tmp_path / "online-resume.json").exists())
        # The agent never inherited the human's stale selection.
        assert not any(f["type"] == "room.subscribe" for f in agent.sent)
        # A same-process reconnect must not resurrect the denied selection:
        # the in-memory intent was cleared together with the record.
        human2 = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state()])
        transport.sockets["human"].append(human2)
        human.closed = True
        human._idle.set()
        await wait_for(
            lambda: human2.sent and human2.sent[0]["type"] == "lobby.subscribe"
        )
        await asyncio.sleep(0.2)
        assert not any(f["type"] == "room.subscribe" for f in human2.sent)
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_restart_resumes_spectating_when_no_room_is_recorded(
    tmp_path, monkeypatch
):
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), spectator_view()])
    agent = FakeSocket(AGENT, [welcome(AGENT)])
    link, transport = start_link(
        tmp_path, monkeypatch, {"spectator": ROOM}, {"human": human, "agent": agent}
    )
    try:
        await activate(link, transport)
        await wait_for(
            lambda: any(
                f["type"] == "spectate.subscribe" and f.get("room") == ROOM
                for f in human.sent
            )
        )
        await wait_for(lambda: link.state()["spectator_room"] is not None)
        assert link.state()["spectator_room"]["room_id"] == ROOM
        assert link.state()["spectator_room"]["chairs"][0] == {
            "seat": 0,
            "occupied": True,
            "ready": True,
        }
    finally:
        await link.close()
    assert _read_resume(tmp_path / "online-resume.json") == {"spectator": ROOM}


@pytest.mark.asyncio
async def test_logout_clears_the_resume_record(tmp_path, monkeypatch):
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), player_view()])
    agent = FakeSocket(AGENT, [welcome(AGENT)])
    link, transport = start_link(
        tmp_path,
        monkeypatch,
        {"rooms": {"human": ROOM, "agent": ROOM}},
        {"human": human, "agent": agent},
    )
    try:
        await activate(link, transport)
        await wait_for(lambda: link.role_view("human") is not None)
        await link.logout()
        assert not (tmp_path / "online-resume.json").exists()
        assert link._resume == {}
    finally:
        await link.close()


async def test_logout_does_not_depend_on_removing_the_advisory_record(
    tmp_path, monkeypatch
):
    human = FakeSocket(HUMAN, [welcome(HUMAN), lobby_state(), player_view()])
    agent = FakeSocket(AGENT, [welcome(AGENT)])
    link, transport = start_link(
        tmp_path,
        monkeypatch,
        {"rooms": {"human": ROOM}},
        {"human": human, "agent": agent},
    )
    from online import secure_store

    unlink = secure_store.remove_local_file

    def fail_resume_unlink(path, *args, **kwargs):
        if path == tmp_path / "online-resume.json":
            raise PermissionError
        return unlink(path, *args, **kwargs)

    try:
        await activate(link, transport)
        await wait_for(lambda: link.role_view("human") is not None)
        monkeypatch.setattr(secure_store, "remove_local_file", fail_resume_unlink)
        await link.logout()
        assert not (tmp_path / "online-install.json").exists()
        assert (tmp_path / "online-resume.json").is_file()
    finally:
        await link.close()


def test_corrupt_resume_degrades_to_no_intent(tmp_path):
    path = tmp_path / "online-resume.json"
    write_advisory_json(path, {})
    path.write_text("{not json", encoding="utf-8")
    assert _read_resume(path) == {}
    write_advisory_json(
        path,
        {
            "rooms": {"human": "nope", "agent": ROOM},
            "spectator": 7,
            "delegation": [ROOM, "0", 7],
        },
    )
    assert _read_resume(path) == {"rooms": {"agent": ROOM}}


def test_oversized_resume_is_ignored(tmp_path):
    path = tmp_path / "online-resume.json"
    write_advisory_json(path, {})
    path.write_text(
        json.dumps({"spectator": ROOM, "padding": "猫" * 24000}, ensure_ascii=False),
        encoding="utf-8",
    )
    assert _read_resume(path) == {}

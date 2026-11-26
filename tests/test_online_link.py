from __future__ import annotations

import asyncio
import os
import secrets
import socket
from collections.abc import Callable
from pathlib import Path

import pytest
import pytest_asyncio
from aiohttp import ClientSession, ClientTimeout, web
from aiohttp.test_utils import TestServer

from online import EgressPolicy, OnlineError, OnlineLink, _Role, _Transport


@pytest.mark.asyncio
async def test_egress_defaults_fail_closed():
    with pytest.raises(OnlineError, match="origin_blocked"):
        await EgressPolicy().pin("http://8.8.8.8")

    received, forwarded = [], []
    ticket = "ght_" + secrets.token_urlsafe(32)

    async def sink(request):
        forwarded.append(request.query.get("token"))
        return web.Response()

    target = web.Application()
    target.router.add_get("/sink", sink)
    async with TestServer(target, host="127.0.0.1") as other_origin:
        async def redirect(request):
            received.append(request.query.get("token"))
            raise web.HTTPTemporaryRedirect(other_origin.make_url("/sink").with_query(token=ticket))

        app = web.Application()
        app.router.add_get("/v1/ws", redirect)
        async with TestServer(app, host="127.0.0.1") as server:
            origin = str(server.make_url("/").origin())
            transport = _Transport(origin, await EgressPolicy(dev_loopback=True).pin(origin))
            try:
                with pytest.raises(OnlineError, match="remote_redirect"):
                    await transport.socket(ticket)
            finally:
                await transport.close()
    assert received == [ticket] and not forwarded


@pytest.mark.asyncio
async def test_discarded_delegate_snapshot_settles_the_follow(tmp_path):
    link = OnlineLink(tmp_path)
    room = "abcdefghijklmnop"
    role = _Role("agent", "agent-id")
    link._roles["agent"] = role
    role.ready.set()
    seen = []
    link.subscribe_room("agent", seen.append)

    class Socket:
        closed = False

        async def send_json(self, frame):
            assert frame["type"] == "room.subscribe"
            await link._on_frame(role, {"type": "room.state", "room": room, "rid": frame["rid"], "seq": 1,
                                        "payload": {"delegate": True, "chairs": [], "viewer_role": "player",
                                                    "seat": 0, "view": {"kind": "uno", "hand": ["private"]}}})

    role.socket = Socket()
    with pytest.raises(OnlineError, match="^forbidden$") as denied:
        await asyncio.wait_for(link._follow(role, room), 1)
    assert denied.value.status == 403 and denied.value.room_id is None
    assert role.room_id is None and link.role_view("agent") is None and not seen and not role.pending


async def _wait_for(check: Callable, *, timeout: float = 8):
    async def ready():
        while not (value := check()):
            await asyncio.sleep(0.02)
        return value

    return await asyncio.wait_for(ready(), timeout)


@pytest_asyncio.fixture
async def authority(tmp_path):
    checkout = os.environ.get("GAMEHUB_SERVER_CHECKOUT")
    if not checkout:
        pytest.skip("set GAMEHUB_SERVER_CHECKOUT and optionally GAMEHUB_SERVER_PYTHON for standalone server integration")
    server = Path(checkout)
    python = Path(os.environ.get("GAMEHUB_SERVER_PYTHON", str(server / ".venv/bin/python")))
    fixed = secrets.token_urlsafe(32)
    env = {**os.environ, "GAMEHUB_AUTH_MODE": "fixed", "GAMEHUB_AUTH_TOKEN": fixed, "PYTHONDONTWRITEBYTECODE": "1"}
    env.pop("GAMEHUB_AUTH_TOKEN_FILE", None)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(16)
    port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    # Pass an already bound socket so no competing process can take the port.
    try:
        child = await asyncio.create_subprocess_exec(
            str(python), "-c", "import socket, sys; from aiohttp import web; from server.app import create_app; "
            "web.run_app(create_app(db_path=sys.argv[1]), sock=socket.socket(fileno=int(sys.argv[2])), access_log=None)",
            str(tmp_path / "authority.db"), str(listener.fileno()), cwd=server, env=env, pass_fds=(listener.fileno(),),
            stdout=asyncio.subprocess.DEVNULL,
        )
    finally:
        listener.close()
    try:
        async def ready():
            async with ClientSession(timeout=ClientTimeout(total=0.25)) as client:
                while True:
                    assert child.returncode is None
                    try:
                        async with client.get(origin + "/v1/healthz") as reply:
                            assert reply.status == 200
                            return
                    except (OSError, asyncio.TimeoutError):
                        await asyncio.sleep(0.02)

        await asyncio.wait_for(ready(), 5)
        yield origin, fixed
    finally:
        if child.returncode is None:
            child.terminate()
            try:
                await asyncio.wait_for(child.wait(), 6)
            except asyncio.TimeoutError:
                child.kill()
                await child.wait()

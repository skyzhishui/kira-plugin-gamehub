import asyncio
import importlib
import os
import socket
import stat
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

import online
import pytest
from online import OnlineError, OnlineLink, _Install

ORIGIN = "https://authority.example"
FIXED = "F" * 43
INSTALL_ID = "install:" + "I" * 22
INSTANCE = "ghn_" + "N" * 43
UIDS = {kind: "id_" + kind[0] * 22 for kind in ("human", "agent")}
PROFILES = {
    kind: {"identity_id": uid, "kind": kind, "display": kind}
    for kind, uid in UIDS.items()
}
BEARERS = {kind: "ghb_" + kind[0] * 43 for kind in UIDS}


@pytest.fixture
def authority(monkeypatch):
    mock = SimpleNamespace(
        pin=AsyncMock(),
        allow_http=False,
        instances=[],
        calls=[],
        instance_token=INSTANCE,
    )
    # Mirror the EgressPolicy surface the link mutates at runtime.
    mock.set_allow_http = lambda value: setattr(mock, "allow_http", value is True)

    class Transport:
        def __init__(self, origin, resolver):
            assert origin == ORIGIN
            self.close = AsyncMock()
            mock.instances.append(self)

        async def json(self, path, token, *, body, **kwargs):
            mock.calls.append((path, token))
            if path == "/v1/auth/enroll":
                assert token == FIXED and body == {}
                return {
                    "installation_id": INSTALL_ID,
                    "instance_token": INSTANCE,
                    "profiles": PROFILES,
                    "tokens": BEARERS,
                }
            if path == "/v1/auth/enroll/refresh":
                assert token == mock.instance_token
                kind = body["kind"]
                return {
                    "installation_id": INSTALL_ID,
                    "profile": PROFILES[kind],
                    "token": BEARERS[kind],
                }
            assert path == "/v1/auth/ws-ticket" and token in BEARERS.values()
            return {}

    async def run(link, role):
        # Exercise real refresh and replace only the socket reader.
        await link._request(role, "/v1/auth/ws-ticket", body={})
        role.socket = SimpleNamespace(closed=False)
        role.ready.set()
        await asyncio.Future()

    monkeypatch.setattr(online, "_Transport", Transport)
    monkeypatch.setattr(OnlineLink, "_run", run)
    return mock


@pytest.mark.parametrize("auto_login", [None, False, True])
async def test_restart_requires_an_explicit_stored_opt_in(
    tmp_path, authority, auto_login
):
    link = OnlineLink(tmp_path, authority)
    try:
        await link.login(ORIGIN, FIXED, auto_login=auto_login)
        await link.wait_connected()
        assert link.state()["connected"] is True
        await link.disconnect()
        await link.start()
        assert link.state()["active"] is False
    finally:
        await link.close()

    install = tmp_path / "online-install.json"
    prefs = tmp_path / "online-preferences.json"
    if os.name == "posix":
        assert stat.S_IMODE(install.stat().st_mode) == 0o600
    assert FIXED not in install.read_text()
    if auto_login is None:
        assert not prefs.exists()
    else:
        if os.name == "posix":
            assert stat.S_IMODE(prefs.stat().st_mode) == 0o600
        assert online._read_local_json(prefs) == {
            "auto_login": auto_login,
            "allow_http": False,
        }
    authority.calls.clear()
    authority.pin.reset_mock()
    restarted = OnlineLink(tmp_path, authority)
    try:
        await restarted.start()
        await restarted.wait_connected()
        state = restarted.state()
        assert state["configured"] is True and state["base_url"] == ORIGIN
        assert (
            state["auto_login"]
            is state["active"]
            is state["connected"]
            is (auto_login is True)
        )
        if auto_login is True:
            assert ("/v1/auth/enroll/refresh", INSTANCE) in authority.calls
            assert ("/v1/auth/enroll", FIXED) not in authority.calls
        else:
            authority.pin.assert_not_awaited()
            assert not authority.calls
    finally:
        await restarted.close()


@pytest.mark.parametrize("stored", [None, 1, "true", False, "corrupt"])
async def test_invalid_or_false_preference_does_not_start_readers(
    tmp_path, authority, stored
):
    _Install(ORIGIN, INSTALL_ID, UIDS, INSTANCE).persist(
        tmp_path / "online-install.json"
    )
    prefs = tmp_path / "online-preferences.json"
    if stored == "corrupt":
        prefs.write_text("{")
    else:
        online._write_local_json(prefs, {"auto_login": stored})
    link = OnlineLink(tmp_path, authority)
    try:
        await link.start()
        state = link.state()
        assert (
            state["configured"] is True
            and state["auto_login"] is state["active"] is False
        )
        authority.pin.assert_not_awaited()
    finally:
        await link.close()


@pytest.mark.parametrize(
    ("failed_file", "previous", "failed_rollback"),
    [
        ("install", None, False),
        ("install", True, False),
        ("preferences", None, False),
        ("preferences", True, False),
        ("preferences", True, True),
    ],
)
async def test_login_storage_failure_keeps_existing_preference_and_allows_recovery(
    tmp_path,
    authority,
    monkeypatch,
    failed_file,
    previous,
    failed_rollback,
):
    link = OnlineLink(tmp_path, authority)
    install = tmp_path / "online-install.json"
    prefs = tmp_path / "online-preferences.json"
    write = online._write_local_json
    unlink = online.secure_store.remove_local_file

    def fail_write(path, payload):
        if path == tmp_path / f"online-{failed_file}.json":
            raise OSError("write failed")
        write(path, payload)

    def fail_unlink(path):
        if failed_rollback and path == install:
            raise OSError("rollback failed")
        unlink(path)

    try:
        if previous is not None:
            await link.set_auto_login(previous)
        before = prefs.read_bytes() if prefs.exists() else None
        with monkeypatch.context() as patch:
            patch.setattr(online, "_write_local_json", fail_write)
            patch.setattr(online.secure_store, "remove_local_file", fail_unlink)
            with pytest.raises(OnlineError, match="^credential_storage$") as error:
                await link.login(ORIGIN, FIXED, auto_login=not previous)

        assert error.value.status == 503
        authority.instances[0].close.assert_awaited_once()
        assert authority.calls == [("/v1/auth/enroll", FIXED)]
        state = link.state()
        assert state["auto_login"] is (previous is True)
        assert (prefs.read_bytes() if prefs.exists() else None) == before
        assert state["active"] is state["connected"] is False
        assert state["configured"] is install.exists() is failed_rollback
        assert not list(tmp_path.glob(".online-*"))

        authority.calls.clear()
        if failed_rollback:
            with pytest.raises(OnlineError, match="^already_configured$"):
                await link.login(ORIGIN, FIXED)
            await link.connect()
            await link.wait_connected()
            assert ("/v1/auth/enroll/refresh", INSTANCE) in authority.calls
            assert ("/v1/auth/enroll", FIXED) not in authority.calls
        else:
            await link.login(ORIGIN, FIXED, auto_login=not previous)
            await link.wait_connected()
            assert online._read_local_json(prefs) == {
                "auto_login": not previous,
                "allow_http": False,
            }
        assert link.state()["connected"] is True
    finally:
        await link.close()


async def test_preference_does_not_toggle_session_and_logout_preserves_it(
    tmp_path, authority
):
    link = OnlineLink(tmp_path, authority)
    try:
        await link.set_auto_login(True)
        with pytest.raises(OnlineError, match="^not_configured$"):
            await link.connect()
        authority.pin.assert_not_awaited()
        await link.login(ORIGIN, FIXED)
        await link.wait_connected()
        await link.set_auto_login(False)
        assert link.state()["connected"] is True
        await link.disconnect()
        await link.set_auto_login(True)
        state = link.state()
        assert state["configured"] is state["auto_login"] is True
        assert state["active"] is state["connected"] is False
        assert state["profiles"] == {"human": None, "agent": None}
        assert state["lobby"] is state["room"] is None

        updated = "ghn_" + "U" * 43
        _Install(ORIGIN, INSTALL_ID, UIDS, updated).persist(
            tmp_path / "online-install.json"
        )
        authority.instance_token = updated
        authority.calls.clear()
        await asyncio.gather(link.connect(), link.connect())
        for kind in UIDS:
            await link.wait_connected(kind=kind)
        assert authority.calls.count(("/v1/auth/enroll/refresh", updated)) == 2
        assert ("/v1/auth/enroll", FIXED) not in authority.calls
        assert {
            kind: profile["identity_id"]
            for kind, profile in link.state()["profiles"].items()
        } == UIDS

        await link.logout()
        state = link.state()
        assert state["configured"] is state["active"] is state["connected"] is False
        assert state["auto_login"] is True and state["base_url"] is None
        assert not (tmp_path / "online-install.json").exists()
    finally:
        await link.close()

    authority.pin.reset_mock()
    restarted = OnlineLink(tmp_path, authority)
    try:
        await restarted.start()
        assert restarted.state()["auto_login"] is True
        assert restarted.state()["configured"] is restarted.state()["active"] is False
        authority.pin.assert_not_awaited()
    finally:
        await restarted.close()


async def test_allow_http_preference_persists_and_restores(tmp_path, authority):
    link = OnlineLink(tmp_path, authority)
    prefs = tmp_path / "online-preferences.json"
    try:
        state = link.state()
        assert state["allow_http"] is state["allow_http_locked"] is False
        await link.set_allow_http(True)
        if os.name == "posix":
            assert stat.S_IMODE(prefs.stat().st_mode) == 0o600
        assert online._read_local_json(prefs) == {
            "auto_login": False,
            "allow_http": True,
        }
        assert link.state()["allow_http"] is True
        # The startup preference and the http opt-in share one file, so neither write may drop the other.
        await link.set_auto_login(True)
        assert online._read_local_json(prefs) == {
            "auto_login": True,
            "allow_http": True,
        }
        await link.set_allow_http(False)
        assert link.state()["allow_http"] is False
        assert online._read_local_json(prefs) == {
            "auto_login": True,
            "allow_http": False,
        }
        await link.set_allow_http(True)
    finally:
        await link.close()

    authority.allow_http = False
    restarted = OnlineLink(tmp_path, authority)
    try:
        await restarted.start()
        state = restarted.state()
        assert state["allow_http"] is True and state["allow_http_locked"] is False
        assert state["auto_login"] is True
    finally:
        await restarted.close()


async def test_host_policy_allow_http_is_a_floor_for_the_runtime_toggle(tmp_path):
    from online import EgressPolicy

    link = OnlineLink(tmp_path, EgressPolicy(allow_http=True))
    prefs = tmp_path / "online-preferences.json"
    try:
        state = link.state()
        assert state["allow_http"] is True and state["allow_http_locked"] is True
        # The login card may not remove an operator's opt-in; the write is accepted but the floor holds.
        await link.set_allow_http(False)
        state = link.state()
        assert state["allow_http"] is True and state["allow_http_locked"] is True
        assert online._read_local_json(prefs) == {
            "auto_login": False,
            "allow_http": False,
        }
        await link.set_allow_http(True)
        assert link.state()["allow_http"] is True
    finally:
        await link.close()


async def test_runtime_toggle_reaches_the_egress_policy(tmp_path, monkeypatch):
    from online import EgressPolicy

    loop = asyncio.get_running_loop()
    resolve = AsyncMock(
        return_value=[
            (
                socket.AF_INET,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("8.8.8.8", 80),
            )
        ]
    )
    monkeypatch.setattr(loop, "getaddrinfo", resolve)
    link = OnlineLink(tmp_path, EgressPolicy())
    try:
        with pytest.raises(OnlineError, match="^origin_blocked$"):
            await link._policy.pin("http://authority.example")
        await link.set_allow_http(True)
        pinned = await link._policy.pin("http://authority.example")
        assert (await pinned.resolve("authority.example", 80))[0]["host"] == "8.8.8.8"
        await link.set_allow_http(False)
        with pytest.raises(OnlineError, match="^origin_blocked$"):
            await link._policy.pin("http://authority.example")
    finally:
        await link.close()


async def test_disabling_runtime_http_keeps_https_transport(tmp_path, authority):
    link = OnlineLink(tmp_path, authority)
    try:
        await link.set_allow_http(True)
        await link.login(ORIGIN, FIXED)
        await link.wait_connected()
        transport = await link._get_transport()
        reader = link._roles["human"].task

        await link.set_allow_http(False)

        assert not link.state()["allow_http"]
        assert link.state()["connected"] and link._roles["human"].task is reader
        assert await link._get_transport() is transport
        transport.close.assert_not_awaited()
    finally:
        await link.close()


async def test_disconnect_invalidates_roles_and_notifies_before_transport_cleanup(
    tmp_path, authority
):
    link = OnlineLink(tmp_path, authority)
    events = []
    room = {"room_id": "a" * 16}
    try:
        await link.login(ORIGIN, FIXED)
        roles = link._roles.copy()
        pending = asyncio.get_running_loop().create_future()
        for kind, role in roles.items():
            await link.wait_connected(kind=kind)
            role.room_id = room["room_id"]
            link._set_room(role, room)
            link.subscribe_room(
                kind,
                lambda value, kind=kind: events.append(
                    (kind, value, link.state()["active"])
                ),
            )
        roles["agent"].pending["rid"] = (pending, None, None)
        roles["agent"].lobby_generation = "generation"

        async def close_transport():
            assert events == [("human", None, False), ("agent", None, False)]
            assert pending.result() == ("disconnected", {})
            assert link.lobby_agent_scope() is None
            assert all(
                role.socket is None and not role.ready.is_set()
                for role in roles.values()
            )

        authority.instances[0].close.side_effect = close_transport
        assert link.role_view("human") == {**room, "agent_driving": False}
        await link.disconnect()
        await link.disconnect()
        assert events == [("human", None, False), ("agent", None, False)]
        authority.instances[0].close.assert_awaited_once()
    finally:
        await link.close()


async def test_unreadable_install_never_activates_and_can_be_forgotten(
    tmp_path, authority
):
    install = tmp_path / "online-install.json"
    online._write_local_json(install, {})
    link = OnlineLink(tmp_path, authority)
    try:
        await link.set_auto_login(True)
        await link.start()
        assert link.state()["configured"] and not link.state()["active"]
        assert link.state()["base_url"] is None
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.connect()
        assert error.value.reason == "corrupt"
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.login(ORIGIN, FIXED)
        assert error.value.reason == "corrupt"
        authority.pin.assert_not_awaited()
        await link.logout()
        assert not install.exists() and not link.state()["configured"]
    finally:
        await link.close()


async def test_fastapi_facade_validates_session_operations(
    tmp_path, authority, monkeypatch, caplog
):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI, Request
    from httpx import ASGITransport, AsyncClient

    package = ModuleType("gamehub_login_facade_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    monkeypatch.setitem(sys.modules, f"{package.__name__}.online", online)
    module = importlib.import_module(f"{package.__name__}.host.online_web")

    link = OnlineLink(tmp_path, authority)
    local_display = AsyncMock(return_value="")
    facade = module.OnlineWeb(
        SimpleNamespace(
            online_link=link, api=SimpleNamespace(online_local_display=local_display)
        )
    )
    app = FastAPI()
    app.state.disable_auth = True

    @app.get("/online")
    async def status(request: Request):
        return facade.status(request)

    @app.post("/online/{operation}")
    async def write(request: Request, operation: str):
        return await facade.write(request, operation)

    login = {"url": ORIGIN, "token": FIXED, "auto_login": True}
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="https://kira.example"
        ) as client:

            async def post(op, body, status=200, code=None, **kwargs):
                response = await client.post(f"/online/{op}", json=body, **kwargs)
                assert (
                    response.status_code == status
                    and response.headers["Cache-Control"] == "no-store"
                )
                payload = response.json()
                if code is not None:
                    assert payload["code"] == code
                return payload["data"]

            operations = {
                "login": login,
                "preferences": {"auto_login": False},
                "connect": {},
                "disconnect": {},
                "logout": {},
            }
            for op, body in operations.items():
                await post(op, body, 403, "online_read_only")
            app.state.disable_auth = False
            for op, body in operations.items():
                await post(
                    op,
                    body,
                    403,
                    "online_read_only",
                    headers={"origin": "https://other.example"},
                )
            for invalid in ("true", 1, None):
                await post(
                    "login", {**login, "auto_login": invalid}, 400, "invalid_request"
                )
                await post(
                    "preferences", {"auto_login": invalid}, 400, "invalid_request"
                )
                await post(
                    "preferences", {"allow_http": invalid}, 400, "invalid_request"
                )
            await post("preferences", {}, 400, "invalid_request")
            await post(
                "preferences",
                {"allow_http": True, "unexpected": True},
                400,
                "invalid_request",
            )
            for op in ("connect", "disconnect", "logout"):
                await post(op, {"unexpected": True}, 400, "invalid_request")
            await post("connect", {}, 409, "not_configured")
            local_display.assert_not_awaited()
            authority.pin.assert_not_awaited()

            sensitive = "unexpected token or absolute path"

            def fail_state(**_):
                raise RuntimeError(sensitive)

            with monkeypatch.context() as patch:
                patch.setattr(link, "state", fail_state)
                patch.setattr(
                    link, "login", AsyncMock(side_effect=RuntimeError(sensitive))
                )
                for response in (
                    await client.get("/online"),
                    await client.post("/online/login", json=login),
                ):
                    assert (
                        response.status_code == 500
                        and response.headers["Cache-Control"] == "no-store"
                    )
                    assert (
                        response.json()["code"] == "internal"
                        and response.json()["data"] is None
                    )
                    assert sensitive not in response.text and FIXED not in response.text
                patch.setattr(
                    link,
                    "login",
                    AsyncMock(
                        side_effect=OnlineError(
                            "credential_storage",
                            503,
                            reason="owner_mismatch",
                        )
                    ),
                )
                response = await client.post("/online/login", json=login)
                assert (
                    response.status_code == 503
                    and response.json()["reason"] == "owner_mismatch"
                )
            assert sum(record.exc_info is not None for record in caplog.records) >= 2

            state = await post("login", login)
            assert state["active"] is state["auto_login"] is True
            assert (await post("preferences", {"auto_login": False}))[
                "connected"
            ] is True
            toggled = await post("preferences", {"allow_http": True})
            assert (
                toggled["allow_http"] is True and toggled["allow_http_locked"] is False
            )
            both = await post("preferences", {"auto_login": True, "allow_http": False})
            assert both["auto_login"] is True and both["allow_http"] is False
            assert (await post("disconnect", {}))["active"] is False
            app.state.disable_auth = True
            hidden = (await client.get("/online")).json()["data"]
            assert (
                hidden["configured"]
                is hidden["active"]
                is hidden["auto_login"]
                is hidden["writable"]
                is False
            )
            assert hidden["base_url"] is None
            app.state.disable_auth = False
            assert (await post("connect", {}))["connected"] is True
            assert (await post("logout", {}))["configured"] is False
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_login_and_preference_report_unsupported_storage_without_enrolling(
    tmp_path, authority, monkeypatch
):
    store = online.secure_store
    monkeypatch.setattr(store, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(
        store, "_dpapi_functions", Mock(side_effect=store.StorageError("unsupported"))
    )
    link = OnlineLink(tmp_path, authority)
    try:
        await link.start()
        # Nothing is stored; reading it reports why instead of "absent".
        assert link.state()["configured"] is True
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.connect()
        assert error.value.reason == "unsupported"
        for operation in (link.set_auto_login(True), link.login(ORIGIN, FIXED)):
            with pytest.raises(OnlineError, match="^credential_storage$") as error:
                await operation
            assert error.value.status == 503 and error.value.reason == "unsupported"
        assert link.state()["auto_login"] is False
        assert not list(tmp_path.iterdir())
        authority.pin.assert_not_awaited()
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_login_probes_the_store_before_enrolling(
    tmp_path, authority, monkeypatch
):
    link = OnlineLink(tmp_path, authority)
    probe = Mock(side_effect=online.secure_store.StorageError("permissions"))
    monkeypatch.setattr(online.secure_store, "check_writable", probe)
    try:
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.login(ORIGIN, FIXED)
        assert (error.value.status, error.value.reason) == (503, "permissions")
        probe.assert_called_once_with(link._path)
        authority.pin.assert_not_awaited()
        assert authority.calls == [] and not list(tmp_path.iterdir())
    finally:
        await link.close()


@pytest.mark.skipif(
    os.name != "posix" or os.geteuid() == 0, reason="POSIX permission semantics"
)
@pytest.mark.asyncio
async def test_login_reports_an_unwritable_data_directory_before_enrolling(
    tmp_path, authority
):
    tmp_path.chmod(0o500)
    link = OnlineLink(tmp_path, authority)
    try:
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.login(ORIGIN, FIXED)
        assert error.value.status == 503
        assert error.value.reason in {"permissions", "io"}
        authority.pin.assert_not_awaited()
        assert authority.calls == []
    finally:
        tmp_path.chmod(0o700)
        await link.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("auto_login", [False, True])
async def test_saved_activation_preflights_storage_once_and_allows_recovery(
    tmp_path, authority, monkeypatch, auto_login
):
    path = tmp_path / "online-install.json"
    _Install(ORIGIN, INSTALL_ID, UIDS, INSTANCE).persist(path)
    saved = path.read_bytes()
    online._write_local_json(
        tmp_path / "online-preferences.json", {"auto_login": auto_login}
    )
    probe = Mock(
        wraps=online.secure_store.check_writable,
        side_effect=online.secure_store.StorageError("permissions"),
    )
    monkeypatch.setattr(online.secure_store, "check_writable", probe)
    link = OnlineLink(tmp_path, authority)
    try:
        await link.start()
        state = link.state()
        assert state["configured"] and state["auto_login"] is auto_login
        assert not state["active"] and not state["connected"]
        assert probe.call_count == int(auto_login)
        await link.start()
        with pytest.raises(OnlineError, match="^credential_storage$") as error:
            await link.connect()
        assert (error.value.status, error.value.reason) == (503, "permissions")
        assert probe.call_count == int(auto_login) + 1
        authority.pin.assert_not_awaited()
        assert not authority.calls and path.read_bytes() == saved

        probe.reset_mock(side_effect=True)
        await link.connect()
        await link.wait_connected()
        assert link.state()["connected"]
        await link.connect()
        probe.assert_called_once_with(path)
        assert path.read_bytes() == saved
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_enrollment_failure_not_masked_by_failed_transport_close(
    tmp_path, authority, monkeypatch
):
    class BrokenTransport:
        def __init__(self, *_):
            pass

        async def json(self, *_, **__):
            raise OnlineError("unauthorized", 401)

        async def close(self):
            raise RuntimeError("broken cleanup")

    monkeypatch.setattr(online, "_Transport", BrokenTransport)
    link = OnlineLink(tmp_path, authority)
    try:
        with pytest.raises(OnlineError, match="^unauthorized$") as error:
            await link.login(ORIGIN, FIXED)
        assert error.value.status == 401
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_activation_failure_keeps_committed_install_for_connect(
    tmp_path, authority, monkeypatch
):
    activate = OnlineLink._activate

    def fail_activate(self, *args, **kwargs):
        activate(self, *args, **kwargs)
        raise RuntimeError("activation failed")

    link = OnlineLink(tmp_path, authority)
    try:
        with monkeypatch.context() as patch:
            patch.setattr(OnlineLink, "_activate", fail_activate)
            with pytest.raises(RuntimeError, match="^activation failed$"):
                await link.login(ORIGIN, FIXED, auto_login=True)
        assert link.state()["configured"] is True and link.state()["active"] is False
        await link.connect()
        await link.wait_connected()
        assert link.state()["connected"] is True
        assert ("/v1/auth/enroll/refresh", INSTANCE) in authority.calls
    finally:
        await link.close()

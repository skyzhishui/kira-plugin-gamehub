import base64
import ctypes
import hashlib
import json
import os
import stat
import sys
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

# Keep the shared local import separate under either host's Ruff source roots.
# isort: split
import secure_store as store

posix = pytest.mark.skipif(os.name != "posix", reason="POSIX file semantics")


@pytest.mark.parametrize("owner", ["user", "token_owner", "foreign"])
@pytest.mark.parametrize(
    "kind", ["legacy", "advisory", "envelope", "private_envelope", "wrong_ace"]
)
def test_windows_existing_file_owner_and_acl(tmp_path, monkeypatch, owner, kind):
    path = tmp_path / "install.json"
    user_sid, default_sid, foreign_sid = 101, 202, 303
    owner_sid = {"user": user_sid, "token_owner": default_sid, "foreign": foreign_sid}[
        owner
    ]
    private = kind in {"private_envelope", "wrong_ace"}
    envelope = kind in {"envelope", "private_envelope", "wrong_ace"}
    raw = (
        b'{"v":1,"alg":"dpapi:user:v1","data":"YQ=="}' if envelope else b'{"old":true}'
    )
    path.write_bytes(raw)
    ptr, dword = ctypes.c_void_p, ctypes.c_uint32
    ace = (dword * 3)(
        0, store._FILE_ALL_ACCESS, default_sid if kind == "wrong_ace" else user_sid
    )

    def put(out, value, ctype=ptr):
        ctypes.cast(out, ctypes.POINTER(ctype))[0] = value

    def token_info(_token, info_class, buffer, _size, _length):
        put(buffer, {1: user_sid, 4: default_sid}[info_class])
        return 1

    def security_info(
        _handle, _object_type, flags, out_owner, _group, out_acl, _sacl, descriptor
    ):
        put(out_owner, owner_sid)
        if flags & 4:
            put(out_acl, 404 if private else None)
        put(descriptor, 505)
        return 0

    def equal_sid(lhs, rhs):
        address = lhs.value if isinstance(lhs, ptr) else lhs
        return (ace[2] if address == ctypes.addressof(ace) + 8 else address) == rhs

    def read(_handle, buffer, size, transferred, _overlapped):
        data = path.read_bytes()[:size]
        ctypes.memmove(buffer, data, len(data))
        put(transferred, len(data), dword)
        return 1

    files = store._WindowsFiles.__new__(store._WindowsFiles)
    files.kernel = SimpleNamespace(
        GetCurrentProcess=Mock(return_value=42), ReadFile=Mock(side_effect=read)
    )
    files.security = SimpleNamespace(
        OpenProcessToken=Mock(side_effect=lambda _p, _a, out: put(out, 77) or 1),
        GetTokenInformation=Mock(side_effect=token_info),
        GetSecurityInfo=Mock(side_effect=security_info),
        EqualSid=Mock(side_effect=equal_sid),
        GetSecurityDescriptorControl=Mock(
            side_effect=lambda _d, out, _r: put(out, 0x1000, ctypes.c_ushort) or 1
        ),
        GetAclInformation=Mock(
            side_effect=lambda _a, out, _s, _c: put(out, 1, dword) or 1
        ),
        GetAce=Mock(
            side_effect=lambda _a, _i, out: put(out, ctypes.addressof(ace)) or 1
        ),
    )
    files.directory = lambda _: nullcontext(1)
    files._open = Mock(return_value=2)
    files._check_type = Mock()
    files._free = Mock()
    files._close = Mock()
    files._remove_open = Mock(side_effect=lambda _: path.unlink())
    monkeypatch.setattr(store, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(store, "_WindowsFiles", lambda: files)
    monkeypatch.setattr(store, "_dpapi_functions", lambda: (None, None))
    decrypt = Mock(return_value=b'{"ok":true}')
    monkeypatch.setattr(store, "_dpapi", decrypt)

    load = store.read_advisory_json if kind == "advisory" else store.read_secret_json
    if owner == "foreign" or kind in {"legacy", "envelope", "wrong_ace"}:
        reason = (
            "owner_mismatch"
            if owner == "foreign"
            else ("legacy_plaintext" if kind == "legacy" else "permissions")
        )
        with pytest.raises(store.StorageError, match=f"^{reason}$"):
            load(path)
        decrypt.assert_not_called()
    else:
        assert load(path) == ({"old": True} if kind == "advisory" else {"ok": True})
    token_classes = [
        call.args[1] for call in files.security.GetTokenInformation.call_args_list
    ]
    assert token_classes == ([1] if owner == "user" else [1, 4])

    if owner == "foreign":
        with pytest.raises(store.StorageError, match="^owner_mismatch$"):
            store.remove_local_file(path)
        assert path.exists()
        files._remove_open.assert_not_called()
    else:
        store.remove_local_file(path)
        assert not path.exists()
        files._remove_open.assert_called_once_with(2)


def test_windows_file_disposition_passes_a_single_byte_boolean():
    def delete(handle, kind, buffer, size):
        assert (handle, kind, size) == (123, 4, 1)
        assert ctypes.string_at(buffer, size) == b"\x01"
        return 1

    set_info = Mock(side_effect=delete)
    files = store._WindowsFiles.__new__(store._WindowsFiles)
    files.kernel = SimpleNamespace(SetFileInformationByHandle=set_info)
    files._remove_open(123)
    set_info.assert_called_once()


@posix
def test_posix_uses_plain_file_access(tmp_path):
    """No owner, mode or ancestor checks: the host owns the data directory, the
    same way the host and every other plugin store their own state."""
    locked = tmp_path / "locked"
    parent = locked / "data"
    parent.mkdir(parents=True)
    parent.chmod(0o775)
    path = parent / "install.json"
    path.write_text('{"instance_token":"x"}')
    path.chmod(0o644)
    locked.chmod(0o111)
    try:
        store.write_secret_json(path, {"instance_token": "y"})
        assert store.check_writable(path) is None
        assert store.read_secret_json(path) == {"instance_token": "y"}
        store.remove_local_file(path)
        assert not path.exists()
    finally:
        locked.chmod(0o755)
    assert stat.S_IMODE(parent.stat().st_mode) == 0o775
    # Creating the directory is left to the first write; it stays private and
    # nothing but the credential is left behind.
    fresh = tmp_path / "missing" / "data" / "install.json"
    store.write_secret_json(fresh, {"ok": True})
    assert store.read_secret_json(fresh) == {"ok": True}
    assert stat.S_IMODE(fresh.parent.stat().st_mode) == 0o700
    assert [entry.name for entry in fresh.parent.iterdir()] == [fresh.name]


def test_unusable_store_reports_reason_instead_of_absent(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "sys", SimpleNamespace(platform="win32"))
    unavailable = Mock(side_effect=store.StorageError("unsupported"))
    monkeypatch.setattr(store, "_dpapi_functions", unavailable)
    path = tmp_path / "missing" / "install.json"
    # Without a usable store nothing is read or written, and reading reports
    # why instead of treating the file as absent.
    for operation in (
        lambda: store.read_secret_json(path),
        lambda: store.write_secret_json(path, {"secret": "token"}),
        lambda: store.check_writable(path),
    ):
        with pytest.raises(store.StorageError, match="^unsupported$"):
            operation()
    assert not path.parent.exists()


@pytest.fixture
def fake_windows(monkeypatch):
    monkeypatch.setattr(store, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(store, "_dpapi_functions", Mock(return_value=(None, None)))
    monkeypatch.setattr(
        store, "_windows_read", lambda path, limit, **_: path.read_bytes()[: limit + 1]
    )
    monkeypatch.setattr(
        store, "_windows_write", lambda path, raw: path.write_bytes(raw)
    )
    # Removal is the one Windows primitive these tests exercise end to end.
    monkeypatch.setattr(
        store,
        "_WindowsFiles",
        lambda: SimpleNamespace(remove=lambda path: path.unlink()),
    )

    # Model DPAPI expansion and integrity without depending on a Windows DLL.
    def crypt(raw, *, decrypt, machine):
        prefix = bytes([machine]) * 512
        if decrypt:
            if not raw.startswith(prefix) or len(raw) < len(prefix) + 32:
                return None
            digest, raw = raw[len(prefix) : len(prefix) + 32], raw[len(prefix) + 32 :]
            if digest != hashlib.sha256(raw).digest():
                return None
        transformed = bytes(byte ^ 0x25 for byte in raw)
        return (
            transformed
            if decrypt
            else prefix + hashlib.sha256(transformed).digest() + transformed
        )

    dpapi = Mock(side_effect=crypt)
    monkeypatch.setattr(store, "_dpapi", dpapi)
    return dpapi


def test_windows_routes_through_dpapi_with_separate_size_caps(tmp_path, fake_windows):
    path = tmp_path / "install.json"
    payload = {"secret": "token" + "x" * (store._MAX_PAYLOAD - 18)}
    assert len(json.dumps(payload, separators=(",", ":"))) == store._MAX_PAYLOAD
    store.write_secret_json(path, payload)
    assert b"token" not in path.read_bytes()
    envelope = json.loads(path.read_bytes())
    assert envelope["v"] == 1 and envelope["alg"] == "dpapi:user:v1"
    assert len(path.read_bytes()) > store._MAX_PAYLOAD
    assert store.read_secret_json(path) == payload
    assert [call.kwargs["decrypt"] for call in fake_windows.call_args_list] == [
        False,
        True,
    ]
    assert [call.kwargs["machine"] for call in fake_windows.call_args_list] == [
        False,
        False,
    ]
    before = path.read_bytes()
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.write_secret_json(path, {"secret": payload["secret"] + "x"})
    assert path.read_bytes() == before
    fake_windows.side_effect = None
    fake_windows.return_value = b" " * (store._MAX_PAYLOAD + 1)
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)


def test_windows_falls_back_to_machine_scope_and_records_it(tmp_path, fake_windows):
    path = tmp_path / "install.json"
    original = fake_windows.side_effect
    fake_windows.side_effect = lambda raw, *, decrypt, machine: (
        original(raw, decrypt=decrypt, machine=machine) if decrypt or machine else None
    )
    assert store.write_secret_json(path, {"ok": True}) is None
    assert json.loads(path.read_bytes())["alg"] == store._MACHINE_ALG
    assert store.read_secret_json(path) == {"ok": True}
    assert [call.kwargs for call in fake_windows.call_args_list] == [
        {"decrypt": False, "machine": False},
        {"decrypt": False, "machine": True},
        {"decrypt": True, "machine": True},
    ]


def test_windows_reports_unsupported_if_both_protection_scopes_fail(
    tmp_path, fake_windows
):
    path = tmp_path / "install.json"
    store.write_secret_json(path, {"original": True})
    before = path.read_bytes()
    fake_windows.reset_mock(side_effect=True, return_value=True)
    fake_windows.return_value = None
    with pytest.raises(store.StorageError, match="^unsupported$"):
        store.write_secret_json(path, {"original": False})
    assert path.read_bytes() == before
    assert [call.kwargs for call in fake_windows.call_args_list] == [
        {"decrypt": False, "machine": False},
        {"decrypt": False, "machine": True},
    ]


def test_check_writable_round_trips_a_probe_and_leaves_nothing(tmp_path, fake_windows):
    target = tmp_path / "online-install.json"
    store.check_writable(target)
    assert list(tmp_path.iterdir()) == []
    assert [call.kwargs["decrypt"] for call in fake_windows.call_args_list] == [
        False,
        True,
    ]


def test_check_writable_reports_the_first_failure_without_a_leftover(
    tmp_path, fake_windows
):
    target = tmp_path / "online-install.json"
    original = fake_windows.side_effect
    fake_windows.side_effect = lambda raw, *, decrypt, machine: (
        None if decrypt else original(raw, decrypt=decrypt, machine=machine)
    )
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.check_writable(target)
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("readback", "reason"),
    [("error", "corrupt"), ("mismatch", "io"), ("match", "permissions")],
)
def test_check_writable_error_precedence_when_cleanup_fails(
    tmp_path, fake_windows, monkeypatch, readback, reason
):
    read = Mock(return_value={"check": readback == "match"})
    if readback == "error":
        read.side_effect = store.StorageError("corrupt")
    cleanup = Mock(side_effect=store.StorageError("permissions"))
    monkeypatch.setattr(store, "read_secret_json", read)
    monkeypatch.setattr(store, "remove_local_file", cleanup)

    with pytest.raises(store.StorageError, match=f"^{reason}$"):
        store.check_writable(tmp_path / "online-install.json")

    (probe,) = tmp_path.iterdir()
    read.assert_called_once_with(probe)
    cleanup.assert_called_once_with(probe)


@posix
def test_read_local_file_is_windows_only(tmp_path):
    path = tmp_path / "digest"
    path.write_bytes(b"data")
    with pytest.raises(store.StorageError, match="^unsupported$"):
        store.read_local_file(path, 4)


@pytest.mark.parametrize("machine", [False, True])
def test_windows_decrypts_under_the_labelled_scope_only(
    tmp_path, fake_windows, machine
):
    path = tmp_path / "install.json"
    blob = fake_windows(b'{"ok":true}', decrypt=False, machine=machine)
    envelope = {
        "v": 1,
        "alg": store._MACHINE_ALG if machine else store._ALG,
        "data": base64.b64encode(blob).decode("ascii"),
    }
    path.write_text(json.dumps(envelope))
    fake_windows.reset_mock()
    assert store.read_secret_json(path) == {"ok": True}
    assert [call.kwargs for call in fake_windows.call_args_list] == [
        {"decrypt": True, "machine": machine},
    ]

    # A blob that only opens under the other scope was not written by this
    # store; the label is authoritative and a mismatch is corruption.
    envelope["alg"] = store._ALG if machine else store._MACHINE_ALG
    path.write_text(json.dumps(envelope))
    fake_windows.reset_mock()
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)
    assert [call.kwargs for call in fake_windows.call_args_list] == [
        {"decrypt": True, "machine": not machine},
    ]

    envelope["alg"] = store._MACHINE_ALG if machine else store._ALG
    envelope["data"] = base64.b64encode(blob[:-1] + bytes([blob[-1] ^ 1])).decode(
        "ascii"
    )
    path.write_text(json.dumps(envelope))
    fake_windows.reset_mock()
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)
    assert [call.kwargs for call in fake_windows.call_args_list] == [
        {"decrypt": True, "machine": machine},
    ]


@pytest.mark.parametrize(
    ("decrypt", "machine", "flags"),
    [(False, False, 1), (False, True, 5), (True, False, 1), (True, True, 1)],
)
def test_dpapi_native_flags_and_optional_context(monkeypatch, decrypt, machine, flags):
    def crypt(
        _source, _description, context, _reserved, _prompt, actual_flags, _target
    ):
        assert actual_flags == flags
        if machine:
            assert ctypes.cast(context, ctypes.POINTER(store._Blob)).contents.size > 0
        else:
            assert context is None
        return 0  # Win32 BOOL failure, regardless of the last-error value.

    native = Mock(side_effect=crypt)
    monkeypatch.setattr(store, "_dpapi_functions", lambda: (native, native))
    monkeypatch.setattr(
        store, "_windows_library", lambda _: SimpleNamespace(LocalFree=Mock())
    )
    assert store._dpapi(b"payload", decrypt=decrypt, machine=machine) is None
    native.assert_called_once()


def test_windows_never_accepts_plaintext_or_malformed_envelope(tmp_path, fake_windows):
    path = tmp_path / "install.json"
    path.write_text('{"secret":"legacy-explicit-rejection"}')
    with pytest.raises(store.StorageError, match="^legacy_plaintext$"):
        store.read_secret_json(path)
    for version, algorithm, data in (
        (True, store._ALG, "YQ=="),
        (1, "other", "YQ=="),
        (1, store._ALG, "bad!"),
        (1, store._ALG, ""),
        (1, store._ALG, base64.b64encode(bytes(store._MAX_BLOB + 1)).decode()),
    ):
        path.write_text(json.dumps({"v": version, "alg": algorithm, "data": data}))
        with pytest.raises(store.StorageError, match="^corrupt$"):
            store.read_secret_json(path)
    path.write_text(
        json.dumps({"v": 1, "alg": store._MACHINE_ALG, "data": "YQ==", "extra": True})
    )
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)
    fake_windows.assert_not_called()


@posix
def test_posix_honours_a_restrictive_umask_for_new_files(tmp_path):
    previous = os.umask(0o277)
    try:
        store.write_secret_json(tmp_path / "install.json", {"ok": True})
        store.write_advisory_json(tmp_path / "resume.json", {})
    finally:
        os.umask(previous)
    assert store.read_secret_json(tmp_path / "install.json") == {"ok": True}
    for name in ("install.json", "resume.json"):
        assert stat.S_IMODE((tmp_path / name).stat().st_mode) == 0o600


@posix
def test_posix_reads_existing_files_regardless_of_mode(tmp_path):
    secret, advisory = tmp_path / "install.json", tmp_path / "resume.json"
    secret.write_text('{"ok":true}')
    advisory.write_text('{"rooms":{}}')
    for mode in (0o644, 0o640, 0o660, 0o700, 0o400):
        secret.chmod(mode)
        assert store.read_secret_json(secret) == {"ok": True}
        assert stat.S_IMODE(secret.stat().st_mode) == mode
    for mode in (0o644, 0o664, 0o666):
        advisory.chmod(mode)
        assert store.read_advisory_json(advisory) == {"rooms": {}}
        assert stat.S_IMODE(advisory.stat().st_mode) == mode
    store.write_secret_json(secret, {"ok": False})
    assert store.read_secret_json(secret) == {"ok": False}
    assert stat.S_IMODE(secret.stat().st_mode) == 0o600


@posix
def test_posix_write_replaces_a_symlink_instead_of_its_target(tmp_path):
    outside = tmp_path / "outside.json"
    outside.write_text('{"unchanged":true}')
    path = tmp_path / "install.json"
    path.symlink_to(outside)
    store.write_secret_json(path, {"ok": True})
    # The atomic replace swaps the directory entry; the link target is untouched.
    assert not path.is_symlink()
    assert store.read_secret_json(path) == {"ok": True}
    assert outside.read_text() == '{"unchanged":true}'


@posix
def test_posix_reads_through_a_symlink_and_removes_only_the_link(tmp_path):
    outside = tmp_path / "outside.json"
    outside.write_text('{"kept":true}')
    path = tmp_path / "install.json"
    path.symlink_to(outside)
    assert store.read_secret_json(path) == {"kept": True}
    store.remove_local_file(path)
    assert not path.is_symlink() and not path.exists()
    assert outside.read_text() == '{"kept":true}'


@posix
def test_posix_removing_an_absent_file_is_a_no_op(tmp_path):
    path = tmp_path / "missing" / "install.json"
    store.remove_local_file(path)
    store.remove_local_file(tmp_path / "absent.json")
    assert not path.parent.exists()


@posix
def test_posix_atomic_replace_failure_keeps_value_and_removes_temp(
    tmp_path, monkeypatch
):
    path = tmp_path / "install.json"
    store.write_secret_json(path, {"previous": True})
    reject = Mock(side_effect=OSError("local secret or path"))
    monkeypatch.setattr(os, "replace", reject)
    with pytest.raises(store.StorageError, match="^io$"):
        store.write_secret_json(path, {"new": True})
    reject.assert_called_once()
    assert store.read_secret_json(path) == {"previous": True}
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.skipif(
    sys.platform != "win32", reason="requires native Win32 DPAPI and file ACLs"
)
def test_native_windows_round_trip_tamper_replacement_and_removal(tmp_path):
    path = tmp_path / "install.json"
    store.write_secret_json(path, {"instance_token": "not-plaintext"})
    assert b"not-plaintext" not in path.read_bytes()
    assert store.read_secret_json(path) == {"instance_token": "not-plaintext"}
    store.write_secret_json(path, {"replacement": True})
    assert store.read_secret_json(path) == {"replacement": True}
    envelope = json.loads(path.read_bytes())
    damaged = bytearray(base64.b64decode(envelope["data"]))
    damaged[-5] ^= 1
    envelope["data"] = base64.b64encode(damaged).decode("ascii")
    path.write_text(json.dumps(envelope))
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)
    store.remove_local_file(path)
    assert store.read_secret_json(path) is None


@pytest.mark.skipif(
    sys.platform != "win32", reason="requires native Win32 DPAPI and file ACLs"
)
def test_native_windows_probe_and_bounded_archive_read(tmp_path):
    target = tmp_path / "injected" / "online-install.json"
    store.check_writable(target)
    assert target.parent.is_dir() and not list(target.parent.iterdir())
    data = b"GIF89a-archived"
    media = target.parent / "media" / "archive" / ("c" * 64)
    media.parent.mkdir(parents=True)
    media.write_bytes(data)
    assert store.read_local_file(media, len(data)) == data
    # One extra byte comes back so a caller can detect a larger file.
    assert store.read_local_file(media, 3) == data[:4]
    with pytest.raises(store.StorageError, match="^io$"):
        store.read_local_file(target.parent / "absent", 1)
    link = media.parent / ("d" * 64)
    try:
        link.symlink_to(media)
    except OSError:
        link = None
    if link is not None:
        with pytest.raises(store.StorageError, match="^unsafe_path$"):
            store.read_local_file(link, 1)

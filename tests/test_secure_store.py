import base64
import ctypes
import json
import os
import stat
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import secure_store as store

posix = pytest.mark.skipif(os.name != "posix", reason="POSIX file semantics")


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
@pytest.mark.parametrize("location", ["leaf", "intermediate"])
@pytest.mark.parametrize("operation", ["read", "write", "remove"])
def test_posix_heals_own_group_writable_directories(tmp_path, location, operation):
    intermediate = tmp_path / "parent"
    parent = intermediate / "data"
    parent.mkdir(parents=True)
    path = parent / "install.json"
    store.write_secret_json(path, {"original": True})
    affected = parent if location == "leaf" else intermediate
    affected.chmod(0o775)

    if operation == "read":
        assert store.read_secret_json(path) == {"original": True}
    elif operation == "write":
        store.write_secret_json(path, {"original": False})
    else:
        store.remove_local_file(path)

    assert stat.S_IMODE(affected.stat().st_mode) == 0o755
    if operation == "write":
        assert store.read_secret_json(path) == {"original": False}
    elif operation == "remove":
        assert not path.exists()


@posix
@pytest.mark.parametrize("location", ["leaf", "intermediate"])
@pytest.mark.parametrize("failure", ["raises", "noop"])
def test_posix_refuses_unhealed_group_writable_directories(
    tmp_path, monkeypatch, location, failure
):
    intermediate = tmp_path / "parent"
    parent = intermediate / "data"
    path = parent / "install.json"
    store.write_secret_json(path, {"original": True})
    affected = parent if location == "leaf" else intermediate
    affected.chmod(0o775)
    chmod = Mock(side_effect=PermissionError if failure == "raises" else None)
    monkeypatch.setattr(os, "fchmod", chmod)

    for operation in (
        store.read_secret_json,
        lambda p: store.write_secret_json(p, {}),
        store.remove_local_file,
    ):
        with pytest.raises(store.StorageError, match="^permissions$"):
            operation(path)
    assert chmod.call_count == 3
    assert stat.S_IMODE(affected.stat().st_mode) == 0o775
    assert json.loads(path.read_bytes()) == {"original": True}


@posix
@pytest.mark.parametrize("owner", ["foreign", "root"])
def test_posix_does_not_chmod_writable_ancestor_owned_by_another_user(
    tmp_path, monkeypatch, owner
):
    uid = os.geteuid()
    if owner == "root" and uid == 0:
        pytest.skip("root is not a foreign owner when running as root")
    parent = tmp_path / "ancestor"
    path = parent / "data" / "install.json"
    store.write_secret_json(path, {"original": True})
    parent.chmod(0o775)
    parent_info = parent.stat()
    real_fstat = os.fstat

    def fstat(fd):
        info = real_fstat(fd)
        if (info.st_dev, info.st_ino) == (parent_info.st_dev, parent_info.st_ino):
            return SimpleNamespace(
                st_mode=info.st_mode, st_uid=0 if owner == "root" else uid + 1
            )
        return info

    chmod = Mock()
    monkeypatch.setattr(os, "fstat", fstat)
    monkeypatch.setattr(os, "fchmod", chmod)
    reason = "permissions" if owner == "root" else "owner_mismatch"
    with pytest.raises(store.StorageError, match=f"^{reason}$"):
        store.read_secret_json(path)
    chmod.assert_not_called()
    assert stat.S_IMODE(parent.stat().st_mode) == 0o775


@posix
def test_posix_leaves_writable_sticky_ancestor_unchanged(tmp_path):
    shared = tmp_path / "sticky"
    shared.mkdir()
    shared.chmod(0o1777)
    path = shared / "data" / "install.json"
    store.write_secret_json(path, {"ok": True})
    assert store.read_secret_json(path) == {"ok": True}
    store.remove_local_file(path)
    assert stat.S_IMODE(shared.stat().st_mode) == 0o1777


def test_absence_does_not_require_platform_apis(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "sys", SimpleNamespace(platform="win32"))
    unavailable = Mock(side_effect=store.StorageError("unsupported"))
    monkeypatch.setattr(store, "_dpapi_functions", unavailable)
    path = tmp_path / "missing" / "install.json"
    assert store.read_secret_json(path) is None
    store.remove_local_file(path)
    unavailable.assert_not_called()
    with pytest.raises(store.StorageError, match="^unsupported$"):
        store.write_secret_json(path, {"secret": "token"})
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
    # Model DPAPI expansion and integrity without depending on a Windows DLL.
    prefix = bytes(512)

    def crypt(raw, *, decrypt):
        if decrypt:
            if not raw.startswith(prefix):
                raise store.StorageError("corrupt")
            raw = raw[len(prefix) :]
        transformed = bytes(byte ^ 0x25 for byte in raw)
        return transformed if decrypt else prefix + transformed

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
    before = path.read_bytes()
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.write_secret_json(path, {"secret": payload["secret"] + "x"})
    assert path.read_bytes() == before
    fake_windows.side_effect = None
    fake_windows.return_value = b" " * (store._MAX_PAYLOAD + 1)
    with pytest.raises(store.StorageError, match="^corrupt$"):
        store.read_secret_json(path)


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
    fake_windows.assert_not_called()


@posix
@pytest.mark.parametrize("failure", [None, "raises", "noop"])
def test_posix_heals_only_after_verifying_mode(tmp_path, monkeypatch, failure):
    path = tmp_path / "install.json"
    path.write_text('{"ok":true}')
    path.chmod(0o644)
    if failure is None:
        assert store.read_secret_json(path) == {"ok": True}
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    else:
        chmod = Mock(side_effect=PermissionError if failure == "raises" else None)
        monkeypatch.setattr(os, "fchmod", chmod)
        with pytest.raises(store.StorageError, match="^permissions$"):
            store.read_secret_json(path)
        assert stat.S_IMODE(path.stat().st_mode) == 0o644
        chmod.assert_called_once()


@posix
def test_posix_foreign_file_is_neither_healed_replaced_nor_removed(
    tmp_path, monkeypatch
):
    path = tmp_path / "install.json"
    path.write_text('{"secret":"original"}')
    path.chmod(0o644)
    inspect = os.stat

    def foreign_stat(filename, *args, **kwargs):
        info = inspect(filename, *args, **kwargs)
        if filename != path.name:
            return info
        return SimpleNamespace(
            st_mode=info.st_mode, st_nlink=1, st_uid=os.geteuid() + 1
        )

    # Keep feature detection stable while substituting just the leaf metadata.
    probe = store.platform_capability()
    with monkeypatch.context() as patch:
        patch.setattr(store, "platform_capability", lambda: probe)
        patch.setattr(os, "stat", foreign_stat)
        chmod = Mock()
        patch.setattr(os, "fchmod", chmod)
        for operation in (
            store.read_secret_json,
            store.remove_local_file,
            lambda file: store.write_secret_json(file, {}),
        ):
            with pytest.raises(store.StorageError, match="^owner_mismatch$"):
                operation(path)
        chmod.assert_not_called()
    assert path.read_text() == '{"secret":"original"}'
    assert stat.S_IMODE(path.stat().st_mode) == 0o644


@posix
def test_posix_links_and_nonregular_entries_are_refused(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    outside = real / "secret.json"
    outside.write_text('{"unchanged":true}')
    outside.chmod(0o644)
    alias = tmp_path / "alias"
    alias.symlink_to(real, target_is_directory=True)
    symlink = tmp_path / "symlink"
    symlink.symlink_to(outside)
    hardlink = tmp_path / "hardlink"
    hardlink.hardlink_to(outside)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    for path in (alias / outside.name, symlink, hardlink, fifo, real):
        for operation in (
            store.read_secret_json,
            store.remove_local_file,
            lambda file: store.write_secret_json(file, {}),
        ):
            with pytest.raises(store.StorageError, match="^unsafe_path$"):
                operation(path)
    assert outside.read_text() == '{"unchanged":true}'
    assert stat.S_IMODE(outside.stat().st_mode) == 0o644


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

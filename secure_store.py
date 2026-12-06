"""Bounded local JSON storage. Never fall back to plaintext for Windows secrets."""

from __future__ import annotations

import base64
import ctypes as C
import errno
import json
import os
import stat
import sys
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from uuid import uuid4

_MAX_PAYLOAD = 4096
_MAX_BLOB = 16 * 1024
_MAX_ENVELOPE = 4 * ((_MAX_BLOB + 2) // 3) + 128
_MAX_ADVISORY = 65536
_ALG = "dpapi:user:v1"
_MACHINE_ALG = "dpapi:machine:v1"
_UI_FORBIDDEN = 0x01
_LOCAL_MACHINE = 0x04
_MACHINE_CONTEXT = b"GameHub secure store: dpapi:machine:v1"
REASON_TEXT = {
    "unsupported": "当前系统缺少安全存储支持；Windows 请确认运行账户可使用 DPAPI。",
    "owner_mismatch": "请让插件以匹配的账户或容器 UID 运行，或让管理员修正挂载目录和文件的属主。",
    "unsafe_path": "请使用插件账户控制的实际目录和普通文件，不要使用链接、重解析点或共享可写路径。",
    "permissions": "请检查插件数据目录的访问权限；类 Unix 凭据需为当前账户独占的 0600 文件。",
    "io": "请检查插件数据目录是否可读写、磁盘空间是否充足。",
    "corrupt": "本机凭据损坏或无法解密；请使用原 Windows 账户，或确认后忘记本机登记并重新登录。",
    "legacy_plaintext": "Windows 不会读取旧明文凭据；请忘记本机登记后重新登录。",
}


class StorageError(OSError):
    def __init__(self, reason: str) -> None:
        self.reason = reason if reason in REASON_TEXT else "io"
        super().__init__(self.reason)


def storage_reason(exc: OSError) -> str:
    if isinstance(exc, StorageError):
        return exc.reason
    if isinstance(exc, PermissionError) or exc.errno == errno.EROFS:
        return "permissions"
    if exc.errno in (errno.ELOOP, errno.ENOTDIR):
        return "unsafe_path"
    return "io"


def platform_capability() -> str:
    if sys.platform == "win32":
        _dpapi_functions()
        return "windows"
    if (
        os.name == "posix"
        and all(
            hasattr(os, name)
            for name in ("fchmod", "geteuid", "O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY")
        )
        and all(
            hasattr(os, name)
            for name in ("supports_dir_fd", "supports_follow_symlinks")
        )
        and {os.open, os.mkdir, os.unlink, os.stat, os.rename} <= os.supports_dir_fd
        and os.stat in os.supports_follow_symlinks
    ):
        return "posix"
    raise StorageError("unsupported")


def _missing(path: Path) -> bool:
    """Use lstat only as an absence probe; never trust it for a subsequent open."""
    # Probe from the root so a link with a missing leaf isn't absence.
    try:
        for part in (*reversed(path.parents), path):
            info = part.lstat()
            if stat.S_ISLNK(info.st_mode) or _is_reparse(
                getattr(info, "st_file_attributes", 0)
            ):
                raise StorageError("unsafe_path")
    except FileNotFoundError:
        return True
    return False


def _path(path: Path) -> Path:
    path = path.absolute()
    if ".." in path.parts or not path.name:
        raise StorageError("unsafe_path")
    if sys.platform == "win32" and os.name == "nt":
        # Only local-drive paths. Do not allow NTFS alternate streams or Win32
        # normalization aliases, including in the leaf used by relative opens.
        if (
            len(path.drive) != 2
            or path.drive[1] != ":"
            or not path.drive[0].isascii()
            or not path.drive[0].isalpha()
            or any(":" in part or part.endswith((".", " ")) for part in path.parts[1:])
        ):
            raise StorageError("unsafe_path")
    if sys.platform == "darwin" and path.parts[1] in {"tmp", "var"}:
        # macOS provides these two root-owned aliases, including $TMPDIR.
        alias = Path(path.anchor) / path.parts[1]
        if alias.lstat().st_uid == 0 and os.readlink(alias) == f"private/{alias.name}":
            path = Path("/private") / path.relative_to("/")
    return path


def _posix_file(info: os.stat_result) -> None:
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise StorageError("unsafe_path")
    if info.st_uid != os.geteuid():
        raise StorageError("owner_mismatch")


def _check_macos_acl(fd: int) -> None:
    if sys.platform != "darwin":
        return
    # Darwin ACL grants are independent of the mode bits. Refuse any allow
    # entries, including inherited ones, rather than trying to change an ACL.
    lib = C.CDLL(None, use_errno=True)
    try:
        get_acl = _bind(lib, "acl_get_fd_np", C.c_void_p, C.c_int, C.c_int)
        get_entry = _bind(
            lib, "acl_get_entry", C.c_int, C.c_void_p, C.c_int, C.POINTER(C.c_void_p)
        )
        get_tag = _bind(
            lib, "acl_get_tag_type", C.c_int, C.c_void_p, C.POINTER(C.c_int)
        )
        free = _bind(lib, "acl_free", C.c_int, C.c_void_p)
    except AttributeError:
        raise StorageError("unsupported") from None
    acl = get_acl(fd, 0x100)  # ACL_TYPE_EXTENDED
    if not acl:
        if C.get_errno() in (errno.ENOENT, errno.ENOTSUP):
            return
        raise StorageError("permissions")
    try:
        entry, tag, index = C.c_void_p(), C.c_int(), 0  # ACL_FIRST_ENTRY
        while get_entry(acl, index, C.byref(entry)) == 0:
            if get_tag(entry, C.byref(tag)) != 0 or tag.value != 2:  # ACL_EXTENDED_DENY
                raise StorageError("permissions")
            index = -1  # ACL_NEXT_ENTRY
        if C.get_errno() != errno.EINVAL:
            raise StorageError("permissions")
    finally:
        free(acl)


@contextmanager
def _posix_directory(path: Path, *, create: bool = False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for index, part in enumerate(path.parts[1:], 1):
            try:
                child = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                with suppress(FileExistsError):
                    os.mkdir(part, 0o700, dir_fd=fd)
                child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            last = index == len(path.parts) - 1
            uid = os.geteuid()
            if info.st_uid != uid and (last or info.st_uid != 0):
                raise StorageError("owner_mismatch")
            _check_macos_acl(fd)
            if info.st_mode & 0o022 and (last or not info.st_mode & stat.S_ISVTX):
                if info.st_uid != uid or info.st_mode & stat.S_ISVTX:
                    raise StorageError("permissions")
                if last:
                    # Tighten only the store's own directory, before looking up
                    # children. Ancestors are inspected, never rewritten: they
                    # belong to the user or host, and a group-writable directory
                    # owned by this account is the default on common Linux systems.
                    try:
                        os.fchmod(fd, stat.S_IMODE(info.st_mode) & ~0o022)
                    except OSError:
                        raise StorageError("permissions") from None
                    info = os.fstat(fd)
                    if info.st_uid != uid:
                        raise StorageError("owner_mismatch")
                    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022:
                        raise StorageError("permissions")
                    _check_macos_acl(fd)
        yield fd
    finally:
        os.close(fd)


def _owned_regular(fd: int) -> os.stat_result:
    info = os.fstat(fd)
    _posix_file(info)
    _check_macos_acl(fd)
    return info


def _private_mode(fd: int, *, secret: bool = True, fresh: bool = False) -> None:
    """Verify an open file. Only a file this call just created is repaired."""
    mode = stat.S_IMODE(_owned_regular(fd).st_mode)
    if secret:
        if mode == 0o600:
            return
    elif not mode & 0o022:
        # Advisory data is public; only its integrity has to stay ours.
        return
    if not fresh:
        # An existing file with wider bits may already have been read or
        # changed by another account. Refuse it instead of hiding that.
        raise StorageError("permissions")
    try:
        os.fchmod(fd, 0o600)
    except OSError:
        raise StorageError("permissions") from None
    if stat.S_IMODE(_owned_regular(fd).st_mode) != 0o600:
        raise StorageError("permissions")


def _posix_read(path: Path, limit: int, *, secret: bool) -> bytes:
    with _posix_directory(path.parent) as parent:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        # Avoid opening a pre-existing FIFO or device, and then independently
        # check the opened descriptor before reading any bytes.
        _posix_file(os.stat(path.name, dir_fd=parent, follow_symlinks=False))
        with os.fdopen(os.open(path.name, flags, dir_fd=parent), "rb") as stream:
            _private_mode(stream.fileno(), secret=secret)
            return stream.read(limit + 1)


def _posix_write(path: Path, raw: bytes) -> None:
    with _posix_directory(path.parent, create=True) as parent:
        with suppress(FileNotFoundError):
            _posix_file(os.stat(path.name, dir_fd=parent, follow_symlinks=False))
        temp = f".{path.stem}-{uuid4().hex}"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(temp, flags, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as out:
                _private_mode(out.fileno(), fresh=True)
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, path.name, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            with suppress(OSError):
                os.unlink(temp, dir_fd=parent)


def _bind(lib, name, result, *args):
    function = getattr(lib, name)
    function.argtypes, function.restype = args, result
    return function


class _Blob(C.Structure):
    _fields_ = [("size", C.c_uint32), ("data", C.c_void_p)]


def _windows_library(name: str):
    try:
        return C.WinDLL(
            name, use_last_error=True, winmode=0x800
        )  # LOAD_LIBRARY_SEARCH_SYSTEM32
    except (AttributeError, OSError):
        raise StorageError("unsupported") from None


def _dpapi_functions():
    crypt = _windows_library("crypt32.dll")
    blob, ptr = C.POINTER(_Blob), C.c_void_p
    args = (blob, ptr, blob, ptr, ptr, C.c_uint32, blob)
    try:
        return (
            _bind(crypt, "CryptProtectData", C.c_int, *args),
            _bind(crypt, "CryptUnprotectData", C.c_int, *args),
        )
    except AttributeError:
        raise StorageError("unsupported") from None


def _dpapi(raw: bytes, *, decrypt: bool, machine: bool) -> bytes | None:
    functions = _dpapi_functions()
    free = _bind(_windows_library("kernel32.dll"), "LocalFree", C.c_void_p, C.c_void_p)
    buffer = C.create_string_buffer(raw)
    source, target = _Blob(len(raw), C.addressof(buffer)), _Blob()
    # CryptUnprotectData selects the native scope from the blob, not a flag.
    # Optional context makes the two envelope variants distinct on read; it
    # is public, not a key. Keep the original user format without context.
    context_buffer = C.create_string_buffer(_MACHINE_CONTEXT) if machine else None
    context = (
        _Blob(len(_MACHINE_CONTEXT), C.addressof(context_buffer)) if machine else None
    )
    flags = _UI_FORBIDDEN | (_LOCAL_MACHINE if machine and not decrypt else 0)
    try:
        if not functions[decrypt](
            C.byref(source),
            None,
            C.byref(context) if context is not None else None,
            None,
            None,
            flags,
            C.byref(target),
        ):
            return None
        if not target.data or not 0 < target.size <= (
            _MAX_PAYLOAD if decrypt else _MAX_BLOB
        ):
            raise StorageError("corrupt")
        return C.string_at(target.data, target.size)
    finally:
        C.memset(buffer, 0, len(buffer))
        if target.data:
            if decrypt:
                C.memset(target.data, 0, target.size)
            free(target.data)


def _is_reparse(attributes: int) -> bool:
    return bool(attributes & 0x400)  # FILE_ATTRIBUTE_REPARSE_POINT


class _UnicodeString(C.Structure):
    _fields_ = [("length", C.c_ushort), ("maximum", C.c_ushort), ("buffer", C.c_void_p)]


class _ObjectAttributes(C.Structure):
    _fields_ = [
        ("length", C.c_uint32),
        ("root", C.c_void_p),
        ("name", C.POINTER(_UnicodeString)),
        ("flags", C.c_uint32),
        ("security", C.c_void_p),
        ("qos", C.c_void_p),
    ]


class _IoStatus(C.Structure):
    _fields_ = [("status", C.c_void_p), ("information", C.c_size_t)]


class _RenameInfo(C.Structure):
    _fields_ = [
        ("replace", C.c_uint32),
        ("root", C.c_void_p),
        ("length", C.c_uint32),
        ("name", C.c_wchar),
    ]


_SYNCHRONIZE = 0x100000
_READ_CONTROL = 0x20000
_DELETE = 0x10000
_READ_ATTRIBUTES = 0x80
_TRAVERSE = 0x20
_READ_DATA = 1
_WRITE_DATA = 2
_SHARE_READ = 1
_SHARE_ALL = 7
_FILE_ALL_ACCESS = 0x1F01FF


class _WindowsFiles:
    """Use relative NT opens: no path is traversed twice after validation."""

    def __init__(self):
        self.kernel = _windows_library("kernel32.dll")
        self.ntdll = _windows_library("ntdll.dll")
        self.security = _windows_library("advapi32.dll")

    def _close(self, handle):
        _bind(self.kernel, "CloseHandle", C.c_int, C.c_void_p)(handle)

    def _free(self, address):
        _bind(self.kernel, "LocalFree", C.c_void_p, C.c_void_p)(address)

    def _check_status(self, code):
        if code < 0:
            if code & 0xFFFFFFFF in (0xC000050B, 0x8000002D, 0xC0000103, 0xC00000BA):
                raise StorageError("unsafe_path")
            convert = _bind(self.ntdll, "RtlNtStatusToDosError", C.c_uint32, C.c_int32)
            raise C.WinError(convert(code))

    def _open(
        self, parent, name, access, *, directory=False, disposition=1, security=None
    ):
        # OBJ_DONT_REPARSE rejects every reparse tag, not just symlinks/junctions.
        raw = name.encode("utf-16-le", "surrogatepass")
        if len(raw) > 65532:
            raise StorageError("unsafe_path")
        buffer = C.create_string_buffer(raw + b"\0\0")
        text = _UnicodeString(len(raw), len(raw) + 2, C.addressof(buffer))
        attrs = _ObjectAttributes(
            C.sizeof(_ObjectAttributes), parent, C.pointer(text), 0x1040, security, None
        )
        handle, status = C.c_void_p(), _IoStatus()
        nt_create = _bind(
            self.ntdll,
            "NtCreateFile",
            C.c_int32,
            C.POINTER(C.c_void_p),
            C.c_uint32,
            C.POINTER(_ObjectAttributes),
            C.POINTER(_IoStatus),
            C.c_void_p,
            C.c_uint32,
            C.c_uint32,
            C.c_uint32,
            C.c_uint32,
            C.c_void_p,
            C.c_uint32,
        )
        # SYNCHRONOUS_IO_NONALERT | OPEN_REPARSE_POINT | DIRECTORY/NON_DIRECTORY_FILE.
        options = 0x200020 | (1 if directory else 0x40)
        code = nt_create(
            C.byref(handle),
            access | _SYNCHRONIZE,
            C.byref(attrs),
            C.byref(status),
            None,
            0x80,
            _SHARE_ALL if directory else _SHARE_READ,
            disposition,
            options,
            None,
            0,
        )
        self._check_status(code)
        return handle.value

    def _check_type(self, handle, *, directory=False):
        if (
            _bind(self.kernel, "GetFileType", C.c_uint32, C.c_void_p)(handle) != 1
        ):  # FILE_TYPE_DISK
            raise StorageError("unsafe_path")
        info = (
            C.c_uint32 * 13
        )()  # BY_HANDLE_FILE_INFORMATION (all DWORDs or pairs of DWORDs)
        get = _bind(
            self.kernel, "GetFileInformationByHandle", C.c_int, C.c_void_p, C.c_void_p
        )
        if not get(handle, info):
            raise C.WinError()
        if (
            _is_reparse(info[0])
            or bool(info[0] & 0x10) != directory
            or (not directory and info[10] != 1)
        ):
            raise StorageError("unsafe_path")

    @contextmanager
    def directory(self, path: Path, *, create=False):
        with ExitStack() as stack:
            ptr, dword = C.c_void_p, C.c_uint32
            drive_type = _bind(self.kernel, "GetDriveTypeW", dword, C.c_wchar_p)
            if drive_type(path.anchor) not in (
                2,
                3,
                6,
            ):  # Removable, fixed, or RAM disk.
                raise StorageError("unsafe_path")
            open_root = _bind(
                self.kernel,
                "CreateFileW",
                ptr,
                C.c_wchar_p,
                dword,
                dword,
                ptr,
                dword,
                dword,
                ptr,
            )
            handle = open_root(
                path.anchor,
                _TRAVERSE | _READ_ATTRIBUTES,
                _SHARE_ALL,
                None,
                3,
                0x2200000,
                None,
            )
            if handle == ptr(-1).value:
                raise C.WinError()
            stack.callback(self._close, handle)
            self._check_type(handle, directory=True)
            for part in path.parts[1:]:
                try:
                    handle = self._open(
                        handle, part, _TRAVERSE | _READ_ATTRIBUTES, directory=True
                    )
                except FileNotFoundError:
                    if not create:
                        raise
                    # FILE_OPEN_IF: allow another process to have created it.
                    handle = self._open(
                        handle,
                        part,
                        _TRAVERSE | _READ_ATTRIBUTES,
                        directory=True,
                        disposition=3,
                    )
                stack.callback(self._close, handle)
                self._check_type(handle, directory=True)
            yield handle

    def _token_sid(self, info_class=1):  # TokenUser by default.
        ptr, dword = C.c_void_p, C.c_uint32
        token, length = ptr(), dword()
        process = _bind(self.kernel, "GetCurrentProcess", ptr)()
        get_token = _bind(
            self.security, "OpenProcessToken", C.c_int, ptr, dword, C.POINTER(ptr)
        )
        get_info = _bind(
            self.security,
            "GetTokenInformation",
            C.c_int,
            ptr,
            dword,
            ptr,
            dword,
            C.POINTER(dword),
        )
        buffer = C.create_string_buffer(
            256
        )  # TOKEN_USER and TOKEN_OWNER both start with a pointer to one SID.
        if not get_token(process, 8, C.byref(token)):  # TOKEN_QUERY
            raise C.WinError()
        try:
            if not get_info(token, info_class, buffer, len(buffer), C.byref(length)):
                raise C.WinError()
            return buffer, C.cast(buffer, C.POINTER(ptr))[0]
        finally:
            self._close(token)

    @contextmanager
    def _private_descriptor(self):
        ptr, dword = C.c_void_p, C.c_uint32
        _buffer, sid = self._token_sid()
        sid_text, descriptor = C.c_wchar_p(), ptr()
        sid_string = _bind(
            self.security,
            "ConvertSidToStringSidW",
            C.c_int,
            ptr,
            C.POINTER(C.c_wchar_p),
        )
        from_string = _bind(
            self.security,
            "ConvertStringSecurityDescriptorToSecurityDescriptorW",
            C.c_int,
            C.c_wchar_p,
            dword,
            C.POINTER(ptr),
            C.POINTER(dword),
        )
        if not sid_string(sid, C.byref(sid_text)):
            raise C.WinError()
        try:
            if not from_string(
                f"O:{sid_text.value}D:P(A;;FA;;;{sid_text.value})",
                1,
                C.byref(descriptor),
                None,
            ):
                raise C.WinError()
            yield descriptor.value
        finally:
            if descriptor.value:
                self._free(descriptor)
            self._free(C.cast(sid_text, ptr))

    def _check_owner(self, handle, *, private=False):
        ptr, dword = C.c_void_p, C.c_uint32
        _buffer, sid = self._token_sid()
        owner, acl, descriptor = ptr(), ptr(), ptr()
        get_security = _bind(
            self.security,
            "GetSecurityInfo",
            dword,
            ptr,
            dword,
            dword,
            *([C.POINTER(ptr)] * 5),
        )
        error = get_security(
            handle,
            1,
            5 if private else 1,
            C.byref(owner),
            None,
            C.byref(acl) if private else None,
            None,
            C.byref(descriptor),
        )
        if error:
            raise C.WinError(error)
        try:
            equal_sid = _bind(self.security, "EqualSid", C.c_int, ptr, ptr)
            if not owner.value:
                raise StorageError("owner_mismatch")
            if not equal_sid(owner, sid):
                # Windows assigns the token owner by default. An Administrators-
                # owned file can be exactly what this process would have created.
                _owner_buffer, token_owner = self._token_sid(4)  # TokenOwner
                if not equal_sid(owner, token_owner):
                    raise StorageError("owner_mismatch")
            if not private:
                return
            # Verify the protected, single-user DACL. DPAPI alone doesn't
            # authenticate a pathname in a location other users can write to.
            control, revision = C.c_ushort(), dword()
            get_control = _bind(
                self.security,
                "GetSecurityDescriptorControl",
                C.c_int,
                ptr,
                C.POINTER(C.c_ushort),
                C.POINTER(dword),
            )
            acl_info = (dword * 3)()  # ACL_SIZE_INFORMATION
            get_acl_info = _bind(
                self.security, "GetAclInformation", C.c_int, ptr, ptr, dword, dword
            )
            ace = ptr()
            get_ace = _bind(
                self.security, "GetAce", C.c_int, ptr, dword, C.POINTER(ptr)
            )
            if (
                not acl.value
                or not get_control(descriptor, C.byref(control), C.byref(revision))
                or not control.value & 0x1000  # SE_DACL_PROTECTED
                or not get_acl_info(acl, acl_info, C.sizeof(acl_info), 2)
                or acl_info[0] != 1
                or not get_ace(acl, 0, C.byref(ace))
            ):
                raise StorageError("permissions")
            header, mask = (dword * 2).from_address(ace.value)
            if (
                header & 0xFFFF
                or mask != _FILE_ALL_ACCESS
                or not equal_sid(ace.value + 8, sid)
            ):
                raise StorageError("permissions")
        finally:
            self._free(descriptor)

    def _set_info(self, handle, kind, buffer, size):
        set_info = _bind(
            self.kernel,
            "SetFileInformationByHandle",
            C.c_int,
            C.c_void_p,
            C.c_int,
            C.c_void_p,
            C.c_uint32,
        )
        if not set_info(handle, kind, buffer, size):
            raise C.WinError()

    def _remove_open(self, handle):
        self._set_info(
            handle, 4, C.byref(C.c_ubyte(1)), C.sizeof(C.c_ubyte)
        )  # FileDispositionInfo

    def _rename(self, handle, parent, name, replace):
        name = name.encode("utf-16-le", "surrogatepass")
        offset = _RenameInfo.name.offset
        buffer = C.create_string_buffer(
            max(C.sizeof(_RenameInfo), offset + len(name) + 2)
        )
        info = _RenameInfo.from_buffer(buffer)
        info.replace, info.root, info.length = replace, parent, len(name)
        C.memmove(C.addressof(buffer) + offset, name, len(name))
        status = _IoStatus()
        set_info = _bind(
            self.ntdll,
            "NtSetInformationFile",
            C.c_int32,
            C.c_void_p,
            C.POINTER(_IoStatus),
            C.c_void_p,
            C.c_uint32,
            C.c_int,
        )
        self._check_status(
            set_info(handle, C.byref(status), buffer, len(buffer), 10)
        )  # FileRenameInformation

    def read(self, path, limit, *, secret):
        with self.directory(path.parent) as parent, ExitStack() as stack:
            handle = self._open(
                parent, path.name, _READ_DATA | _READ_CONTROL | _READ_ATTRIBUTES
            )
            stack.callback(self._close, handle)
            self._check_type(handle)
            if not secret:
                self._check_owner(handle)
            raw, transferred = C.create_string_buffer(limit + 1), C.c_uint32()
            read = _bind(
                self.kernel,
                "ReadFile",
                C.c_int,
                C.c_void_p,
                C.c_void_p,
                C.c_uint32,
                C.POINTER(C.c_uint32),
                C.c_void_p,
            )
            if not read(handle, raw, len(raw), C.byref(transferred), None):
                raise C.WinError()
            result = raw.raw[: transferred.value]
            if secret:
                # Only inspect a legacy file for format discrimination; never
                # trust a DPAPI envelope without also validating its DACL.
                try:
                    parsed = _json_dict(result, limit)
                except StorageError:
                    self._check_owner(handle)
                    raise
                if "alg" not in parsed:
                    self._check_owner(handle)
                    raise StorageError("legacy_plaintext")
                self._check_owner(handle, private=True)
            return result

    def write(self, path, raw):
        with (
            self.directory(path.parent, create=True) as parent,
            self._private_descriptor() as descriptor,
        ):
            try:
                old = self._open(parent, path.name, _READ_CONTROL | _READ_ATTRIBUTES)
            except FileNotFoundError:
                exists = False
            else:
                exists = True
                try:
                    self._check_type(old)
                    self._check_owner(old)
                finally:
                    self._close(old)
            temp = f".{path.stem}-{uuid4().hex}"
            handle = self._open(
                parent,
                temp,
                _WRITE_DATA | _READ_CONTROL | _READ_ATTRIBUTES | _DELETE,
                disposition=2,
                security=descriptor,
            )  # FILE_CREATE
            try:
                self._check_type(handle)
                self._check_owner(handle, private=True)
                transferred = C.c_uint32()
                write = _bind(
                    self.kernel,
                    "WriteFile",
                    C.c_int,
                    C.c_void_p,
                    C.c_char_p,
                    C.c_uint32,
                    C.POINTER(C.c_uint32),
                    C.c_void_p,
                )
                flush = _bind(self.kernel, "FlushFileBuffers", C.c_int, C.c_void_p)
                if not write(handle, raw, len(raw), C.byref(transferred), None):
                    raise C.WinError()
                if transferred.value != len(raw):
                    raise StorageError("io")
                if not flush(handle):
                    raise C.WinError()
                self._rename(handle, parent, path.name, exists)
            except BaseException:
                with suppress(OSError):
                    self._remove_open(handle)
                raise
            finally:
                self._close(handle)

    def remove(self, path):
        with self.directory(path.parent) as parent, ExitStack() as stack:
            handle = self._open(
                parent, path.name, _DELETE | _READ_CONTROL | _READ_ATTRIBUTES
            )
            stack.callback(self._close, handle)
            self._check_type(handle)
            self._check_owner(handle)
            self._remove_open(handle)


def _windows_read(path: Path, limit: int, *, secret: bool) -> bytes:
    return _WindowsFiles().read(path, limit, secret=secret)


def _windows_write(path: Path, raw: bytes) -> None:
    _WindowsFiles().write(path, raw)


def _json_bytes(payload: dict, limit: int) -> bytes:
    try:
        parts = bytearray()
        for chunk in json.JSONEncoder(
            separators=(",", ":"), allow_nan=False
        ).iterencode(payload):
            if (
                len(parts) + len(chunk) > limit
            ):  # Default ensure_ascii gives one byte per character.
                raise StorageError("corrupt")
            parts.extend(chunk.encode("ascii"))
        return bytes(parts)
    except (TypeError, ValueError, RecursionError):
        raise StorageError("corrupt") from None


def _reject_constant(_value: str):
    raise ValueError


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _json_dict(raw: bytes, limit: int) -> dict:
    try:
        if len(raw) > limit:
            raise ValueError
        value = json.loads(
            raw.decode("utf-8"),
            parse_constant=_reject_constant,
            object_pairs_hook=_unique_keys,
        )
        if not isinstance(value, dict):
            raise TypeError
        return value
    except (TypeError, ValueError, RecursionError):
        raise StorageError("corrupt") from None


def _read(path: Path, *, secret: bool) -> dict | None:
    try:
        path = _path(path)
        if _missing(path):
            return None
        windows = platform_capability() == "windows"
        limit = (
            (_MAX_ENVELOPE if windows else _MAX_PAYLOAD) if secret else _MAX_ADVISORY
        )
        raw = (
            _windows_read(path, limit, secret=secret)
            if windows
            else _posix_read(path, limit, secret=secret)
        )
        result = _json_dict(raw, limit)
        if windows and secret:
            if "alg" not in result:
                raise StorageError("legacy_plaintext")
            if (
                result.keys() != {"v", "alg", "data"}
                or type(result["v"]) is not int
                or result["v"] != 1
                or result["alg"] not in (_ALG, _MACHINE_ALG)
                or not isinstance(result["data"], str)
            ):
                raise StorageError("corrupt")
            try:
                blob = base64.b64decode(result["data"], validate=True)
            except ValueError:
                raise StorageError("corrupt") from None
            if not 0 < len(blob) <= _MAX_BLOB:
                raise StorageError("corrupt")
            # The labelled scope alone selects the optional context. A blob that
            # only decrypts under the other scope is not the file this store
            # wrote, so a mislabelled envelope is corruption, never a fallback.
            plaintext = _dpapi(
                blob, decrypt=True, machine=result["alg"] == _MACHINE_ALG
            )
            if plaintext is None:
                raise StorageError("corrupt")
            result = _json_dict(plaintext, _MAX_PAYLOAD)
        return result
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise StorageError(storage_reason(exc)) from None


def _write(path: Path, payload: dict, *, secret: bool) -> None:
    try:
        path = _path(path)
        windows = platform_capability() == "windows"
        raw = _json_bytes(payload, _MAX_PAYLOAD if secret else _MAX_ADVISORY)
        if windows and secret:
            alg = _ALG
            blob = _dpapi(raw, decrypt=False, machine=False)
            if blob is None:
                # Prefer user scope. Any local principal who can read a
                # machine-scope blob can decrypt it, so the verified private
                # single-user file DACL is the primary access control.
                alg = _MACHINE_ALG
                blob = _dpapi(raw, decrypt=False, machine=True)
            if blob is None:
                raise StorageError("unsupported")
            if not 0 < len(blob) <= _MAX_BLOB:
                raise StorageError("corrupt")
            raw = _json_bytes(
                {"v": 1, "alg": alg, "data": base64.b64encode(blob).decode("ascii")},
                _MAX_ENVELOPE,
            )
        (_windows_write if windows else _posix_write)(path, raw)
    except OSError as exc:
        raise StorageError(storage_reason(exc)) from None


def read_secret_json(path: Path) -> dict | None:
    return _read(path, secret=True)


def write_secret_json(path: Path, payload: dict) -> None:
    _write(path, payload, secret=True)


def read_advisory_json(path: Path) -> dict | None:
    return _read(path, secret=False)


def write_advisory_json(path: Path, payload: dict) -> None:
    _write(path, payload, secret=False)


def remove_local_file(path: Path) -> None:
    try:
        path = _path(path)
        if _missing(path):
            return
        if sys.platform == "win32":
            _WindowsFiles().remove(path)
        elif platform_capability() == "posix":
            with _posix_directory(path.parent) as parent:
                _posix_file(os.stat(path.name, dir_fd=parent, follow_symlinks=False))
                os.unlink(path.name, dir_fd=parent)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise StorageError(storage_reason(exc)) from None


def check_writable(path: Path) -> None:
    """Prove the store works beside ``path`` before a caller commits to it."""
    probe = path.with_name(f".{path.stem}-check-{uuid4().hex}")
    write_secret_json(probe, {"check": True})
    try:
        readable = read_secret_json(probe) == {"check": True}
    finally:
        remove_local_file(probe)
    if not readable:
        raise StorageError("io")


def read_local_file(path: Path, limit: int) -> bytes:
    """Read one regular local file without following links.

    Returns at most ``limit + 1`` bytes, so a caller can detect a larger file.
    Windows only: other platforms open relative to a verified directory instead.
    """
    if sys.platform != "win32" or type(limit) is not int or limit < 0:
        raise StorageError("unsupported")
    try:
        return _windows_read(_path(path), limit, secret=False)
    except OSError as exc:
        raise StorageError(storage_reason(exc)) from None

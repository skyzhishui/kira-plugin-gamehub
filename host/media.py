"""Plugin-local archive for the media attached to match-page chat lines.

The match-page chat window is a plugin-private read model (see
``host/store.py``), so it cannot reuse the host WebUI's media endpoints: those
only resolve rows from the host's own stores. Attachments that the host AI
actually delivered into the game session (stickers, images, voice records) are
therefore copied once into this plugin's data directory and referenced by the
SHA-256 of their bytes.

Contract (also consumed by ``web/shared/kira-media.js`` and, later, the online
room chat renderer):

    media: [
      {"kind": "image"|"sticker"|"record", "ref": "<64 lowercase hex>",
       "mime": "image/png", "caption": "...", "transcript": "...",
       "size": 12345}
      | {"kind": ..., "unavailable": true, "caption": "..."}
    ]

- ``ref`` is the SHA-256 of the archived bytes and is also the file name, so
  identical bytes are stored exactly once and a reference can never traverse
  directories (strict ``[0-9a-f]{64}`` validation at every boundary).
- An element whose bytes cannot be read (remote URL, missing file, oversized
  payload) still yields an entry with ``unavailable: true`` so the transcript
  keeps its shape and the page can show a readable placeholder instead of
  dropping the line or guessing.
- Only local sources are read: inline base64/data URLs, or a path that
  resolves inside a small allow-list of host-owned media roots (sticker
  library, session media, temp dirs — see ``ALLOWED_SOURCE_SUBDIRS``). Remote
  URLs are never fetched here (they may carry credentials and the chat page
  must never turn a stored line into an outbound request of its own), and a
  path element aimed anywhere else (e.g. an arbitrary user/home file that a
  model or tool constructed) degrades to ``unavailable`` and is never copied
  into the plugin data dir.
- Media bytes and paths are never logged; rejected sources log one warning
  without the path, and other failures log at debug level with the kind only.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import os
import re
import tempfile
import uuid
from pathlib import Path
from typing import Any

try:  # production: KiraAI host logging (AGENTS.md)
    from core.plugin import logger
except ImportError:  # standalone tests outside the host: a plain stdlib logger
    import logging

    logger = logging.getLogger(__name__)

try:  # production: resolves the host data directory once at import time.
    from core.utils.path_utils import get_data_path as _host_data_path
except ImportError:  # standalone tests: fall back to the plugin's own data dir
    _host_data_path = None

# Archived attachments live inside the plugin data directory, next to the DB.
MEDIA_DIRNAME = "chat_media"

# One line carries at most this many entries (text + a sticker + a voice reply
# is already unusual); keeps both the read model and the DOM bounded.
MAX_MEDIA_PER_LINE = 4

# Attachments above this size are not duplicated into the plugin data dir.
MAX_MEDIA_BYTES = 12 * 1024 * 1024

MEDIA_KINDS = ("image", "sticker", "record")

# Host-owned directories a delivered media element may reference by path.
# Every entry below is a real producer of elements that reach the game session:
# - ``sticker``:     host sticker library (core/sticker_manager.py:20);
# - ``session_media``: persistent multimodal refs (core/utils/media_refs.py,
#                    MEDIA_ROOT_NAME) re-materialised as Image(path=...);
# - ``temp``:        BaseMediaElement.to_path(), image compression and TTS
#                    plugins materialise files under ``<data>/temp``.
# The system temp directory is added separately for provider/adapter temp
# files. Nothing else (``data/files``, home dirs, the repo, plugin data) is a
# valid source: a model/tool-constructed path there must not turn a WebUI
# session into a reader of arbitrary host files.
ALLOWED_SOURCE_SUBDIRS = ("sticker", "session_media", "temp")

# Strict name of an archived blob: the SHA-256 hex digest, nothing else.
MEDIA_REF_RE = re.compile(r"^[0-9a-f]{64}$")

# Only these media types are ever served inline; anything else is octet-stream
# (plus ``nosniff``) so an archived file can never be interpreted as a document.
_MIME_EXTENSIONS = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/flac": ".flac",
    "audio/aac": ".aac",
    "audio/mp4": ".m4a",
    "audio/webm": ".webm",
    "audio/amr": ".amr",
}

# Optional text hints are display-only; cap them so a hostile/huge caption
# cannot bloat the read model payload.
_MAX_HINT_CHARS = 200
_MAX_MIME_CHARS = 64


# ----------------------------------------------------------------------
#  Media type sniffing (no file name trust)
# ----------------------------------------------------------------------


def sniff_media_type(head: bytes) -> str:
    """Best-effort MIME from magic bytes; ``""`` when unknown."""
    data = bytes(head or b"")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:2] == b"BM":
        return "image/bmp"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data[:4] == b"OggS":
        return "audio/ogg"
    if data[:4] == b"fLaC":
        return "audio/flac"
    if data[:4] == b"#!AM":
        return "audio/amr"
    if data[:3] == b"ID3":
        return "audio/mpeg"
    if len(data) >= 8 and data[4:8] == b"ftyp":
        return "audio/mp4"
    if data[:4] == b"\x1aE\xdf\xa3":
        return "audio/webm"
    if data[:2] in (b"\xff\xf1", b"\xff\xf9"):
        return "audio/aac"
    if len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0:
        return "audio/mpeg"
    return ""


def _declared_mime(value: Any, kind: str) -> str:
    """Whitelisted declared MIME, used only when magic sniffing is unknown."""
    text = str(value or "").strip().lower()
    if not text or len(text) > _MAX_MIME_CHARS or ";" in text:
        return ""
    family = "image" if kind in ("image", "sticker") else "audio"
    if not text.startswith(f"{family}/"):
        return ""
    if not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", text):
        return ""
    return text


def media_type_for_file(path: Path) -> str:
    """Whitelisted MIME for an archived blob; octet-stream when unknown."""
    try:
        with Path(path).open("rb") as handle:
            head = handle.read(64)
    except OSError:
        return "application/octet-stream"
    media_type = sniff_media_type(head)
    return media_type if media_type in _MIME_EXTENSIONS else "application/octet-stream"


# ----------------------------------------------------------------------
#  Entry shape (shared by the store projection and the runtime writer)
# ----------------------------------------------------------------------


def _hint(raw: Any) -> str:
    text = str(raw or "").strip()
    return text[:_MAX_HINT_CHARS]


def clean_media_entry(raw: Any) -> dict[str, Any] | None:
    """Validate one media entry; ``None`` when the shape is unusable."""
    if not isinstance(raw, dict) or isinstance(raw, bool):
        return None
    kind = str(raw.get("kind") or "").strip()
    if kind not in MEDIA_KINDS:
        return None
    entry: dict[str, Any] = {"kind": kind}
    unavailable = raw.get("unavailable") is True
    if unavailable:
        entry["unavailable"] = True
    else:
        ref = str(raw.get("ref") or "").strip()
        if not MEDIA_REF_RE.fullmatch(ref):
            return None
        entry["ref"] = ref
    mime = _declared_mime(raw.get("mime"), kind)
    if mime:
        entry["mime"] = mime
    caption = _hint(raw.get("caption"))
    if caption:
        entry["caption"] = caption
    transcript = _hint(raw.get("transcript"))
    if transcript:
        entry["transcript"] = transcript
    size = raw.get("size")
    if isinstance(size, int) and not isinstance(size, bool) and 0 < size <= MAX_MEDIA_BYTES:
        entry["size"] = size
    return entry


def normalize_media_entries(raw: Any) -> list[dict[str, Any]]:
    """Coerce any incoming value into a bounded list of valid entries."""
    if raw is None:
        return []
    items = raw if isinstance(raw, (list, tuple)) else [raw]
    out: list[dict[str, Any]] = []
    for item in items:
        entry = clean_media_entry(item)
        if entry is None:
            continue
        out.append(entry)
        if len(out) >= MAX_MEDIA_PER_LINE:
            break
    return out


# ----------------------------------------------------------------------
#  Archive directory
# ----------------------------------------------------------------------


def media_root(plugin: Any, *, create: bool = True) -> Path | None:
    """``<plugin data dir>/chat_media``; ``None`` when no data dir is known."""
    data_dir = getattr(plugin, "data_dir", None)
    if not data_dir:
        return None
    root = Path(data_dir) / MEDIA_DIRNAME
    if create:
        try:
            root.mkdir(parents=True, exist_ok=True)
        except OSError:
            return None
    return root


def _write_blob(root: Path, digest: str, data: bytes) -> bool:
    """Atomically persist ``data`` as ``<root>/<digest>`` (idempotent)."""
    target = root / digest
    try:
        if target.is_file():
            return True
        root.mkdir(parents=True, exist_ok=True)
    except OSError:
        return False
    temporary = root / f".{digest}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        with temporary.open("xb") as handle:
            handle.write(data)
        try:
            os.replace(temporary, target)
        except OSError:
            # A concurrent writer may have won the race; identical bytes are
            # already at the target, so treat that as success.
            if not target.is_file():
                return False
        return True
    except OSError:
        return False
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


# ----------------------------------------------------------------------
#  Chain element -> archived entry
# ----------------------------------------------------------------------


def chain_elements(chain: Any) -> list[Any]:
    """Elements of a MessageChain (or a bare list/tuple), never raising."""
    elements = getattr(chain, "message_list", None)
    if elements is None:
        elements = chain if isinstance(chain, (list, tuple)) else []
    try:
        return list(elements)
    except TypeError:
        return []


def element_kind(element: Any) -> str:
    """``image`` / ``sticker`` / ``record`` for media elements, else ``""``."""
    type_value = getattr(getattr(element, "type", None), "value", "")
    if type_value in MEDIA_KINDS:
        return str(type_value)
    name = type(element).__name__.lower()
    return name if name in MEDIA_KINDS else ""


def chain_has_media(chain: Any) -> bool:
    """Cheap pre-check so text-only deliveries never touch disk."""
    return any(element_kind(element) for element in chain_elements(chain))


def _read_file(path: Any) -> bytes | None:
    try:
        candidate = Path(str(path))
        if not candidate.is_file():
            return None
        # Early reject obvious oversize files, then read with a hard cap so a
        # file growing between stat and read still cannot exceed the bound.
        if candidate.stat().st_size > MAX_MEDIA_BYTES:
            return None
        with candidate.open("rb") as handle:
            data = handle.read(MAX_MEDIA_BYTES + 1)
        if not data or len(data) > MAX_MEDIA_BYTES:
            return None
        return data
    except (OSError, ValueError):
        return None


def _system_temp_root() -> Path:
    """System temp directory (a patchable seam for the tests)."""
    return Path(tempfile.gettempdir())


def host_data_root(plugin: Any = None) -> Path | None:
    """Host data directory: the root the allowed source dirs live under.

    Production always resolves the host's configured data path; the plugin's
    own ``data_dir`` is only a standalone-test fallback (it is a *child* of the
    host data dir in production, never a source of delivered media).
    """
    if _host_data_path is not None:
        try:
            return Path(_host_data_path())
        except (OSError, RuntimeError, ValueError):
            pass
    data_dir = getattr(plugin, "data_dir", None)
    return Path(data_dir) if data_dir else None


def allowed_source_roots(plugin: Any = None) -> tuple[Path, ...]:
    """Resolved roots a delivered element may read a local file from."""
    roots: list[Path] = []
    data_root = host_data_root(plugin)
    if data_root is not None:
        roots.extend(data_root / name for name in ALLOWED_SOURCE_SUBDIRS)
    try:
        roots.append(_system_temp_root())
    except (OSError, ValueError):
        pass
    resolved: list[Path] = []
    for root in roots:
        try:
            resolved.append(root.resolve())
        except (OSError, RuntimeError):
            continue
    # Dedupe while keeping order (a symlinked data dir can alias temp).
    return tuple(dict.fromkeys(resolved))


def resolve_source_path(plugin: Any, value: Any) -> Path | None:
    """Resolved path when it lives inside an allowed root, else ``None``.

    ``resolve(strict=True)`` normalises ``..`` and follows symlinks *before*
    the prefix comparison, so a link placed inside an allowed directory that
    points at a host file is rejected like the target path itself. A missing
    file is simply absent (no warning); an existing path outside the roots
    logs one warning without the path.
    """
    try:
        candidate = Path(str(value))
        if not candidate.exists():
            return None
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        return None
    for root in allowed_source_roots(plugin):
        if resolved == root or root in resolved.parents:
            return resolved
    logger.warning("gamehub: chat media source path rejected (outside allowed roots)")
    return None


def _read_source_file(plugin: Any, value: Any) -> bytes | None:
    """Bytes of a local media source, only from the allowed roots."""
    resolved = resolve_source_path(plugin, value)
    return _read_file(resolved) if resolved is not None else None


def _decode_inline(value: Any, file_type: str) -> bytes | None:
    text = str(value or "")
    if not text:
        return None
    if file_type == "data_url":
        text = text.split(",", 1)[1] if "," in text else ""
    else:
        text = text.removeprefix("base64://")
    if not text:
        return None
    # Cheap pre-check: base64 expands ~4/3, so reject obvious oversize input
    # before allocating the decoded bytes.
    if len(text) > (MAX_MEDIA_BYTES * 4) // 3 + 8:
        return None
    try:
        data = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        return None
    if not data or len(data) > MAX_MEDIA_BYTES:
        return None
    return data


def _sticker_library_bytes(plugin: Any, sticker_id: Any) -> bytes | None:
    """Bytes of a host sticker by id (the library the sticker tag reads)."""
    sid = str(sticker_id or "").strip()
    if not sid:
        return None
    ctx = getattr(plugin, "ctx", None)
    manager = getattr(ctx, "sticker_mgr", None) or getattr(ctx, "sticker_manager", None)
    folder = getattr(manager, "sticker_folder", "")
    library = getattr(manager, "sticker_dict", None)
    if not folder or not isinstance(library, dict):
        return None
    info = library.get(sid)
    path = info.get("path") if isinstance(info, dict) else None
    name = str(path or "").strip()
    # The library stores a bare file name; reject separators so a corrupted
    # row can never point outside the sticker folder.
    if not name or Path(name).name != name:
        return None
    return _read_source_file(plugin, Path(str(folder)) / name)


def element_bytes(plugin: Any, element: Any, kind: str) -> bytes | None:
    """Local bytes of one media element (never a remote fetch)."""
    value = getattr(element, "file", None)
    file_type = str(getattr(element, "file_type", "") or "").strip()
    data: bytes | None = None
    if isinstance(value, str) and value:
        if file_type == "path":
            data = _read_source_file(plugin, value)
        elif file_type in ("base64", "data_url"):
            data = _decode_inline(value, file_type)
        elif not file_type:
            data = _read_source_file(plugin, value)
    if data is None and kind == "sticker":
        data = _sticker_library_bytes(plugin, getattr(element, "sticker_id", None))
    return data


def _unavailable(element: Any, kind: str) -> dict[str, Any]:
    entry: dict[str, Any] = {"kind": kind, "unavailable": True}
    caption = _hint(getattr(element, "caption", ""))
    transcript = _hint(getattr(element, "transcript", ""))
    if caption:
        entry["caption"] = caption
    if transcript:
        entry["transcript"] = transcript
    return entry


def _make_entry(element: Any, kind: str, data: bytes | None, root: Path | None) -> dict[str, Any]:
    if not data:
        return _unavailable(element, kind)
    # Only browser-renderable media is worth archiving: a record the browser
    # cannot play, or a sticker whose bytes are not a displayable image, would
    # otherwise mount a permanently broken control. It degrades to a readable
    # placeholder instead.
    mime = sniff_media_type(data[:64]) or _declared_mime(getattr(element, "mime", None), kind)
    if mime not in _MIME_EXTENSIONS:
        logger.debug("gamehub: chat media type unsupported (%s)", kind)
        return _unavailable(element, kind)
    digest = hashlib.sha256(data).hexdigest()
    if root is None or not _write_blob(root, digest, data):
        logger.debug("gamehub: chat media archive unavailable (%s)", kind)
        return _unavailable(element, kind)
    entry = {"kind": kind, "ref": digest, "mime": mime}
    caption = _hint(getattr(element, "caption", ""))
    if caption:
        entry["caption"] = caption
    transcript = _hint(getattr(element, "transcript", ""))
    if transcript:
        entry["transcript"] = transcript
    entry["size"] = len(data)
    return entry


def extract_chain_media(plugin: Any, chain: Any) -> list[dict[str, Any]]:
    """Archive every media element of a chain; runs in a worker thread.

    Never raises: a single unreadable attachment degrades to an
    ``unavailable`` entry (or is skipped when its element is malformed), and
    the text part of the delivery is written regardless by the caller.
    """
    entries: list[dict[str, Any]] = []
    root = media_root(plugin, create=False)
    for element in chain_elements(chain):
        kind = element_kind(element)
        if not kind:
            continue
        try:
            data = element_bytes(plugin, element, kind)
        except Exception:  # noqa: BLE001 - one bad element must not drop the line
            logger.debug("gamehub: chat media element unreadable (%s)", kind)
            data = None
        entries.append(_make_entry(element, kind, data, root))
        if len(entries) >= MAX_MEDIA_PER_LINE:
            break
    return normalize_media_entries(entries)


async def archive_chain_media(plugin: Any, chain: Any) -> list[dict[str, Any]]:
    """Async wrapper around :func:`extract_chain_media` (no I/O on the loop)."""
    if not chain_has_media(chain):
        return []
    try:
        return await asyncio.to_thread(extract_chain_media, plugin, chain)
    except Exception as exc:  # noqa: BLE001 - mirroring is cosmetic
        logger.warning("gamehub: chat media archive failed (%s)", type(exc).__name__)
        return []


# ----------------------------------------------------------------------
#  Serving archived blobs (logic only; the route lives in ``main.py``)
# ----------------------------------------------------------------------


def media_path_for(plugin: Any, ref: str) -> Path | None:
    """Resolved archived blob for a strict ``ref``; ``None`` otherwise.

    The reference must be exactly a lowercase SHA-256 hex digest, so no
    separator, dot, query or URL-encoded sequence can reach the filesystem.
    """
    if not isinstance(ref, str) or not MEDIA_REF_RE.fullmatch(ref):
        return None
    root = media_root(plugin, create=False)
    if root is None:
        return None
    try:
        resolved_root = root.resolve()
        candidate = (resolved_root / ref).resolve()
        if candidate.parent != resolved_root or not candidate.is_file():
            return None
    except (OSError, RuntimeError):
        return None
    return candidate


def media_headers(ref: str, media_type: str) -> dict[str, str]:
    """Headers for one archived blob: private, never sniffed, never cached."""
    extension = _MIME_EXTENSIONS.get(media_type, "")
    return {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": f'inline; filename="{ref}{extension}"',
    }


def chat_media_file(plugin: Any, ref: str) -> tuple[Path, str, dict[str, str]] | None:
    """``(path, media_type, headers)`` for the route, or ``None`` -> 404."""
    path = media_path_for(plugin, ref)
    if path is None:
        return None
    media_type = media_type_for_file(path)
    return path, media_type, media_headers(ref, media_type)
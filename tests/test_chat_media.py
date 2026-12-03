"""Chat attachments: archive, read model, migration and the media endpoint.

The match-page chat window is a plugin-private read model, so its media cannot
come from the host's WebUI endpoints. These tests pin the whole plugin-side
path:

- ``host.media`` reads only local element sources (path / inline base64 / the
  host sticker library by id), archives bytes under ``<plugin data>/chat_media``
  by SHA-256, and degrades unreadable elements to ``unavailable`` entries
  without dropping the line;
- ``gamehub_chat_lines.media_json`` is added idempotently to old databases and
  projected back into the public row only when non-empty;
- ``GamehubRuntime.record_window_reply`` mirrors media (including a media-only
  sticker/voice reply) into the window row and the WS frame;
- the serving helper only accepts a strict lowercase SHA-256 name, resolves
  inside the archive directory, and answers with no-store/nosniff headers.
"""

from __future__ import annotations

import base64
import hashlib
import re
import sqlite3
import types
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from host import media
from host.store import GamehubChatLine, MatchStore

PNG = b"\x89PNG\r\n\x1a\n" + b"fake-png-body"
MP3 = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"fake-mp3-body"
REF = hashlib.sha256(PNG).hexdigest()


class _Element:
    """Structural stand-in for ``core.chat.message_elements`` media elements."""

    def __init__(self, type_value: str, *, file: str = "", file_type: str = "", **fields: Any) -> None:
        self.type = types.SimpleNamespace(value=type_value)
        self.file = file
        self.file_type = file_type
        for key, value in fields.items():
            setattr(self, key, value)


class _Chain:
    def __init__(self, *elements: Any, text: str = "") -> None:
        self.message_list = list(elements)
        self._text = text


@pytest.fixture()
def plugin(tmp_path: Path, monkeypatch) -> types.SimpleNamespace:
    # Deterministic allow-list: the host data root is this tmp dir and the
    # system temp root is a separate, empty dir (the real pytest tmp dir lives
    # under the OS temp dir, which would otherwise make "outside" files valid).
    (tmp_path / "system-temp").mkdir()
    monkeypatch.setattr(media, "_host_data_path", lambda: tmp_path)
    monkeypatch.setattr(media, "_system_temp_root", lambda: tmp_path / "system-temp")
    sticker_dir = tmp_path / "sticker"
    sticker_dir.mkdir()
    return types.SimpleNamespace(
        data_dir=tmp_path,
        ctx=types.SimpleNamespace(
            sticker_mgr=types.SimpleNamespace(
                sticker_folder=str(sticker_dir),
                sticker_dict={"7": {"path": "smile.png", "desc": "笑"}},
            )
        ),
    )


# ----------------------------------------------------------------------
#  Entry shape
# ----------------------------------------------------------------------


def test_media_entries_accept_only_known_shapes_and_bounds():
    assert media.normalize_media_entries(None) == []
    assert media.normalize_media_entries({"kind": "sticker", "ref": REF, "caption": "  "}) == [
        {"kind": "sticker", "ref": REF}
    ]
    # unavailable entries do not need a ref, but still need a real kind.
    assert media.normalize_media_entries({"kind": "record", "unavailable": True, "transcript": "嗯"}) == [
        {"kind": "record", "unavailable": True, "transcript": "嗯"}
    ]
    assert media.normalize_media_entries({"kind": "video", "ref": REF}) == []
    assert media.normalize_media_entries({"kind": "image", "ref": REF.upper()}) == []
    assert media.normalize_media_entries({"kind": "image", "ref": REF[:-1]}) == []
    assert media.normalize_media_entries({"kind": "image", "ref": "../" + REF}) == []
    assert media.normalize_media_entries({"kind": "image"}) == []
    # optionals are bounded and family-checked (display only, never served).
    entry = media.normalize_media_entries({
        "kind": "image", "ref": REF, "mime": "image/png", "size": 12,
        "caption": "x" * 900,
    })[0]
    assert entry["mime"] == "image/png"
    assert entry["size"] == 12
    assert len(entry["caption"]) == 200
    assert "mime" not in media.normalize_media_entries(
        {"kind": "image", "ref": REF, "mime": "text/html"}
    )[0]
    # at most four entries per line.
    many = media.normalize_media_entries([{"kind": "image", "ref": REF}] * 9)
    assert len(many) == media.MAX_MEDIA_PER_LINE == 4


def test_sniffing_and_served_media_type_ignore_file_names(tmp_path: Path):
    assert media.sniff_media_type(PNG) == "image/png"
    assert media.sniff_media_type(MP3) == "audio/mpeg"
    assert media.sniff_media_type(b"RIFF\x00\x00\x00\x00WAVEfmt ") == "audio/wav"
    assert media.sniff_media_type(b"not-media") == ""
    disguised = tmp_path / "evil.html"
    disguised.write_bytes(PNG)
    assert media.media_type_for_file(disguised) == "image/png", "bytes decide, not the name"


# ----------------------------------------------------------------------
#  Chain -> archived entries
# ----------------------------------------------------------------------


def test_chain_extraction_archives_local_bytes_and_degrades_elsewhere(
    plugin, tmp_path: Path, monkeypatch
):
    temp_dir = tmp_path / "temp"
    temp_dir.mkdir()
    image_path = temp_dir / "shot.png"
    image_path.write_bytes(PNG)
    voice_path = temp_dir / "voice.mp3"
    voice_path.write_bytes(MP3)
    sticker_path = tmp_path / "sticker" / "smile.png"
    sticker_path.write_bytes(b"GIF89a" + b"sticker-bytes")
    inline = base64.b64encode(b"\x89PNG\r\n\x1a\ninline").decode()

    chain = _Chain(
        _Element("text", text="文字"),
        _Element("image", file=str(image_path), file_type="path", caption="棋盘"),
        _Element("sticker", file=f"base64://{inline}", file_type="base64", caption="笑"),
        _Element("record", file=str(voice_path), file_type="path", transcript="轮到你"),
        _Element("image", file="https://example.com/a.png", file_type="url"),
    )
    entries = media.extract_chain_media(plugin, chain)

    assert [entry["kind"] for entry in entries] == ["image", "sticker", "record", "image"]
    assert entries[0]["ref"] == REF
    assert entries[0]["mime"] == "image/png" and entries[0]["size"] == len(PNG)
    assert entries[0]["caption"] == "棋盘"
    assert entries[1]["mime"] == "image/png", "inline sticker bytes are sniffed"
    assert entries[2]["mime"] == "audio/mpeg" and entries[2]["transcript"] == "轮到你"
    # Remote URLs are never fetched; a missing file and an unknown sticker id
    # both become readable placeholders instead of failing the line.
    assert entries[3] == {"kind": "image", "unavailable": True}

    later = media.extract_chain_media(
        plugin,
        _Chain(
            _Element("record", file=str(tmp_path / "missing.mp3"), file_type="path"),
            _Element("sticker", sticker_id="7"),
            _Element("image", sticker_id="404"),
        ),
    )
    assert later[0] == {"kind": "record", "unavailable": True}
    assert later[1]["kind"] == "sticker" and later[1]["mime"] == "image/gif"
    assert later[2] == {"kind": "image", "unavailable": True}

    root = tmp_path / media.MEDIA_DIRNAME
    assert (root / REF).read_bytes() == PNG
    # Host sticker library by id resolves from the sticker folder.
    assert (root / later[1]["ref"]).read_bytes() == b"GIF89a" + b"sticker-bytes"
    assert len(list(root.iterdir())) == 4, "one blob per distinct payload, no temp leftovers"


def test_oversized_and_traversing_sources_never_reach_the_archive(
    plugin, tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(media, "MAX_MEDIA_BYTES", 8)
    temp_dir = tmp_path / "temp"
    temp_dir.mkdir()
    big = temp_dir / "big.png"
    big.write_bytes(PNG)
    (tmp_path / "sticker" / "smile.png").write_bytes(PNG)
    # A corrupted library row must not escape the sticker folder.
    plugin.ctx.sticker_mgr.sticker_dict["9"] = {"path": "../../secret.png"}
    (tmp_path / "secret.png").write_bytes(PNG)

    entries = media.extract_chain_media(
        plugin,
        _Chain(
            _Element("image", file=str(big), file_type="path"),
            _Element("sticker", sticker_id="9"),
        ),
    )
    assert entries == [
        {"kind": "image", "unavailable": True},
        {"kind": "sticker", "unavailable": True},
    ]
    root = tmp_path / media.MEDIA_DIRNAME
    assert not root.exists() or not list(root.iterdir())


def test_unsupported_bytes_are_not_archived(plugin, tmp_path: Path):
    temp_dir = tmp_path / "temp"
    temp_dir.mkdir()
    unknown = temp_dir / "voice.silk"
    unknown.write_bytes(b"not-a-playable-media")
    entries = media.extract_chain_media(
        plugin,
        _Chain(_Element("record", file=str(unknown), file_type="path", transcript="语音")),
    )
    assert entries == [{"kind": "record", "unavailable": True, "transcript": "语音"}]
    root = tmp_path / media.MEDIA_DIRNAME
    assert not root.exists() or not list(root.iterdir()), "browser-unplayable bytes never land in the archive"


def test_allowed_roots_archive_sticker_session_media_and_temp(plugin, tmp_path: Path):
    session_dir = tmp_path / "session_media" / "abc"
    session_dir.mkdir(parents=True)
    image_path = session_dir / "shot.png"
    image_path.write_bytes(PNG)
    temp_dir = tmp_path / "temp"
    temp_dir.mkdir()
    voice_path = temp_dir / "voice.mp3"
    voice_path.write_bytes(MP3)
    (tmp_path / "sticker" / "smile.png").write_bytes(b"GIF89a" + b"library")

    entries = media.extract_chain_media(
        plugin,
        _Chain(
            _Element("image", file=str(image_path), file_type="path"),
            _Element("record", file=str(voice_path), file_type="path"),
            _Element("sticker", sticker_id="7"),
        ),
    )
    assert [entry["kind"] for entry in entries] == ["image", "record", "sticker"]
    root = tmp_path / media.MEDIA_DIRNAME
    for entry in entries:
        assert "unavailable" not in entry
        assert (root / entry["ref"]).is_file()


def _spy_logger(monkeypatch) -> list[str]:
    warnings: list[str] = []

    class _Spy:
        def warning(self, message, *args, **kwargs):
            warnings.append(str(message) % args if args else str(message))

        def debug(self, *args, **kwargs):
            pass

    monkeypatch.setattr(media, "logger", _Spy())
    return warnings


def test_path_sources_outside_allowed_roots_degrade_without_archiving(
    plugin, tmp_path: Path, monkeypatch
):
    warnings = _spy_logger(monkeypatch)
    home_dir = tmp_path / "home"
    home_dir.mkdir()
    user_picture = home_dir / "picture.png"
    user_picture.write_bytes(PNG)  # valid image: whitelist, not sniffing, must reject
    sibling = tmp_path / "secret.png"  # inside data root but outside its media dirs
    sibling.write_bytes(PNG)

    entries = media.extract_chain_media(
        plugin,
        _Chain(
            _Element("image", file=str(user_picture), file_type="path"),
            _Element("image", file=str(sibling), file_type="path"),
            _Element("record", file="/etc/hosts", file_type="path"),
        ),
    )
    assert entries == [
        {"kind": "image", "unavailable": True},
        {"kind": "image", "unavailable": True},
        {"kind": "record", "unavailable": True},
    ]
    root = tmp_path / media.MEDIA_DIRNAME
    assert not root.exists() or not list(root.iterdir()), "outside paths never reach the archive"
    assert warnings, "a rejected source logs one warning"
    joined = "\n".join(warnings)
    for leaked in (str(user_picture), str(sibling), "/etc/hosts", "picture.png"):
        assert leaked not in joined, "the warning must not carry the path"


def test_symlink_escape_is_rejected_for_elements_and_the_sticker_library(
    plugin, tmp_path: Path, monkeypatch
):
    warnings = _spy_logger(monkeypatch)
    outside_dir = tmp_path / "home"
    outside_dir.mkdir()
    outside_picture = outside_dir / "picture.png"
    outside_picture.write_bytes(PNG)
    (tmp_path / "temp").mkdir()
    element_link = tmp_path / "temp" / "element.png"
    element_link.symlink_to(outside_picture)
    sticker_link = tmp_path / "sticker" / "escape.png"
    sticker_link.symlink_to(outside_picture)
    plugin.ctx.sticker_mgr.sticker_dict["8"] = {"path": "escape.png"}

    entries = media.extract_chain_media(
        plugin,
        _Chain(
            _Element("image", file=str(element_link), file_type="path"),
            _Element("sticker", sticker_id="8"),
        ),
    )
    assert entries == [
        {"kind": "image", "unavailable": True},
        {"kind": "sticker", "unavailable": True},
    ]
    root = tmp_path / media.MEDIA_DIRNAME
    assert not root.exists() or not list(root.iterdir()), "resolved symlink target is outside"
    assert len(warnings) >= 2
    assert all(str(outside_picture) not in warning for warning in warnings)


def test_text_only_chains_do_no_disk_work(plugin, tmp_path: Path):
    assert media.chain_has_media(_Chain(_Element("text", text="hi"))) is False
    assert media.extract_chain_media(plugin, _Chain(_Element("text", text="hi"))) == []
    root = tmp_path / media.MEDIA_DIRNAME
    assert not root.exists(), "no archive directory for text-only deliveries"
    assert media.chain_elements(object()) == []


# ----------------------------------------------------------------------
#  Store migration + projection
# ----------------------------------------------------------------------

_LEGACY_CHAT_DDL = """
CREATE TABLE gamehub_chat_lines (
    id INTEGER NOT NULL,
    role VARCHAR(16) NOT NULL,
    sender VARCHAR(64) NOT NULL,
    text TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (id)
)
"""


async def test_chat_media_column_migrates_idempotently_and_projects(tmp_path: Path):
    db = tmp_path / "gamehub.sqlite3"
    with closing(sqlite3.connect(db)) as conn:
        conn.execute(_LEGACY_CHAT_DDL)
        conn.commit()

    store = MatchStore(tmp_path)
    await store.init()
    await store.close()
    # Reopen: the second pass must not try to re-add the column.
    store = MatchStore(tmp_path)
    await store.init()
    try:
        with closing(sqlite3.connect(db)) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(gamehub_chat_lines)")}
        assert "media_json" in columns

        entry = {"kind": "sticker", "ref": REF, "mime": "image/png", "caption": "笑"}
        line = await store.chat_append(
            "agent", "AI", "看这个", match_id="m1", media=[entry]
        )
        assert line["media"] == [entry]
        rows = await store.chat_recent(10, match_id="m1")
        assert rows[0]["media"] == [entry]

        plain = await store.chat_append("player", "我", "纯文本", match_id="m1")
        assert "media" not in plain, "no media key when the column is empty"

        # Corrupt/foreign JSON must not break the row or leak a bad shape.
        async with store.session() as session:
            row = GamehubChatLine(
                match_id="m1", role="agent", sender="AI", text="坏数据",
                media_json='{"kind":"image"}',
                created_at=datetime.now(timezone.utc),
            )
            session.add(row)
            await session.commit()
        broken = await store.chat_recent(10, match_id="m1")
        assert all("media" not in item for item in broken if item["text"] == "坏数据")
    finally:
        await store.close()


# ----------------------------------------------------------------------
#  Runtime mirroring (row + WS frame)
# ----------------------------------------------------------------------


class _Socket:
    def __init__(self) -> None:
        self.frames: list[dict] = []

    async def send_json(self, payload) -> None:
        self.frames.append(payload)


async def test_record_window_reply_mirrors_media_and_media_only_lines(tmp_path: Path, monkeypatch):
    import importlib

    from test_runtime import _load_runtime

    runtime_module = _load_runtime()
    runtime_media = importlib.import_module(runtime_module.__package__ + ".media")
    (tmp_path / "system-temp").mkdir()
    monkeypatch.setattr(runtime_media, "_host_data_path", lambda: tmp_path)
    monkeypatch.setattr(runtime_media, "_system_temp_root", lambda: tmp_path / "system-temp")
    ws_hub = runtime_module.ws_hub
    plugin = types.SimpleNamespace(data_dir=tmp_path, host_agent_name="AI", ctx=None)
    runtime = runtime_module.GamehubRuntime(plugin)
    runtime.store = MatchStore(tmp_path)
    await runtime.store.init()
    socket = _Socket()
    ws_hub.subscribe("m1", socket)
    try:
        temp_dir = tmp_path / "temp"
        temp_dir.mkdir()
        image_path = temp_dir / "shot.png"
        image_path.write_bytes(PNG)
        chain = _Chain(
            _Element("text", text="放大看这里"),
            _Element("image", file=str(image_path), file_type="path"),
        )
        await runtime.record_window_reply(chain, match_id="m1")

        rows = await runtime.store.chat_recent(10, match_id="m1")
        assert rows[0]["text"] == "放大看这里"
        assert rows[0]["speech_source"] == "coach_reply"
        assert rows[0]["media"][0]["ref"] == REF
        assert socket.frames[-1]["type"] == "agent_message"
        assert socket.frames[-1]["media"] == rows[0]["media"]
        assert socket.frames[-1]["id"] == rows[0]["id"]

        # A sticker/voice reply with no text is a valid line of its own.
        sticker = _Element("sticker", file=f"base64://{base64.b64encode(PNG).decode()}", file_type="base64")
        await runtime.record_window_reply(_Chain(sticker), match_id="m1")
        rows = await runtime.store.chat_recent(10, match_id="m1")
        assert rows[-1]["text"] == ""
        assert rows[-1]["media"][0]["kind"] == "sticker"
        assert socket.frames[-1]["text"] == "" and socket.frames[-1]["media"]

        # An empty text-only reply stays a no-op.
        before = len(rows)
        await runtime.record_window_reply(_Chain(_Element("text", text="  ")), match_id="m1")
        assert len(await runtime.store.chat_recent(10, match_id="m1")) == before

        # Unscoped deliveries are still never mirrored.
        await runtime.record_window_reply(chain, match_id="")
        assert len(await runtime.store.chat_recent(10, match_id="m1")) == before
    finally:
        ws_hub.unsubscribe("m1", socket)
        await runtime.store.close()


# ----------------------------------------------------------------------
#  Serving helper (route declarations live in main.py)
# ----------------------------------------------------------------------


def test_serving_helper_accepts_only_archived_sha256_names(plugin):
    root = media.media_root(plugin)
    (root / REF).write_bytes(PNG)

    found = media.chat_media_file(plugin, REF)
    assert found is not None
    path, media_type, headers = found
    assert path.name == REF and path.read_bytes() == PNG
    assert media_type == "image/png"
    assert headers["Cache-Control"] == "no-store"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["Content-Disposition"].startswith("inline; filename=")
    assert ".." not in headers["Content-Disposition"]

    for bad in (
        "", REF.upper(), REF[:-1], REF + "0", f"../{REF}", f".{REF}", f"{REF}/x",
        "%2e%2e", "not-hex", "../gamehub.sqlite3", str(root / REF),
    ):
        assert media.chat_media_file(plugin, bad) is None, bad

    missing = hashlib.sha256(b"missing").hexdigest()
    assert media.chat_media_file(plugin, missing) is None


def test_projection_keeps_media_for_guests_and_viewers():
    from host.bridge import project_chat_line

    line = {
        "id": "1", "role": "spectator", "uid": "guest", "sender": "访客", "text": "",
        "media": [{"kind": "image", "ref": REF}],
    }
    own = project_chat_line(line, spectator_uid="guest")
    assert own["mine"] is True and own["media"] == line["media"]
    assert "uid" not in own
    plain = {"id": "2", "role": "agent", "text": "hi", "media": [{"kind": "record", "ref": REF}]}
    assert project_chat_line(plain) is plain, "non-guest rows are passed through unchanged"


def test_media_route_is_declared_with_page_auth():
    """The endpoint must keep the plugin page's auth (Bearer or kira_token)."""
    source = Path(__file__).resolve().parents[1].joinpath("main.py").read_text(encoding="utf-8")
    block = re.search(
        r'@register\.api\((?P<args>[^)]*path="/chat-media/\{media_ref\}"[^)]*)\)',
        source,
    )
    assert block is not None, "media endpoint declaration missing"
    assert "auth=False" not in block.group("args").replace(" ", ""), (
        "chat media must keep the default authenticated route"
    )
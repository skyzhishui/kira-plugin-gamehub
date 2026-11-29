"""Prepare inline lobby images, stickers, and voice from Kira."""

from __future__ import annotations

import base64
import re
import struct
from dataclasses import dataclass, field
from functools import lru_cache
from io import BytesIO

MAX_BYTES = 2 * 1024 * 1024
MEDIA_ID = re.compile(r"[0-9a-f]{64}")
MEDIA_KINDS = ("image", "voice")
_MAX_BASE64 = 4 * ((MAX_BYTES + 2) // 3)
_MAX_IMAGE_EDGE = 2048
_MAX_IMAGE_FRAMES = 256
_MAX_IMAGE_PIXELS = 32_000_000
_DATA_HEADER = re.compile(r"data:[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+;base64")


class LobbyMediaError(ValueError):
    pass


@dataclass(frozen=True)
class Attachment:
    kind: str
    data: bytes = field(repr=False)
    mime: str


def attachment(elements) -> Attachment | None:
    """Validate one inline Image/Sticker (image) or Record (voice), never a path or URL."""
    from core.chat.message_elements import Image, Record, Sticker

    found = None
    for element in elements:
        if not isinstance(element, (Image, Record, Sticker)):
            continue
        if found is not None:
            raise LobbyMediaError("multiple_attachments")
        found = element
    if found is None:
        return None
    source = found.file
    if not isinstance(source, str) or len(source) > _MAX_BASE64 + 128:
        raise LobbyMediaError("invalid_media")
    if found.file_type == "data_url":
        header, _, source = source.partition(",")
        if len(header) > 127 or not _DATA_HEADER.fullmatch(header):
            raise LobbyMediaError("invalid_media")
    elif found.file_type != "base64":
        # No provenance-bearing file handle is exposed by these host types.
        # Do not call to_base64/to_path; those APIs can fetch URLs or read files.
        raise LobbyMediaError("non_inline_media")
    if not 0 < len(source) <= _MAX_BASE64:
        raise LobbyMediaError("invalid_media")
    try:
        data = base64.b64decode(source, validate=True)
    except ValueError:
        raise LobbyMediaError("invalid_media") from None
    if not 0 < len(data) <= MAX_BYTES:
        raise LobbyMediaError("invalid_media")
    kind = "voice" if isinstance(found, Record) else "image"
    mime = _image_mime(data) if kind == "image" else _voice_mime(data)
    if mime is None:
        raise LobbyMediaError("unsupported_media")
    return Attachment(kind, data, mime)


def _riff(data: bytes, form: bytes) -> bool:
    return (data.startswith(b"RIFF") and data[8:12] == form
            and int.from_bytes(data[4:8], "little") + 8 == len(data))


def _png_complete(data: bytes) -> bool:
    offset = 8
    declared = frames = 0
    seen_idat = False
    while offset + 12 <= len(data):
        length, tag = struct.unpack_from(">I4s", data, offset)
        start = offset + 8
        offset += 12 + length
        if offset > len(data):
            return False
        if tag == b"acTL":
            if declared or seen_idat or length != 8:
                return False
            declared = struct.unpack_from(">I", data, start)[0]
            if not 1 <= declared <= _MAX_IMAGE_FRAMES:
                return False
        elif tag == b"fcTL":
            frames += 1
            if length != 26 or frames > declared:
                return False
        elif tag == b"fdAT" and (not frames or length < 4):
            return False
        elif tag == b"IDAT":
            seen_idat = True
        elif tag == b"IEND":
            # Pillow trusts the APNG control chunk's declared frame count.
            return length == 0 and offset == len(data) and frames == declared
    return False


def _gif_complete(data: bytes) -> bool:
    """Walk GIF blocks to require complete sub-blocks and exactly one final trailer."""
    if len(data) < 14 or data[-1] != 0x3B:
        return False
    width, height, flags = struct.unpack_from("<HHB", data, 6)
    if not (0 < width <= _MAX_IMAGE_EDGE and 0 < height <= _MAX_IMAGE_EDGE):
        return False
    offset = 13 + ((6 << (flags & 7)) if flags & 0x80 else 0)
    frames = 0
    while offset < len(data):
        tag = data[offset]
        offset += 1
        if tag == 0x3B:
            return frames > 0 and offset == len(data)
        if tag == 0x2C:  # Image descriptor, optional local color table, LZW code size.
            if offset + 9 >= len(data):
                return False
            x, y, w, h, flags = struct.unpack_from("<HHHHB", data, offset)
            frames += 1
            if not w or not h or x + w > width or y + h > height or frames > _MAX_IMAGE_FRAMES:
                return False
            offset += 10 + ((6 << (flags & 7)) if flags & 0x80 else 0)
            if offset >= len(data) - 1 or not data[offset]:
                return False
        elif tag == 0x21:  # Extension label followed by sub-blocks.
            offset += 1
        else:
            return False
        while offset < len(data) and (length := data[offset]):
            offset += 1 + length
        offset += 1  # Sub-block terminator; an overrun cannot reach a trailer.
    return False


def _image_mime(data: bytes) -> str | None:
    from PIL import Image

    if data.startswith(b"\x89PNG\r\n\x1a\n") and _png_complete(data):
        fmt, mime = "PNG", "image/png"
    elif data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
        fmt, mime = "JPEG", "image/jpeg"
    elif _riff(data, b"WEBP"):
        fmt, mime = "WEBP", "image/webp"
    elif data.startswith((b"GIF87a", b"GIF89a")) and _gif_complete(data):
        fmt, mime = "GIF", "image/gif"
    else:
        return None
    try:
        with Image.open(BytesIO(data), formats=(fmt,)) as image:
            width, height = image.size
            if not 0 < min(width, height) or max(width, height) > _MAX_IMAGE_EDGE:
                return None
            frames = getattr(image, "n_frames", 1)
            if not 1 <= frames <= _MAX_IMAGE_FRAMES or width * height * frames > _MAX_IMAGE_PIXELS:
                return None
            image.verify()
        with Image.open(BytesIO(data), formats=(fmt,)) as image:
            for frame in range(frames):
                image.seek(frame)
                image.load()
    except (OSError, EOFError, IndexError, SyntaxError, ValueError, struct.error,
            Image.DecompressionBombError, Image.DecompressionBombWarning):
        return None
    return mime


def _pcm_wave(data: bytes) -> bool:
    if not _riff(data, b"WAVE"):
        return False
    block_size, offset, samples = 0, 12, False
    while offset + 8 <= len(data):
        tag, size = struct.unpack_from("<4sI", data, offset)
        start = offset + 8
        offset = start + size + (size % 2)
        if offset > len(data):
            return False
        if tag == b"fmt ":
            if block_size or size < 16:
                return False
            codec, channels, rate, byte_rate, block_size, bits = struct.unpack_from("<HHIIHH", data, start)
            if (codec != 1 or channels not in (1, 2) or not 8000 <= rate <= 192000
                    or bits not in (8, 16, 24, 32) or block_size != channels * (bits // 8)
                    or byte_rate != rate * block_size):
                return False
        elif tag == b"data":
            if samples or not block_size or not size or size % block_size:
                return False
            samples = True
    return samples and offset == len(data)


def _mp3_frames(data: bytes) -> bool:
    offset, end = 0, len(data)
    if data.startswith(b"ID3"):
        if end < 10 or data[3] not in (2, 3, 4) or any(byte & 128 for byte in data[6:10]):
            return False
        offset = 10 + sum(byte << shift for byte, shift in zip(data[6:10], (21, 14, 7, 0)))
        if data[3] == 4 and data[5] & 16:
            offset += 10
    if end >= 128 and data[-128:-125] == b"TAG":
        end -= 128
    frames = 0
    rates = (44100, 48000, 32000)
    for_mpeg1 = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
    for_mpeg2 = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
    while offset + 4 <= end:
        header = int.from_bytes(data[offset:offset + 4], "big")
        version, layer, bitrate, rate = (header >> 19) & 3, (header >> 17) & 3, (header >> 12) & 15, (header >> 10) & 3
        if header >> 21 != 0x7ff or version == 1 or layer != 1 or bitrate in (0, 15) or rate == 3:
            return False
        length = (144000 * for_mpeg1[bitrate] // rates[rate] if version == 3
                  else 72000 * for_mpeg2[bitrate] // (rates[rate] // (2 if version == 2 else 4)))
        offset += length + ((header >> 9) & 1)
        frames += 1
    return frames >= 2 and offset == end


@lru_cache(maxsize=1)
def _ogg_crc_table() -> tuple[int, ...]:
    def remainder(byte: int) -> int:
        value = byte << 24
        for _ in range(8):
            value = ((value << 1) ^ (0x04c11db7 if value & 0x80000000 else 0)) & 0xffffffff
        return value

    return tuple(remainder(byte) for byte in range(256))


def _ogg_opus(data: bytes) -> bool:
    if len(data) < 47 or data[:6] != b"OggS\0\x02" or data[26:37] != b"\x01\x13OpusHead\x01":
        return False
    if data[37] not in (1, 2) or data[46] != 0:
        return False
    offset, page, packets, continued = 0, 0, 0, False
    serial = data[14:18]
    table = _ogg_crc_table()
    tag_size = 0
    while offset + 27 <= len(data):
        flags = data[offset + 5]
        if (data[offset:offset + 5] != b"OggS\0" or flags & ~7 or bool(flags & 1) != continued
                or bool(flags & 2) != (page == 0) or data[offset + 14:offset + 18] != serial
                or int.from_bytes(data[offset + 18:offset + 22], "little") != page):
            return False
        start = offset + 27 + data[offset + 26]
        lacing = data[offset + 27:start]
        end = start + sum(lacing)
        if not lacing or end > len(data) or (page == 1 and data[start:start + 8] != b"OpusTags"):
            return False
        crc = 0
        for byte in data[offset:offset + 22] + b"\0" * 4 + data[offset + 26:end]:
            crc = ((crc << 8) & 0xffffffff) ^ table[(crc >> 24) ^ byte]
        if crc != int.from_bytes(data[offset + 22:offset + 26], "little"):
            return False
        for length in lacing:
            continued = length == 255
            if packets == 1:
                tag_size += length
                if not continued and tag_size < 16:
                    return False
            if not continued:
                packets += 1
        if flags & 4:
            return not continued and end == len(data) and packets >= 3
        page, offset = page + 1, end
    return False


def _voice_mime(data: bytes) -> str | None:
    if data.startswith(b"RIFF"):
        return "audio/wav" if _pcm_wave(data) else None
    if data.startswith(b"OggS"):
        return "audio/ogg" if _ogg_opus(data) else None
    return "audio/mpeg" if _mp3_frames(data) else None

"""Bounded, content-addressed local cache for online chat attachments."""

from __future__ import annotations

import hashlib
import os
import stat
from io import BytesIO
from types import SimpleNamespace

import online_media
import pytest
from online_media import OnlineMediaStore, media_url
from PIL import Image


def _png() -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (2, 2), "red").save(buffer, "PNG")
    return buffer.getvalue()


@pytest.mark.asyncio
async def test_windows_caches_uploads_and_downloads_without_fchmod(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(online_media, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.delattr(os, "fchmod", raising=False)
    data = _png()

    async def fetch(kind, media_id):
        return data

    store = OnlineMediaStore(tmp_path, fetch=fetch)
    assert store.cache("image", "a" * 64, data)
    await store.ensure("image", "b" * 64)
    for media_id in ("a" * 64, "b" * 64):
        path = store.locate("image", media_id)
        assert path is not None and path.read_bytes() == data
    assert not list(tmp_path.rglob(".media-*"))


@pytest.mark.skipif(os.name != "posix", reason="POSIX file mode semantics")
def test_posix_cache_uses_private_mode_and_does_not_publish_on_chmod_failure(
    tmp_path, monkeypatch
):
    store = OnlineMediaStore(tmp_path)
    data = _png()
    assert store.cache("image", "a" * 64, data)
    path = store.locate("image", "a" * 64)
    assert path is not None and stat.S_IMODE(path.stat().st_mode) == 0o600

    def deny_chmod(fd, mode):
        raise PermissionError

    monkeypatch.setattr(os, "fchmod", deny_chmod)
    assert not store.cache("image", "b" * 64, data)
    assert store.locate("image", "b" * 64) is None
    assert not list(tmp_path.rglob(".media-*"))


@pytest.mark.asyncio
async def test_fetch_caches_and_serves_local_file(tmp_path):
    data = _png()
    digest = hashlib.sha256(data).hexdigest()

    async def fetch(kind, media_id):
        assert (kind, media_id) == ("image", digest)
        return data

    store = OnlineMediaStore(tmp_path, fetch=fetch)
    task = store.ensure("image", digest)
    assert task is not None
    await task
    path = store.locate("image", digest)
    assert path is not None and path.read_bytes() == data
    assert store.content_type("image", digest) == "image/png"
    assert media_url("image", digest).endswith(f"/online/chat/media/image/{digest}")


@pytest.mark.asyncio
async def test_opaque_media_id_is_cached(tmp_path):
    data = _png()
    media_id = "c" * 64  # authority 签发的不透明键，不是内容 sha256

    async def fetch(kind, mid):
        assert (kind, mid) == ("image", media_id)
        return data

    store = OnlineMediaStore(tmp_path, fetch=fetch)
    await store.ensure("image", media_id)
    assert store.locate("image", media_id) is not None


@pytest.mark.asyncio
async def test_cached_file_is_reused_without_another_fetch(tmp_path):
    data = _png()
    digest = hashlib.sha256(data).hexdigest()
    calls = []

    async def fetch(kind, media_id):
        calls.append(media_id)
        return data

    store = OnlineMediaStore(tmp_path, fetch=fetch)
    await store.ensure("image", digest)
    assert store.ensure("image", digest) is None
    assert calls == [digest]


def test_invalid_kind_or_id_never_touches_disk(tmp_path):
    store = OnlineMediaStore(tmp_path, fetch=None)
    assert store.ensure("video", "a" * 64) is None
    assert store.locate("image", "short") is None
    assert store.content_type("image", "../etc/passwd") is None


@pytest.mark.asyncio
async def test_age_and_size_sweep_is_bounded(tmp_path):
    data = _png()
    digest = hashlib.sha256(data).hexdigest()

    async def fetch(kind, media_id):
        return data

    store = OnlineMediaStore(tmp_path, fetch=fetch, max_bytes=1, max_age_s=3600)
    await store.ensure("image", digest)
    store._sweep(force=True)
    assert store.locate("image", digest) is None

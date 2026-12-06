"""在线聊天媒体的本机缓存（计划 §7.5）。

- 服务端只做实时中转（TTL 由服务端回收），不是长期存储；
- 插件在 live 接收时即排队下载到注入的数据目录，不要求页面已打开；
- 下载并发、单文件大小与重试次数有界；原子写入（temp + fsync + rename）；
- 本地缓存独立限额（默认 256 MiB / 7 天，最旧优先淘汰）；
- 页面读取走宿主认证端点（``main.py``），未缓存/过期显式 404，不代理远端。
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path

try:
    from .host.lobby_media import MEDIA_ID, MEDIA_KINDS
except ImportError:  # Standalone plugin tests.
    from host.lobby_media import MEDIA_ID, MEDIA_KINDS

logger = logging.getLogger(__name__)

# 缓存限额初值（计划 §13 开放项 2）：可在插件配置中覆盖。
CACHE_MAX_BYTES = 256 * 1024 * 1024
CACHE_MAX_AGE_S = 7 * 24 * 3600
DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024
DOWNLOAD_CONCURRENCY = 4
DOWNLOAD_RETRIES = 2

_LOBBY_MEDIA_TYPES = {
    "image": frozenset(
        {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"}
    ),
    "voice": frozenset(
        {
            "audio/mpeg",
            "audio/ogg",
            "audio/wav",
            "audio/flac",
            "audio/aac",
            "audio/mp4",
            "audio/webm",
            "audio/amr",
        }
    ),
}
MEDIA_URL_PREFIX = "/api/plugin/kira-plugin-gamehub/online/chat/media"


class OnlineMediaError(Exception):
    """媒体下载/缓存失败（调用方降级为占位，不崩溃）。"""


def media_url(kind: str, media_id: str) -> str:
    """本地认证端点 URL；页面只读本机缓存，不拼远端地址。"""
    return f"{MEDIA_URL_PREFIX}/{kind}/{media_id}"


def _media_path(base: Path, kind: str, media_id: str) -> Path:
    # media_id 是 authority 签发的不透明 64hex 键（不是内容 sha256）。
    return base / kind / media_id


class OnlineMediaStore:
    """有界本地媒体缓存：``ensure`` 排队下载，``locate`` 只读已缓存文件。"""

    def __init__(
        self,
        base: Path,
        *,
        max_bytes: int = CACHE_MAX_BYTES,
        max_age_s: float = CACHE_MAX_AGE_S,
        concurrency: int = DOWNLOAD_CONCURRENCY,
        retries: int = DOWNLOAD_RETRIES,
        fetch: object | None = None,
    ) -> None:
        self._base = Path(base)
        self._max_bytes = max_bytes
        self._max_age_s = max_age_s
        self._retries = max(0, retries)
        self._fetch = fetch
        self._semaphore = asyncio.Semaphore(max(1, concurrency))
        self._inflight: dict[tuple[str, str], asyncio.Task] = {}
        self._tasks: set[asyncio.Task] = set()
        self._swept_at = 0.0

    # ── 写入（live 接收点排队，绝不阻塞帧处理）──────────────────────
    def ensure(self, kind: str, media_id: str, *, fetch=None) -> asyncio.Task | None:
        """已缓存则返回 None；否则后台排队下载（同 id 在途去重）。"""
        if not self._valid(kind, media_id):
            return None
        if self.locate(kind, media_id) is not None:
            self._sweep()
            return None
        key = (kind, media_id)
        existing = self._inflight.get(key)
        if existing is not None and not existing.done():
            return existing
        loader = fetch if fetch is not None else self._fetch
        if loader is None:
            return None
        task = asyncio.create_task(
            self._download(kind, media_id, loader),
            name=f"gamehub-online-media-{media_id[:8]}",
        )
        self._inflight[key] = task
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _download(self, kind: str, media_id: str, loader) -> None:
        try:
            async with self._semaphore:
                data = None
                last_error: Exception | None = None
                for attempt in range(self._retries + 1):
                    try:
                        data = await loader(kind, media_id)
                        break
                    except asyncio.CancelledError:
                        raise
                    except (
                        Exception
                    ) as exc:  # loader may raise the online client's own error type
                        last_error = exc
                        if attempt < self._retries:
                            await asyncio.sleep(0.5 * (attempt + 1))
                if not data:
                    raise OnlineMediaError(
                        f"download failed: {last_error!r}"
                    ) from last_error
                if len(data) > DOWNLOAD_MAX_BYTES:
                    raise OnlineMediaError("media too large")
                # authority 的 media_id 是不透明主键（随机数+身份+类型+内容），
                # 不是内容 sha256，因此不能校验 digest == media_id。可信边界
                # 仍是已认证的 authority、大小上限，以及读取时的 content-type。
                self._write(kind, media_id, data)
                self._sweep(force=True)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - 单条媒体失败只影响该占位
            logger.warning(
                "在线聊天媒体下载失败 kind=%s media_id=%s", kind, media_id[:8]
            )
        finally:
            self._inflight.pop((kind, media_id), None)

    def cache(self, kind: str, media_id: str, data: bytes) -> bool:
        """Cache already validated local upload bytes under one online key."""
        if (
            not self._valid(kind, media_id)
            or not isinstance(data, bytes)
            or not 0 < len(data) <= DOWNLOAD_MAX_BYTES
        ):
            return False
        if self.locate(kind, media_id) is not None:
            return True
        try:
            self._write(kind, media_id, data)
            self._sweep(force=True)
        except OSError:
            logger.warning(
                "在线聊天媒体本地缓存失败 kind=%s media_id=%s", kind, media_id[:8]
            )
            return False
        return True

    def _write(self, kind: str, media_id: str, data: bytes) -> None:
        target = _media_path(self._base, kind, media_id)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=target.parent, prefix=".media-")
        try:
            with os.fdopen(fd, "wb") as out:
                # Windows uses the cache directory's ACL, not POSIX mode bits.
                if sys.platform != "win32":
                    os.fchmod(out.fileno(), 0o600)
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, target)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(temp)

    # ── 读取（页面认证端点）─────────────────────────────────────────
    def locate(self, kind: str, media_id: str) -> Path | None:
        """返回已缓存文件的路径；未缓存/过期/非法返回 None（页面显式占位）。"""
        if not self._valid(kind, media_id):
            return None
        path = _media_path(self._base, kind, media_id)
        try:
            if (
                not path.is_file()
                or time.time() - path.stat().st_mtime > self._max_age_s
            ):
                return None
        except OSError:
            return None
        return path

    def content_type(self, kind: str, media_id: str) -> str | None:
        path = self.locate(kind, media_id)
        if path is None:
            return None
        try:
            try:
                from .host.media import sniff_media_type
            except ImportError:  # Standalone plugin tests.
                from host.media import sniff_media_type

            with path.open("rb") as handle:
                head = handle.read(64)
        except OSError:
            return None
        content_type = sniff_media_type(head)
        return (
            content_type
            if content_type in _LOBBY_MEDIA_TYPES.get(kind, frozenset())
            else None
        )

    # ── 限额回收 ─────────────────────────────────────────────────────
    def _sweep(self, *, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._swept_at < 60:
            return
        self._swept_at = now
        try:
            files = [p for p in self._base.rglob("*") if p.is_file()]
        except OSError:
            return
        cutoff = time.time() - self._max_age_s
        total = 0
        live = []
        for path in files:
            try:
                info = path.stat()
            except OSError:
                continue
            if info.st_mtime < cutoff:
                self._unlink(path)
                continue
            total += info.st_size
            live.append((info.st_mtime, info.st_size, path))
        if total <= self._max_bytes:
            return
        live.sort()  # 最旧优先淘汰
        for _, size, path in live:
            if total <= self._max_bytes:
                break
            if self._unlink(path):
                total -= size

    @staticmethod
    def _unlink(path: Path) -> bool:
        try:
            path.unlink()
            return True
        except OSError:
            return False

    @staticmethod
    def _valid(kind: str, media_id: object) -> bool:
        return (
            kind in MEDIA_KINDS
            and isinstance(media_id, str)
            and MEDIA_ID.fullmatch(media_id) is not None
        )

    async def close(self) -> None:
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

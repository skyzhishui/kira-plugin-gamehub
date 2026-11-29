"""Lobby-specific Kira generation tags with no file or URL inputs."""

from __future__ import annotations

import asyncio

from core.chat.message_elements import Image, Record
from core.plugin import logger
from core.tag import BaseTag

from .lobby_media import LobbyMediaError, attachment


class _MediaTag(BaseTag):
    def __init__(self, provider, current):
        super().__init__()
        self._provider = provider
        self._current = current

    async def handle(self, value: str, **kwargs):
        try:
            if not self._current() or not value or kwargs:
                raise LobbyMediaError("invalid_generation_arguments")
            element = await self._generate(value)
            if not self._current():
                raise LobbyMediaError("stale_generation")
            # Kira archives outbound elements before the sent hook. Never give
            # it an unverified provider URL or path that it might materialize.
            if not isinstance(element, self._element_type) or await asyncio.to_thread(attachment, (element,)) is None:
                raise LobbyMediaError("invalid_generation_result")
            if not self._current():
                raise LobbyMediaError("stale_generation")
        except Exception:
            # Abort the action rather than silently sending only its caption.
            logger.warning("GameHub lobby media generation did not produce a supported inline attachment")
            raise LobbyMediaError("lobby_media_unavailable") from None
        return [element]


class _ImageTag(_MediaTag):
    name = "img"
    description = "<img>image generation prompt</img> # Generate an image when requested. No URLs or paths; at most one attachment per <msg>."
    _element_type = Image

    async def _generate(self, value):
        return await self._provider.text_to_image(value)


class _VoiceTag(_MediaTag):
    name = "record"
    description = "<record>text to speak</record> # Generate speech when requested; at most one attachment per <msg>."
    _element_type = Record

    async def _generate(self, value):
        return await self._provider.text_to_speech(value)


async def register_lobby_media(ctx, sid, tags, supported_elements, *, current) -> None:
    capabilities = await ctx.get_session_capabilities(sid)
    if not current():
        return
    for capability, select, tag in (
        ("image_generation", ctx.provider_mgr.get_default_image, _ImageTag),
        ("tts", ctx.provider_mgr.get_default_tts, _VoiceTag),
    ):
        if tag.name in supported_elements and capabilities.get(capability, {}).get("enabled", True):
            try:
                provider = select()
            except ValueError:
                continue
            if provider is not None:
                tags.register(tag(provider, current))

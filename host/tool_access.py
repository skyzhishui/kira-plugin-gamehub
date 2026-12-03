"""Shared access policy for standing game tools."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .settings import Settings

if TYPE_CHECKING:
    from core.chat.message_utils import KiraMessageBatchEvent


def _matches(value: object, allowlist: object) -> bool:
    return isinstance(value, str) and bool(value) and isinstance(allowlist, list) and value in allowlist


def tool_access_allowed(settings: Settings, event: KiraMessageBatchEvent) -> bool:
    """Allow a matching session ID or the latest message's sender UID."""
    if _matches(getattr(event, "sid", None), settings.tool_allowed_session_ids):
        return True
    messages = getattr(event, "messages", None)
    sender = getattr(messages[-1], "sender", None) if messages else None
    return _matches(getattr(sender, "user_id", None), settings.tool_allowed_uids)

"""Resolve notification platforms and session types from session IDs.

KiraAI session grammar is ``adapter:dm|gm:session_id``:

- ``platform_of_session_id`` returns the first segment (the adapter name);
  ``webchat`` is treated as the web platform.
- ``session_type_of`` maps ``dm`` to ``private`` and ``gm`` to ``group``,
  defaulting to ``private`` if the type is unknown.
- ``is_private_session`` identifies colon-delimited IDs not labeled as group
  sessions; it does not validate the full ID.

Pure functions: no database access, no adapter lookups. Production importers
are ``talk`` (tier routing), ``tools`` (private links), and ``host.web``
(platform labels).
"""

from __future__ import annotations

_WEB_ADAPTER = "webchat"
_WEB_PLATFORM = "web"

_TYPE_TO_SESSION_TYPE = {"dm": "private", "gm": "group"}


def _parts_of(session_id: str) -> list[str]:
    sid = str(session_id or "").strip()
    return sid.split(":") if sid else []


def platform_of_session_id(session_id: str) -> str:
    """session_id -> platform routing key (adapter ``user_info.platform``).

    ``adapter:dm|gm:...`` -> first segment; ``webchat`` -> ``web``.
    Empty IDs or IDs with an empty first segment return ``""``.
    """
    parts = _parts_of(session_id)
    if not parts or not parts[0]:
        return ""
    head = parts[0].strip()
    return _WEB_PLATFORM if head == _WEB_ADAPTER else head


def session_type_of(session_id: str) -> str:
    """session_id -> ``private`` / ``group`` (lenient, never raises).

    Unknown shapes fall back to ``private``.
    """
    parts = _parts_of(session_id)
    if len(parts) >= 2:
        mapped = _TYPE_TO_SESSION_TYPE.get(parts[1].strip().lower())
        if mapped:
            return mapped
    return "private"


def is_private_session(session_id: str) -> bool:
    """Lenient private-chat test: a colon-delimited ID not labeled ``gm``."""
    sid = str(session_id or "").strip()
    if not sid:
        return False
    if session_type_of(sid) == "group":
        return False
    return ":" in sid

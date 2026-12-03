"""Per-turn prompt, request-scoped tool and play-tag injection for the host agent."""

from __future__ import annotations

from typing import Any

from core.prompt_manager import Prompt

from .group_chat import GAME_SID, trigger_match_id
from .remote_chat import ONLINE_NOTICE_GRANT_KEY, remote_scope, room_batch_scope
from .session import ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID

try:  # production package
    from ..context import build_game_state_context
    from ..tools_turn import PlayTurnTag
except ImportError:  # standalone tests import plugin-root modules directly
    from context import build_game_state_context
    from tools_turn import PlayTurnTag

_ONLINE_GRANT = "gamehub_online_request_grant"


def hook_scope(event: Any, plugin: Any = None) -> str | None:
    """Match scope for a lifecycle hook: derived from the batch, once per hook.

    Returns ``None`` for external sessions (session-wide behaviour) and the
    batch's own match on the shared session, ``""`` when unattributable.
    """
    sid = str(getattr(event, "sid", "") or "")
    scope = _batch_scope(event, sid)
    if scope and sid == ONLINE_ROOM_SID and plugin is not None:
        return scope if online_request_grant(plugin, event) is not None else ""
    return scope


def _batch_scope(event: Any, sid: str) -> str | None:
    """The match scope of one request, computed once from the batch trigger.

    ``None`` for external sessions (notices carry no ``match_id``; they keep
    the session lookup). On the shared game session the scope is the batch's
    own match, and an unattributable batch (unscoped, or triggers spanning
    matches) yields ``""`` — which resolves to nothing, never to a sibling.
    """
    if sid == ONLINE_ROOM_SID:
        scope = room_batch_scope(event)
        return scope.room if scope is not None and trigger_match_id(event) == scope.room else ""
    if sid.startswith(ONLINE_ROOM_PREFIX):
        return ""  # Old per-room SIDs never acquire a current grant.
    if sid != GAME_SID:
        return None
    return trigger_match_id(event)


def fence_online_batch(plugin, event):
    """Keep stock debounce batches inside the newest live RoomScope."""
    bridge = getattr(plugin, "_online_chat", None)
    messages = getattr(event, "messages", None) or []
    scope = remote_scope(messages[-1]) if messages else None
    if scope is None or bridge is None or not bridge.is_live(scope):
        event.stop()
        return False
    owner = scope.owner_key()
    messages[:] = [message for message in messages if (origin := remote_scope(message)) is not None
                   and origin.owner_key() == owner]
    director = getattr(plugin, "_director", None)
    grant = director.active_grant_for_match(ONLINE_ROOM_SID, scope.room) if director is not None else None
    messages[:] = [message for message in messages if not getattr(message, "is_notice", False)
                   or message.extra.get(ONLINE_NOTICE_GRANT_KEY) is None
                   or (grant is not None and message.extra[ONLINE_NOTICE_GRANT_KEY] == grant.key
                       and grant.room.turn_is_current())]
    if not messages:
        event.stop()
        return False
    return True


def live_online_batch(plugin, event):
    scope = room_batch_scope(event)
    bridge = getattr(plugin, "_online_chat", None)
    return scope is not None and bridge is not None and bridge.is_live(scope)


def _online_grant(plugin, event):
    sid = str(getattr(event, "sid", "") or "")
    scope = _batch_scope(event, sid)
    director = getattr(plugin, "_director", None)
    grant = director.active_grant_for_match(sid, scope) if director is not None and scope else None
    if grant is None or not grant.room.turn_is_current():
        return None
    # A delayed action notice cannot bind to a newer grant in the same room.
    notices = [message for message in event.messages if getattr(message, "is_notice", False)
               and message.extra.get(ONLINE_NOTICE_GRANT_KEY) is not None]
    if not notices or any(message.extra.get(ONLINE_NOTICE_GRANT_KEY) != grant.key for message in notices):
        return None
    return grant


def online_request_grant(plugin, event):
    if not live_online_batch(plugin, event):
        return None
    extra = getattr(event, "extra", None) or {}
    grant = _online_grant(plugin, event)
    return grant if grant is not None and extra.get(_ONLINE_GRANT) is grant else None


def _batch_grant(director: Any, event: Any, sid: str) -> Any:
    """The turn grant this request may expose (see :func:`_batch_scope`)."""
    scope = _batch_scope(event, sid)
    if scope is None:
        return director.active_grant_for(sid)
    if not scope:
        return None
    return director.active_grant_for_match(sid, scope)


def inject_into_request(plugin: Any, event: Any, request: Any, tag_set: Any = None) -> None:
    """Attach the context block and the turn surface to one request.

    While a notice-driven turn grant is active for this session:

    - ``req.tool_set`` receives ``state_<match>`` (the read view);
    - ``tag_set`` receives the ``play_<match>`` root control tag — the move
      channel (``tools_turn.PlayTurnTag``). Registration is per request, so
      a resolved grant revokes both simply by not adding them again; other
      sessions never see the tag because their requests carry a different
      ``tag_set``. On ``GAME_SID`` the grant is scoped to the batch's match;
      on external sessions several grants sharing one target are not isolated
      (the first live grant is offered — see ``TurnDirector.tools_for``).
    - The context block (full rules / move syntax / board snapshot / recent
      moves / assistance — the single carrier of rules and board state; turn
      notices carry only the header) is appended to ``user_prompt`` with
      ``persist=False`` so it never enters memory and never shifts the
      cacheable prompt prefix.
    """
    sid = str(getattr(event, "sid", "") or "")
    if not sid:
        return

    # One scope per request, from the batch trigger: a shared-session batch of
    # match A must never expose B's grant, tools, board or stage events.
    scope = _batch_scope(event, sid)
    director = getattr(plugin, "_director", None)
    grant = None
    if sid == ONLINE_ROOM_SID:
        if not live_online_batch(plugin, event):
            event.stop()
            return
        grant = _online_grant(plugin, event)
        if grant is None:
            if any(getattr(message, "is_notice", False) and message.extra.get(ONLINE_NOTICE_GRANT_KEY) is not None
                   for message in event.messages):
                event.stop()
                return
        else:
            if event.extra is None:
                event.extra = {}
            event.extra[_ONLINE_GRANT] = grant
    elif director is not None:
        try:
            grant = _batch_grant(director, event, sid)
        except Exception:  # noqa: BLE001 - injection must not break a turn
            grant = None

    tool_set = getattr(request, "tool_set", None)
    if director is not None and tool_set is not None and (sid != ONLINE_ROOM_SID or grant is not None):
        try:
            tools = (
                director.tools_for(sid) if scope is None
                else director.tools_for(sid, match_id=scope)
            )
        except Exception:  # noqa: BLE001 - tool injection must not break a turn
            tools = []
        if tools:
            tool_set.add(*tools)

    if grant is not None and tag_set is not None:
        try:
            match_kind = director.match_kind_of(grant.match_id)
        except Exception:  # noqa: BLE001 - description degrades to generic
            match_kind = ""
        try:
            tag_set.register(PlayTurnTag(plugin, grant, match_kind=match_kind))
        except Exception:  # noqa: BLE001 - tag injection must not break a turn
            pass

    try:
        block = (
            build_game_state_context(plugin, sid) if scope is None
            else build_game_state_context(plugin, sid, match_id=scope)
        )
    except Exception:  # noqa: BLE001 - context is advisory only
        block = ""
    if block:
        request.user_prompt.append(Prompt(
            content=block,
            name="gamehub_context",
            source="user",
            persist=False,
        ))

"""Deliver screenshot tool output through the request's own chat route."""

from __future__ import annotations

from base64 import b64encode
from copy import deepcopy
from dataclasses import dataclass
from uuid import uuid4

from core.chat.message_elements import Image
from core.chat.message_utils import MessageChain

from .group_chat import trigger_match_id
from .media import archive_chain_media
from .remote_chat import room_batch_scope
from .session import GAME_ADAPTER_NAME, GAME_SID, LOBBY_SID, ONLINE_ROOM_SID

if __package__.count("."):
    from ..screenshot import ScreenshotError
else:
    from screenshot import ScreenshotError

_SEND_FAILED = "观战截图未能发送到当前会话。"
_SUBSCRIBER_TIMEOUT = 2


@dataclass(frozen=True)
class DeliveryTarget:
    session: object
    match_id: str = ""


def _stopped(plugin, event) -> bool:
    return (
        getattr(plugin, "stopping", False)
        or not getattr(plugin, "_ready", True)
        or getattr(event, "is_stopped", False)
    )


def delivery_target(plugin, event) -> DeliveryTarget:
    from core.agent.subagent_event import SubAgentEvent

    if isinstance(event, SubAgentEvent):
        # Its permission session is the parent chat; its target session is
        # an agent input route, not a user-facing image destination.
        raise ScreenshotError("子代理回合不能直接向用户发送观战截图。")
    session = getattr(event, "session", None)
    if session is None or _stopped(plugin, event):
        raise ScreenshotError(_SEND_FAILED)
    sid = session.sid
    if sid == GAME_SID:
        match_id = trigger_match_id(event)
        if match_id:
            return DeliveryTarget(session, match_id)
    elif sid == ONLINE_ROOM_SID:
        scope = room_batch_scope(event)
        if scope is not None and scope.source in {"terminal", "agent_terminal"}:
            raise ScreenshotError(
                "终局房间聊天暂不支持发图，请在在线大厅或支持图片的会话重试。"
            )
        if scope is not None and plugin._online_chat.is_live(scope):
            return DeliveryTarget(session)
    elif sid == LOBBY_SID or session.adapter_name != GAME_ADAPTER_NAME:
        return DeliveryTarget(session)
    raise ScreenshotError(_SEND_FAILED)


class ScreenshotChain(MessageChain):
    """Carry the already-attributed batch through the plugin adapter sink only."""

    def __init__(self, image: Image, event, target: DeliveryTarget) -> None:
        super().__init__([image])
        self.event = event
        self.target = target

    def __deepcopy__(self, memo: dict) -> MessageChain:
        # Host history deep-copies the chain. Archive only the image, never
        # the live batch and its routing state; the adapter gets the original.
        snapshot = MessageChain(deepcopy(self.message_list, memo))
        memo[id(self)] = snapshot
        return snapshot


async def send_screenshot(plugin, event, target: DeliveryTarget, png: bytes) -> None:
    if _stopped(plugin, event):
        raise ScreenshotError(_SEND_FAILED)
    image = Image("data:image/png;base64," + b64encode(png).decode("ascii"))
    session = target.session
    chain = (
        ScreenshotChain(image, event, target)
        if session.adapter_name == GAME_ADAPTER_NAME
        else MessageChain([image])
    )
    try:
        result = await plugin.ctx.send_message_chain(session, chain)
    except Exception:
        raise ScreenshotError(_SEND_FAILED) from None
    if not getattr(result, "ok", False):
        raise ScreenshotError(_SEND_FAILED)


async def deliver_to_gamehub(runtime, sid: str, chain: ScreenshotChain) -> str | None:
    plugin, event, target = runtime.plugin, chain.event, chain.target
    if _stopped(plugin, event) or sid != target.session.sid:
        return None
    if sid == GAME_SID and target.match_id:
        media = await archive_chain_media(plugin, chain)
        if not any(entry.get("ref") for entry in media) or _stopped(plugin, event):
            return None
        delivered = await runtime.record_agent_line(
            GAME_SID,
            "",
            match_id=target.match_id,
            speech_source="coach_reply",
            media=media,
            send_timeout=_SUBSCRIBER_TIMEOUT,
        )
        return uuid4().hex if delivered else None
    if sid in (LOBBY_SID, ONLINE_ROOM_SID):
        chat = getattr(plugin, "_online_chat", None)
        if chat is not None:
            # Same scoped media path as stock replies, but before the host
            # archives its final receipt; no second hook or mirror is needed.
            return await chat.delivered(event, chain)
    return None

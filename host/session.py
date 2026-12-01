"""Dedicated game session provisioning.

All notice-driven turns and page matches use one internal session,
``gamehub:gm:room``, backed by the plugin-owned ``gamehub`` adapter. Keeping
it separate from the real WebChat session prevents board notices from
polluting the user's normal chat history.
"""

from __future__ import annotations

import asyncio

GAME_ADAPTER_NAME = "gamehub"
GAME_SID = "gamehub:gm:room"
LOBBY_SID = "gamehub:gm:lobby"
ONLINE_ROOM_PREFIX = "gamehub:gm:onlineroom-"
ONLINE_ROOM_GROUP = "onlineroom-shared"
ONLINE_ROOM_SID = f"{ONLINE_ROOM_PREFIX}shared"
PAGE_USER_ID = "admin"


class OnlineRoomSession:
    """Single-flight provisioning shared by room chat and turn admission."""

    def __init__(self):
        self._ready = False
        self._lock = asyncio.Lock()

    async def ensure(self, ctx):
        if not self._ready:
            async with self._lock:
                if not self._ready:
                    await ctx.db.save_chat_session(
                        ONLINE_ROOM_SID, kind="im", title="在线游戏房间",
                        description="Game Hub online room", data={"gamehub": True},
                    )
                    self._ready = True
        return ONLINE_ROOM_SID


async def ensure_online_room_session(plugin):
    provision = getattr(plugin, "_online_room_session", None)
    if provision is None:
        provision = plugin._online_room_session = OnlineRoomSession()
    return await provision.ensure(plugin.ctx)


def adapter_info():
    """Build the AdapterInfo used to instantiate the internal adapter."""
    from core.adapter.adapter_info import AdapterInfo

    return AdapterInfo(
        enabled=True,
        adapter_id=GAME_ADAPTER_NAME,
        name=GAME_ADAPTER_NAME,
        platform=GAME_ADAPTER_NAME,
        description="Internal game hub session; not a chat platform",
    )


async def ensure_game_session(ctx) -> None:
    """Create the dedicated session row if it does not exist yet."""
    from core.plugin import logger

    for sid, title, description in (
        (GAME_SID, "游戏中心", "Game Hub internal session for notice-driven matches"),
        (LOBBY_SID, "游戏中心大厅", "Game Hub lobby conversation"),
    ):
        await ctx.db.save_chat_session(sid, kind="im", title=title, description=description, data={"gamehub": True})
        logger.info(f"Game Hub session ready: {sid}")

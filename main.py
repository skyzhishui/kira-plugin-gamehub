"""KiraAI Game Hub plugin — gomoku, reversi, chess, aeroplane, doudizhu and UNO.

The game engine lives in ``engine/`` (host-independent). This module only wires
KiraAI extension points:

- ``@register.page`` / ``@register.api`` for the lobby and match pages;
- ``@register.tool`` for chat tools;
- ``@on.llm_request`` for per-turn board context and request-scoped turn tools;
- notice-driven action turns through ``ctx.publish_notice`` (plus a low
  priority ``@on.im_message`` router that only stops/buffers the shared game
  group's own messages — it never answers chats).

The runtime (rooms, table talk, judge, turn director) is assembled in
``host/runtime.py``; the shared ``gamehub:gm:room`` session is provisioned
here because adapter registration resolves the calling plugin module.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import Request

from core.plugin import BasePlugin, PageMenu, PluginPage, Priority, logger, on, register

from . import modes
from . import tools as game_tools
from .host.online_web import OnlineWeb
from .host.online_web import _response as _online_response
from .host.remote_chat import OnlineChat, bypass_game_hooks
from .host.session import GAME_SID, LOBBY_SID, ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID
from .host.settings import Settings, coerce_bool
from .host.tool_access import tool_access_allowed
from .online import EgressPolicy, OnlineError, OnlineLink
from .online_media import OnlineMediaStore
from .online_room import OnlineRooms

PLUGIN_ID = "kira-plugin-gamehub"

# Defaults mirrored from schema.json. Used only when the config form has not
# been persisted yet, so initialization never crashes on a missing key.
_DEFAULT_AGENT_NAME = "nori"
_DEFAULT_AI_MODE = "agent"
_GAME_TOOL_ACCESS_DENIED = "当前用户或会话未获授权使用游戏工具。"
_STANDING_GAME_TOOLS = (
    "game_list", "game_new", "game_state", "game_screenshot", "game_resign",
    "game_room_create", "game_room_join", "game_room_leave",
)

# The group router must run before any user chat handler, but the host
# docstring forbids user plugins from using ``Priority.SYS_HIGH`` (100), so
# this deliberately parks one step below the cap. Named constant + comment
# instead of a bare magic int at the decorator (review P2).
_GROUP_ROUTE_PRIORITY = 99

_EMPTY_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "additionalProperties": False,
}

GAME_NEW_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "kind": {
            "type": "string",
            "description": "gomoku（五子棋，默认）、reversi（黑白棋）、chess（国际象棋）、aeroplane（飞行棋）、doudizhu（斗地主）、uno（UNO）",
        },
        "mode": {
            "type": "string",
            "enum": [modes.MODE_NORI, modes.MODE_BOT],
            "description": "nori=与宿主 AI 对战（默认，由通知回合驱动）；bot=规则陪练（飞行棋请改用 preset）",
        },
        "role": {
            "type": "string",
            "enum": [modes.ROLE_OPPONENT, modes.ROLE_TEAMMATE],
            "description": "opponent=对手；teammate=宿主 AI 做你的队友（可代打；飞行棋、UNO 通过 preset 选阵容）",
        },
        "opponent": {
            "type": "string",
            "enum": ["ai", "bot", "nori"],
            "description": "ai/nori=宿主 AI 本人（默认）；bot=规则陪练（飞行棋、UNO 通过 preset 选阵容）",
        },
        "difficulty": {
            "type": "string",
            "enum": ["easy", "advanced"],
            "description": "仅 opponent=bot 时有效（飞行棋、UNO 不适用）：easy=规则陪练；advanced=game_agent 作为对手",
        },
        "name": {"type": "string", "description": "用户在这一局的显示名（可选）"},
        "players": {"type": "integer", "minimum": 2, "maximum": 4, "description": "飞行棋、UNO 的人数（飞行棋默认四席，UNO 默认两席）"},
        "preset": {"type": "string", "description": "飞行棋、UNO 阵容：duel_turn / duel_agent（模型对手）/ trio / four；UNO 另有 duel_bot（规则陪练）"},
        "lineup": {
            "type": "string",
            "enum": list(modes.LINEUPS),
            "description": "斗地主阵容：nori_agent（默认）/nori_bot/agent_bot/bot_bot",
        },
        "hands": {"type": "integer", "enum": [1, 3, 6], "description": "斗地主局数，默认 1"},
        "level": {
            "type": "string",
            "enum": list(modes.LEVELS),
            "description": "五子棋/黑白棋/国际象棋难度：初级无分析，中级带坐标分析（默认），高级另加推荐",
        },
    },
    "additionalProperties": False,
}

GAME_STATE_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "match_id": {
            "type": "string",
            "description": "本地对局 ID（可选；省略时优先查看当前会话的对局，否则观战唯一活跃对局）",
        },
        "scope": {"type": "string", "enum": ["local", "online", "rooms"],
                  "description": "本地对局 / 自己的游戏房间 / 在线大厅房间列表"},
    },
    "additionalProperties": False,
}

GAME_RESIGN_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "match_id": {
            "type": "string",
            "description": "对局 ID（可选；省略时认输当前会话中 AI 自己的座位）",
        },
    },
    "additionalProperties": False,
}

GAME_SCREENSHOT_PARAMS: dict[str, Any] = {
    "type": "object",
    "properties": {"scope": {"type": "string", "enum": ["local", "online"]}},
    "required": ["scope"],
    "additionalProperties": False,
}


class GamehubPlugin(BasePlugin):
    """Game Hub entry point: lobby page in the WebUI, matches in chat."""

    def __init__(self, ctx, cfg: dict):
        super().__init__(ctx, cfg)
        self._agent_name = _DEFAULT_AGENT_NAME
        self._ai_mode = _DEFAULT_AI_MODE
        self._ai_models: list[str] = []
        self.settings = Settings(cfg)
        self.data_dir = None
        self.runtime = None
        # Set only after a successful runtime start; the hooks below read it
        # via getattr, so None (runtime failed to start) degrades safely.
        self._director = None
        self._rooms = None
        self._api = None
        self._adapter_ready = False
        self._ready = False
        self.spectator_server = None
        self.online_link: OnlineLink | None = None
        self.online_media: OnlineMediaStore | None = None
        self._online_agent: OnlineRooms | None = None
        self._online_web = OnlineWeb(self)
        self._online_chat = OnlineChat(self)

    @property
    def rooms(self):
        """RoomManager exposed for the ported tools/context/director modules."""
        return self._rooms

    async def initialize(self) -> None:
        """Read config, provision the internal session and start the runtime."""
        cfg: dict[str, Any] = self.plugin_cfg if isinstance(self.plugin_cfg, dict) else {}
        self.settings = Settings(cfg)
        self.data_dir = self.ctx.get_plugin_data_dir()

        # Section fields are persisted as nested dicts; plain fields sit at the
        # top level. Read both shapes so a hand-edited config still loads.
        identity = cfg.get("section_identity")
        identity = identity if isinstance(identity, dict) else {}
        ai = cfg.get("section_ai")
        ai = ai if isinstance(ai, dict) else {}

        agent_name = identity.get("agent_name", cfg.get("agent_name", _DEFAULT_AGENT_NAME))
        self._agent_name = agent_name.strip() if isinstance(agent_name, str) and agent_name.strip() else _DEFAULT_AGENT_NAME

        ai_mode = ai.get("ai_mode", cfg.get("ai_mode", _DEFAULT_AI_MODE))
        self._ai_mode = ai_mode if ai_mode in ("agent", "bot") else _DEFAULT_AI_MODE

        models = ai.get("ai_models", cfg.get("ai_models", []))
        self._ai_models = [str(m) for m in models if m] if isinstance(models, list) else []

        await self._provision_adapter()
        await self._start_runtime()
        await self._start_online()
        if self.settings.spectator_enabled and self.rooms is not None:
            from .host.spectator import SpectatorServer

            self.spectator_server = SpectatorServer(self)
            try:
                await self.spectator_server.start()
                logger.info("gamehub spectator listener started on port %s", self.spectator_server.port)
            except Exception:
                logger.error("gamehub spectator listener failed", exc_info=True)
                self.spectator_server = None

        self._ready = True
        logger.info(
            f"{PLUGIN_ID} loaded: agent={self._agent_name}, "
            f"mode={self._ai_mode}, models={len(self._ai_models)}, "
            f"adapter={self._adapter_ready}"
        )

    async def _provision_adapter(self) -> None:
        """Register the internal gamehub adapter and create its session.

        Adapter provisioning is fail-soft: chat tools still work against the
        caller's session if the internal session cannot be created, and the
        failure is visible in the log.
        """
        from .host.session import GAME_ADAPTER_NAME, adapter_info, ensure_game_session

        adapter_mgr = self.ctx.adapter_mgr
        existing = adapter_mgr.get_adapter_class(GAME_ADAPTER_NAME)
        if existing is not None:
            # A reload leaves the previous class registered under the same
            # platform; drop it so the freshly imported class is used.
            try:
                await adapter_mgr.stop_adapter_instances_by_platform(GAME_ADAPTER_NAME)
                adapter_mgr.unregister_adapter_type(GAME_ADAPTER_NAME, existing)
            except Exception as e:  # noqa: BLE001 - best-effort cleanup
                logger.warning(f"{PLUGIN_ID}: stale adapter cleanup failed: {e}")

        try:
            await self.ctx.register_adapter("./adapter")
            await adapter_mgr.register_adapter(adapter_info())
            await ensure_game_session(self.ctx)
            self._adapter_ready = True
        except Exception as e:  # noqa: BLE001 - keep the plugin loadable
            self._adapter_ready = False
            logger.error(f"{PLUGIN_ID}: failed to provision game adapter/session: {e}")

    async def _start_runtime(self) -> None:
        """Assemble rooms/talk/judge/director; fail-soft like the adapter."""
        runtime = None
        try:
            from .host.runtime import GamehubRuntime

            runtime = GamehubRuntime(self)
            await runtime.start()
            self.runtime = runtime
            self._rooms = runtime.rooms
        except Exception as e:  # noqa: BLE001 - a broken runtime must not block boot
            self.runtime = None
            self._rooms = None
            if runtime is not None:
                # A partially started runtime may already hold the SQLite
                # engine; dispose it so nothing keeps a second writer away
                # (the WebUI chat endpoints lazily open their own store).
                try:
                    await runtime.stop()
                except Exception:  # noqa: BLE001 - cleanup best effort
                    pass
            logger.error(f"{PLUGIN_ID}: runtime start failed: {e}", exc_info=True)

    async def _start_online(self) -> None:
        if self.data_dir is None or self.online_link is not None:
            return
        try:
            policy = EgressPolicy.from_env(allow_http=self.settings.online_allow_http)
            link = OnlineLink(Path(self.data_dir), policy, on_lobby_chat=self._online_chat.lobby,
                              on_lobby_result=self._online_chat.lobby_result,
                              lobby_result_enabled=coerce_bool(
                                  self.settings.online_result_aware_enabled),
                              on_chat_mirror=self._online_chat.chat_mirror,
                              on_chat_media=self.queue_online_media,
                              cache_chat_media=self.cache_outbound_online_media)
        except OnlineError:
            logger.warning("GameHub online host policy is invalid; online play disabled")
            return
        media = OnlineMediaStore(
            Path(self.data_dir) / "online-media",
            max_bytes=int(getattr(self.settings, "online_media_cache_mb", 256)) * 1024 * 1024,
            max_age_s=float(getattr(self.settings, "online_media_cache_days", 7)) * 24 * 3600,
            concurrency=int(getattr(self.settings, "online_media_download_concurrency", 4)),
            retries=int(getattr(self.settings, "online_media_download_retries", 2)),
            fetch=link.fetch_media,
        )
        agent = OnlineRooms(self, link)
        agent.start()
        self.online_link = link
        self.online_media = media
        try:
            await link.start()
        except BaseException:
            self.online_link = None
            self.online_media = None
            await agent.close()
            await media.close()
            await link.close()
            raise
        self._online_agent = agent

    async def _stop_online(self) -> None:
        link, self.online_link = self.online_link, None
        media, self.online_media = self.online_media, None
        agent, self._online_agent = self._online_agent, None
        try:
            if agent is not None:
                await agent.close()
        finally:
            if link is not None:
                await link.close()
            if media is not None:
                await media.close()

    def queue_online_media(self, ref: tuple[str, str] | dict | None):
        """实时收到远端媒体时排队下载；返回后台任务供镜像等待缓存落地。"""
        if isinstance(ref, dict):
            ref = ref.get("kind"), ref.get("media_id")
        if not isinstance(ref, tuple) or len(ref) != 2:
            return None
        store = self.online_media
        if store is not None:
            return store.ensure(ref[0], ref[1])
        return None

    def cache_outbound_online_media(self, kind: str, media_id: str, digest: str, data: bytes) -> None:
        store = self.online_media
        if store is not None:
            store.cache(kind, media_id, data)
            if digest != media_id:
                store.cache(kind, digest, data)

    async def join_online_agent(self) -> None:
        if self._online_agent is None:
            raise OnlineError("online_unavailable", 503)
        await self._online_agent.join_current_room()

    async def terminate(self) -> None:
        """Stop accepting new work and release resources."""
        self._ready = False
        await self._stop_online()
        if self.spectator_server is not None:
            await self.spectator_server.stop()
            self.spectator_server = None
        if self.runtime is not None:
            try:
                await self.runtime.stop()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"{PLUGIN_ID}: runtime stop failed: {e}")
            self.runtime = None
        self._rooms = None
        # Release the chat window's lazily opened private store (only exists
        # when the runtime never started).
        api = self._api
        dispose = getattr(api, "dispose", None)
        if callable(dispose):
            try:
                await dispose()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"{PLUGIN_ID}: api dispose failed: {e}")
        self._api = None

        from .host.session import GAME_ADAPTER_NAME

        try:
            await self.ctx.unregister_adapter(GAME_ADAPTER_NAME)
        except Exception as e:  # noqa: BLE001 - teardown must not raise
            logger.warning(f"{PLUGIN_ID}: failed to unregister game adapter: {e}")
        self._adapter_ready = False
        logger.info(f"{PLUGIN_ID} terminated")

    # ------------------------------------------------------------------
    #  Chat tools
    # ------------------------------------------------------------------

    @register.tool(
        name="game_list",
        description=(
            "列出可玩的游戏（五子棋、黑白棋、国际象棋、飞行棋、斗地主、UNO）与走子写法。"
            "用户问「能玩什么」「有哪些游戏」「怎么走子」时使用。游戏房间列表请用 game_state(scope=rooms)。"
        ),
        params=_EMPTY_PARAMS,
    )
    async def tool_game_list(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_list(self, event, **kwargs)

    @register.tool(
        name="game_new",
        description=(
            "开始一局本地游戏（五子棋、黑白棋、国际象棋、飞行棋、斗地主、UNO）；开在线游戏房间请用 game_room_create。"
            "用户说「来一局」「下棋」「飞行棋」「斗地主」「UNO」"
            "时使用。默认五子棋；飞行棋用 kind=aeroplane，UNO 用 kind=uno，均可指定 preset 或 players。"
            "非飞行棋默认与当前宿主 AI 对战；opponent=bot 是规则陪练，difficulty=advanced 选择 game_agent。"
            "飞行棋不用这些陪练参数；preset=duel_agent 才选模型单挑。"
            "同一时间只能有一局未结束；"
            "若已有对局会直接返回该局，不会新建。"
        ),
        params=GAME_NEW_PARAMS,
    )
    async def tool_game_new(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        if game_tools._is_notice_turn(event):
            return game_tools._notice_turn_reply("game_new")
        if str(getattr(event, "sid", "") or "").startswith(ONLINE_ROOM_PREFIX) or bypass_game_hooks(event):
            return "开在线游戏房间请使用 game_room_create。"
        return await game_tools.game_new(self, event, **kwargs)

    @register.tool(
        name="game_state",
        description=game_tools.GAME_STATE_DESCRIPTION,
        params=GAME_STATE_PARAMS,
    )
    async def tool_game_state(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_state(self, event, **kwargs)

    @register.tool(
        name="game_screenshot",
        description=game_tools.GAME_SCREENSHOT_DESCRIPTION,
        params=GAME_SCREENSHOT_PARAMS,
    )
    async def tool_game_screenshot(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_screenshot(self, event, **kwargs)

    @register.tool(
        name="game_resign",
        description=(
            "让宿主 AI 认输并结束当前对局（只作用于她本人的座位，不会代用户或陪练认输；"
            "队友模式下她没有自己的座位，会明确拒绝）。只有确实想认输时才调用。"
        ),
        params=GAME_RESIGN_PARAMS,
    )
    async def tool_game_resign(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        if game_tools._is_notice_turn(event):
            return game_tools._notice_turn_reply("game_resign")
        if str(getattr(event, "sid", "") or "").startswith(ONLINE_ROOM_PREFIX) or bypass_game_hooks(event):
            return "请在游戏中心页面管理在线对局。"
        return await game_tools.game_resign(self, event, **kwargs)

    @register.tool(name="game_room_create", description=game_tools.ROOM_TOOL_SPECS["create"][0],
                   params=game_tools.room_tool_params("create"))
    async def tool_game_room_create(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_room_control(self, event, "create", kwargs)

    @register.tool(name="game_room_join", description=game_tools.ROOM_TOOL_SPECS["join"][0],
                   params=game_tools.room_tool_params("join"))
    async def tool_game_room_join(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_room_control(self, event, "join", kwargs)

    @register.tool(name="game_room_leave", description=game_tools.ROOM_TOOL_SPECS["leave"][0],
                   params=game_tools.room_tool_params("leave"))
    async def tool_game_room_leave(self, event, **kwargs):
        if not tool_access_allowed(self.settings, event):
            return _GAME_TOOL_ACCESS_DENIED
        return await game_tools.game_room_control(self, event, "leave", kwargs)

    # ------------------------------------------------------------------
    #  Per-turn injection
    # ------------------------------------------------------------------

    @on.im_message(priority=_GROUP_ROUTE_PRIORITY)
    async def route_game_group(self, event):
        from .host.group_chat import route_group_message

        if str(event.session) == LOBBY_SID:
            self._online_chat.fence_lobby_event(event)
            return  # The stock group-chat plugin decides whether to reply.
        await route_group_message(self, event)

    @on.im_batch_message(priority=Priority.HIGH)
    async def route_notice_model(self, event):
        """Apply the configured model to batches of this plugin's notices.

        Thin wrapper: the gate and routing live in ``host/notice_model.py``.
        """
        if bypass_game_hooks(event):
            return
        if str(getattr(event, "sid", "") or "") == ONLINE_ROOM_SID:
            from .host.prompt import fence_online_batch

            if not fence_online_batch(self, event):
                return
        from .host.notice_model import apply as apply_notice_model

        apply_notice_model(self, event)

    @on.llm_request(priority=Priority.MEDIUM)
    async def inject_game_context(self, event, request, tag_set=None):
        """Inject request-scoped room tools or online lobby generation tags."""
        remove_tools = getattr(getattr(request, "tool_set", None), "remove", None)
        if callable(remove_tools) and not tool_access_allowed(self.settings, event):
            remove_tools(*_STANDING_GAME_TOOLS)
        if str(getattr(event, "sid", "") or "") == LOBBY_SID and tag_set is not None:
            await self._online_chat.register_lobby_media_tags(event, tag_set)
            return
        if bypass_game_hooks(event):
            return
        from .host.prompt import hook_scope, inject_into_request

        inject_into_request(self, event, request, tag_set)
        # F3: the run is now open for this session; until its first response
        # lands, the turn watchdog must treat the session as busy.
        sid = str(getattr(event, "sid", "") or "")
        if sid:
            director = self._director
            marker = getattr(director, "note_llm_request", None)
            if callable(marker):
                scope = hook_scope(event, self)
                if scope is None:
                    marker(sid)
                else:
                    marker(sid, match_id=scope)

    @on.llm_response(priority=Priority.LOW)
    async def note_turn_llm_response(self, event, response=None, *args, **kwargs):
        """A model step finished: the notice turn is making real progress.

        ``ON_STEP_RESULT`` only fires after a text delivery, so a tool-only
        step would otherwise look like silence. A *completed* response also
        feeds F1: if the turn is still unresolved a short grace later, the
        director sends a corrective nudge with a shortened deadline. The
        reply text is deliberately NOT used to suppress arming: a reply can
        contain the ``play_<match>`` substring without ever submitting it
        (a tag nested inside ``<msg>`` is a core-level no-op, an
        attribute-form tag parses with an empty body). The authoritative
        stand-down signals are parse-level: ``submit_play_from_actions``
        reports tool progress when a tag was really parsed, and a successful
        submission resolves the grant. ``note_response`` also clears the
        previous step's misplaced-tag marker here.
        """
        if bypass_game_hooks(event):
            return
        from .host.prompt import hook_scope

        director = self._director
        sid = str(getattr(event, "sid", "") or "")
        if not sid:
            return
        scope = hook_scope(event, self)
        responder = getattr(director, "note_response", None)
        if callable(responder):
            if scope is None:
                responder(sid)
            else:
                responder(sid, match_id=scope)
            return
        note = getattr(director, "note_progress", None)
        if callable(note):
            if scope is None:
                note(sid)
            else:
                note(sid, match_id=scope)

    @on.after_xml_parse(priority=Priority.LOW)
    async def submit_turn_play_tag(self, event, actions=None, *args, **kwargs):
        """The ``play_<match>`` root tag: submit the move, then stop the reply.

        ``AFTER_XML_PARSE`` runs right after the reply text is parsed and
        before any of its messages is sent, so the atomic move+say lands
        first. On success the reply is stopped (``event.stop()``): the
        agent loop ends, the delivery tail is skipped and ``final_result``
        — which releases the next turn's pending trigger and saves session
        memory — fires immediately; the table talk reaches the page window
        through ``runtime.record_agent_line`` instead. The tag is only
        registered for the session that owes the move (request-scoped
        ``tag_set``), and the grant binding makes a late or duplicate tag
        a safe no-op.
        """
        if bypass_game_hooks(event):
            return
        sid = str(getattr(event, "sid", "") or "")
        if not sid or not isinstance(actions, list):
            return
        if sid == ONLINE_ROOM_SID:
            from .host.prompt import live_online_batch, online_request_grant
            from .tools_turn import submit_play_from_actions

            if not live_online_batch(self, event):
                event.stop()
                return
            grant = online_request_grant(self, event)
            if grant is not None:
                await submit_play_from_actions(self, self._director, grant, actions, sid, event=event)
            return
        if sid.startswith(ONLINE_ROOM_PREFIX):
            return
        director = getattr(self, "_director", None)
        if director is None or getattr(director, "_stopping", False):
            return
        from .host.group_chat import trigger_match_id

        # On the shared game session only the grant of the batch's own match
        # may submit: a post-game reply of match A must not land B's move.
        # External sessions keep the session lookup (their notices carry no
        # match_id).
        if sid == GAME_SID:
            match_id = trigger_match_id(event)
            if not match_id:
                return
            grant = director.active_grant_for_match(sid, match_id)
        else:
            grant = director.active_grant_for(sid)
        if grant is None:
            return
        from .tools_turn import submit_play_from_actions

        # Empty actions are intentional input: a reply whose only play tag
        # was nested inside <msg> parses to no MessageChain and no
        # RootTagAction, and the submission path must still run to consume
        # the parse-level misplaced-tag marker and send the explicit format
        # rejection.
        await submit_play_from_actions(self, director, grant, actions, sid, event=event)

    @on.message_sent(priority=Priority.LOW)
    async def record_window_reply(self, event, action=None, result=None, *args, **kwargs):
        """Mirror one delivered host reply into its match's chat window.

        ``ON_MESSAGE_SENT`` fires after each message delivery with the trigger
        batch, so the reply's match comes from the trigger itself (explicit
        ``extra["match_id"]``), never from ambient or sole-room state. A batch
        whose triggers are unscoped, or span two matches, writes nothing.
        """
        from .host.group_chat import trigger_match_id

        sid = str(getattr(event, "sid", "") or "")
        if sid not in (GAME_SID, LOBBY_SID, ONLINE_ROOM_SID):
            return
        if result is not None and not bool(getattr(result, "ok", True)):
            return  # a failed delivery never reached the room, so no window line
        from .host.screenshot_delivery import ScreenshotChain

        if isinstance(action, ScreenshotChain):
            return  # already delivered by the adapter, never mirror again
        if sid in (ONLINE_ROOM_SID, LOBBY_SID):
            chat = getattr(self, "_online_chat", None)
            if chat is None:
                return
            platform_id = await chat.delivered(event, action)
            # The host owns the single outgoing row; the adapter send happened
            # before the authority ACK, so expose the authority id on the
            # result and finish that same row instead of inserting a second
            # bot line.
            if platform_id and result is not None:
                result.message_id = platform_id
            history_id = getattr(result, "history_id", None)
            if platform_id and history_id:
                service = getattr(self.ctx, "message_history", None)
                if service is not None:
                    try:
                        await service.finish_outgoing(
                            history_id, status="sent", platform_message_id=platform_id)
                    except Exception:
                        logger.warning(f"{PLUGIN_ID}: outgoing online chat id could not be backfilled")
            return
        match_id = trigger_match_id(event)
        if not match_id:
            logger.debug("gamehub: reply has no origin match; not mirrored")
            return
        runtime = self.runtime
        if runtime is None:
            return
        await runtime.record_window_reply(action, match_id=match_id)

    @on.step_result(priority=Priority.LOW)
    async def note_turn_progress(self, event, step_result=None, *args, **kwargs):
        """Tell the turn director the host is still working on the notice turn.

        Without this, a slow model or a multi-step turn can look "silent" to the
        turn watchdog, which then overwrites the host's move with a rule-bot
        move. The hook is a cheap no-op when no grant is live for the session.
        """
        if bypass_game_hooks(event):
            return
        from .host.prompt import hook_scope

        director = self._director
        note = getattr(director, "note_progress", None)
        if not callable(note):
            return
        sid = str(getattr(event, "sid", "") or "")
        if sid:
            scope = hook_scope(event, self)
            if scope is None:
                note(sid)
            else:
                note(sid, match_id=scope)

    @on.tool_result(priority=Priority.LOW)
    async def note_turn_tool_progress(self, event, *args, **kwargs):
        """Tool stage: real tool activity (progress + the F1 arming guard).

        Marks both channels: the silence window (a running tool is progress)
        and the tool-activity timestamp that stands a pending corrective
        nudge down (a mid multi-step turn is not "only talking").
        """
        if bypass_game_hooks(event):
            return
        from .host.prompt import hook_scope

        director = self._director
        sid = str(getattr(event, "sid", "") or "")
        if not sid:
            return
        scope = hook_scope(event, self)
        note = getattr(director, "note_progress", None)
        tool_note = getattr(director, "note_tool_progress", None)
        if scope is None:
            if callable(note):
                note(sid)
            if callable(tool_note):
                tool_note(sid)
        else:
            if callable(note):
                note(sid, match_id=scope)
            if callable(tool_note):
                tool_note(sid, match_id=scope)

    # ------------------------------------------------------------------
    #  WebUI
    # ------------------------------------------------------------------

    @register.page(
        "/hub",
        auth=True,
        menu=PageMenu(
            label={"zh": "游戏中心", "en": "Game Hub"},
            icon="Collection",
            order=90,
        ),
    )
    def hub_page(self):
        return PluginPage.from_folder("./web")

    @register.api(method="GET", path="/ping")
    async def ping(self):
        """Health probe in the same envelope as every other REST endpoint."""
        return {
            "ok": True,
            "data": {
                "plugin": PLUGIN_ID,
                "ready": self._ready,
                "adapter_ready": self._adapter_ready,
                "agent_name": self._agent_name,
            },
            "error": "",
        }

    # ------------------------------------------------------------------
    #  WebUI REST/WS
    #
    #  The logic lives in ``host/web.py`` so it stays unit-testable; these
    #  wrappers only translate between FastAPI and the plugin API.
    # ------------------------------------------------------------------

    @property
    def api(self):
        """Lazily built REST/WS assembler (bound to this plugin instance)."""
        if self._api is None:
            from .host.web import GamehubApi

            self._api = GamehubApi(self)
        return self._api

    async def _call(self, coro) -> Any:
        """Await an API coroutine and render failures as an error envelope."""
        from .host.web import ApiError, error_envelope

        try:
            return await coro
        except ApiError as exc:
            from fastapi.responses import JSONResponse

            return JSONResponse(status_code=exc.status, content=error_envelope(exc))
        except Exception as e:  # noqa: BLE001 - never leak a 500 stack trace
            logger.error(f"{PLUGIN_ID}: api failure: {e}", exc_info=True)
            from fastapi.responses import JSONResponse

            return JSONResponse(
                status_code=500,
                content={"ok": False, "data": None, "error": "插件内部错误", "code": "internal"},
            )

    @register.api(method="GET", path="/page-session")
    async def api_page_session(self):
        return await self._call(self.api.page_session())

    async def _call_online(self, request: Request, operation: str | None = None):
        try:
            if operation is None:
                return self._online_web.status(request)
            if operation == "leaderboard":
                return await self._online_web.leaderboard(request)
            return await self._online_web.write(request, operation)
        except OnlineError as exc:
            return _online_response(error=exc)
        except Exception:  # noqa: BLE001 - HTTP boundary
            logger.exception(f"{PLUGIN_ID}: online API failure")
            return _online_response(error=OnlineError("internal", 500))

    @register.api(method="GET", path="/online", auth=True)
    async def api_online_status(self, request: Request):
        return await self._call_online(request)

    @register.api(method="GET", path="/online/leaderboard", auth=True)
    async def api_online_leaderboard(self, request: Request):
        return await self._call_online(request, "leaderboard")

    @register.api(method="POST", path="/online/login", auth=True)
    async def api_online_login(self, request: Request):
        return await self._call_online(request, "login")

    @register.api(method="POST", path="/online/logout", auth=True)
    async def api_online_logout(self, request: Request):
        return await self._call_online(request, "logout")

    @register.api(method="POST", path="/online/preferences", auth=True)
    async def api_online_preferences(self, request: Request):
        return await self._call_online(request, "preferences")

    @register.api(method="POST", path="/online/connect", auth=True)
    async def api_online_connect(self, request: Request):
        return await self._call_online(request, "connect")

    @register.api(method="POST", path="/online/disconnect", auth=True)
    async def api_online_disconnect(self, request: Request):
        return await self._call_online(request, "disconnect")

    @register.api(method="POST", path="/online/profile", auth=True)
    async def api_online_profile(self, request: Request):
        return await self._call_online(request, "profile")

    @register.api(method="POST", path="/online/command", auth=True)
    async def api_online_command(self, request: Request):
        return await self._call_online(request, "command")

    @register.api(method="POST", path="/online/agent/join", auth=True)
    async def api_online_agent_join(self, request: Request):
        return await self._call_online(request, "agent_join")

    @register.api(method="POST", path="/online/agent/control", auth=True)
    async def api_online_agent_control(self, request: Request):
        return await self._call_online(request, "agent_control")

    @register.api(method="GET", path="/online/chat/history", auth=True)
    async def api_online_chat_history(self, scope: str = "", room: str = "", limit: str = ""):
        return await self._call(self.api.online_chat_history(scope, room or None, limit or None))

    @register.api(method="GET", path="/online/chat/media/{kind}/{media_id}", auth=True)
    async def api_online_chat_media(self, kind: str, media_id: str):
        """Serve one cached online-chat attachment from the plugin data dir."""
        from fastapi import HTTPException
        from fastapi.responses import FileResponse

        store = self.online_media
        if store is None:
            raise HTTPException(status_code=503, detail="online media unavailable")
        path = store.locate(kind, media_id)
        media_type = store.content_type(kind, media_id) if path is not None else None
        if path is None or media_type is None:
            raise HTTPException(status_code=404, detail="media not found")
        return FileResponse(
            str(path), media_type=media_type,
            headers={"Cache-Control": "private, max-age=86400",
                     "X-Content-Type-Options": "nosniff"},
        )

    @register.ws(path="/online/chat/ws")
    async def online_chat_ws(self, websocket):
        """Live chat frames; the host framework authenticates ?token=."""
        from .host.online_chat_ws import serve_online_chat_ws

        try:
            await websocket.accept()
        except Exception as e:  # noqa: BLE001 - the client may have vanished
            logger.warning(f"{PLUGIN_ID}: chat websocket accept failed: {e}")
            return
        await serve_online_chat_ws(self, websocket)

    @register.api(method="GET", path="/identity")
    async def api_get_identity(self):
        return await self._call(self.api.get_identity())

    @register.api(method="POST", path="/identity")
    async def api_set_identity(self, body: dict[str, Any] | None = None):
        return await self._call(self.api.set_identity(body))

    @register.api(method="GET", path="/ui-config")
    async def api_ui_config(self, match_id: str = ""):
        return await self._call(self.api.ui_config(match_id))

    @register.api(method="POST", path="/notice-test")
    async def api_notice_test(self, body: dict[str, Any] | None = None):
        return await self._call(self.api.notice_test(body))

    @register.api(method="GET", path="/games")
    async def api_games(self):
        return await self._call(self.api.games())

    @register.api(method="POST", path="/matches")
    async def api_create_match(self, body: dict[str, Any] | None = None):
        return await self._call(self.api.create_match(body))

    @register.api(method="GET", path="/matches/{match_id}")
    async def api_get_match(self, match_id: str, t: str = ""):
        # The seat token travels as ``?t=`` (never in the Authorization header).
        return await self._call(self.api.get_match(match_id, t))

    @register.api(method="GET", path="/matches/{match_id}/control")
    async def api_control(self, match_id: str, seat: int | None = None):
        return await self._call(self.api.control(match_id, seat))

    @register.api(method="POST", path="/matches/{match_id}/invite")
    async def api_invite(self, match_id: str, body: dict[str, Any] | None = None):
        if self.spectator_server is None:
            return await self._call(self._invite_unavailable())
        return await self._call(self._invite_response(match_id, body))

    async def _invite_unavailable(self):
        from .host.web import ApiError

        raise ApiError(503, "观战服务未启动", "not_ready")

    async def _invite_response(self, match_id, body):
        from .host.web import envelope

        origin = str((body or {}).get("origin") or "http://localhost")
        return envelope({"url": await self.spectator_server.invite_url(match_id, origin)})

    @register.api(method="POST", path="/matches/{match_id}/actions")
    async def api_actions(
        self,
        match_id: str,
        t: str = "",
        body: dict[str, Any] | None = None,
    ):
        return await self._call(self.api.actions(match_id, t, body))

    @register.api(method="GET", path="/matches/{match_id}/mode")
    async def api_get_mode(self, match_id: str):
        return await self._call(self.api.get_mode(match_id))

    @register.api(method="POST", path="/matches/{match_id}/mode")
    async def api_set_mode(self, match_id: str, body: dict[str, Any] | None = None):
        return await self._call(self.api.set_mode(match_id, body))

    @register.api(method="POST", path="/matches/{match_id}/delegation")
    async def api_set_delegation(
        self, match_id: str, body: dict[str, Any] | None = None
    ):
        return await self._call(self.api.set_delegation(match_id, body))

    @register.api(method="POST", path="/agent-avatar")
    async def api_set_avatar(self, body: dict[str, Any] | None = None):
        """Upload (or reset) the ``game_agent`` avatar."""
        return await self._call(self.api.set_avatar(body))

    @register.api(method="GET", path="/agent-avatar")
    async def api_get_avatar(self):
        """Serve the effective ``game_agent`` avatar image."""
        from fastapi.responses import FileResponse

        from .host.avatar import avatar_path

        path = avatar_path(self)
        if path is None or not path.is_file():
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail="头像不存在")
        return FileResponse(str(path))

    @register.api(method="GET", path="/host-avatar")
    async def api_get_host_avatar(self):
        """Serve the host agent's avatar (active persona selfie reference).

        404 when the active persona has no reference image — the front end
        then renders the seat's name initial rather than another identity's
        picture.
        """
        from fastapi.responses import FileResponse

        from .host.avatar import host_avatar_path

        path = await host_avatar_path(self)
        if path is None:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail="宿主没有自拍参考图")
        return FileResponse(str(path))

    @register.api(method="GET", path="/chat-media/{media_ref}")
    async def api_chat_media(self, media_ref: str):
        """Serve one archived chat attachment (plugin data dir only).

        The path segment must be the SHA-256 name produced by ``host.media``;
        anything else (separators, dots, uppercase, wrong length) is a 404 and
        never reaches the filesystem. Auth is the plugin page's usual
        ``require_auth`` (Bearer header or the same-origin ``kira_token``
        cookie the iframe's <img>/<audio> subresources carry).
        """
        from fastapi import HTTPException
        from fastapi.responses import FileResponse

        from .host.media import chat_media_file

        found = chat_media_file(self, media_ref)
        if found is None:
            raise HTTPException(status_code=404, detail="媒体不存在")
        path, media_type, headers = found
        return FileResponse(str(path), media_type=media_type, headers=headers)

    @register.api(method="GET", path="/chat")
    async def api_chat_history(self, limit: int = 100, match_id: str | None = None):
        """Match-page chat window: recent lines + enabled flag."""
        return await self._call(self.api.chat_history(limit, match_id))

    @register.api(method="POST", path="/chat")
    async def api_chat_send(self, body: dict[str, Any] | None = None):
        """Match-page chat window: publish one player line to the game session."""
        return await self._call(self.api.chat_send(body))

    @register.ws(path="/matches/{match_id}/ws")
    async def match_ws(self, websocket):
        """Live match channel. The handler only reads the seat token ``?t=``; the host JWT travels in ``?token=`` and is checked by the host framework during the WS handshake (``auth=True``)."""
        from .host.web import serve_ws

        match_id = str(websocket.path_params.get("match_id") or "")
        token = str(websocket.query_params.get("t") or "")
        try:
            await websocket.accept()
        except Exception as e:  # noqa: BLE001 - the client may have vanished
            logger.warning(f"{PLUGIN_ID}: websocket accept failed: {e}")
            return
        await serve_ws(self, websocket, match_id, token)

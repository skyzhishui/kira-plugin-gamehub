"""Screenshot receipts are tied to a real delivery, not the text-only sink ACK."""

import asyncio
import importlib
from base64 import b64encode
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_chat_media import PNG, REF, _Socket
from test_main_turn_hooks import MAIN
from test_runtime import _load_runtime

pytestmark = pytest.mark.asyncio


def _modules():
    root = MAIN.__package__
    return (
        importlib.import_module(root + ".host.screenshot_delivery"),
        importlib.import_module(root + ".adapter.adapter"),
        importlib.import_module(root + ".host.remote_chat"),
    )


def _batch(sid, *messages):
    from core.chat.message_utils import KiraMessageBatchEvent
    from core.chat.session import Session

    return KiraMessageBatchEvent(
        supported_elements=[],
        timestamp=0,
        session=Session(*sid.split(":", 2)),
        messages=list(messages),
    )


def _bind_host_send(plugin, runtime, adapter, monkeypatch, tmp_path):
    from core.chat.im_message_route import IMMessageRoute
    from core.chat.message_history import MessageHistoryService
    from core.chat.message_router import MessageRouter
    from core.plugin.plugin_context import PluginContext
    from core.workflow.src.im.message_delivery import MessageDeliveryService

    bridge = importlib.import_module(MAIN.__package__ + ".host.bridge")
    monkeypatch.setattr(bridge, "_outbound_sink", runtime._on_outbound)
    capability = adapter.GamehubIMCapability(
        SimpleNamespace(_legacy_message_types=None)
    )
    native = SimpleNamespace(
        get_capability=lambda _: capability, info=SimpleNamespace(platform="gamehub")
    )
    manager = SimpleNamespace(get_adapter=lambda _: native)
    monkeypatch.setattr(
        "core.chat.message_history.get_data_path", lambda: tmp_path / "host"
    )
    db = SimpleNamespace(
        add_message_record=AsyncMock(return_value="one-row"),
        update_message_delivery=AsyncMock(),
    )
    history = MessageHistoryService(db, None)
    history.record_outgoing = AsyncMock(wraps=history.record_outgoing)
    history.finish_outgoing = AsyncMock(wraps=history.finish_outgoing)
    delivery = MessageDeliveryService(None, manager, None, history)
    route = IMMessageRoute(delivery, manager, None)
    resolver = AsyncMock(side_effect=lambda session: session)
    session_manager = SimpleNamespace(resolve_session=resolver)
    router = MessageRouter(session_manager)
    router.register_route(route)
    ctx = SimpleNamespace(session_mgr=session_manager, message_router=router)

    async def send(session, chain):
        return await PluginContext.send_message_chain(ctx, session, chain)

    ctx.send_message_chain = send
    plugin.ctx = ctx
    return resolver, history


async def test_local_screenshot_writes_one_window_row_and_frame(tmp_path, monkeypatch):
    helper, adapter, _ = _modules()
    runtime_module = _load_runtime()
    plugin = SimpleNamespace(data_dir=tmp_path, host_agent_name="AI", runtime=None)
    runtime = plugin.runtime = runtime_module.GamehubRuntime(plugin)
    runtime.store = runtime_module.MatchStore(tmp_path)
    await runtime.store.init()
    resolve, history = _bind_host_send(plugin, runtime, adapter, monkeypatch, tmp_path)
    event = _batch(
        MAIN.GAME_SID,
        SimpleNamespace(extra={"gamehub_role": "player", "match_id": "m1"}),
    )
    target = helper.delivery_target(plugin, event)
    ws_hub = runtime_module.ws_hub
    socket = _Socket()
    ws_hub.subscribe("m1", socket)
    try:
        await helper.send_screenshot(plugin, event, target, PNG)
        resolve.assert_awaited_once_with(event.session)
        history.record_outgoing.assert_awaited_once()
        history.finish_outgoing.assert_awaited_once()
        action = history.record_outgoing.await_args.args[1]
        assert isinstance(action, helper.ScreenshotChain) and action.event is event
        [archived] = history.db.add_message_record.await_args.kwargs["chain"]
        assert archived["type"] == "image" and archived["file_type"] == "archive"
        assert (tmp_path / "host" / archived["file"]).read_bytes() == PNG
        await MAIN.GamehubPlugin.record_window_reply(plugin, event, action)
        [row] = await runtime.store.chat_recent(10, match_id="m1")
        assert row["media"][0]["ref"] == REF and row["text"] == ""
        assert len(socket.frames) == 1 and socket.frames[0]["id"] == row["id"]
        assert not await runtime.store.chat_recent(10, match_id="m2")
    finally:
        ws_hub.unsubscribe("m1", socket)
        await runtime.store.close()


@pytest.mark.parametrize(
    "persisted,subscriber", [(False, False), (False, True), (True, False)]
)
async def test_local_receipt_requires_persistence_or_actual_delivery(
    tmp_path, monkeypatch, persisted, subscriber
):
    helper, adapter, _ = _modules()
    runtime_module = _load_runtime()
    plugin = SimpleNamespace(data_dir=tmp_path, host_agent_name="AI", runtime=None)
    runtime = plugin.runtime = runtime_module.GamehubRuntime(plugin)
    runtime.store = SimpleNamespace(
        chat_append=AsyncMock(
            return_value={"id": "saved", "ts": 1},
            side_effect=None if persisted else OSError("write failed"),
        )
    )
    _bind_host_send(plugin, runtime, adapter, monkeypatch, tmp_path)
    event = _batch(
        MAIN.GAME_SID,
        SimpleNamespace(extra={"gamehub_role": "player", "match_id": "receipt"}),
    )
    socket = _Socket()
    if subscriber:
        runtime_module.ws_hub.subscribe("receipt", socket)
    try:
        target = helper.delivery_target(plugin, event)
        if persisted or subscriber:
            await helper.send_screenshot(plugin, event, target, PNG)
        else:
            with pytest.raises(helper.ScreenshotError, match="未能发送"):
                await helper.send_screenshot(plugin, event, target, PNG)
        assert len(socket.frames) == int(subscriber)
    finally:
        runtime_module.ws_hub.unsubscribe("receipt", socket)


@pytest.mark.parametrize("close_hangs", [False, True])
async def test_screenshot_times_out_stalled_subscriber_and_continues_fanout(
    tmp_path, monkeypatch, close_hangs
):
    helper, adapter, _ = _modules()
    runtime_module = _load_runtime()
    plugin = SimpleNamespace(data_dir=tmp_path, host_agent_name="AI", runtime=None)
    runtime = plugin.runtime = runtime_module.GamehubRuntime(plugin)
    runtime.store = SimpleNamespace(
        chat_append=AsyncMock(side_effect=OSError("write failed"))
    )
    _bind_host_send(plugin, runtime, adapter, monkeypatch, tmp_path)
    monkeypatch.setattr(helper, "_SUBSCRIBER_TIMEOUT", 0.01)
    cancelled = asyncio.Event()

    async def stall(frame):
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    # Socket objects must be hashable, just like real WebSocket instances.
    class Slow:
        send_json = staticmethod(stall)

        async def close(self, *, code):
            self.close_code = code
            if close_hangs:
                await asyncio.Future()

    slow, healthy = Slow(), _Socket()
    hub = runtime_module.ws_hub
    hub.subscribe("bounded", slow)
    hub.subscribe("bounded", healthy)
    event = _batch(
        MAIN.GAME_SID,
        SimpleNamespace(extra={"gamehub_role": "player", "match_id": "bounded"}),
    )
    try:
        await asyncio.wait_for(
            helper.send_screenshot(
                plugin, event, helper.delivery_target(plugin, event), PNG
            ),
            2,
        )
        assert cancelled.is_set()
        assert slow.close_code == 1013
        assert len(healthy.frames) == 1
        assert hub.subscriber_count("bounded") == 1
    finally:
        hub.unsubscribe("bounded", slow)
        hub.unsubscribe("bounded", healthy)


@pytest.mark.parametrize("sid", [MAIN.LOBBY_SID, MAIN.ONLINE_ROOM_SID])
async def test_online_screenshot_reuses_scoped_media_send_and_one_history_receipt(
    sid, monkeypatch, tmp_path
):
    from PIL import Image

    helper, adapter, remote = _modules()
    runtime_module = _load_runtime()
    room, generation = "a" * 16, "g"
    message_id = "m-1797000000000-00000001-abcd"
    ack = {"applied": True, "msg_id": message_id}
    link = SimpleNamespace(
        room_chat_scope=lambda _: generation,
        agent_room_chat_scope=lambda _: "agent-gen",
        reply_as_agent=AsyncMock(return_value=ack),
        reply_in_lobby=AsyncMock(return_value=ack),
    )
    plugin = SimpleNamespace(
        online_link=link, settings=SimpleNamespace(page_chat_enabled=True)
    )
    plugin._online_chat = remote.OnlineChat(plugin)
    scope = plugin._online_chat.room_scope(room, "human")
    monkeypatch.setattr(
        plugin._online_chat,
        "_lobby_reply_route",
        lambda *_: (("agent", "gen"), {("agent", "gen")}),
    )
    event = _batch(sid, SimpleNamespace(extra={remote._SCOPE_KEY: scope}))
    _, history = _bind_host_send(
        plugin, runtime_module.GamehubRuntime(plugin), adapter, monkeypatch, tmp_path
    )
    image = BytesIO()
    Image.new("RGB", (4, 4)).save(image, format="PNG")
    png = image.getvalue()
    await helper.send_screenshot(
        plugin, event, helper.delivery_target(plugin, event), png
    )
    write = link.reply_in_lobby if sid == MAIN.LOBBY_SID else link.reply_as_agent
    write.assert_awaited_once()
    assert write.await_args.kwargs["media"].data == png
    history.finish_outgoing.assert_awaited_once_with(
        "one-row",
        status="sent",
        platform_message_id=remote.GH_ONLINE_PREFIX + message_id,
        error_type=None,
    )
    action = history.record_outgoing.await_args.args[1]
    await MAIN.GamehubPlugin.record_window_reply(plugin, event, action)
    write.assert_awaited_once()


async def test_delivery_failures_do_not_report_success_and_subagent_cannot_send_to_parent():
    from core.agent.subagent_event import SubAgentEvent
    from core.chat.session import Session

    helper, _, _ = _modules()
    event = _batch("webchat:dm:u1")
    send = AsyncMock(return_value=SimpleNamespace(ok=False))
    plugin = SimpleNamespace(ctx=SimpleNamespace(send_message_chain=send))
    with pytest.raises(helper.ScreenshotError, match="未能发送"):
        await helper.send_screenshot(
            plugin, event, helper.delivery_target(plugin, event), PNG
        )
    session, chain = send.await_args.args
    assert session is event.session and len(chain) == 1
    assert chain[0].file == "data:image/png;base64," + b64encode(PNG).decode("ascii")
    agent = SubAgentEvent(
        session=session, agent_session=Session("subagent", "dm", "child"), content=""
    )
    with pytest.raises(helper.ScreenshotError, match="子代理"):
        helper.delivery_target(plugin, agent)
    target = helper.delivery_target(plugin, event)
    plugin._ready = False
    with pytest.raises(helper.ScreenshotError, match="未能发送"):
        await helper.send_screenshot(plugin, event, target, PNG)
    send.assert_awaited_once()


async def test_internal_screenshot_never_guesses_an_unscoped_match_or_retargets_terminal():
    helper, _, remote = _modules()
    mixed = _batch(
        MAIN.GAME_SID,
        SimpleNamespace(extra={"gamehub_role": "player", "match_id": "m1"}),
        SimpleNamespace(extra={"gamehub_role": "player", "match_id": "m2"}),
    )
    terminal = _batch(
        MAIN.ONLINE_ROOM_SID,
        SimpleNamespace(
            extra={
                remote._SCOPE_KEY: remote.RoomScope(
                    "m1", "g", object(), "terminal", None
                )
            }
        ),
    )
    plugin = SimpleNamespace()
    with pytest.raises(helper.ScreenshotError, match="未能发送"):
        helper.delivery_target(plugin, mixed)
    with pytest.raises(helper.ScreenshotError, match="终局房间聊天暂不支持发图"):
        helper.delivery_target(plugin, terminal)

"""Authority chat and spectator contracts at the real Kira route boundary."""

import asyncio
import base64
import importlib
import re
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from test_online_kira import _bind, _plugin, authority, kira
from test_online_link import _wait_for
from test_remote_chat import _animated_image, _png, _wav

pytestmark = pytest.mark.live


@pytest.mark.asyncio
async def test_spectator_projection_and_chat_do_not_grant_gameplay(kira, authority, tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    player = await _plugin(kira, tmp_path / "player", monkeypatch, None)
    spectator = await _plugin(kira, tmp_path / "spectator", monkeypatch, None)
    opponent = await _plugin(kira, tmp_path / "opponent", monkeypatch, None)
    app, auth, url = _bind(kira, spectator)
    try:
        origin, fixed = authority
        link = player.online_link
        await link.login(origin, fixed)
        await link.wait_connected()
        room = (await link.command("room.create", payload={"kind": "uno"}))["room_id"]
        other = opponent.online_link
        await other.login(origin, fixed)
        await other.wait_connected(kind="agent")
        await other.command("room.join", room=room, kind="agent")
        await link.command("room.ready", room=room, payload={"ready": True})
        await other.command("room.ready", room=room, payload={"ready": True}, kind="agent")
        await link.command("room.start", room=room)
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as watch:
            agent = await _wait_for(lambda: (v := other.role_view("agent"))
                                    and v["status"] == "playing" and v)
            assert agent["view"]["hand"]
            assert (await watch.post(f"{url}/login", json={"url": origin, "token": fixed})).status_code == 200
            assert (await watch.post(f"{url}/command", json={
                "type": "spectate.subscribe", "room": room,
            })).status_code == 200
            state = (await watch.get(url)).json()["data"]
            spec = state["spectator_room"]
            assert state["room"] is None and spec["viewer_role"] == "spectator" and spec["status"] == "playing"
            assert not {"notice", "seat", "chair_epoch", "takeover"} & spec.keys()
            assert "chat" not in spec
            assert not {"hand", "hands", "legal", "drawn", "deck", "rng"} & spec["view"].keys()
            publish, record = AsyncMock(), AsyncMock()
            spectator.ctx.event_bus = SimpleNamespace(publish=publish)
            spectator.ctx.message_history = SimpleNamespace(record_incoming=record)
            send = {"type": "room.chat", "room": room, "payload": {"text": "观战发言"}, "rid": "watch-chat"}
            unrelated = "a" * 16 if room != "a" * 16 else "b" * 16
            wrong_room = await watch.post(f"{url}/command", json={**send, "room": unrelated})
            assert wrong_room.status_code == 403 and wrong_room.json()["code"] == "spectator_readonly"
            accepted = await watch.post(f"{url}/command", json=send)
            assert accepted.status_code == 200
            msg_id = accepted.json()["data"]["msg_id"]
            retried = await watch.post(f"{url}/command", json=send)
            assert retried.json()["data"]["msg_id"] == msg_id
            event = await _wait_for(lambda: link.live_store().find(f"room:{room}", msg_id))
            assert (event["role"], event["text"], event["seat"]) == ("spectator", "观战发言", None)
            await _wait_for(lambda: record.await_count == 1)
            assert record.await_args.args[0].message_id == f"gh-online-{msg_id}"
            publish.assert_not_awaited()
            rejected = await watch.post(f"{url}/command", json={
                "type": "room.ready", "room": room, "payload": {"ready": True},
            })
            assert rejected.status_code == 403 and rejected.json()["code"] == "spectator_readonly"
            lobby = await watch.post(f"{url}/command", json={
                "type": "lobby.chat", "payload": {"text": "大厅发言"},
            })
            assert lobby.status_code == 200
    finally:
        await asyncio.gather(player._stop_online(), spectator._stop_online(), opponent._stop_online())


@pytest.mark.asyncio
async def test_authority_lobby_routes_native_mentions_quotes_and_agent_replies(kira, authority, tmp_path, monkeypatch):
    from core.chat.message_elements import At, Reply, Text
    from core.chat.message_utils import KiraIMSentResult, KiraMessageBatchEvent, MessageChain
    from core.plugin.builtin_plugins.chat.main import DefaultChatPlugin
    from httpx import ASGITransport, AsyncClient

    local = await _plugin(kira, tmp_path / "local", monkeypatch, None)
    remote = await _plugin(kira, tmp_path / "remote", monkeypatch, None)
    session = importlib.import_module(f"{kira.__package__}.host.session")
    events = []
    remote_events = []

    async def publish(event):
        events.append(event)

    local.ctx.event_bus = SimpleNamespace(publish=publish)
    local.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=session.adapter_info()))
    remote.ctx.adapter_mgr = local.ctx.adapter_mgr

    async def publish_remote(event):
        remote_events.append(event)

    remote.ctx.event_bus = SimpleNamespace(publish=publish_remote)
    app, auth, url = _bind(kira, local)
    stock = DefaultChatPlugin(SimpleNamespace(
        config={"bot_config": {"bot": {"max_buffer_messages": 1}}},
        get_buffer=lambda _: SimpleNamespace(get_length=lambda: 0),
    ), {"waking_words": ["wake-word"]})
    link, sender = local.online_link, remote.online_link
    try:
        await asyncio.gather(*(conn.login(*authority) for conn in (link, sender)))
        await asyncio.gather(*(conn.wait_connected(kind=kind) for conn in (link, sender) for kind in ("human", "agent")))
        mine = link.state()["profiles"]
        theirs = sender.state()["profiles"]
        target = {"identity_id": mine["agent"]["identity_id"]}
        other = {"identity_id": theirs["human"]["identity_id"]}
        await sender.set_profile("human", "Remote Player")

        def event_at(msg_id):
            return link.live_store().find("lobby", msg_id)

        async def remote_chat(text, *, kind="human", **kwargs):
            ack = await sender.command("lobby.chat", kind=kind, payload={"text": text, **kwargs})
            return await _wait_for(lambda: event_at(ack["msg_id"]))

        async def wait_local_event(msg_id):
            return await _wait_for(lambda: next((e for e in events if e.message.message_id == msg_id), None))

        def batch_for(event):
            return KiraMessageBatchEvent(supported_elements=event.supported_elements, timestamp=event.timestamp,
                                         session=event.session, messages=[event.message])

        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as web:
            async def local_chat(payload, rid, *, status=200):
                reply = await web.post(f"{url}/command", json={"type": "lobby.chat", "payload": payload, "rid": rid})
                assert reply.status_code == status, reply.text
                return reply.json()["data"]

            plain = await local_chat({"text": "ordinary local"}, "lobby-local-plain")
            first = await _wait_for(lambda: events and events[0])
            assert str(first.session) == session.LOBBY_SID and not first.is_mentioned and first.message.sender.user_id == "admin"
            assert (await _wait_for(lambda: event_at(plain["msg_id"])))["msg_id"] == plain["msg_id"]
            assert first.message.message_id == "gh-online-" + plain["msg_id"]
            await local.route_game_group(first)
            assert first.process_strategy == "discard" and not first.is_stopped
            await stock.handle_msg(first)
            assert first.process_strategy == "buffer" and not first.is_mentioned
            assert await local_chat({"text": "ordinary local"}, "lobby-local-plain") == plain

            tagged = await local_chat({"text": "hello other", "mentions": [{**other, "display": "spoof"}]}, "local-other")
            second = await _wait_for(lambda: len(events) > 1 and events[1])
            assert not second.is_mentioned
            at = next(ele for ele in second.message.chain if isinstance(ele, At))
            assert (at.pid, at.nickname) == (other["identity_id"], "Remote Player")
            await stock.handle_msg(second)
            assert second.process_strategy == "buffer"
            assert tagged["seq"] > plain["seq"]

            await local_chat({"text": "hello main AI", "mentions": [target]}, "local-agent")
            addressed = await _wait_for(lambda: len(events) > 2 and events[2])
            assert addressed.is_mentioned
            assert set(addressed.supported_elements) == {"text", "at", "reply", "img", "record", "sticker"}
            at = next(ele for ele in addressed.message.chain if isinstance(ele, At))
            assert at.pid == addressed.message.self_id == target["identity_id"]
            await stock.handle_msg(addressed)
            assert addressed.process_strategy == "flush"
            await local.record_window_reply(batch_for(addressed), MessageChain([Text("acknowledge local")]), KiraIMSentResult())
            local_reply = await _wait_for(lambda: next(
                (row for row in link.live_store().tail("lobby") if row["text"] == "acknowledge local"), None,
            ))
            assert local_reply["sender"]["identity_id"] == target["identity_id"]
            assert local_reply["quote"] is None

            await local_chat({"text": "hello wake-word"}, "local-wake")
            waking = await _wait_for(lambda: len(events) > 3 and events[3])
            assert not waking.is_mentioned
            await local.route_game_group(waking)
            assert waking.process_strategy == "discard" and not waking.is_mentioned
            await stock.handle_msg(waking)
            assert waking.is_mentioned and waking.process_strategy == "flush"

            quoted = await remote_chat("quote this")
            await remote_chat("text-only @" + target["identity_id"])
            await remote_chat("remote wake-word without @")
            await remote_chat("not for you", mentions=[other])
            await remote_chat("quote someone else", kind="agent", quote={"msg_id": quoted["msg_id"]})
            await link.command("lobby.chat", kind="agent", payload={"text": "local AI", "mentions": [target]})
            await link.command("lobby.chat", payload={"text": "another client using local UID", "mentions": [target]})
            before = len(events)
            trigger = await remote_chat("please answer", mentions=[{**target, "display": "spoof"}], quote={
                "msg_id": quoted["msg_id"],
            })
            incoming = await _wait_for(lambda: next((e for e in events if e.message.message_id == "gh-online-" + trigger["msg_id"]), None))
            assert before + 1 == len(events) and incoming.is_mentioned
            assert incoming.message.sender.user_id == "gh-player:" + other["identity_id"] and incoming.message.sender.nickname == "Remote Player"
            assert incoming.message.self_id == target["identity_id"]
            at = next(ele for ele in incoming.message.chain if isinstance(ele, At))
            quote = next(ele for ele in incoming.message.chain if isinstance(ele, Reply))
            assert (at.pid, at.nickname) == (target["identity_id"], mine["agent"]["display"])
            assert (quote.message_id, quote.message_content) == (quoted["msg_id"], "quote this")

            ai_at = await remote_chat("third-party AI at", kind="agent", mentions=[target])
            event = await _wait_for(lambda: next((e for e in events if e.message.message_id == "gh-online-" + ai_at["msg_id"]), None))
            assert event.is_mentioned and event.message.sender.user_id == "gh-agent:" + theirs["agent"]["identity_id"]
            assert next(e for e in event.message.chain if isinstance(e, At)).pid == target["identity_id"]

            own_quote = {"msg_id": local_reply["msg_id"]}
            await _wait_for(lambda: link.is_own_lobby(own_quote["msg_id"]))
            await link.command("lobby.chat", kind="agent", payload={"text": "self quote", "quote": own_quote})
            await link.command("lobby.chat", payload={"text": "local UID echo quote", "quote": own_quote})
            for kind in ("human", "agent"):
                reference = await remote_chat(f"third-party {kind} quote", kind=kind, quote=own_quote)
                event = await _wait_for(lambda: next((e for e in events if e.message.message_id == "gh-online-" + reference["msg_id"]), None))
                assert event.is_mentioned and event.message.sender.user_id == (
                    "gh-agent:" if kind == "agent" else "gh-player:") + theirs[kind]["identity_id"]
                reply = next(e for e in event.message.chain if isinstance(e, Reply))
                assert (reply.message_id, reply.message_content) == (local_reply["msg_id"], local_reply["text"])

            batch = batch_for(incoming)
            action = MessageChain([Reply("unresolved"), Reply(trigger["msg_id"]), At(theirs["agent"]["identity_id"]),
                                   At(theirs["agent"]["identity_id"]), At("all"), At("admin"), Text("reply as main AI")])
            events_before = len(events)
            await local.record_window_reply(batch, action, KiraIMSentResult(ok=False))
            await local.record_window_reply(batch, action, KiraIMSentResult())
            await local.record_window_reply(batch, action, KiraIMSentResult())
            await remote_chat("barrier")
            replies = [row for row in link.live_store().tail("lobby") if row["text"] == "reply as main AI"]
            assert len(replies) == 1
            assert replies[0]["sender"]["identity_id"] == target["identity_id"]
            assert replies[0]["quote"] == {"msg_id": trigger["msg_id"]}
            assert replies[0]["mentions"] == [
                {k: p[k] for k in ("identity_id", "display")} for p in (theirs["agent"], mine["human"])
            ]

            # Two AI participants can explicitly address each other, but a plain
            # response to a quote does not synthesize a reference back to its sender.
            received = await _wait_for(lambda: next((e for e in remote_events if e.message.message_id == "gh-online-" + replies[0]["msg_id"]), None))
            assert received.is_mentioned
            valid_but_unknown = "m-" + "z" * 16
            events_before_plain = len(events)
            await local.record_window_reply(batch_for(event), MessageChain([Reply(valid_but_unknown), Text("plain after quote")]),
                                            KiraIMSentResult())
            await remote_chat("quote chain barrier")
            plain_reply = next(row for row in link.live_store().tail("lobby") if row["text"] == "plain after quote")
            assert plain_reply["quote"] is None and plain_reply["mentions"] == []
            assert not any(row["text"].startswith("stale ") for row in link.live_store().tail("lobby"))

            # Reconnect fetches the previously addressed message in its snapshot,
            # but the old trigger/identity epoch cannot produce another write.
            scope = link.lobby_agent_scope()
            # Hold the local agent reader not-ready while it is still in the
            # authority roster: the authority otherwise rejects the offline @.
            events_before_offline = len(events)
            agent = link._roles["agent"]
            agent.ready.clear()
            try:
                assert link.lobby_agent_scope() is None
                offline = await local_chat({"text": "agent offline", "mentions": [target]}, "offline-agent")
                assert (await _wait_for(lambda: event_at(offline["msg_id"])))["text"] == "agent offline"
            finally:
                await agent.socket.close()
            await _wait_for(lambda: link.lobby_agent_scope() not in (scope, None))
            # The old batch origin cannot route a reply through the new
            # connection even though the msg_id is still indexed locally.
            assert local._online_chat._lobby_reply_route(batch, link) is None
            await remote_chat("old reference after reconnect", quote=own_quote)
            await local.record_window_reply(batch, MessageChain([Text("stale reconnect")]), KiraIMSentResult())
            await local.route_game_group(incoming)
            assert incoming.is_stopped
            assert (await web.post(f"{url}/logout", json={})).is_success
            assert (await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})).is_success
            await link.wait_connected(kind="agent")
            assert link.lobby_agent_uid() != target["identity_id"]
            await local.record_window_reply(batch, MessageChain([Text("stale identity")]), KiraIMSentResult())
            await remote_chat("end barrier")
            assert not any(row["text"].startswith("stale ") for row in link.live_store().tail("lobby"))

            room = (await link.command("room.create", payload={"kind": "uno"}))["room_id"]
            await _wait_for(lambda: link.agent_room_chat_scope(room) is not None)
            archive = AsyncMock()
            local.ctx.message_history = SimpleNamespace(record_incoming=archive)
            response = await web.post(f"{url}/command", json={
                "type": "room.chat", "room": room, "payload": {"text": "ordinary room message"},
            })
            assert response.is_success
            archive.assert_awaited_once()
            message, sid, _ = archive.await_args.args
            assert sid == session.ONLINE_ROOM_SID and message.chain[0].text == "ordinary room message"
            assert message.is_mentioned is False
            assert all(str(event.session) == session.LOBBY_SID for event in events)

    finally:
        await asyncio.gather(local._stop_online(), remote._stop_online())


@pytest.mark.asyncio
async def test_lobby_authority_through_host_event_bus(kira, authority, tmp_path, monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from core.chat.message_elements import Text
    from core.chat.message_utils import KiraIMSentResult, KiraMessageBatchEvent, KiraMessageEvent, MessageChain
    from core.chat.session_buffer import SessionBufferManager
    from core.event_bus import EventBus
    from core.plugin import registry
    from core.plugin.builtin_plugins.chat.main import DefaultChatPlugin
    from core.plugin.handlers import EventHandler, EventType, Priority, event_handler_reg
    from core.provider import LLMRequest, LLMResponse
    from core.workflow.src.im.context import IMBatchContext, IMEventContext
    from core.workflow.src.im.stages import execute
    from core.workflow.src.im.stages.receive import ReceiveStage, RouteStage
    from httpx import ASGITransport, AsyncClient

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    session = importlib.import_module(f"{kira.__package__}.host.session")
    bus = EventBus(SimpleNamespace(set_stats=Mock()), asyncio.Queue())
    buffers = SessionBufferManager()
    plugin.ctx.event_bus = bus
    plugin.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=session.adapter_info()))
    stock = DefaultChatPlugin(SimpleNamespace(config={"bot_config": {"bot": {"max_buffer_messages": 1}}},
                                              get_buffer=buffers.get_buffer), {})
    monkeypatch.setattr(event_handler_reg, "_handlers", {})
    for hook in registry._plugin_components[kira.PLUGIN_ID].hooks:
        if hook.handler.__module__ == kira.__name__ and hook.handler.__name__ in ("route_game_group", "record_window_reply"):
            event_handler_reg.register(EventHandler(hook.event_type, hook.priority, getattr(plugin, hook.handler.__name__)))
    event_handler_reg.register(EventHandler(EventType.ON_IM_MESSAGE, Priority.HIGH, stock.handle_msg))
    assert [h.priority for h in event_handler_reg.get_handlers(EventType.ON_IM_MESSAGE)] == [99, Priority.HIGH]

    class ScriptedAgent:
        def __init__(self, *args, **kwargs):
            pass

        async def run(self):
            yield SimpleNamespace(llm_response=LLMResponse(text_response="scripted reply"), assistant_message=None,
                                  model=SimpleNamespace(model_name="fixture"), state="ok", is_final=True)

    monkeypatch.setattr(execute, "AgentExecutor", ScriptedAgent)
    delivery = SimpleNamespace(get_session_lock=lambda _: asyncio.Lock(), min_message_delay=0, max_message_delay=0,
                               parse_xml=AsyncMock(return_value=[MessageChain([Text("scripted reply")])]),
                               add_message_ids=lambda text, _: text)
    send = AsyncMock(return_value=KiraIMSentResult())
    services = SimpleNamespace(event_bus=bus, message_buffer=buffers, message_history=None, message_delivery=delivery,
                               config=SimpleNamespace(get_config=lambda _, default=None: default),
                               session_manager=SimpleNamespace(
                                   get_session=AsyncMock(return_value=SimpleNamespace(internal_id="lobby", session_description="")),
                                   resolve_session=AsyncMock(return_value=session.LOBBY_SID)),
                               message_router=SimpleNamespace(send_message_chain=send),
                               db=SimpleNamespace(add_telemetry_llm_usage=AsyncMock()))

    async def inbound(event):
        ctx = IMEventContext(services, event)
        if await ReceiveStage().run(ctx):
            await RouteStage().run(ctx)

    async def batch(event):
        await execute.ExecuteAgentStage().run(IMBatchContext(services, event, request=LLMRequest(messages=[])))

    bus.subscribe(KiraMessageEvent, inbound)
    bus.subscribe(KiraMessageBatchEvent, batch)
    runner = asyncio.create_task(bus.dispatch())
    app, auth, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as web:
            assert (await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})).is_success
            link = plugin.online_link
            await link.wait_connected(kind="agent")
            uid = link.lobby_agent_uid()
            result = await web.post(f"{url}/command", json={"type": "lobby.chat", "payload": {
                "text": "stock chat trigger", "mentions": [{"identity_id": uid}],
            }})
            assert result.is_success
            reply = await _wait_for(lambda: next((row for row in link.live_store().tail("lobby")
                                                  if row["text"] == "scripted reply"), None))
            assert reply["sender"]["identity_id"] == uid
            send.assert_awaited_once()
            assert send.await_args.args[0] == session.LOBBY_SID
            assert not bus.event_bus_stats["errors"]
    finally:
        runner.cancel()
        await asyncio.gather(runner, return_exceptions=True)
        await plugin._stop_online()


@pytest.mark.asyncio
@pytest.mark.parametrize("sticker_format", ["PNG", "GIF"])
async def test_lobby_generated_attachments_reach_peer_and_snapshot(kira, authority, tmp_path, monkeypatch, sticker_format):
    from aiohttp import ClientSession
    from core.chat.message_elements import Image, Record, Sticker
    from core.chat.message_utils import KiraIMSentResult, KiraMessageBatchEvent, MessageChain
    from core.plugin.builtin_plugins.sticker.main import DefaultStickerPlugin
    from core.tag import TagSet
    from core.workflow.src.im.message_delivery import MessageDeliveryService
    from httpx import ASGITransport, AsyncClient

    local = await _plugin(kira, tmp_path / "local", monkeypatch, None)
    remote = await _plugin(kira, tmp_path / "remote", monkeypatch, None)
    session = importlib.import_module(f"{kira.__package__}.host.session")
    events = []

    async def publish(event):
        events.append(event)

    png, wav = _png(), _wav()
    sticker_bytes = _animated_image("GIF") if sticker_format == "GIF" else _png("blue")
    runtime_type = importlib.import_module(f"{kira.__package__}.host.runtime").GamehubRuntime
    runtime = runtime_type(local)
    image = AsyncMock(return_value=Image("data:image/png;base64," + base64.b64encode(png).decode()))
    voice = AsyncMock(return_value=Record(base64.b64encode(wav).decode()))
    local.ctx.event_bus = SimpleNamespace(publish=publish)
    local.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=session.adapter_info()))
    local.ctx.get_session_capabilities = AsyncMock(return_value={})
    local.ctx.sticker_mgr = SimpleNamespace(sticker_dict={"test": {"desc": "a blue sticker"}})
    local.ctx.provider_mgr = SimpleNamespace(get_default_image=lambda: SimpleNamespace(text_to_image=image),
                                              get_default_tts=lambda: SimpleNamespace(text_to_speech=voice))
    local_app, local_auth, local_url = _bind(kira, local)
    remote_app, remote_auth, remote_url = _bind(kira, remote)
    try:
        await asyncio.gather(*(plugin.online_link.login(*authority) for plugin in (local, remote)))
        await asyncio.gather(*(plugin.online_link.wait_connected(kind=kind)
                               for plugin in (local, remote) for kind in ("human", "agent")))
        uid = local.online_link.lobby_agent_uid()
        async with (
            AsyncClient(transport=ASGITransport(app=local_app), cookies={"kira_token": local_auth()}) as web,
            AsyncClient(transport=ASGITransport(app=remote_app), cookies={"kira_token": remote_auth()}) as peer,
            ClientSession() as media_client,
        ):
            assert (await web.post(f"{local_url}/command", json={"type": "lobby.chat", "payload": {
                "text": "please generate media", "mentions": [{"identity_id": uid}],
            }})).is_success
            trigger = await _wait_for(lambda: events and events[0])
            batch = KiraMessageBatchEvent(supported_elements=trigger.supported_elements, timestamp=trigger.timestamp,
                                          session=trigger.session, messages=[trigger.message])
            tags = TagSet()
            native = importlib.import_module("core.plugin.builtin_plugins.kira-ai.main").DefaultPlugin(local.ctx, {})
            await native.inject_builtin_tags(batch, None, tags)
            stickers = DefaultStickerPlugin(local.ctx, {})
            await stickers.inject_sticker_tag(batch, None, tags)
            assert all(name in tags for name in ("text", "at", "reply", "img", "selfie", "record", "sticker"))
            await local.inject_game_context(batch, None, tags)
            assert "img" in tags and "record" in tags and "file" not in tags and "selfie" not in tags
            assert "sticker" in tags
            unavailable = TagSet()
            await native.inject_builtin_tags(batch, None, unavailable)
            await stickers.inject_sticker_tag(batch, None, unavailable)
            local.ctx.provider_mgr.get_default_image = lambda: None
            await local.inject_game_context(batch, None, unavailable)
            assert "sticker" in unavailable
            assert "img" not in unavailable and "selfie" not in unavailable and "record" in unavailable
            bad_image = Image("https://example.invalid/no-download.png")
            image.return_value = bad_image
            with pytest.raises(ValueError, match="lobby_media_unavailable"):
                await MessageDeliveryService.parse_xml("<msg><img>draw</img></msg>", tags)
            image.return_value = Image("data:image/png;base64," + base64.b64encode(png).decode())
            with pytest.raises(ValueError, match="lobby_media_unavailable"):
                await MessageDeliveryService.parse_xml('<msg><img path="private.png">draw</img></msg>', tags)
            image.assert_awaited_once_with("draw")
            actions = await MessageDeliveryService.parse_xml(
                "<msg><img>draw a square</img></msg><msg><record>hello lobby</record></msg>", tags,
            )
            sticker_action = MessageChain([
                Sticker("test", sticker=base64.b64encode(sticker_bytes).decode(), caption="a blue sticker"),
            ])
            for action in actions:
                await local.record_window_reply(batch, action, KiraIMSentResult(ok=False))
                await local.record_window_reply(batch, action, KiraIMSentResult())
                await local.record_window_reply(batch, action, KiraIMSentResult())

            sticker_sent = []
            original_send = local.online_link.reply_in_lobby

            async def capture_sticker(*args, **kwargs):
                result = await original_send(*args, **kwargs)
                sticker_sent.append(result)
                return result

            finish = AsyncMock()
            local.ctx.message_history = SimpleNamespace(finish_outgoing=finish)
            monkeypatch.setattr(local.online_link, "reply_in_lobby", capture_sticker)
            await runtime._on_outbound(session.LOBBY_SID, sticker_action)
            sticker_result = KiraIMSentResult()
            sticker_result.history_id = "record-sticker"
            await local.record_window_reply(batch, sticker_action, sticker_result)
            assert len(sticker_sent) == 1
            sticker_platform = "gh-online-" + sticker_sent[0]["msg_id"]
            assert sticker_result.message_id == sticker_platform
            finish.assert_awaited_once_with(
                "record-sticker", status="sent", platform_message_id=sticker_platform,
            )

            def media_events():
                rows = [row for row in remote.online_link.live_store().tail("lobby") if row.get("media")]
                return rows if len(rows) >= 3 else None

            delivered = await _wait_for(media_events)
            expected = [("image", "image/png", png), ("voice", "audio/wav", wav),
                        ("image", f"image/{sticker_format.lower()}", sticker_bytes)]
            for row, (kind, mime, data) in zip(delivered, expected, strict=True):
                assert row["text"] == "" and row["sender"]["identity_id"] == uid
                assert row["media"]["kind"] == kind and re.fullmatch("[0-9a-f]{64}", row["media"]["media_id"])
                async with media_client.get(f"{authority[0]}/v1/lobby/media/{kind}/{row['media']['media_id']}") as response:
                    assert response.status == 200 and response.content_type == mime and await response.read() == data
            assert [row["media"] for row in remote.online_link.live_store().tail("lobby")
                    if row.get("media")] == [row["media"] for row in delivered]
            human = remote.online_link._roles["human"]
            generation = human.lobby_generation
            await human.socket.close()
            await _wait_for(lambda: human.lobby_generation not in (generation, None) and media_events())
            assert media_events() == delivered
    finally:
        await asyncio.gather(local._stop_online(), remote._stop_online())


@pytest.mark.asyncio
async def test_agent_avatar_is_explicit_authority_profile_upload(kira, authority, tmp_path, monkeypatch):
    from aiohttp import ClientSession
    from httpx import ASGITransport, AsyncClient
    from PIL import Image, PngImagePlugin

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    link = plugin.online_link
    path = tmp_path / "private-persona.png"
    info = PngImagePlugin.PngInfo()
    info.add_text("private", "discard this metadata")
    with Image.new("RGBA", (234, 117), (11, 22, 33, 255)) as image:
        image.save(path, pnginfo=info)
    picks = []
    selected = path

    async def get_reference_image():
        picks.append(True)
        return selected

    plugin.ctx.persona_mgr = SimpleNamespace(get_reference_image=get_reference_image)
    app, auth, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as web:
            login = await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})
            assert login.is_success and not picks
            profiles = login.json()["data"]["profiles"]
            uid = profiles["agent"]["identity_id"]
            assert profiles["agent"]["avatar_url"] is None
            body = {"kind": "agent", "local_avatar": True}
            assert (await web.post(f"{url}/profile", json=body, headers={"origin": "https://attacker.example"})).status_code == 403
            assert (await web.post(f"{url}/profile", json={**body, "kind": "human"})).status_code == 400
            assert (await web.post(f"{url}/profile", json={**body, "path": str(path)})).status_code == 400 and not picks
            assert (await web.post(f"{url}/profile", json={**body, "local_avatar": False})).status_code == 400 and not picks
            sent = await web.post(f"{url}/profile", json=body)
            assert sent.is_success and picks == [True] and str(path) not in sent.text
            ref = sent.json()["data"]["avatar_url"]
            assert re.fullmatch(rf"/v1/avatars/{uid}/[0-9a-f]{{64}}", ref)
            await _wait_for(lambda: any(p["avatar_url"] == ref for p in link.state()["lobby"]["roster"]))
            async with ClientSession() as client, client.get(authority[0] + ref) as image_response:
                assert image_response.status == 200 and image_response.content_type == "image/png"
                with Image.open(BytesIO(await image_response.read())) as thumbnail:
                    assert thumbnail.size == (128, 64) and thumbnail.info == {}

            selected = path.with_name("symlink.png")
            selected.symlink_to(path)
            assert (await web.post(f"{url}/profile", json=body)).status_code == 409
            for _ in range(2):
                status = (await web.get(url)).json()["data"]
                assert status["profiles"]["agent"]["avatar_url"] == ref
                assert status["profiles"]["human"]["avatar_url"] is None
            assert len(picks) == 2
    finally:
        await plugin._stop_online()


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["oversize", "not-image", "decompression-bomb"])
async def test_invalid_persona_avatar_preserves_authority_avatar(kira, authority, tmp_path, monkeypatch, invalid):
    import struct
    import zlib

    from httpx import ASGITransport, AsyncClient
    from PIL import Image

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    path = tmp_path / "persona.png"
    plugin.ctx.persona_mgr = SimpleNamespace(get_reference_image=lambda: path)
    app, auth, url = _bind(kira, plugin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), cookies={"kira_token": auth()}) as web:
            with Image.new("RGB", (16, 16), "blue") as avatar:
                avatar.save(path)
            assert (await web.post(f"{url}/login", json={"url": authority[0], "token": authority[1]})).is_success
            body = {"kind": "agent", "local_avatar": True}
            good = await web.post(f"{url}/profile", json=body)
            assert good.is_success
            ref = good.json()["data"]["avatar_url"]
            assert ref
            if invalid == "oversize":
                with path.open("r+b") as file:
                    file.truncate(10 * 1024 * 1024 + 1)
            elif invalid == "not-image":
                path.write_bytes(b"This is not a persona image.")
            else:
                # Set huge dimensions in a valid PNG header, without allocating pixels.
                png = path.read_bytes()
                header = png[12:16] + struct.pack(">II", 100_000, 100_000) + png[24:29]
                path.write_bytes(png[:12] + header + struct.pack(">I", zlib.crc32(header)) + png[33:])
                with pytest.raises(Image.DecompressionBombError):
                    Image.open(path)

            rejected = await web.post(f"{url}/profile", json=body)
            assert rejected.status_code == 409 and rejected.json()["code"] == "local_avatar_unavailable"
            # Force a fresh authority response rather than checking cached status only.
            profile = await plugin.online_link.set_profile("agent", "Avatar check")
            assert profile["avatar_url"] == ref
    finally:
        await plugin._stop_online()


@pytest.mark.asyncio
async def test_room_chat_media_end_to_end_through_real_authority(kira, authority, tmp_path, monkeypatch):
    from aiohttp import ClientSession
    from core.chat.message_elements import Record, Sticker
    from host.lobby_media import attachment
    from online import LobbyMediaWrite

    plugin = await _plugin(kira, tmp_path, monkeypatch, None)
    opponent = await _plugin(kira, tmp_path / "opponent", monkeypatch, None)
    origin, fixed = authority
    try:
        agent_link, human_link = plugin.online_link, opponent.online_link
        await agent_link.login(origin, fixed)
        await agent_link.wait_connected(kind="agent")
        await human_link.login(origin, fixed)
        await human_link.wait_connected()

        room = (await agent_link.control_agent({"op": "create", "payload": {"kind": "uno"}}))["room_id"]
        await human_link.command("room.join", room=room)
        await agent_link.control_agent({"op": "ready", "room": room, "payload": {"ready": True}})
        await human_link.command("room.ready", room=room, payload={"ready": True})
        await agent_link.control_agent({"op": "start", "room": room})
        await _wait_for(lambda: (agent_view := agent_link.role_view("agent"))
                        and agent_view["status"] == "playing" and agent_view)
        await _wait_for(lambda: (human_view := human_link.role_view("human"))
                        and human_view["status"] == "playing" and human_view)
        scope = agent_link.agent_room_chat_scope(room)
        assert scope is not None

        requests = []
        original = agent_link._request

        async def capture(role, path, **kwargs):
            reply = await original(role, path, **kwargs)
            requests.append((path, kwargs.get("raw_body"), reply))
            return reply

        monkeypatch.setattr(agent_link, "_request", capture)
        voice = await asyncio.to_thread(attachment, [Record(base64.b64encode(_wav()).decode())])
        image = await asyncio.to_thread(attachment, [Sticker(sticker=base64.b64encode(_png()).decode())])
        first = await agent_link.reply_as_agent(room, scope, "listen", media=voice, write=LobbyMediaWrite())
        second = await agent_link.reply_as_agent(room, scope, "", media=image, write=LobbyMediaWrite())
        assert first.get("applied") is True and second.get("applied") is True

        uploads = [reply for path, _, reply in requests if path.startswith("/v1/lobby/media/")]
        chats = [reply for path, _, reply in requests if path == f"/v1/rooms/{room}/chat"]
        assert len(uploads) == 2 and len(chats) == 2
        assert [raw for path, raw, _ in requests if path.startswith("/v1/lobby/media/")] == [
            (voice.data, "audio/wav"), (image.data, "image/png"),
        ]
        ids = [reply.get("media_id") for reply in uploads]
        assert all(re.fullmatch(r"[0-9a-f]{64}", media_id) for media_id in ids)
        assert all(reply.get("applied") is True and type(reply.get("chat_seq")) is int
                   and re.fullmatch(r"m-[0-9]{13}-[0-9]{8}-[0-9a-z]{4}", reply.get("msg_id") or "")
                   for reply in chats)
        assert [reply["chat_seq"] for reply in chats] == [1, 2]

        # 服务端不再保存/回放房间聊天；两端只从实时帧确认同一事件。
        for link in (agent_link, human_link):
            rows = await _wait_for(lambda: (rows := link.live_store().tail(f"room:{room}"))
                                   and len(rows) >= 2 and rows)
            by_seq = {event["seq"]: event for event in rows}
            assert by_seq[1]["text"] == "listen" and by_seq[1]["media"] == {
                "kind": "voice", "media_id": ids[0],
            }
            assert by_seq[2]["text"] == "" and by_seq[2]["media"] == {
                "kind": "image", "media_id": ids[1],
            }

        async with ClientSession() as client:
            for media, media_id in ((voice, ids[0]), (image, ids[1])):
                async with client.get(f"{origin}/v1/lobby/media/{media.kind}/{media_id}") as response:
                    assert response.status == 200 and response.content_type == media.mime
                    assert await response.read() == media.data

        with pytest.raises(kira.OnlineError) as denied:
            await human_link.command("room.chat", room=room, kind="human", payload={
                "text": "", "media": {"kind": "image", "media_id": ids[1]},
            })
        assert (denied.value.code, denied.value.status) == ("forbidden", 403)
    finally:
        await asyncio.gather(plugin._stop_online(), opponent._stop_online())

"""Public archived history for the fixed lobby/room sessions (WebChat page semantics)."""

from __future__ import annotations

import hashlib
from types import SimpleNamespace

import pytest

from chat_history import (
    HistoryRequestInvalid,
    HistoryUnavailable,
    _media_of,
    _seed_history_media,
    history_payload,
    line_from_event,
    parse_limit,
    scope_session_id,
)
from host.session import LOBBY_SID, ONLINE_ROOM_SID, PAGE_USER_ID
from host.web import ApiError, GamehubApi
from online import OnlineLink, _Role
from online_media import OnlineMediaStore


def _mid(n: int) -> str:
    return f"m-{n:013d}-{n:08d}-abcd"


def _text(value: str):
    return SimpleNamespace(type=SimpleNamespace(value="text"), text=value)


def _reply(value: str):
    return SimpleNamespace(type=SimpleNamespace(value="reply"), message_id=value)


def _image(digest: str):
    return SimpleNamespace(type=SimpleNamespace(value="image"), file=digest)


def _media_json(kind: str, digest: str):
    return SimpleNamespace(type=SimpleNamespace(value="json"), data={"kind": kind, "media_id": digest})


def _row(n: int, *, text="row", direction="incoming", sender="gh-player:id_" + "a" * 22,
         sender_name="Peer", platform=None, chain=None, ts=1764000000, is_notice=False):
    return SimpleNamespace(
        id=f"local-{n}", platform_message_id=platform if platform is not None else "gh-online-" + _mid(n),
        direction=direction, sender_id=sender, sender_name=sender_name, timestamp=ts + n,
        chain=chain if chain is not None else [_text(text)], is_notice=is_notice,
    )


class _Page:
    def __init__(self, messages, next_cursor=None):
        self.messages = messages
        self.next_cursor = next_cursor


class _History:
    def __init__(self, rows, *, newest_first=True):
        self.rows = rows
        self.newest_first = newest_first
        self.calls = []

    async def list_messages(self, sid, *, cursor=None, limit=50):
        self.calls.append((sid, cursor, limit))
        rows = list(self.rows)
        if cursor is not None:
            start = int(cursor) + 1
        else:
            start = 0
        batch = rows[start:start + limit]
        next_cursor = str(start + limit - 1) if start + limit < len(rows) else None
        return _Page(batch, next_cursor)


def _plugin(history, *, window=10):
    link = SimpleNamespace(self_identity=lambda kind: {"human": "id_" + "h" * 22,
                                                      "agent": "id_" + "a" * 22}.get(kind))
    return SimpleNamespace(
        ctx=SimpleNamespace(message_history=history,
                            session_mgr=SimpleNamespace(max_memory_length=window)),
        online_link=link,
    )


@pytest.mark.asyncio
async def test_default_page_is_fifty_flat_messages_not_max_memory_length():
    # Host returns newest first; the page reverses it to local time order.
    rows = [_row(n) for n in range(60, 0, -1)]
    plugin = _plugin(_History(rows), window=3)
    data = await history_payload(plugin, scope="lobby")
    assert data["window"] == 50
    assert [line["text"] for line in data["lines"][:3]] == ["row", "row", "row"]
    assert len(data["lines"]) == 50
    assert [line["msg_id"] for line in data["lines"]] == [_mid(n) for n in range(11, 61)]


@pytest.mark.asyncio
async def test_notice_and_system_prompts_are_filtered_with_bounded_overfetch(monkeypatch):
    import chat_history as module

    monkeypatch.setattr(module, "_PAGE_MAX", 2)
    rows = [
        _row(6, text="notice", is_notice=True),
        _row(5, text="board prompt", platform="system_message"),
        _row(4, text="chat A"),
        _row(3, text="notice", is_notice=True),
        _row(2, text="chat B"),
        _row(1, text="chat C"),
    ]
    history = _History(rows)
    plugin = _plugin(history)
    data = await history_payload(plugin, scope="lobby", limit_raw=2)
    assert [line["text"] for line in data["lines"]] == ["chat B", "chat A"]
    assert all(line["text"] not in {"notice", "board prompt"} for line in data["lines"])
    assert len(history.calls) == 3


@pytest.mark.asyncio
async def test_repeated_cursor_stops_paging_instead_of_looping(monkeypatch):
    import chat_history as module

    monkeypatch.setattr(module, "_PAGE_MAX", 2)

    class _Cycle:
        def __init__(self):
            self.calls = 0

        async def list_messages(self, sid, *, cursor=None, limit=50):
            self.calls += 1
            return _Page([_row(1, text="notice", is_notice=True),
                          _row(2, text="prompt", platform="system_message")], "same")

    history = _Cycle()
    plugin = _plugin(history)
    data = await history_payload(plugin, scope="lobby", limit_raw=2)
    assert data["lines"] == []
    assert history.calls == 2  # first unfiltered page, then the repeated cursor


@pytest.mark.asyncio
async def test_explicit_limit_is_capped_at_host_page_max():
    plugin = _plugin(_History([_row(n) for n in range(250, 0, -1)]))
    assert parse_limit(None) == 50
    assert parse_limit("200") == 200
    with pytest.raises(HistoryRequestInvalid):
        parse_limit(201)
    with pytest.raises(HistoryRequestInvalid):
        parse_limit(True)
    data = await history_payload(plugin, scope="lobby", limit_raw="200")
    assert data["window"] == 200 and len(data["lines"]) == 200


@pytest.mark.asyncio
async def test_projection_role_mine_quote_only_in_window_and_media():
    from core.chat.message_elements import At

    target_uid = "id_" + "h" * 22
    rows = [
        _row(3, text="new", direction="incoming", sender="gh-agent:id_" + "b" * 22),
        _row(2, text="assistant", direction="outgoing", sender="id_" + "a" * 22),
        _row(1, text="target", sender="id_" + "h" * 22, chain=[_text("target")]),
    ]
    # Include a quote for a target outside the returned window (row 9).
    rows[0].chain = [_text("new"), _reply(_mid(9))]
    rows.insert(0, _row(4, text="quoted", chain=[_text("quoted"), _reply(_mid(1)),
                                               At(target_uid, "Peer"), At("all")]))
    plugin = _plugin(_History(rows))
    data = await history_payload(plugin, scope="lobby", limit_raw=4)
    by_msg = {line["msg_id"]: line for line in data["lines"]}
    assert by_msg[_mid(3)]["role"] == "agent"
    assert by_msg[_mid(2)]["mine"] is False
    assert by_msg[_mid(1)]["mine"] is True  # local human row
    assert by_msg[_mid(1)].get("quote") is None
    quoted = by_msg[_mid(4)]
    assert quoted["quote"] == {"msg_id": _mid(1), "sender": "Peer", "text": "target"}
    mentions = [{"identity_id": target_uid, "display": "Peer"}]
    live = line_from_event({"msg_id": _mid(4), "text": "quoted", "mentions": mentions})
    assert quoted["mentions"] == live["mentions"] == mentions
    assert by_msg[_mid(3)]["quote"] == {"msg_id": _mid(9), "missing": True}


@pytest.mark.asyncio
@pytest.mark.parametrize("direction", ["incoming", "outgoing"])
async def test_local_agent_has_same_identity_in_realtime_and_history(direction):
    uid = "id_" + "a" * 22
    plugin = _plugin(_History([_row(1, direction=direction, sender=f"gh-agent:{uid}", sender_name="Local AI")]))
    history = (await history_payload(plugin, scope="lobby"))["lines"][0]
    live = line_from_event({"msg_id": _mid(1), "role": "agent",
                            "sender": {"identity_id": uid, "kind": "agent", "display": "Local AI"}},
                           self_uid="id_" + "h" * 22)
    fields = ("uid", "role", "sender", "mine")
    assert tuple(history[k] for k in fields) == tuple(live[k] for k in fields) == (uid, "agent", "Local AI", False)


@pytest.mark.asyncio
async def test_room_history_only_uses_associated_room_cursor(tmp_path):
    history = _History([_row(1)])
    plugin = _plugin(history)
    link = plugin.online_link = OnlineLink(tmp_path)
    room, watched, stale = "a" * 16, "b" * 16, "c" * 16
    socket = SimpleNamespace(closed=False)
    human = _Role("human", "human", socket=socket, spectator_id=watched, spectator={"room_id": watched})
    agent = _Role("agent", "agent", socket=socket, room_id=room, room={"room_id": room})
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    store = link.live_store()
    for target in (room, watched, stale):
        store.cursor(f"room:{target}")

    with pytest.raises(ApiError) as error:
        await GamehubApi(plugin).online_chat_history("room", stale)
    assert (error.value.status, error.value.code) == (400, "invalid_request")
    assert history.calls == []
    for target in (room, watched, None):
        data = await history_payload(plugin, scope="room", room=target)
        cursor = store.cursor(f"room:{target or watched}")
        assert data["cursor"] == {"epoch": cursor.epoch, "offset": cursor.offset}
        assert [line["msg_id"] for line in data["lines"]] == [_mid(1)]
    socket.closed = True
    assert (await history_payload(plugin, scope="room"))["cursor"] is None
    assert history.calls == [(ONLINE_ROOM_SID, None, 200)] * 4


@pytest.mark.asyncio
async def test_media_projection_uses_local_cache_url():
    digest = "b" * 64
    plugin = _plugin(_History([_row(1, chain=[_image(digest)])]))
    data = await history_payload(plugin, scope="lobby")
    media = data["lines"][0]["media"]
    assert media["kind"] == "image" and media["media_id"] == digest
    assert media["url"].endswith(f"/online/chat/media/image/{digest}")


@pytest.mark.parametrize("separator", ["/", "\\"])
def test_media_projection_reads_the_digest_leaf_on_either_separator(separator):
    # The host restores archive paths with the native separator; both forms
    # must yield the same media reference.
    digest = "c" * 64
    path = separator.join(["", "srv", "kiraai", "data", "media", "archive", digest])
    media = _media_of([
        SimpleNamespace(type=SimpleNamespace(value="sticker"), file=path, file_type="path"),
    ])
    assert media == {
        "kind": "image", "media_id": digest,
        "url": f"/api/plugin/kira-plugin-gamehub/online/chat/media/image/{digest}",
    }


def test_seeding_never_reads_a_directory_named_like_a_digest(tmp_path, monkeypatch):
    import chat_history

    digest = "d" * 64
    archive = tmp_path / "media" / "archive"
    archive.mkdir(parents=True)
    (archive / digest).mkdir()

    class Store:
        cached = {}

        def locate(self, kind, media_id):
            return None

        def cache(self, kind, media_id, data):
            self.cached[(kind, media_id)] = data

    monkeypatch.setattr(chat_history, "host_data_root", lambda: tmp_path)
    store = Store()
    _seed_history_media(store, {("image", digest): str(archive / digest)})
    assert store.cached == {}


@pytest.mark.asyncio
async def test_json_media_reference_survives_until_cache_is_ready():
    digest = "e" * 64
    plugin = _plugin(_History([_row(1, text="", chain=[_media_json("voice", digest)])]))
    data = await history_payload(plugin, scope="lobby")
    assert data["lines"][0]["media"] == {
        "kind": "voice", "media_id": digest,
        "url": f"/api/plugin/kira-plugin-gamehub/online/chat/media/voice/{digest}",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["lobby", "room"])
async def test_legacy_sticker_history_seeds_only_verified_host_archive(scope, tmp_path, monkeypatch):
    from core.chat import message_history as host_history

    import chat_history

    data = b"GIF89a" + b"animated sticker"
    digest = hashlib.sha256(data).hexdigest()
    root = tmp_path / host_history.MEDIA_ROOT_NAME / "archive"
    root.mkdir(parents=True)
    (root / digest).write_bytes(data)
    outside = tmp_path / ("a" * 64)
    outside.write_bytes(data)
    (root / outside.name).symlink_to(outside)
    (root / ("b" * 64)).write_bytes(data)
    unknown = b"not a recognized media type"
    unknown_digest = hashlib.sha256(unknown).hexdigest()
    (root / unknown_digest).write_bytes(unknown)
    monkeypatch.setattr(chat_history, "host_data_root", lambda: tmp_path)
    monkeypatch.setattr(host_history, "get_data_path", lambda: tmp_path)
    def restore(key):
        return host_history._deserialize_message_chain([{
            "type": "sticker", "file_type": "archive", "file": f"{host_history.MEDIA_ROOT_NAME}/archive/{key}",
        }])

    def spoof(path):
        return [SimpleNamespace(type=SimpleNamespace(value="sticker"), file=str(path), file_type="path")]

    history = _History([_row(5, chain=[_text("bad media"), *restore(unknown_digest)]),
                         _row(4, chain=restore(digest)), _row(3, chain=spoof(root / outside.name)),
                        _row(2, chain=spoof(root / ("b" * 64))), _row(1, chain=spoof(outside))])
    plugin = _plugin(history)
    plugin.online_media = store = OnlineMediaStore(tmp_path / "online")
    response = (await GamehubApi(plugin).online_chat_history(scope))["data"]
    bad_line = response["lines"][-1]
    assert bad_line["text"] == "bad media" and bad_line["media"]["media_id"] == unknown_digest
    assert store.locate("image", unknown_digest) is None
    media = response["lines"][-2]["media"]
    assert media["media_id"] == digest and media["url"].endswith(f"/image/{digest}")
    assert store.locate(media["kind"], media["media_id"]).read_bytes() == data
    assert store.content_type("image", digest) == "image/gif"
    assert store.locate("image", "a" * 64) is None
    assert store.locate("image", "b" * 64) is None
    assert len(history.calls) == 1


@pytest.mark.asyncio
async def test_fixed_sessions_and_unavailable_service():
    assert scope_session_id("lobby") == LOBBY_SID
    assert scope_session_id("room") == ONLINE_ROOM_SID
    with pytest.raises(HistoryRequestInvalid):
        scope_session_id("other")
    plugin = _plugin(None)
    with pytest.raises(HistoryUnavailable):
        await history_payload(plugin, scope="lobby")
    with pytest.raises(ApiError) as error:
        await GamehubApi(plugin).online_chat_history("lobby")
    assert error.value.status == 503 and error.value.code == "history_unavailable"


@pytest.mark.asyncio
async def test_own_human_lines_are_named_by_the_online_profile():
    """Own archived lines must read as the online nickname, not the page alias."""
    rows = [
        _row(1, sender=PAGE_USER_ID, sender_name="Admin"),
        _row(2, sender="gh-player:id_" + "h" * 22, sender_name="Admin"),
        _row(3, sender="gh-player:id_" + "r" * 22, sender_name="Peer"),
    ]
    plugin = _plugin(_History(rows))
    plugin.online_link.self_display = lambda kind: "saku" if kind == "human" else ""
    data = await history_payload(plugin, scope="lobby")
    assert [line["sender"] for line in data["lines"]] == ["Peer", "saku", "saku"]
    assert [line["mine"] for line in data["lines"]] == [False, True, True]

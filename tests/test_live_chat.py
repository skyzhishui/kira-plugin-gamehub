"""Bounded live store: append/dedup, epoch/offset coverage and slow consumers."""

from __future__ import annotations

import asyncio

import pytest

from live_chat import OVERFLOW, Cursor, LiveChatStore, valid_chat_event


def _mid(n: int) -> str:
    return f"m-{n:013d}-{n:08d}-abcd"


def event(n: int = 1, *, scope="lobby", text="hi", **extra) -> dict:
    payload = {
        "msg_id": _mid(n), "seq": n,
        "sender": {"identity_id": "id_" + "a" * 22, "kind": "human", "display": "Player"},
        "role": "player", "text": text,
        "scope": {"type": "lobby", "id": "lobby"} if scope == "lobby" else {"type": "room", "id": scope},
        "ts": 1764000000.0 + n,
    }
    payload.update(extra)
    return payload


def test_valid_event_shape_is_strict():
    assert valid_chat_event(event(1))
    assert not valid_chat_event({**event(1), "msg_id": "m-old"})
    assert not valid_chat_event({**event(1), "seq": True})
    assert not valid_chat_event({**event(1), "quote": {"seq": 1, "msg_id": _mid(0)}})
    assert not valid_chat_event({**event(1), "media": {"kind": "video", "media_id": "a" * 64}})


def test_append_dedups_and_capacity_evicts_oldest():
    store = LiveChatStore(capacity=3)
    assert store.append("lobby", event(1))
    assert not store.append("lobby", event(1))
    for n in (2, 3, 4):
        assert store.append("lobby", event(n))
    assert [row["msg_id"] for row in store.tail("lobby")] == [_mid(2), _mid(3), _mid(4)]


def test_cursor_is_next_offset_and_atomic_snapshot_reports_coverage():
    store = LiveChatStore()
    assert store.cursor("lobby").offset == 0
    store.append("lobby", event(1))
    store.append("lobby", event(2))
    cursor = store.cursor("lobby")
    assert cursor.offset == 2

    lines, current, covered, sub = store.snapshot_and_subscribe("lobby", cursor)
    try:
        assert [row["msg_id"] for row in lines] == [_mid(1), _mid(2)]
        assert current.offset == 2 and covered is True
    finally:
        store.unsubscribe(sub)

    _, _, covered, sub = store.snapshot_and_subscribe("lobby", Cursor("other-epoch", 0))
    try:
        assert covered is False
    finally:
        store.unsubscribe(sub)


def test_evicted_offsets_are_a_gap_not_a_tail():
    store = LiveChatStore(capacity=2)
    for n in (1, 2, 3):
        store.append("lobby", event(n))
    # Cursor 0 predates the oldest retained arrival offset (1): tail cannot fill it.
    _, _, covered, sub = store.snapshot_and_subscribe("lobby", Cursor(store.cursor("lobby").epoch, 0))
    try:
        assert covered is False
    finally:
        store.unsubscribe(sub)


def test_coverage_uses_discarded_arrival_not_msgid_sorted_window_head():
    store = LiveChatStore(capacity=2)
    # Arrival offsets 0,1,2; msg_id order is 1 < 2 < 3, so offset 0 is msg 3.
    store.append("lobby", event(3))
    store.append("lobby", event(1))
    store.append("lobby", event(2))  # evicts offset 0, not window[0] (msg 1)
    assert [row["msg_id"] for row in store.tail("lobby")] == [_mid(1), _mid(2)]
    epoch = store.cursor("lobby").epoch
    _, _, missing_zero, sub = store.snapshot_and_subscribe("lobby", Cursor(epoch, 0))
    try:
        assert missing_zero is False  # discarded offset 0 >= cursor 0
    finally:
        store.unsubscribe(sub)
    _, _, covered_one, sub = store.snapshot_and_subscribe("lobby", Cursor(epoch, 1))
    try:
        assert covered_one is True  # discarded 0 < cursor 1
    finally:
        store.unsubscribe(sub)


@pytest.mark.asyncio
async def test_subscription_receives_frames_and_overflow_marks_slow_consumer():
    store = LiveChatStore(queue_limit=1)
    lines, _, _, sub = store.snapshot_and_subscribe("lobby", None)
    assert lines == []
    queue = sub.queue
    assert store.append("lobby", event(1))
    store.append("lobby", event(2))
    assert store.subscription_overflow(sub) is True
    assert sub.queue is queue, "overflow must keep the same queue for existing waiters"
    assert sub.take() is OVERFLOW
    store.unsubscribe(sub)
    assert store.subscriber_count("lobby") == 0

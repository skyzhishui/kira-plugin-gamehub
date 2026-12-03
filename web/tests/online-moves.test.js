/* 走子日志的共享归一层（room.move.history）：两仓逐条同语义。
 *
 * 覆盖三件事：
 * - normalizeMoves 只把严格合法的行交给页面，畸形行整行丢弃；
 * - movesToLog 输出本地 renderLog 直接可吃的 {seat, move, t(毫秒), cards?}；
 * - 公开命令载荷 / 能力位 / roomToMatchView 的透传形状（N3/K3 消费）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  movesToLog,
  normalizeCapabilities,
  normalizeMoves,
  normalizeRoom,
  publicCommandPayload,
  roomToMatchView,
} from "../shared/online.js";
import { roomMatch } from "../online-room.js";

const room = "gm3k5m7p2r4t5v6x";
const page = {
  moves: [
    { seq: 2, seat: 0, action: "move", move: "H8", t: 103 },
    { seq: 3, seat: 0, action: "move", move: "S7 H7 C7 D7", cards: ["S7", "H7", "C7", "D7"], t: 104, text: "secret" },
    { seq: 4, seat: 1, action: "resign", move: null, t: 105 },
  ],
  truncated: false,
  next: 4,
};

test("one well-formed page keeps its rows, its order and the server cursor", () => {
  assert.deepEqual(normalizeMoves(page), {
    moves: [
      { seq: 2, seat: 0, action: "move", move: "H8", t: 103 },
      { seq: 3, seat: 0, action: "move", move: "S7 H7 C7 D7", t: 104, cards: ["S7", "H7", "C7", "D7"] },
      { seq: 4, seat: 1, action: "resign", move: null, t: 105 },
    ],
    truncated: false,
    next: 4,
  });
});

test("rows the page cannot render are dropped one by one, never repaired", () => {
  const { moves } = normalizeMoves({
    moves: [
      null, "row", 42, [],
      { seq: 0, seat: 0, action: "move", move: "H8", t: 1 },
      { seq: 1.5, seat: 0, action: "move", move: "H8", t: 1 },
      { seq: "2", seat: 0, action: "move", move: "H8", t: 1 },
      { seq: 2, seat: -1, action: "move", move: "H8", t: 1 },
      { seq: 2, seat: 1.5, action: "move", move: "H8", t: 1 },
      { seq: 2, seat: 0, action: "cheat", move: "H8", t: 1 },
      { seq: 2, seat: 0, action: "MOVE", move: "H8", t: 1 },
      { seq: 2, seat: 0, action: "move", move: 42, t: 1 },
      { seq: 2, seat: 0, action: "move", move: "   ", t: 1 },
      { seq: 2, seat: 0, action: "move", t: 1 },
      { seq: 2, seat: 0, action: "move", move: "H8", t: -1 },
      { seq: 2, seat: 0, action: "move", move: "H8", t: "103" },
      { seq: 2, seat: 0, action: "move", move: "H8", t: Number.NaN },
      { seq: 2, seat: 0, action: "move", move: "S7", cards: "S7", t: 1 },
      { seq: 2, seat: 0, action: "move", move: "S7", cards: [], t: 1 },
      { seq: 2, seat: 0, action: "move", move: "S7", cards: ["S7", 7], t: 1 },
      { seq: 2, seat: 0, action: "move", move: "S7", cards: ["S7", " "], t: 1 },
      // 最后这一行才是合法的：畸形行不参与、也不污染这一行
      { seq: 9, seat: 2, action: "resign", move: null, t: 3 },
    ],
  });
  assert.deepEqual(moves, [{ seq: 9, seat: 2, action: "resign", move: null, t: 3 }]);
});

test("anything that is not a move-log page degrades to an empty result", () => {
  const empty = { moves: [], truncated: false, next: null };
  for (const payload of [null, undefined, 42, "moves", true, { moves: "nope" }, { moves: {} }, {}]) {
    assert.deepEqual(normalizeMoves(payload), empty);
  }
  // 裸数组也认（与 normalizeChat 同一份容忍度），但没有任何信封字段。
  assert.deepEqual(normalizeMoves([{ seq: 2, seat: 0, action: "move", move: "H8", t: 1 }]).moves.length, 1);
});

test("pages are sorted by seq with last-writer-wins, so concatenating pages is safe", () => {
  const { moves } = normalizeMoves({
    moves: [
      { seq: 4, seat: 1, action: "resign", move: null, t: 5 },
      { seq: 2, seat: 0, action: "move", move: "H8", t: 3 },
      { seq: 3, seat: 0, action: "move", move: "H9", t: 4 },
      { seq: 3, seat: 0, action: "move", move: "A1", t: 9 },
    ],
  });
  assert.deepEqual(moves.map((row) => [row.seq, row.move]), [[2, "H8"], [3, "A1"], [4, null]]);
});

test("truncated is a strict boolean and next falls back to the last row's seq", () => {
  const rows = [{ seq: 7, seat: 0, action: "move", move: "H8", t: 1 }];
  assert.deepEqual(normalizeMoves({ moves: rows, truncated: "yes" }).truncated, false);
  assert.deepEqual(normalizeMoves({ moves: rows, truncated: 1 }).truncated, false);
  assert.deepEqual(normalizeMoves({ moves: rows, truncated: true }).truncated, true);
  assert.equal(normalizeMoves({ moves: rows }).next, 7);
  assert.equal(normalizeMoves({ moves: rows, next: -3 }).next, 7);
  assert.equal(normalizeMoves({ moves: rows, next: 1.5 }).next, 7);
  assert.equal(normalizeMoves({ moves: [], next: null }).next, null);
});

test("movesToLog hands renderLog milliseconds and the shared resign wording", () => {
  const { moves } = normalizeMoves(page);
  assert.deepEqual(movesToLog(moves), [
    { seat: 0, move: "H8", t: 103000 },
    { seat: 0, move: "S7 H7 C7 D7", t: 104000, cards: ["S7", "H7", "C7", "D7"] },
    // 两仓本地对局同一口径：日志行写 "resign"，「认输」由 renderLog 自己翻译。
    { seat: 1, move: "resign", t: 105000 },
  ]);
  assert.deepEqual(movesToLog(null), []);
  assert.deepEqual(movesToLog("rows"), []);
  assert.deepEqual(movesToLog([{ seat: 0, t: 1 }, { seat: 0, action: "move", move: "  ", t: 1 }]), []);
  // 服务端给的是整数秒，换算必须是整数毫秒（不做浮点累加）。
  assert.deepEqual(movesToLog([{ seat: 0, action: "move", move: "H8", t: 0.103 }]), [
    { seat: 0, move: "H8", t: 103 },
  ]);
});

test("room.move.history forwards one integer cursor and nothing else", () => {
  assert.deepEqual(publicCommandPayload("room.move.history", { since: 3 }), { since: 3 });
  assert.deepEqual(publicCommandPayload("room.move.history", { since: 0 }), { since: 0 });
  for (const since of [undefined, null, -1, 1.5, "3", "3.5", Number.NaN, true, {}]) {
    assert.deepEqual(publicCommandPayload("room.move.history", { since }), { since: 0 });
  }
  assert.deepEqual(publicCommandPayload("room.move.history", { since: 3, seat: 1, rid: "x" }), { since: 3 });
  // 聊天回补的口径不变（同一个白名单，不带坏值）。
  assert.deepEqual(publicCommandPayload("room.chat.history", { since: 9 }), { since: 9 });
  assert.deepEqual(publicCommandPayload("room.takeover", { seat: 0, chair_epoch: 2 }), {});
});

test("the moves capability bit is tri-state, like every other optional bit", () => {
  assert.equal(normalizeCapabilities({ moves: true }).moves, true);
  assert.equal(normalizeCapabilities({ moves: false }).moves, false);
  assert.equal(normalizeCapabilities({}).moves, null);
  assert.equal(normalizeCapabilities({ moves: "yes" }).moves, null);
  assert.equal(normalizeCapabilities(null).moves, null);
  // 代打不是能力位：本地执子开关不经过 /online 的 capability 字段。
  assert.equal(normalizeCapabilities({ agent_driving: true }).moves, null);
});

test("roomToMatchView passes the log rows and their cursor through to renderLog", () => {
  const log = movesToLog(normalizeMoves(page).moves);
  const wire = { room_id: room, kind: "gomoku", status: "settled", viewer_role: "player", seat: 0, view: { stones: [] } };
  const base = normalizeRoom(wire);
  const match = roomToMatchView({ ...base, log, logNext: 4, logTruncated: true });
  assert.deepEqual(match.log, log);
  assert.equal(match.logNext, 4);
  assert.equal(match.logTruncated, true);
  // 没接线时是空日志，而不是 undefined（renderer 直接读数组）。
  const bare = roomToMatchView(base);
  assert.deepEqual(bare.log, []);
  assert.equal(bare.logNext, 0);
  assert.equal(bare.logTruncated, false);
});

test("roomToMatchView passes normalized chat, seq and the media reference through", () => {
  const media = { kind: "image", media_id: "a".repeat(64) };
  const wire = {
    room_id: room, kind: "gomoku", status: "playing", viewer_role: "player", seat: 0,
    chat: {
      seq: 12,
      truncated: true,
      events: [
        { seq: 11, msg_id: "m-1", sender: { identity_id: "id_" + "a".repeat(22), display: "甲" }, text: "hi" },
        { seq: 12, msg_id: "m-2", sender: { identity_id: "id_" + "b".repeat(22), display: "乙" }, text: "", media },
      ],
    },
  };
  const match = roomToMatchView(normalizeRoom(wire));
  assert.deepEqual(match.chat.map((line) => line.seq), [11, 12]);
  // P2 的附件归一不变：wire 的 media_id 落到渲染侧的 mediaId。
  assert.deepEqual(match.chat[1].media, { kind: "image", mediaId: "a".repeat(64) });
  assert.equal(match.chatSeq, 12);
  assert.equal(match.chatTruncated, true);
  assert.equal(match.me, 0);
  assert.equal(match.kind, "gomoku");
});
test("roomToMatchView carries engine-order seat labels so chess seats keep their colours", () => {
  const wire = { room_id: room, kind: "chess", status: "playing", viewer_role: "player", seat: 0, view: {} };
  assert.deepEqual(roomToMatchView(normalizeRoom(wire)).labels, ["白方", "黑方"]);
  const gomoku = { ...wire, kind: "gomoku" };
  assert.deepEqual(roomToMatchView(normalizeRoom(gomoku)).labels, ["黑方", "白方"]);
  const uno = { ...wire, kind: "uno" };
  assert.deepEqual(roomToMatchView(normalizeRoom(uno)).labels, []);
});

test("occupied chairs without profiles still render as taken seats (spectator contract)", () => {
  const wire = {
    room_id: room, kind: "gomoku", status: "playing", viewer_role: "spectator",
    chairs: [
      { seat: 0, occupied: true, ready: true },
      { seat: 1, occupied: true, ready: true, profile: { identity_id: "id_" + "p".repeat(22), kind: "human", display: "saku" } },
    ],
    view: { stones: [] },
  };
  const match = roomToMatchView(normalizeRoom(wire));
  assert.equal(match.seats[0].joined, true);
  assert.equal(match.seats[0].name, "座位 1");
  assert.equal(match.seats[1].joined, true);
  assert.equal(match.seats[1].name, "saku");
  const empty = roomToMatchView(normalizeRoom({ ...wire, chairs: [{ seat: 0, occupied: false, ready: false }] }));
  assert.equal(empty.seats[0].joined, false);
});

test("local AI control preserves both occupants on seat cards", () => {
  const wire = {
    room_id: room, kind: "gomoku", status: "playing", viewer_role: "player", seat: 0, agent_driving: true,
    chairs: [
      { seat: 0, occupied: true, ready: true,
        profile: { identity_id: "id_" + "h".repeat(22), kind: "human", display: "me" } },
      { seat: 1, occupied: true, ready: true,
        profile: { identity_id: "id_" + "b".repeat(22), kind: "agent", display: "opp AI" } },
    ],
    view: { stones: [] },
  };
  const match = roomToMatchView(normalizeRoom(wire));
  assert.equal(match.seats[0].name, "me");
  assert.equal(match.seats[0].kind, "human");
  assert.equal(match.seats[1].name, "opp AI");
  assert.equal(match.seats[1].kind, "ai");
});

test("a driven opponent seat keeps the occupant in the shared view; the Kira wrapper shows the driver", () => {
  const wire = {
    room_id: room, kind: "gomoku", status: "playing", viewer_role: "player", seat: 0,
    chairs: [
      { seat: 0, occupied: true, ready: true,
        profile: { identity_id: "id_" + "h".repeat(22), kind: "human", display: "me" } },
      { seat: 1, occupied: true, ready: true,
        profile: { identity_id: "id_" + "o".repeat(22), kind: "human", display: "opp" },
        driver: { identity_id: "id_" + "b".repeat(22), kind: "agent", display: "opp AI" } },
    ],
    view: { stones: [] },
  };
  const base = normalizeRoom(wire);
  // 共享投影只认椅主：谁在出手是公开 driver 提示，不属于座位身份。
  const match = roomToMatchView(base);
  assert.equal(match.seats[0].name, "me");
  assert.equal(match.seats[0].kind, "human");
  assert.equal(match.seats[1].name, "opp");
  assert.equal(match.seats[1].kind, "human");
  // Kira 的房间包装层按驱动者取名字/阵营（对手席），本方席保持椅主。
  const wrapped = roomMatch(base);
  assert.equal(wrapped.seats[0].name, "me");
  assert.equal(wrapped.seats[1].name, "opp AI");
  assert.equal(wrapped.seats[1].kind, "ai");
});

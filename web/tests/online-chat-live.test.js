/* online-chat-live.test.js — 在线聊天（本地历史 + 实时增量 + 乐观发送）的纯逻辑契约。
 *
 * 锁住：
 * 1) 历史原样采用宿主顺序，只按权威 msg_id 去重；未知 ID 的行有稳定本地键；
 * 2) 实时行按 msg_id 排序、去重；重复回声只更新不重复节点；
 * 3) 乐观 rid 行：live 先到 → ACK 删乐观行；ACK 先到 → 原地转正，后续 live 复用同一键；
 *    发送失败只撤掉乐观行，不做正文匹配；
 * 4) 引用只按 msg_id 在当前窗口 + 有界实时尾里解析，找不到给 missing；
 * 5) WS 地址：宿主 bearer 只在 query，cursor 用 epoch/offset；
 * 6) 链接：hello/chat/gap 有界重试、断线后重连会重新拉历史。
 *
 * Run: cd web && node --test tests/online-chat-live.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  ackMsgId,
  chatSocketUrl,
  createChatLink,
  createChatStore,
  normalizeChatLine,
  normalizeHistoryPayload,
} from "../chat-live.js";

const BASE_TS = 1764000000000;
const mid = (n) => `m-${String(n).padStart(13, "0")}-${String(n).padStart(8, "0")}-abcd`;
const line = (n, extra = {}) => ({
  id: mid(n),
  msg_id: mid(n),
  role: "player",
  sender: `玩家${n}`,
  uid: "u1",
  text: `第 ${n} 条`,
  ts: BASE_TS + n * 1000,
  ...extra,
});

/* ---------------- 行归一化 ---------------- */

test("历史行原样保留；未知 msg_id 的行有确定性本地键", () => {
  const store = createChatStore();
  const legacy = { id: "old-1", text: "旧行", ts: BASE_TS - 1000, sender: "老版本" };
  store.setHistory([line(3, { ts: BASE_TS + 100 }), line(1, { ts: BASE_TS + 200 }), legacy, line(3, { ts: 1 })]);
  const rows = store.lines();
  // 顺序就是宿主给的顺序（这里故意让 ts 与 msg_id 反着来），不按时间/ID 重排。
  assert.deepEqual(rows.map((row) => row.msgId || row.id), [mid(3), mid(1), "old-1"]);
  const legacyRow = rows[2];
  assert.equal(legacyRow.msgId, "");
  assert.match(legacyRow.key, /^local:old-1$/);
  // 重复权威 ID 只保留第一条。
  assert.equal(rows.filter((row) => row.msgId === mid(3)).length, 1);
});

test("实时行按 msg_id 排序、去重；历史里已有的回声不再重复", () => {
  const store = createChatStore();
  store.setHistory([line(1), line(3)]);
  assert.deepEqual(store.appendLive(line(4)).added.map((row) => row.msgId), [mid(4)]);
  assert.deepEqual(store.appendLive(line(2)).added.map((row) => row.msgId), [mid(2)]);
  assert.deepEqual(store.appendLive(line(4, { text: "改过" })).added, []);
  assert.deepEqual(store.appendLive(line(1)).added, [], "历史窗口里的 msg_id 不再追加");
  assert.deepEqual(store.lines().map((row) => row.msgId), [mid(1), mid(3), mid(2), mid(4)]);
  // 更新只作用在实时尾上：历史行保持宿主本地内容。
  assert.equal(store.byId(mid(4)).text, "改过");
});

test("历史窗口起点之前的旧实时尾行不会追加到末尾", () => {
  const store = createChatStore();
  store.setHistory([line(3), line(4)]);
  // hello 会重发整个有界实时窗，窗口外的旧行必须被丢弃。
  assert.deepEqual(store.appendLive(line(1)).added, []);
  assert.deepEqual(store.appendLive(line(2)).added, []);
  assert.deepEqual(store.appendLive(line(5)).added.map((row) => row.msgId), [mid(5)]);
  assert.deepEqual(store.lines().map((row) => row.msgId), [mid(3), mid(4), mid(5)]);
});

test("重建历史窗口时丢掉早于新窗口起点的实时尾行", () => {
  const store = createChatStore();
  store.setHistory([]);
  store.appendLive(line(1));
  store.setHistory([line(3)]);
  assert.deepEqual(store.lines().map((row) => row.msgId), [mid(3)]);
});

/* ---------------- 乐观发送 ---------------- */

test("live 先到、ACK 后到：删掉乐观行，同一句只留一行", () => {
  const store = createChatStore();
  store.setHistory([]);
  const pending = store.send({ rid: "r1", text: "你好" });
  assert.equal(pending.pending, true);
  store.appendLive(line(1, { text: "你好", mine: true, sender: "我", uid: "u1" }));
  const echoed = store.byId(mid(1));
  assert.ok(echoed, "实时回声已经展示");
  const delta = store.ack("r1", mid(1));
  assert.deepEqual(delta.removed, [pending.key]);
  assert.equal(store.pendingCount(), 0);
  assert.equal(store.lines().filter((row) => row.text === "你好").length, 1, "不能出现两份");
});

test("ACK 先到、live 后到：乐观行原地转正，实时回声复用同一个键", () => {
  const store = createChatStore();
  const pending = store.send({ rid: "r2", text: "在吗" });
  const ack = store.ack("r2", mid(7));
  assert.deepEqual(ack.removed, []);
  assert.equal(ack.updated[0].key, pending.key);
  assert.equal(ack.updated[0].msgId, mid(7));
  assert.equal(ack.updated[0].pending, false);
  const live = store.appendLive(line(7, { text: "在吗", mine: true }));
  assert.deepEqual(live.added, []);
  assert.equal(live.updated[0].key, pending.key, "同一个 DOM 键，节点不重建");
  assert.equal(store.pendingCount(), 0);
});

test("ACK 晚于他人实时行：按权威 msg_id 重排，不把本人行留在末尾", () => {
  const store = createChatStore();
  store.setHistory([]);
  const pending = store.send({ rid: "r-order", text: "先发" });
  store.appendLive(line(2, { text: "后发的别人", sender: "玩家2", uid: "u2" }));
  const delta = store.ack("r-order", mid(1));
  assert.deepEqual(delta.updated.map((row) => row.msgId), [mid(1)]);
  assert.deepEqual(store.lines().map((row) => row.msgId), [mid(1), mid(2)]);
  assert.equal(store.lines()[0].key, pending.key);
});

test("发送失败只撤掉乐观行；不同正文不会被当成同一条", () => {
  const store = createChatStore();
  const first = store.send({ rid: "r3", text: "第一句" });
  store.send({ rid: "r4", text: "第二句" });
  assert.deepEqual(store.fail("r3").removed, [first.key]);
  assert.deepEqual(store.lines().map((row) => row.text), ["第二句"]);
});

test("历史刷新先到、ACK 后到：不生成第二条权威行", () => {
  const store = createChatStore();
  const pending = store.send({ rid: "review-r1", text: "同一句" });
  store.setHistory([line(5, { text: "同一句", mine: true, sender: "我", uid: "u1" })]);
  const delta = store.ack("review-r1", mid(5));
  assert.deepEqual(delta.removed, [pending.key]);
  assert.equal(store.pendingCount(), 0);
  assert.equal(store.lines().filter((row) => row.msgId === mid(5)).length, 1);
  assert.equal(store.byId(mid(5)).key, `msg:${mid(5)}`, "索引仍指向唯一权威行");
});

test("超过 keepMax 的实时行同步报告被淘汰的 key", () => {
  const store = createChatStore({ keepMax: 2 });
  store.setHistory([]);
  const one = store.appendLive(line(1)).added[0];
  store.appendLive(line(2));
  const last = store.appendLive(line(3));
  assert.deepEqual(last.removed, [one.key]);
  assert.deepEqual(store.lines().map((row) => row.msgId), [mid(2), mid(3)]);
  assert.equal(store.byId(mid(1)), null, "淘汰行不再能被引用");
});

test("「你」按本机人类身份判定，不按 player 角色：观战发言也属于本人，agent 永不算", () => {
  // 产品口径：mine = 当前人类玩家本人；观战者就是这位人类，agent 行永远不是「你」。
  assert.equal(normalizeChatLine({ role: "agent", mine: true, text: "AI 发言", uid: "u1" }).mine, false);
  assert.equal(normalizeChatLine({ role: "spectator", mine: true, text: "观战发言", uid: "u1" }).mine, true);
  assert.equal(normalizeChatLine({ role: "spectator", text: "按 uid 认", uid: "u1" }, { mineId: "u1" }).mine, true);
  assert.equal(normalizeChatLine({ role: "spectator", text: "别人观战", uid: "u2" }).mine, false);
  assert.equal(normalizeChatLine({ role: "player", mine: true, text: "本人" }).mine, true);
  assert.equal(normalizeChatLine({ role: "player", text: "按 uid 认", uid: "u1" }, { mineId: "u1" }).mine, true);
});

test("系统播报保留 system 角色与原文，并且永远不是「你」", () => {
  const system = {
    role: "system", sender: "对局播报", uid: "", mine: true,
    text: "对局结束 · 五子棋：小林 胜（黑连五）",
  };
  const one = normalizeChatLine(system, { mineId: "u1" });
  assert.equal(one.role, "system");
  assert.equal(one.mine, false);
  assert.equal(one.text, system.text, "服务端文案原样保留");
  const store = createChatStore();
  store.setHistory([line(1, { ...system, msg_id: mid(1) })]);
  store.appendLive(line(2, { ...system, msg_id: mid(2) }));
  assert.deepEqual([store.byId(mid(1)).role, store.byId(mid(1)).mine], ["system", false]);
  assert.deepEqual([store.byId(mid(2)).role, store.byId(mid(2)).mine], ["system", false]);
});

test("本机人类观战的历史/实时行都保留 mine；agent 行始终不是「你」", () => {
  const store = createChatStore({ scope: "room" });
  store.setHistory([
    line(1, { role: "spectator", mine: true, sender: "我", uid: "u1" }),
    line(2, { role: "agent", mine: true, sender: "AI", uid: "u1" }),
  ]);
  assert.equal(store.byId(mid(1)).mine, true, "历史里本机人类的观战发言是「你」");
  assert.equal(store.byId(mid(2)).mine, false, "历史里 agent 发言永远不是「你」");
  store.appendLive(line(3, { role: "spectator", mine: true, sender: "我", uid: "u1" }));
  store.appendLive(line(4, { role: "agent", mine: true, sender: "AI", uid: "u1" }));
  assert.equal(store.byId(mid(3)).mine, true, "实时里本机人类的观战发言是「你」");
  assert.equal(store.byId(mid(4)).mine, false, "实时里 agent 发言永远不是「你」");
});

test("历史/实时行保留规范 mentions：去重、上限 8、缺 identity_id 丢弃", () => {
  const store = createChatStore();
  const crowded = Array.from({ length: 10 }, (_, i) => ({ identity_id: `id_${i}`, display: `人${i}` }));
  store.setHistory([line(1, { text: "@人0 在吗", mentions: [
    { identity_id: "id_ai", display: "Nori" },
    { identity_id: "id_ai", display: "重复" },
    { display: "没有身份" },
    ...crowded,
  ] })]);
  const history = store.byId(mid(1));
  assert.deepEqual(history.mentions[0], { identity_id: "id_ai", display: "Nori" });
  assert.equal(history.mentions.length, 8, "上限 8");
  assert.equal(new Set(history.mentions.map((m) => m.identity_id)).size, 8, "按 identity_id 去重");
  assert.ok(history.mentions.every((m) => m.identity_id), "缺身份的直接丢弃");
  store.appendLive(line(2, { text: "@Nori 实时", mentions: [{ identity_id: "id_ai", display: "Nori" }] }));
  assert.deepEqual(store.byId(mid(2)).mentions, [{ identity_id: "id_ai", display: "Nori" }]);
  assert.equal("mentions" in normalizeChatLine(line(3)), false, "没有 mentions 的旧行形状不变");
});

/* ---------------- 引用 ---------------- */

test("引用只在当前历史窗口 + 实时尾里按 msg_id 解析", () => {
  const store = createChatStore();
  store.setHistory([line(1)]);
  store.appendLive(line(2));
  const quote = normalizeChatLine({ msg_id: mid(2), text: "回复", quote: { msg_id: mid(1) } }).quote;
  assert.deepEqual(quote, { msg_id: mid(1) });
  assert.equal(store.byId(quote.msg_id).text, "第 1 条");
  assert.equal(store.byId(mid(99)), null, "窗口外/从未收到 → 未知消息");
  assert.equal(normalizeChatLine({ msg_id: mid(3), text: "x", quote: { seq: 2 } }).quote, undefined);
});

test("历史响应归一：cursor/window 缺省安全，lines 保持数组", () => {
  assert.deepEqual(normalizeHistoryPayload({ lines: [line(1)], cursor: { epoch: "e1", offset: 7 }, window: 40, scope: "lobby" }), {
    lines: [line(1)], cursor: { epoch: "e1", offset: 7 }, window: 40, scope: "lobby",
  });
  assert.deepEqual(normalizeHistoryPayload(null), {
    lines: [], cursor: { epoch: "", offset: 0 }, window: 0, scope: "lobby",
  });
});

/* ---------------- WS 地址 ---------------- */

test("聊天 WS 地址：scope/room/cursor/token 都在 query，不写进路径", () => {
  const url = chatSocketUrl({
    basePath: "/api/plugin/nori_plugin_gamehub",
    scope: "room",
    room: "abc123",
    cursor: { epoch: "e/1", offset: 42 },
    token: "host token",
    location: { protocol: "https:", host: "webui.example" },
  });
  assert.match(url, /^wss:\/\/webui\.example\/api\/plugin\/nori_plugin_gamehub\/online\/chat\/ws\?/);
  const params = new URL(url).searchParams;
  assert.equal(params.get("scope"), "room");
  assert.equal(params.get("room"), "abc123");
  assert.equal(params.get("epoch"), "e/1");
  assert.equal(params.get("offset"), "42");
  assert.equal(params.get("token"), "host token");
  const lobby = chatSocketUrl({
    basePath: "/ws/plugin/kira-plugin-gamehub/",
    scope: "lobby",
    token: "",
    location: { protocol: "http:", host: "127.0.0.1:8080" },
  });
  assert.ok(lobby.startsWith("ws://127.0.0.1:8080/ws/plugin/kira-plugin-gamehub/online/chat/ws?scope=lobby"));
  assert.equal(new URL(lobby).searchParams.has("token"), false);
  assert.equal(new URL(lobby).searchParams.has("room"), false);
});

/* ---------------- 链接生命周期 ---------------- */

function linkHarness({ historyPages = [], gapOnHello = false, doc = null, loadHistory = null } = {}) {
  const sockets = [];
  const timers = new Map();
  let timerId = 0;
  let historyCalls = 0;
  const events = { history: [], lines: [], status: [], gaps: [] };
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(text) { this.sent.push(text); }
    open() { this.readyState = 1; this.onopen && this.onopen(); }
    message(frame) { this.onmessage && this.onmessage({ data: JSON.stringify(frame) }); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose && this.onclose({ code: 1006 });
    }
  }
  const link = createChatLink({
    loadHistory: loadHistory || (async () => {
      const page = historyPages[historyCalls] || historyPages[historyPages.length - 1] || { lines: [], cursor: { epoch: "e1", offset: 0 }, window: 0 };
      historyCalls += 1;
      return page;
    }),
    wsUrl: () => "ws://test.invalid/chat",
    onHistory: (data) => events.history.push(data),
    onLine: (line) => events.lines.push(line),
    onStatus: (state) => events.status.push(state),
    onGap: (info) => events.gaps.push(info),
    gapRetryLimit: 2,
    WebSocketImpl: FakeSocket,
    setTimeoutImpl: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    clearTimeoutImpl: (id) => timers.delete(id),
    setIntervalImpl: () => 0,
    clearIntervalImpl: () => {},
    doc,
    now: () => 1,
  });
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  return {
    link, sockets, events, timers,
    flush,
    tickTimers() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } },
    setGapHello(value) { gapOnHello = value; },
    isGapHello: () => gapOnHello,
  };
}

test("链接：首载历史 → 用 cursor 握手 → hello/chart 增量；断线重连重新拉历史", async () => {
  const h = linkHarness({ historyPages: [
    { lines: [line(1)], cursor: { epoch: "e1", offset: 2 }, window: 30 },
    { lines: [line(1), line(2)], cursor: { epoch: "e1", offset: 4 }, window: 30 },
  ] });
  h.link.start();
  await h.flush();
  assert.equal(h.sockets.length, 1);
  assert.deepEqual(h.events.history[0].cursor, { epoch: "e1", offset: 2 });
  h.sockets[0].open();
  h.sockets[0].message({ type: "hello", scope: "lobby", lines: [line(3)], cursor: { epoch: "e1", offset: 3 }, gap: false });
  h.sockets[0].message({ type: "chat", line: line(4) });
  assert.deepEqual(h.events.lines.map((item) => item.msg_id), [mid(3), mid(4)]);
  assert.ok(h.events.status.includes("live"));

  // 断线：退避计时器触发后重新拉历史、重新握手。
  h.sockets[0].close();
  assert.ok(h.events.status.includes("retrying"));
  h.tickTimers();
  await h.flush();
  assert.equal(h.events.history.length, 2);
  assert.equal(h.sockets.length, 2);
  h.link.stop();
  assert.equal(h.link.status(), "stopped");
});

test("链接：服务端 error 帧进入 error 状态，不被静默忽略", async () => {
  const h = linkHarness();
  h.link.start();
  await h.flush();
  h.sockets[0].open();
  h.sockets[0].message({ type: "error", code: "slow_consumer" });
  assert.equal(h.events.status.at(-1), "error");
  h.link.stop();
});

test("链接：hello 报 gap 时有界重拉，剩余次数耗尽后显式上报", async () => {
  const h = linkHarness({ historyPages: [
    { lines: [], cursor: { epoch: "e1", offset: 0 }, window: 10 },
  ] });
  h.link.start();
  await h.flush();
  h.sockets[0].open();
  h.sockets[0].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: true });
  await h.flush();
  // 第一次 gap：重新拉历史 + 重新握手。
  assert.equal(h.events.history.length, 2);
  h.sockets[1].open();
  h.sockets[1].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: true });
  await h.flush();
  assert.equal(h.events.history.length, 3);
  h.sockets[2].open();
  h.sockets[2].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: true });
  await h.flush();
  const last = h.events.gaps[h.events.gaps.length - 1];
  assert.equal(last.exhausted, true);
  assert.equal(last.remaining, 0);
  assert.equal(h.events.history.length, 3, "耗尽后不再自动重拉");
});

test("ACK：只消费 rid/msg_id/applied，不要求 event/version/seq", () => {
  assert.equal(ackMsgId({ rid: "r1", applied: true, msg_id: "m-1", seq: 9 }), "m-1");
  assert.equal(ackMsgId({ rid: "r2", applied: true, msg_id: "m-2", chat_seq: 4 }, "r2"), "m-2");
  assert.equal(ackMsgId({ receipt: { msg_id: "m-3" } }), "m-3");
  // rid 不匹配 / applied=false / 没有 msg_id 都不能当成这条乐观行的回执。
  assert.equal(ackMsgId({ rid: "other", applied: true, msg_id: "m-4" }, "r4"), "");
  assert.equal(ackMsgId({ rid: "r5", applied: false, msg_id: "m-5" }, "r5"), "");
  assert.equal(ackMsgId({ rid: "r6", applied: true }), "");
  assert.equal(ackMsgId(null), "");
});

test("链接：并发 bootstrap 只有最后一次生效，不留下旧 socket", async () => {
  const waiters = [];
  const listeners = new Set();
  const doc = {
    hidden: false,
    addEventListener(type, fn) { if (type === "visibilitychange") listeners.add(fn); },
    removeEventListener(type, fn) { if (type === "visibilitychange") listeners.delete(fn); },
  };
  const h = linkHarness({ doc, loadHistory: () => new Promise((resolve) => waiters.push(resolve)) });
  h.link.start();
  assert.equal(waiters.length, 1);
  doc.hidden = true;
  [...listeners].forEach((fn) => fn());
  doc.hidden = false;
  [...listeners].forEach((fn) => fn());
  assert.equal(waiters.length, 2);
  const page = { lines: [], cursor: { epoch: "e1", offset: 0 }, window: 10 };
  waiters[1](page);
  await h.flush();
  assert.equal(h.sockets.length, 1);
  waiters[0](page);
  await h.flush();
  assert.equal(h.sockets.length, 1, "过期的历史加载不再开第二只 socket");
  h.link.stop();
});

test("链接：一次成功恢复后 gap 预算重新开始，不会被以前的 transient gap 累计耗尽", async () => {
  const h = linkHarness({ historyPages: [
    { lines: [], cursor: { epoch: "e1", offset: 0 }, window: 10 },
  ] });
  h.link.start();
  await h.flush();
  h.sockets[0].open();
  h.sockets[0].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: true });
  await h.flush();
  assert.equal(h.events.gaps.at(-1).attempt, 1);

  // 下一次握手正常：预算复位。
  h.sockets[1].open();
  h.sockets[1].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: false });
  h.sockets[1].close();
  h.tickTimers();
  await h.flush();
  h.sockets[2].open();
  h.sockets[2].message({ type: "hello", scope: "lobby", lines: [], cursor: { epoch: "e1", offset: 0 }, gap: true });
  await h.flush();
  const last = h.events.gaps.at(-1);
  assert.equal(last.attempt, 1, "成功恢复后从第一次重试重新计数");
  assert.notEqual(last.exhausted, true, "不应因为几次相隔很久的 gap 直接判耗尽");
});
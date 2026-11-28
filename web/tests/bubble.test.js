/* bubble.test.js — seat-speech bubble watermark + teammate-zone CSS anchors
 * (node:test, zero deps).
 *
 * Covers two areas:
 * 1) Queue watermark: the first frame only seeds (never displays), keys dedupe, a
 *    batch queues in arrival order, same text under different keys shows twice each
 *    (per-entry 1s/3s timing lives in bubble-queue.test.js);
 * 2) practice-opponent game_agent say entries (match.chat {seat,text,t}): the first
 *    frame only seeds and never pops; only new non-human seat entries enter; a
 *    human's hand-typed say never shows a bubble.
 *
 * Run: cd web && node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pickNewMatchSays, matchSayKey, COACH_SEAT, createSpeechBubbleFeed, MATCH_SAY_MAX_AGE_MS } from "../shared/chat.js";
import { createBubbleQueue } from "../shared/bubble-queue.js";

/* ---------------- Queue watermark (seed / dedupe / order) ---------------- */

/** 不触发任何计时的气泡队列：只观察是否入队/是否被去重。 */
function memoryQueue() {
  const shown = [];
  const q = createBubbleQueue({
    now: () => 0,
    setTimer: () => 1,
    clearTimer: () => {},
    onShow: (item) => shown.push(item.key),
  });
  return { q, shown };
}

test("首帧播种：seed 记水位且不弹旧条目；同 key 再入队被去重", () => {
  const { q, shown } = memoryQueue();
  assert.equal(q.seed(["say:1", "say:2"]), 2, "播种返回新增条数");
  assert.equal(shown.length, 0, "首帧绝不自动弹历史气泡");
  assert.equal(q.enqueue({ key: "say:2", text: "旧" }), "duplicate");
  assert.equal(q.enqueue({ key: "say:3", text: "新" }), "queued");
  assert.deepEqual(shown, ["say:3"]);
});

test("同一批次的多条新条目：按到达顺序全部入队（不取最新、不合并）", () => {
  const { q, shown } = memoryQueue();
  q.seed(["say:1"]);
  ["say:3", "say:4"].forEach((key) => q.enqueue({ key, text: "x" }));
  assert.deepEqual(shown, ["say:3"], "首条立即展示");
  assert.deepEqual(q.pendingKeys(), ["say:4"], "后续条目排队，不被最新一条吞掉");
  assert.equal(q.enqueue({ key: "say:1", text: "x" }), "duplicate", "已播种的旧 key 不再入队");
});

test("相同内容不同 key：两条独立消息，各自入队（不误吞同文本新消息）", () => {
  const { q } = memoryQueue();
  assert.equal(q.enqueue({ key: "say:8", text: "好" }), "queued");
  assert.equal(q.enqueue({ key: "say:9", text: "好" }), "queued", "同文不同 key 是两条");
});

/* ---------------- practice 对手 say 水位（match.chat） ---------------- */

const PRACTICE = {
  id: "mp",
  mode_options: { mode: "bot", role: "teammate", difficulty: "advanced" },
  seats: [
    { kind: "human", name: "阿空" },
    { kind: "ai", name: "林夕" },
  ],
  me: 0,
};

test("match.chat 首帧旧 speech：只播种水位，pickNewMatchSays 不返回", () => {
  const oldChat = [{ seat: 1, text: "历史旧发言", t: 10, at: 1 }];
  const seeded = new Set(oldChat.map(matchSayKey));
  const { nextSeen, entries } = pickNewMatchSays(oldChat, seeded, {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.equal(entries.length, 0, "initial snapshot 不回放历史 speech");
  assert.equal(nextSeen.size, 1);
});

test("match.chat 新 say：仅陪练局非人类座位展示，人类手打 say 不弹", () => {
  const seeded = new Set([matchSayKey({ seat: 1, text: "旧", t: 10, at: 1 })]);
  const chat = [
    { seat: 1, text: "旧", t: 10, at: 1 },
    { seat: 0, text: "人类手打", t: 11, at: 2 },
    { seat: 1, text: "新发言", t: 12, at: 3 },
  ];
  const { entries } = pickNewMatchSays(chat, seeded, {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.deepEqual(
    entries.map((e) => e.text),
    ["新发言"],
    "只对手座位 say 弹；人类 say 不进气泡"
  );
});

test("match.chat：非陪练局（人设本人局）一律不弹对手 say（人设走自己的座位气泡）", () => {
  const seeded = new Set();
  const chat = [{ seat: 1, text: "对手发言", t: 1, at: 1 }];
  const { entries } = pickNewMatchSays(chat, seeded, {
    practice: false,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.equal(entries.length, 0);
});

test("match.chat 同版本帧（say 与落子原子共用 version）：新 say 仍被识别并展示", () => {
  // 后端契约：say 随落子原子追加，共用同一 version；前端水位按签名而非
  // version，同版本帧里的新条目必须照常进入。
  const seeded = new Set([matchSayKey({ seat: 1, text: "旧", t: 10, at: 1 })]);
  const chat = [
    { seat: 1, text: "旧", t: 10, at: 1 },
    { seat: 1, text: "原子随落子的 say", t: 20, at: 2 },
  ];
  const { entries } = pickNewMatchSays(chat, seeded, {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.deepEqual(entries.map((e) => e.text), ["原子随落子的 say"]);
});

test("match.chat 同 t 但 at 不同：签名区分（同一毫秒两条 say 不丢）", () => {
  const a = { seat: 1, text: "一", t: 20, at: 2 };
  const b = { seat: 1, text: "二", t: 20, at: 3 };
  assert.notEqual(matchSayKey(a), matchSayKey(b));
  const { entries } = pickNewMatchSays([a, b], new Set([matchSayKey(a)]), {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.deepEqual(entries.map((e) => e.text), ["二"]);
});

test("match.chat 缺 seat 字段的脏条目：签名可生成但不弹（无座位不展示）", () => {
  const { entries } = pickNewMatchSays([{ text: "无座位", t: 1 }], new Set(), {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
  });
  assert.equal(entries.length, 0);
});

test("match.chat allowSeat 拥有完整裁决权（收整条 say）：可按 by 标记放行代下宿主发言", () => {
  // 代下宿主的 say 按人类座位落库（by="host"）：旧实现里内置的人类座位
  // 过滤先于回调执行，这类条目永远被拒。新契约：allowSeat 是唯一裁决者，
  // 按条目的 by 标记精确放行，其余仍按座位身份拒绝。
  const seeded = new Set([matchSayKey({ seat: 1, text: "旧", t: 10, at: 1 })]);
  const chat = [
    { seat: 1, text: "旧", t: 10, at: 1 },
    { seat: 0, text: "人类手打", t: 11, at: 2 },
    { seat: 1, text: "对手新发言", t: 12, at: 3 },
    { seat: 0, text: "我替你守这里", t: 13, at: 4, by: "host" },
  ];
  const { entries } = pickNewMatchSays(chat, seeded, {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
    allowSeat: (seatIndex, seat, entry) =>
      (entry && entry.by === "host") ||
      (!!seat && seat.kind !== "human" && seatIndex !== 0),
  });
  assert.deepEqual(
    entries.map((e) => e.text),
    ["对手新发言", "我替你守这里"],
    "代下宿主发言（人类座位 + by=host）放行；人类手打 say 仍拒绝"
  );
});

/* ---------------- 气泡新鲜度：后台积压不重放 ---------------- */

test("match.chat 新鲜度闸门：过期条目推进水位但不返回；缺 t 不做年龄判断", () => {
  const now = PAGE_START + 300_000;
  const oldSay = { seat: 1, text: "旧", t: PAGE_START + 1_000, at: 1 };
  const freshSay = { seat: 1, text: "新", t: now - 1_000, at: 2 };
  const noTime = { seat: 1, text: "无时间", at: 3 };
  const { nextSeen, entries } = pickNewMatchSays([oldSay, freshSay, noTime], new Set(), {
    practice: true,
    seats: PRACTICE.seats,
    me: 0,
    now,
    maxAgeMs: MATCH_SAY_MAX_AGE_MS,
  });
  assert.deepEqual(entries.map((e) => e.text), ["新", "无时间"]);
  assert.equal(nextSeen.size, 3, "过期条目也推进水位，下次不再补播");
});

test("match.chat 后台积压：切回前台只弹新鲜 say，旧 say 不逐条重放", () => {
  const h = speechHarness();
  h.snapshot(); // 首帧播种
  h.advance(5 * 60_000); // 后台 5 分钟
  const backlog = [
    { ...MATCH_SAY, text: "五分钟前", t: h.serverNow() - 240_000, at: 1 },
    { ...MATCH_SAY, text: "四分钟前", t: h.serverNow() - 180_000, at: 2 },
    { ...MATCH_SAY, text: "刚刚", t: h.serverNow() - 1_000, at: 3 },
  ];
  h.snapshot(backlog);
  assert.deepEqual(h.keys(), [matchSayKey(backlog[2])], "只补播 20s 内的那条");
  h.snapshot(backlog);
  assert.deepEqual(h.keys(), [matchSayKey(backlog[2])], "同一批再次下发不重播");
});

test("气泡新鲜度按服务端时钟估计：浏览器墙钟偏差在锚定后不影响判断", () => {
  const serverStart = PAGE_START + 3_600_000; // 服务端比浏览器快 1 小时
  const h = speechHarness(serverStart, {
    // 真实浏览器墙钟：滞后服务端 1 小时（随访问时钟同步推进）。
    // 首帧 snapshot() 不带 updated_at 且 chat 为空，因此未触发兜底锚定；
    // 在调用 refill() 锚定前，直接退回 wallClock，10 分钟前的旧积压 (serverNow - 600s)
    // 在滞后 1h 的 wallClock 看来是“未来” (wallClock - t < 0 <= 20s) 而被误放行。
    wallClockAt: (elapsedMs) => PAGE_START + elapsedMs,
  });
  h.snapshot();
  // 锚定前：10 分钟前的服务端积压在落后的浏览器墙钟看来仍“未过期”，会被误放行
  // （此帧到达后 matchServerStamp 会用 preAnchorStale.t 兜底，但偏移被它自身锁在 -600s；
  // 随后 h.refill() 传入权威 serverNowMs = serverNow() 将 clockSkewMs 修正到精确服务端时间）
  const preAnchorStale = { seat: 1, by: "host", text: "锚定前旧积压", t: h.serverNow() - 600_000, at: 1 };
  h.snapshot([preAnchorStale]);
  assert.deepEqual(h.keys(), [matchSayKey(preAnchorStale)], "未锚定时退回浏览器墙钟");

  // 面板刷新带回 serverNowMs: serverNow()（即使本批无回执）→ 修正并锚定权威服务端时钟偏移
  h.refill();
  h.advance(5 * 60_000);
  const backlog = { seat: 1, by: "host", text: "积压", t: h.serverNow() - 240_000, at: 2 };
  const fresh = { seat: 1, by: "host", text: "刚刚", t: h.serverNow() - 2_000, at: 3 };
  h.snapshot([preAnchorStale, backlog, fresh]);
  assert.deepEqual(
    h.keys(),
    [matchSayKey(preAnchorStale), matchSayKey(fresh)],
    "锚定后按服务端时钟剔除 240s 积压，只放行 2s 内的新鲜 say"
  );
});

test("未锚定时不用本批 say/快照时间自锚：最新 say 的年龄不会被算成 0 而重放积压", () => {
  // 回归：曾把快照里的 updated_at / log.t / chat.t 最大值当作「服务端此刻」
  // 锚定 clockSkewMs。这样本批最新一条积压 say 的估算年龄恒为 0，切回前台时
  // 仍会被当成新发言补播。现在只有 /chat 的权威 server_now_ms 才锚定。
  const h = speechHarness(PAGE_START); // wallClock == 服务端时钟，无偏差
  h.snapshot(); // 首帧空棋盘：seeding + 无时间戳，不产生锚点
  h.advance(10 * 60_000); // 后台 10 分钟
  const staleSay = {
    seat: 1, by: "host", text: "九分钟前的积压",
    t: h.serverNow() - 540_000, at: 1,
  };
  // 快照自身携带同样的服务端时间戳；旧实现会拿它自锚，使 age=0 并补播
  h.snapshot([staleSay], { ...PRACTICE, updated_at: staleSay.t });
  assert.deepEqual(h.keys(), [], "未锚定时退回浏览器墙钟：540s 前的 say 必须过期");

  // 同一批里的新鲜 say 仍按浏览器墙钟正常弹出
  const fresh = { seat: 1, by: "host", text: "刚刚", t: h.serverNow() - 1_000, at: 2 };
  h.snapshot([staleSay, fresh], { ...PRACTICE, updated_at: fresh.t });
  assert.deepEqual(h.keys(), [matchSayKey(fresh)]);
});

/* ---------------- match.js wiring: one bubble per seat queue ---------------- */

const PAGE_START = 1_776_000_000_000;
const COACH_REPLY = { id: "42", ts: PAGE_START + 100, text: "Same line", speech_source: "coach_reply" };
const MATCH_SAY = { seat: 0, by: "host", text: "Same line", t: PAGE_START + 100, at: 1 };
const MIRROR = { ...COACH_REPLY, id: "15", speech_source: "match_say" };

function speechHarness(serverStartedAt = PAGE_START, { wallClockAt = null } = {}) {
  const seats = new Map();
  const pageStartedAt = 250;
  let now = pageStartedAt;
  const serverNow = () => serverStartedAt + (now - pageStartedAt);
  const wallClock = typeof wallClockAt === "function"
    ? () => wallClockAt(now - pageStartedAt)
    : serverNow;
  const feed = createSpeechBubbleFeed({
    now: () => now,
    pageStartedAt,
    wallClock,
    enqueue(seat, text, key) {
      if (!seats.has(seat)) seats.set(seat, memoryQueue());
      seats.get(seat).q.enqueue({ key, text });
    },
    reset() {
      seats.forEach(({ q }) => q.dispose());
      seats.clear();
    },
  });
  return {
    ...feed,
    advance: (ms) => { now += ms; },
    serverNow,
    snapshot: (chat = [], match = PRACTICE) => feed.applyMatch({ ...match, chat }),
    frame: (row = COACH_REPLY) => feed.applyFrame({ type: "agent_message", ...row }),
    refill: (...rows) => feed.applyBackfill({
      rows: rows.map((row) => ({ role: "agent", ...row })),
      serverNowMs: serverNow(),
    }),
    keys: (seat = COACH_SEAT) => {
      const state = seats.get(seat);
      return state ? [...state.shown, ...state.q.pendingKeys()] : [];
    },
  };
}

for (const mirrorFirst of [true, false]) {
  test(`Match.chat owns the bubble even after truncation (${mirrorFirst ? "mirror first" : "say first"})`, () => {
    const h = speechHarness();
    const fullTextMirror = { ...MIRROR, text: "x".repeat(300) };
    const truncatedSay = { ...MATCH_SAY, text: fullTextMirror.text.slice(0, 280) };
    h.snapshot();
    h.advance(1_000);
    if (mirrorFirst) {
      h.frame(fullTextMirror);
      h.refill(fullTextMirror);
      assert.deepEqual(h.keys(), [], "no authoritative say has arrived yet");
    }
    h.snapshot([truncatedSay]);
    h.snapshot([]);
    h.frame(fullTextMirror);
    h.refill(fullTextMirror);
    assert.deepEqual(h.keys(), [matchSayKey(truncatedSay)]);
  });
}

test("truncated or historical Match.chat says never play via a mirror", () => {
  const h = speechHarness();
  h.snapshot([MATCH_SAY]);
  h.snapshot([]);
  h.snapshot([MATCH_SAY]);
  h.advance(1_000);
  h.frame(MIRROR);
  h.refill(MIRROR);
  assert.deepEqual(h.keys(), []);
});

test("independent identical replies and Match.chat says each get a queue slot", () => {
  const h = speechHarness();
  h.snapshot();
  h.frame();
  h.snapshot([MATCH_SAY, { ...MATCH_SAY, at: 2 }]);
  h.frame({ ...COACH_REPLY, id: "43" });
  h.frame({ ...COACH_REPLY, id: undefined });
  h.frame({ ...COACH_REPLY, id: undefined });
  assert.deepEqual(h.keys(), ["coach:42", matchSayKey(MATCH_SAY), matchSayKey({ ...MATCH_SAY, at: 2 }),
    "coach:43", "coach-anon:1", "coach-anon:2"]);
});

test("non-coach, player, game_agent, and legacy conversation traffic do not bubble on the coach seat", () => {
  const h = speechHarness();
  const player = { ...PRACTICE, id: "player-mode", mode_options: { nori_role: "player" } };
  h.advance(1_000);
  h.frame();
  h.snapshot([], player);
  h.frame();
  h.refill(COACH_REPLY);
  assert.deepEqual(h.keys(), []);
  h.snapshot();
  h.frame({ ...COACH_REPLY, type: "chat_message", role: "player" });
  h.frame({ ...MIRROR, type: "chat_message", role: "agent", uid: "game_agent" });
  h.frame({ ...COACH_REPLY, speech_source: undefined });
  h.refill({ ...COACH_REPLY, role: "player" }, { ...COACH_REPLY, speech_source: "", uid: "game_agent" });
  h.snapshot([{ ...MATCH_SAY, by: undefined, seat: 0 }]);
  const opponent = { ...MATCH_SAY, by: undefined, seat: 1 };
  h.snapshot([opponent]);
  assert.deepEqual(h.keys(), []);
  assert.deepEqual(h.keys(1), [matchSayKey(opponent)], "game_agent's actual Match.chat say stays on its own seat");
});

for (const { skewMs, wsFirst } of [{ skewMs: 60_000, wsFirst: true }, { skewMs: -60_000, wsFirst: false }]) {
  test(`recent persisted replies recover once with the server clock ${skewMs > 0 ? "ahead of" : "behind"} the browser (${wsFirst ? "WS first" : "backfill first"})`, () => {
    const serverStartedAt = Date.now() + skewMs;
    const h = speechHarness(serverStartedAt);
    h.snapshot();
    h.advance(15_000);
    const latest = { ...COACH_REPLY, ts: serverStartedAt + 14_900 };
    const boundary = { ...latest, id: "boundary", ts: serverStartedAt + 5_000 };
    if (wsFirst) h.frame(latest);
    h.refill({ ...latest, id: "older", ts: serverStartedAt + 4_999 }, boundary, latest,
      { ...latest, id: "future", ts: serverStartedAt + 15_001 }, { ...latest, id: undefined });
    h.frame(latest);
    h.refill(latest, boundary);
    assert.deepEqual(h.keys(), wsFirst ? ["coach:42", "coach:boundary"] : ["coach:boundary", "coach:42"]);
  });
}

test("missing or invalid server timestamps prevent replay but not live replies", () => {
  const h = speechHarness();
  h.snapshot();
  h.advance(1_000);
  const rows = [{ ...COACH_REPLY, role: "agent" }];
  h.applyBackfill({ rows });
  for (const serverNowMs of [null, NaN, Infinity, 0, -1, PAGE_START + 1_000.5, String(PAGE_START + 1_000)]) {
    h.applyBackfill({ rows, serverNowMs });
  }
  assert.deepEqual(h.keys(), []);
  h.frame();
  assert.deepEqual(h.keys(), ["coach:42"]);
});

test("a page never replays pre-navigation replies and ignores late work after disposal", () => {
  const h = speechHarness();
  h.snapshot();
  h.advance(1_000);
  h.refill({ ...COACH_REPLY, id: "before", ts: PAGE_START - 1 }, { ...COACH_REPLY, ts: PAGE_START });
  assert.deepEqual(h.keys(), ["coach:42"], "the exact page-start timestamp is eligible");
  h.dispose();
  h.snapshot();
  h.snapshot([MATCH_SAY]);
  h.frame();
  h.refill(COACH_REPLY);
  assert.deepEqual(h.keys(), []);
});

/* Normalise line endings before source-text assertions: multi-line regexes must not
 * depend on LF, or a CRLF checkout fails spuriously. */
const matchSrc = fs
  .readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "match.js"), "utf8")
  .replace(/\r\n/g, "\n");

test("match.js：没有宿主聊天输入/SSE（旁白走插件 notice 通道，页面只读气泡）", () => {
  assert.doesNotMatch(matchSrc, /chat-form|chat-text|chat-send|sendChatMessage|NoriStream/, "不得保留聊天输入与 SSE");
  assert.doesNotMatch(matchSrc, /fetchWebchatConfig|webchat\/chat/, "不得调用宿主 webchat 接口");
  assert.match(matchSrc, /initUiConfig\(\)/, "ui-config 仍按局拉取（气泡上限/只读/人设名）");
});

test("match.js wires mounted seat bubbles, WS frames, and the existing onLive refresh into the feed", () => {
  assert.match(matchSrc, /renderMateZone\(match\);\s+speechFeed\.applyMatch\(match\)/);
  assert.match(matchSrc, /enqueue: showSeatSays, reset: hideAllSeatBubbles/);
  assert.match(matchSrc, /onAgentMessage: \(frame\) => \{[\s\S]*?speechFeed\.applyFrame\(frame\)/);
  assert.match(matchSrc, /const pageStartedAt = performance\.now\(\);/);
  assert.match(matchSrc, /onLive: async \(\) => \{[\s\S]*?const backfill = await panel\.refresh\(\);\s+if \(chatWin === panel\) speechFeed\.applyBackfill\(backfill\)/);
  assert.match(matchSrc, /function disposeChat\(\) \{[\s\S]*?speechFeed\.dispose\(\)/);
  assert.match(matchSrc, /addEventListener\("pagehide", disposeChat\)/);
});

/* ---------------- app.css：合法注释 + 头像锚点 / 375 边界 ---------------- */

const css = fs
  .readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "app.css"), "utf8")
  .replace(/\r\n/g, "\n");

test("app.css 无 CSS 非法 `//` 行注释（旧缺陷会丢弃后续规则）", () => {
  const illegal = css
    .split("\n")
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => line.startsWith("//"));
  assert.deepEqual(illegal, [], "发现 // 行注释会导致 CSS 解析丢弃规则");
});

test("队友区头像包裹层实际声明 position:relative（气泡锚点）", () => {
  const m = css.match(/\.mate-avatar-wrap\s*\{([^}]*)\}/);
  assert.ok(m, "缺少 .mate-avatar-wrap 规则");
  assert.match(m[1], /position\s*:\s*relative/, "气泡必须锚在头像包裹层上");
});

test("375 档队友气泡有视口内宽度上限（头像右侧、不越界）", () => {
  assert.match(
    css,
    /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\.mate-zone\s+\.seat-bubble\s*\{[\s\S]*?left\s*:\s*calc\(100%\s*\+\s*10px\)[\s\S]*?max-width\s*:\s*min\(260px,\s*calc\(100vw\s*-\s*104px\)\)/,
    "375 档必须收敛气泡宽度并保持头像右缘锚点"
  );
});

test("375 档纯文本气泡垂直居中（不为空媒体区预留高度，尾巴仍指头像）", () => {
  assert.match(
    css,
    /\.seat-bubble:not\(\.rival-bubble\)\.show:has\(\.seat-bubble-media:empty\)\s*\{[^}]*top\s*:\s*50%[^}]*translateY\(-50%\)/,
    "纯文本气泡应以头像中轴对齐，避免窄屏向上溢出顶栏"
  );
});

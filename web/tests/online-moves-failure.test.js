/* online-moves-failure.test.js — 走子日志的**失败面**行为（假 DOM + 假 fetch）。
 *
 * 锁三件事（对应 Pass 3 门禁裁决）：
 * 1) 瞬时失败（网络 / 5xx / 503 / 网关 HTML 页）不得演变成请求风暴：每一版只自动
 *    尝试一次，失败进入 15s 退避；窗口内同一帧反复重绘不再发请求；窗口到期用
 *    **同一游标**续拉（不丢行），房间静止（帧不变）也靠轮询补上；窗口内的重试
 *    只来自面板按钮。
 * 2) 旧服务端（404/405/501/unsupported_command/text-plain 404 的 remote_protocol）
 *    会话级 markUnsupported("moves")，之后不再请求。
 * 3) 403/409 只记本房 moveDenied（不封全局能力）：换一间房当玩家仍然能拉。
 *
 * 回归探针：把 loadMoveHistory 的 finally 里 `ONLINE.moveVersion = target` 删掉，
 * 第 1 个用例会立刻变红（同一版本被反复重试）。
 *
 * Run: cd web && node --test tests/online-moves-failure.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 房间一律从共享层归一（与生产同一条路径）：normalizeRoom 会补齐 participants/
// occupants/chat 等字段，测试里手搓对象容易漏掉它们。
import { normalizeRoom } from "../shared/online.js";

const hubUrl = new URL("../online-hub.js", import.meta.url);
const source = readFileSync(hubUrl, "utf8").replace(/from "(\.\/[^"\n]+)"/g,
  (_, path) => `from "${new URL(path, hubUrl)}"`);

const ROOM = "abcdefghijklmnop";
const OTHER = "ponmlkjihgfedcba";
const HUMAN = { identity_id: "id_human", display: "阿空", kind: "human", avatar_url: "" };
const AGENT = { identity_id: "id_agent", display: "搭档", kind: "agent", avatar_url: "" };

/* ---------------- 假 DOM ---------------- */

function makeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    attributes: {},
    className: "",
    value: "",
    disabled: false,
    title: "",
    _text: "",
    set textContent(value) {
      el._text = String(value == null ? "" : value);
      if (!el._text) el.children = [];
    },
    get textContent() {
      return el._text + el.children.map((child) => child.textContent ?? "").join(" ");
    },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return el.attributes[name] ?? null; },
    hasAttribute(name) { return el.attributes[name] != null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    fire(type) { return listeners.get(type)?.(); },
    appendChild(node) { node.parent = el; el.children.push(node); return node; },
    prepend(node) { node.parent = el; el.children.unshift(node); },
    insertBefore(node, ref) {
      node.parent = el;
      const at = Math.max(0, el.children.indexOf(ref));
      el.children.splice(at, 0, node);
    },
    remove() {
      if (!el.parent) return;
      el.parent.children = el.parent.children.filter((child) => child !== el);
      el.parent = null;
    },
    contains(node) { return node === el || el.children.includes(node); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
    focus() {},
    get isConnected() { return true; },
    get firstChild() { return el.children[0] ?? null; },
    get firstElementChild() { return el.children[0] ?? null; },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on = !classes.has(name)) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  return el;
}

/* ---------------- 假 fetch：按队伍回包 ---------------- */

function reply(status, body) {
  return { ok: status === 200, status, json: async () => body };
}

let harnessSeq = 0;

async function setup(t, handler) {
  const card = makeElement("details");
  const hiddenPanel = makeElement("div");
  hiddenPanel.classList.add("hidden");
  const nodes = {
    online: card,
    "panel-online": hiddenPanel,
    // 大厅/房间宿主：renderHall 得先把这些槽位找齐才会往下画（轮询侧回归用）。
    "online-hall": makeElement("section"),
    "online-lobby": makeElement("div"),
    "online-room": makeElement("div"),
    "hall-title": makeElement("h2"),
    "hall-count": makeElement("p"),
  };
  const document = {
    body: makeElement("body"),
    head: makeElement("head"),
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ tagName: "#text", textContent: String(text), children: [] }),
    getElementById: (id) => nodes[id] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  globalThis.document = document;
  globalThis.window = { confirm: () => true };
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete globalThis.localStorage;
  });

  // 只钉住长定时器（退避提示等），fetch 的 abort 计时器照常——但它们不会被触发。
  t.mock.method(globalThis, "setTimeout", () => 1);
  t.mock.method(globalThis, "clearTimeout", () => {});

  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), body });
    if (String(url).includes("/online/command") && body?.type === "room.move.history") {
      return handler(body, calls);
    }
    // 其余请求（含兜底 GET /online）一律给“空但合法”的状态，避免噪声。
    return reply(200, { ok: true, data: { configured: true, connected: true } });
  });

  // 每个用例一份全新模块实例（data URL 相同会被 ESM 缓存，用注释区分）。
  harnessSeq += 1;
  const code = `${source}\nstartRoomChatLink = () => {}; startLobbyChatLink = () => {};\nexport { ONLINE, renderRoom, renderHall, loadMoveHistory, roomContext, capability, pollMoveLog };\n// case-${harnessSeq}`;
  const hub = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

  const moveCalls = () => calls.filter((call) => call.body?.type === "room.move.history")
    .map((call) => call.body.payload?.since);
  const wire = (over = {}) => ({
    room_id: ROOM, kind: "gomoku", status: "playing", version: 7, seq: 20,
    viewer_role: "player", seat: 0, chair_epoch: 2, host_identity: HUMAN.identity_id,
    chairs: [
      { seat: 0, occupied: true, ready: true, profile: HUMAN },
      { seat: 1, occupied: true, ready: true, profile: AGENT },
    ],
    view: { size: 15, toPlay: 1, cells: [] },
    turn: { seat: 0, turn_id: 3, deadline: 0, phase: "active" },
    chat: { seq: 0, events: [], truncated: false },
    ...over,
  });
  const room = (over = {}) => normalizeRoom(wire(over));
  hub.ONLINE.data = {
    configured: true, connected: true, writable: true, base_url: "https://lobby.example",
    profiles: { human: HUMAN, agent: AGENT },
    lobby: null, agentRoom: null, spectatorRoom: null,
    installationSeatedRooms: [],
    capabilities: { moves: null },
    room: room(),
  };
  hub.ONLINE.unsupported = {};
  return { hub, calls, moveCalls, room, flush };
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const slot = () => makeElement("div");

test("观战终局补拉决胜手，棋盘仍不可操作", async (t) => {
  const env = await setup(t, () => reply(200, { ok: true, data: {
    moves: [{ seq: 7, seat: 0, action: "move", move: "H8", t: 1764000000000 }], next: 7, truncated: false,
  } }));
  const { hub, room, moveCalls } = env;
  const watched = room({ viewer_role: "spectator", seat: null, chair_epoch: null, status: "settled" });
  hub.ONLINE.data.room = null;
  hub.ONLINE.data.spectatorRoom = watched;
  hub.renderRoom(slot(), watched);
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  assert.equal(hub.ONLINE.moveLog[0].move, "H8");
  assert.equal(hub.ONLINE.roomShell.watch, true);
});

/* ---------------- 1) 瞬时失败：每版一次 + 退避，不风暴、不丢行 ---------------- */

test("5xx：每一版只自动尝试一次，失败进 15s 退避，窗口内重绘不再发请求", async (t) => {
  const env = await setup(t, () => reply(503, { ok: false, code: "remote_unavailable", error: "上游不可用" }));
  const { hub, moveCalls, room } = env;
  const view = slot();

  hub.renderRoom(view, room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0], "进房自动拉一页（since=0）");
  assert.ok(hub.ONLINE.moveRetryAt > Date.now(), "瞬时失败进入退避窗口");
  assert.equal(hub.ONLINE.moveVersion, 7, "无论成败都记为「这一版尝试过」");
  assert.equal(hub.ONLINE.unsupported.moves, undefined, "5xx 不等于「没有这个能力」");

  // 同一版本、不同帧（seq 变了 → UI 签名变了 → 真的重绘）也不得再发。
  hub.ONLINE.data.room = room({ seq: 21 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  await env.flush();
  // 帧没变（renderRoom 提早返回）时，轮询路径同样不得再发。
  hub.renderRoom(view, hub.ONLINE.data.room);
  hub.pollMoveLog();
  await env.flush();
  assert.deepEqual(moveCalls(), [0], `退避窗口内不得重复请求：${JSON.stringify(moveCalls())}`);

  // 窗口到期：房间静止（帧不变、不 bump seq）也要用同一游标续拉（不跳行），
  // 且只补这一次。旧实现只在 renderRoom 真的重绘时才补拉，这里会一行都不补。
  hub.ONLINE.moveRetryAt = Date.now() - 1;
  hub.renderRoom(view, hub.ONLINE.data.room);
  await env.flush();
  assert.deepEqual(moveCalls(), [0], "帧不变时 renderRoom 本身不补拉（提早返回）");
  hub.pollMoveLog();
  await env.flush();
  assert.deepEqual(moveCalls(), [0, 0], "退避到期后同 since 续拉，绝不留空洞");
  assert.ok(hub.ONLINE.moveRetryAt > Date.now(), "再次失败重新进入退避");
});

test("5xx：面板按钮可以立刻重试（不受退避窗口限制）", async (t) => {
  const env = await setup(t, () => reply(500, { ok: false, error: "boom" }));
  const { hub, moveCalls } = env;
  await hub.loadMoveHistory(hub.ONLINE.data.room, { auto: true, version: 7 });
  assert.deepEqual(moveCalls(), [0]);
  assert.ok(hub.ONLINE.moveRetryAt > Date.now());
  // 用户点「载入对局记录」：手动重试不看退避窗口。
  await hub.loadMoveHistory(hub.ONLINE.data.room);
  assert.deepEqual(moveCalls(), [0, 0]);
});

test("5xx 之后版本前进：新版本可以再试（不因上一次失败卡死）", async (t) => {
  const env = await setup(t, () => reply(502, { ok: false, code: "remote_unavailable", error: "坏网关" }));
  const { hub, moveCalls, room } = env;
  const view = slot();
  hub.renderRoom(view, room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  // 对手落了一手：version 前进 → 允许一次新的自动尝试（仍受 moveBusy/退避状态约束）。
  hub.ONLINE.data.room = room({ version: 8, seq: 24 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  await env.flush();
  assert.deepEqual(moveCalls(), [0, 0], "新版本用当前游标再试一次");
  assert.equal(hub.ONLINE.moveVersion, 8);
});

/* ---------------- 2) 畸形信封 / 旧服务端：会话级无能力 ---------------- */

test("轮询渲染在 renderHall 之后补拉记录（静止房间的重试靠这句接线）", () => {
  const js = readFileSync(hubUrl, "utf8");
  const start = js.indexOf("function renderOnline()");
  assert.ok(start > 0, "renderOnline 必须存在");
  const body = js.slice(start, js.indexOf("/* ---------------- 命令 ---------------- */", start));
  const hallAt = body.indexOf("renderHall()");
  const pollAt = body.indexOf("pollMoveLog()");
  assert.ok(hallAt > 0, "renderOnline 必须调用 renderHall");
  assert.ok(pollAt > hallAt, "renderOnline 必须在 renderHall 之后调用 pollMoveLog，否则静止房间永远不重试");
});

test("网关 HTML 页（502 remote_protocol）：瞬时失败，不封能力，退避后同游标续拉", async (t) => {
  const env = await setup(t, () => reply(502, { ok: false, code: "remote_protocol", error: "上游回包不是走子页" }));
  const { hub, moveCalls, room } = env;
  const view = slot();
  hub.renderRoom(view, room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  assert.equal(hub.ONLINE.unsupported.moves, undefined, "一次网关抖动不得封掉整会话的对局记录");
  assert.equal(hub.capability("moves"), true);
  assert.ok(hub.ONLINE.moveRetryAt > Date.now(), "按瞬时失败进入退避");
  assert.equal(hub.ONLINE.moveVersion, 7);

  // 退避到期：房间静止也能用同一游标续拉（不跳行、不重复）。
  hub.ONLINE.moveRetryAt = Date.now() - 1;
  hub.pollMoveLog();
  await env.flush();
  assert.deepEqual(moveCalls(), [0, 0], "同 since 重试，缺的行补回来");
  assert.equal(hub.ONLINE.unsupported.moves, undefined);
});

test("旧服务端 text/plain 404（remote_protocol + 404）：会话级无能力，之后不再请求", async (t) => {
  const env = await setup(t, () => reply(404, { ok: false, code: "remote_protocol", error: "<html>not found</html>" }));
  const { hub, moveCalls, room } = env;
  const view = slot();
  hub.renderRoom(view, room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  assert.equal(hub.ONLINE.unsupported.moves, true, "旧权威没有这个端点：404 仍判无能力");
  assert.equal(hub.ONLINE.moveRetryAt, 0, "无能力不进退避");
  assert.equal(hub.capability("moves"), false);

  // 之后同房、换房、轮询都不再请求。
  hub.pollMoveLog();
  hub.ONLINE.data.room = room({ room_id: OTHER, version: 9, seq: 25 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  hub.pollMoveLog();
  await env.flush();
  assert.deepEqual(moveCalls(), [0], "能力位是会话级：不再打服务端");
});

test("旧服务端（404/405/501/unsupported_command）：同样会话级收起，不进退避", async (t) => {
  const cases = [
    () => reply(404, { ok: false, error: "unknown command" }),
    () => reply(405, { ok: false, error: "method not allowed" }),
    () => reply(501, { ok: false, error: "not implemented" }),
    () => reply(400, { ok: false, code: "unsupported_command", error: "unsupported" }),
  ];
  for (const handler of cases) {
    const env = await setup(t, handler);
    const view = slot();
    env.hub.renderRoom(view, env.room());
    await env.flush();
    assert.deepEqual(env.moveCalls(), [0]);
    assert.equal(env.hub.ONLINE.unsupported.moves, true);
    assert.equal(env.hub.ONLINE.moveRetryAt, 0);
  }
});

/* ---------------- 3) 403/409：只记本房，不封全局 ---------------- */

test("403：只记本房 moveDenied，换一间房当玩家仍然能拉", async (t) => {
  const env = await setup(t, (body) => (
    body.room === ROOM
      ? reply(403, { ok: false, code: "forbidden", error: "观战不可用" })
      : reply(200, { ok: true, data: { moves: [{ seq: 2, seat: 0, action: "move", move: "H8", t: 100 }], next: 2, truncated: false } })
  ));
  const { hub, moveCalls, room } = env;
  const view = slot();
  hub.renderRoom(view, room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  assert.equal(hub.ONLINE.moveDenied, ROOM, "拒绝只落在这一间房");
  assert.equal(hub.ONLINE.unsupported.moves, undefined, "403 不得封全局能力（换房仍要能看日志）");
  assert.equal(hub.capability("moves"), true);
  assert.equal(hub.ONLINE.moveRetryAt, 0);

  // 同一间房：不再自动请求（服务端已明确拒绝）。
  hub.ONLINE.data.room = room({ seq: 26 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  await env.flush();
  assert.deepEqual(moveCalls(), [0], "本房拒绝后不再自动打");

  // 换一间房（玩家视角）：能力没被封，照常拉。
  hub.ONLINE.data.room = room({ room_id: OTHER, version: 3, seq: 27 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  await env.flush();
  assert.deepEqual(moveCalls(), [0, 0], "换房后玩家视角仍能拉记录");
  assert.equal(hub.ONLINE.moveRoom, OTHER);
  assert.deepEqual(hub.ONLINE.moveRows.map((row) => row.seq), [2]);
});

test("409：同样只记本房拒绝，不进退避也不封能力", async (t) => {
  const env = await setup(t, () => reply(409, { ok: false, code: "stale_turn", error: "state changed" }));
  const { hub, moveCalls, room } = env;
  hub.renderRoom(slot(), room());
  await env.flush();
  assert.deepEqual(moveCalls(), [0]);
  assert.equal(hub.ONLINE.moveDenied, ROOM);
  assert.equal(hub.ONLINE.unsupported.moves, undefined);
  assert.equal(hub.ONLINE.moveRetryAt, 0);
});

/* ---------------- 4) 成功路径：游标/写回 ---------------- */

test("成功分页：next 当 since 续拉、truncated 停下、写回房间投影", async (t) => {
  const env = await setup(t, (body) => {
    const since = body.payload?.since ?? 0;
    if (since === 0) {
      return reply(200, { ok: true, data: { moves: [{ seq: 2, seat: 0, action: "move", move: "H8", t: 100 }], next: 2, truncated: true } });
    }
    return reply(200, { ok: true, data: { moves: [{ seq: 3, seat: 1, action: "move", move: "G7", t: 106 }], next: 3, truncated: false } });
  });
  const { hub, moveCalls } = env;
  const view = slot();
  // 生产里 renderRoom 收到的就是 ONLINE.data.room 自己（写回目标一致）。
  const current = hub.ONLINE.data.room;
  hub.renderRoom(view, current);
  await env.flush();
  assert.deepEqual(moveCalls(), [0, 2], "第二页用服务端返回的 next 当 since");
  assert.deepEqual(hub.ONLINE.moveRows.map((row) => row.seq), [2, 3]);
  assert.deepEqual(hub.ONLINE.moveLog.map((row) => row.move), ["H8", "G7"]);
  assert.equal(hub.ONLINE.moveTruncated, false);
  assert.equal(hub.ONLINE.moveRetryAt, 0);
  assert.equal(hub.ONLINE.moveVersion, 7);
  // best-effort 写回：当前房间投影也带着累积结果（回退链可用）。
  assert.deepEqual(hub.ONLINE.data.room.log, hub.ONLINE.moveLog);
  assert.equal(hub.ONLINE.data.room.logNext, 3);
  assert.equal(hub.ONLINE.data.room.logTruncated, false);
});

/* ---------------- 5) 拉取在途的副作用面 ---------------- */

test("拉记录在途：棋盘/认输不 busy（只看 moveBusy），日志面板自己说「载入中…」", async (t) => {
  // 卡住记录请求，把「在途」这段时间本身拿来断言。
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const env = await setup(t, async () => {
    await gate;
    return reply(200, { ok: true, data: { moves: [], next: 0, truncated: false } });
  });
  const { hub, room } = env;
  const view = slot();
  hub.renderRoom(view, room());
  await env.flush();
  assert.equal(hub.ONLINE.logBusy, true, "记录拉取在途");
  assert.equal(hub.ONLINE.moveBusy, false, "拉记录不是写命令");

  // 帧推进（对手落子 → 真的重绘）：棋盘与认输按钮必须照常可用。
  hub.ONLINE.data.room = room({ seq: 30 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  const resignBtn = hub.ONLINE.roomShell.actionRow.children.find((node) => node.id === "online-resign");
  assert.ok(resignBtn, "进行中的对局要留下认输按钮");
  assert.equal(resignBtn.disabled, false, "拉记录期间认输按钮不得被锁");
  assert.equal(resignBtn.textContent, "认输");
  // 日志面板自己的载入态仍然工作（这把锁是 logBusy 的）。
  const more = hub.ONLINE.roomShell.logMore;
  assert.equal(more.disabled, true);
  assert.equal(more.textContent, "载入中…");

  // 写命令才开始锁棋盘与认输按钮。
  hub.ONLINE.moveBusy = true;
  hub.ONLINE.data.room = room({ seq: 31 });
  hub.renderRoom(view, hub.ONLINE.data.room);
  const locked = hub.ONLINE.roomShell.actionRow.children.find((node) => node.id === "online-resign");
  assert.equal(locked.disabled, true);
  assert.equal(locked.textContent, "认输中…");
  hub.ONLINE.moveBusy = false;

  release();
  await env.flush();
  assert.equal(hub.ONLINE.logBusy, false, "拉完必须放锁");
});

test("房间视图静止轮询不再清媒体缓存（节点身份不变）", async (t) => {
  // 与 online-hub 走同一条 import 链（shared/online-core → lobby-media?v=…），
  // 才能共享同一份节点缓存。
  const lobbyMediaHref = readFileSync(new URL("../shared/online-core.js", import.meta.url), "utf8")
    .match(/\.\.\/lobby-media\.js\?v=([^"']+)/)[1];
  const { mountLobbyMedia } = await import(`../lobby-media.js?v=${lobbyMediaHref}`);

  const env = await setup(t, () => reply(200, { ok: true, data: { moves: [], next: 0 } }));
  const { hub } = env;
  // 这个用例只关心轮询对媒体缓存的副作用：不挂棋盘（没有走子可取），
  // 免得补拉的渲染把面板切走。
  hub.ONLINE.data.room = env.room({ view: null });
  const media = { kind: "image", media_id: "a1b2c3d4".repeat(8) };
  const opts = { baseUrl: "https://lobby.example", title: "照片", key: "m-1" };

  // 第一次进房是真正的视图切换：允许清一次（旧大厅节点不跨视图复用）。
  hub.renderHall();
  const first = mountLobbyMedia(media, opts);
  assert.ok(first, "合法附件要挂出节点");

  // 之后每 3 秒一次的轮询是同一视图：缓存与节点必须原样保留。
  hub.renderHall();
  hub.renderHall();
  assert.equal(mountLobbyMedia(media, opts), first, "轮询清掉了媒体缓存：图片会重建、语音芯片会失联");

  // 换一间房才是真切换：这时清缓存是对的。
  hub.ONLINE.data.room = env.room({ room_id: OTHER, version: 9, view: null });
  hub.renderHall();
  assert.notEqual(mountLobbyMedia(media, opts), first, "换房后不得复用上一间的节点");
});

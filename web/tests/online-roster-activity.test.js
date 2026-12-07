/* online-roster-activity.test.js — roster "xxx 游戏中" status and watch entry.
 *
 * The server attaches activity to a public profile only for a public,
 * spectatable, currently-playing room; the frozen shared normalizer (identical
 * to Nori) drops unknown keys, so the Kira adapter re-attaches them after it.
 * This locks:
 * 1) activity accepts only the strict {room_id, kind, status:"playing"} shape;
 * 2) after normalization it lands on the matching identity_id only — never on
 *    waiting rooms, private room ids, or malformed rows;
 * 3) the roster row renders it as its own button that reuses
 *    spectateRoom(roomId) and never bubbles into "@mention"; without activity
 *    no watch entry appears at all.
 *
 * 与 online-lobby-chat-sheet.test.js 同一套做法：把 online-hub.js 的 import /
 * export 剥掉，在 runInNewContext 里配一份最小 DOM；两个新模块是真实 ES 模块，
 * 这里直接 import 命名空间再注入沙箱，纯函数则直接调用，不复制一份实现。
 *
 * Run: cd web && node --test tests/online-roster-activity.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import * as online from "../shared/online-core.js";
import * as roster from "../online-roster-activity.js";
import { GAME_NAMES } from "../shared/matches.js";

const { normalizeActivity, withRosterActivity } = roster;

const ROOM = "aaaabbbbccccdddd";
const ROOM2 = "eeeeffffgggghhhh";
const UID = "id_AAAAAAAAAAAAAAAAAAAAAA";

const source = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
const hub = source.replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "");

const rawState = (activity) => ({
  configured: true,
  connected: true,
  writable: true,
  profiles: { human: null, agent: null },
  lobby: {
    roster: [{ identity_id: UID, kind: "human", display: "小林", activity }],
    rooms: [],
  },
});

/* ---------------- Normalization ---------------- */

test("activity 只认公开进行中房间的严格形状", () => {
  assert.deepEqual(normalizeActivity({ room_id: ROOM, kind: "gomoku", status: "playing" }), {
    room_id: ROOM, kind: "gomoku", status: "playing",
  });
  for (const bad of [
    null, [], "x",
    { room_id: ROOM, kind: "gomoku", status: "waiting" },
    { room_id: ROOM, kind: "gomoku", status: "settled" },
    { room_id: ROOM, kind: "gomoku" },
    { room_id: "private-room", kind: "gomoku", status: "playing" },
    { room_id: ROOM, kind: "mahjong", status: "playing" },
    { kind: "gomoku", status: "playing" },
  ]) {
    assert.equal(normalizeActivity(bad), null, JSON.stringify(bad));
  }
});

test("共享归一先丢掉 activity，再在它之后按身份挂回", () => {
  const raw = rawState({ room_id: ROOM, kind: "reversi", status: "playing" });
  // 共享契约（与 Nori 逐字节一致）不认识这个键：这是必须先归一后挂回的原因。
  const shared = online.normalizeOnlineState(raw);
  assert.equal("activity" in shared.lobby.roster[0], false, "共享归一不该留下 activity");
  const state = withRosterActivity(shared, raw);
  const person = state.lobby.roster.find((row) => row.identity_id === UID);
  assert.deepEqual(person.activity, { room_id: ROOM, kind: "reversi", status: "playing" });
});

test("等待房/坏房间号的 activity 不会进入名册", () => {
  for (const activity of [
    { room_id: ROOM, kind: "gomoku", status: "waiting" },
    { room_id: "not-a-room", kind: "gomoku", status: "playing" },
  ]) {
    const raw = rawState(activity);
    const state = withRosterActivity(online.normalizeOnlineState(raw), raw);
    const person = state.lobby.roster.find((row) => row.identity_id === UID);
    assert.equal("activity" in person, false);
  }
});

/* ---------------- Roster row DOM ---------------- */

function makeNode(tag = "div") {
  const names = new Set();
  const node = {
    tagName: String(tag).toUpperCase(),
    id: "",
    value: "",
    dataset: {},
    children: [],
    attrs: {},
    handlers: new Map(),
    isConnected: true,
    style: {},
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    getAttribute(name) { return node.attrs[name] ?? null; },
    addEventListener(type, fn) { node.handlers.set(type, fn); },
    removeEventListener(type) { node.handlers.delete(type); },
    focus() { node.focused = true; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  node.classList = {
    add: (...list) => list.forEach((name) => names.add(name)),
    remove: (...list) => list.forEach((name) => names.delete(name)),
    toggle: (name, force) => {
      const on = force === undefined ? !names.has(name) : !!force;
      if (on) names.add(name); else names.delete(name);
      return on;
    },
    contains: (name) => names.has(name),
  };
  Object.defineProperty(node, "className", {
    get: () => [...names].join(" "),
    set: (value) => {
      names.clear();
      String(value || "").split(/\s+/).filter(Boolean).forEach((name) => names.add(name));
    },
  });
  Object.defineProperty(node, "textContent", {
    get: () => node._text || "",
    set: (value) => { node._text = String(value == null ? "" : value); if (node._text === "") node.children = []; },
  });
  return node;
}

function harness({ activity = null, writable = true, capabilities = {}, room = null, spectatorRoom = null, agentRoom = null } = {}) {
  const dispatched = [];
  const document = {
    hidden: false,
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  // 真实 ES 模块里的 DOM 构建器读的是运行环境的 document（不是 vm 沙箱），
  // 这里把同一份最小 DOM 暴露给它；每个用例都重设，互不残留。
  globalThis.document = document;
  const context = runInNewContext(`${hub}\n
    ({ ONLINE, normalizeOnline, rosterRow, rosterActivityButton, lobbyBlocksKey, ownAgentSeatRoom });`, {
    ...online,
    ...roster,
    GAME_NAMES,
    window: { addEventListener() {}, parent: null },
    document,
    location: { origin: "https://webui.example" },
    navigator: { onLine: true },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval: () => 0,
    toast: (...args) => dispatched.push(["toast", ...args]),
    api: async () => ({}),
    hostApi: async (path, options = {}) => {
      dispatched.push({ path, body: options.body });
      return {};
    },
  });
  context.ONLINE.data = {
    configured: true, connected: true, writable,
    base_url: "https://lobby.example",
    capabilities,
    profiles: { human: null, agent: null },
    lobby: {
      roster: [{ identity_id: UID, kind: "human", display: "小林", client_family: "web", activity }],
      rooms: [],
    },
    room,
    spectatorRoom,
    agentRoom,
  };
  return { context, dispatched, document };
}

const findButton = (node, text) => {
  if (!node || typeof node !== "object") return null;
  if (node.tagName === "BUTTON" && node.textContent.includes(text)) return node;
  for (const child of node.children || []) {
    const hit = findButton(child, text);
    if (hit) return hit;
  }
  return null;
};

test("名册行把「xxx 游戏中」渲染成观战按钮，点击复用现有观战命令", async () => {
  const h = harness({ activity: { room_id: ROOM, kind: "gomoku", status: "playing" } });
  const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
  const btn = findButton(row, "五子棋游戏中");
  assert.ok(btn, "要有「五子棋游戏中」按钮");
  assert.equal(row.children[0].className, "roster-main", "提到人仍是整行主按钮");
  // The status button sits in the tail, outside the mention button, so it
  // cannot trigger @ structurally.
  assert.ok(row.children[1].children.includes(btn));

  let stopped = 0;
  await btn.handlers.get("click")({ stopPropagation() { stopped += 1; } });
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(stopped, 1, "点击必须阻止冒泡到名册行");
  const command = h.dispatched.find((item) => item.path === "/online/command");
  assert.ok(command, "要走现有 /online/command");
  const body = typeof command.body === "string" ? JSON.parse(command.body) : command.body;
  assert.equal(body.type, "spectate.subscribe");
  assert.equal(body.room, ROOM);
});

test("没有 activity 时名册行不出现观战入口", () => {
  const h = harness({ activity: null });
  const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
  assert.equal(findButton(row, "游戏中"), null);
  assert.equal(row.children.length, 2);
});

test("只读或缺少观战能力时只留静态状态，不摆会失败的按钮", () => {
  for (const options of [
    { activity: { room_id: ROOM, kind: "gomoku", status: "playing" }, writable: false },
    { activity: { room_id: ROOM, kind: "gomoku", status: "playing" }, capabilities: { spectate: false } },
  ]) {
    const h = harness(options);
    const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
    assert.equal(findButton(row, "游戏中"), null, "不该有按钮");
    const chip = row.children[1].children.find((node) => node.className.includes("roster-activity"));
    assert.ok(chip && chip.tagName !== "BUTTON", "保留只读状态文字");
  }
});

test("已经在该房或正在观战该房时不给重复入口", () => {
  for (const options of [
    { room: { id: ROOM } },
    { spectatorRoom: { id: ROOM } },
  ]) {
    const h = harness({ activity: { room_id: ROOM, kind: "gomoku", status: "playing" }, ...options });
    const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
    assert.equal(findButton(row, "游戏中"), null);
  }
});

test("自己仍坐在另一个房间里时只留静态状态（观战会被服务端拒绝）", () => {
  const h = harness({
    activity: { room_id: ROOM, kind: "gomoku", status: "playing" },
    room: { id: ROOM2 },
  });
  const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
  assert.equal(findButton(row, "游戏中"), null, "在别的房间时不该摆按钮");
  const chip = row.children[1].children.find((node) => node.className.includes("roster-activity"));
  assert.ok(chip && chip.tagName !== "BUTTON", "退化成静态状态");
  assert.equal(chip.title, "你还在自己的房间里，先离开房间再观战");
});

test("本机 AI 正在该房时不摆一个点了必然失败的观战按钮", () => {
  const h = harness({
    activity: { room_id: ROOM, kind: "gomoku", status: "playing" },
    agentRoom: { id: ROOM, status: "playing" },
  });
  const row = h.context.rosterRow(h.context.ONLINE.data.lobby.roster[0]);
  assert.equal(findButton(row, "游戏中"), null, "自己 AI 的席位不是观战入口");
  const chip = row.children[1].children.find((node) => node.className.includes("roster-activity"));
  assert.ok(chip && chip.tagName !== "BUTTON", "退化成静态状态");
});

test("名册签名包含 activity：状态变化会触发重绘", () => {
  const h = harness();
  const person = { identity_id: UID, kind: "human", display: "小林" };
  const rooms = [];
  const idle = h.context.lobbyBlocksKey([person], rooms);
  const playing = h.context.lobbyBlocksKey([
    { ...person, activity: { room_id: ROOM, kind: "gomoku", status: "playing" } },
  ], rooms);
  assert.notEqual(playing, idle);
  const otherRoom = h.context.lobbyBlocksKey([
    { ...person, activity: { room_id: ROOM2, kind: "gomoku", status: "playing" } },
  ], rooms);
  assert.notEqual(otherRoom, playing);
});

test("hub 的 normalizeOnline 就是「先共享归一、后挂 activity」的组合", () => {
  const h = harness({ activity: { room_id: ROOM, kind: "chess", status: "playing" } });
  const state = h.context.normalizeOnline(rawState({ room_id: ROOM, kind: "chess", status: "playing" }));
  assert.deepEqual(state.lobby.roster[0].activity, { room_id: ROOM, kind: "chess", status: "playing" });
});

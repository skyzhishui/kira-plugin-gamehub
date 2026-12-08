/* online-lobby-chat-sheet.test.js — 大厅群聊的「天分隔 + 放大面板 + 样式守卫」。
 *
 * 与 online-lobby-catch-up.test.js 同一套做法：把 online-hub.js 的 import/export
 * 剥掉，在 runInNewContext 里配一份最小 DOM，直接调真实实现（不重写一份渲染）。
 * 覆盖：
 * 1) 换天才插 `.chat-day`，标签是今天/昨天/月日，跨天不并进上一条的连写；
 * 2) 「放大 / 还原」是面板状态类，宽窄屏都可用：桌面是居中面板（几何交给 CSS），
 *    窄屏是整屏 sheet（高度跟视觉视口走）；轮询重建新节点后按状态写回，按钮与
 *    aria-expanded 同步；Esc / 点遮罩 / 切视图 / 换服都收回，焦点随开合搬回；
 * 3) app.css 的守卫：桌面面板居中且宽高有上限、放大态两套主题都是实色、
 *    窄屏断点里改成整屏 sheet 并让开安全区、房间卡片的内边距不再被悄悄放大。
 *
 * Run: cd web && node --test tests/online-lobby-chat-sheet.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as online from "../shared/online-core.js";
import * as chatLive from "../chat-live.js";

const source = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

/* 只剥 import / export 关键字：这个模块没有自启动调用，只在 initOnlineHub 里绑节点。 */
const hub = source.replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "");

const NARROW = "(max-width: 1024px)";

/* ---------------- 最小 DOM ---------------- */

function classListOf(names) {
  const set = names;
  return {
    add: (...more) => more.forEach((name) => set.add(name)),
    remove: (...more) => more.forEach((name) => set.delete(name)),
    toggle: (name, force) => {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains: (name) => set.has(name),
    item: (i) => [...set][i] ?? null,
    get length() { return set.size; },
  };
}

function makeNode(tag = "div", doc = null) {
  const names = new Set();
  const props = new Map();
  const node = {
    tagName: String(tag).toUpperCase(),
    id: "",
    value: "",
    dataset: {},
    children: [],
    attrs: {},
    handlers: new Map(),
    _text: "",
    isConnected: true,
    visible: true,
    scrollTop: 0,
    scrollHeight: 900,
    clientHeight: 640,
    clientWidth: 300,
    style: {
      setProperty(name, value) { props.set(name, String(value)); },
      removeProperty(name) { props.delete(name); },
      getPropertyValue(name) { return props.get(name) ?? ""; },
    },
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    insertBefore(child, ref) {
      const at = ref ? node.children.indexOf(ref) : -1;
      child.parentNode = node;
      if (at < 0) node.children.push(child);
      else node.children.splice(at, 0, child);
      return child;
    },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    getAttribute(name) { return node.attrs[name] ?? null; },
    removeAttribute(name) { delete node.attrs[name]; },
    addEventListener(type, fn) { node.handlers.set(type, fn); },
    removeEventListener(type) { node.handlers.delete(type); },
    fire(type, payload = {}) { return node.handlers.get(type)?.(payload); },
    focus() {
      node.focused = true;
      // 真实浏览器里 focus() 会改 document.activeElement：Tab 围栏靠它判断端点。
      if (doc) doc.activeElement = node;
    },
    blur() { node.focused = false; },
    remove() {
      const parent = node.parentNode;
      if (parent) {
        const at = parent.children.indexOf(node);
        if (at >= 0) parent.children.splice(at, 1);
      }
      node.isConnected = false;
    },
    getClientRects() { return node.visible ? [{ width: 390, height: 640 }] : []; },
    closest(selector) {
      let n = node;
      while (n) {
        if (matchesSimple(n, selector)) return n;
        n = n.parentNode || null;
      }
      return null;
    },
    contains(other) {
      if (!other) return false;
      if (other === node) return true;
      for (const child of node.children || []) {
        if (child === other) return true;
        if (child && typeof child.contains === "function" && child.contains(other)) return true;
      }
      return false;
    },

    querySelector(selector) {
      if (selector.startsWith(".")) return byClass(node, selector.slice(1));
      if (selector.startsWith("#")) return byId(node, selector.slice(1));
      const tag = selector.toUpperCase();
      return walk(node, (n) => n.tagName === tag);
    },
    querySelectorAll(selector) {
      const parts = String(selector).split(",").map((part) => part.trim()).filter(Boolean);
      const out = [];
      collectChildren(node, parts, out);
      return out;
    },
  };
  // 浏览器语义：textContent = "" 会清空子节点（重建聊天列表依赖这一点）。
  Object.defineProperty(node, "textContent", {
    configurable: true,
    get: () => node._text + node.children.map((child) => (child && child.textContent) || "").join(""),
    set: (value) => {
      node._text = String(value == null ? "" : value);
      if (node._text === "") node.children = [];
    },
  });
  node.classList = classListOf(names);
  Object.defineProperty(node, "className", {
    get: () => [...names].join(" "),
    set: (value) => {
      names.clear();
      String(value || "").split(/\s+/).filter(Boolean).forEach((name) => names.add(name));
      node.attrs.class = String(value || "");
    },
  });
  return node;
}

function walk(root, visit) {
  for (const child of root.children || []) {
    if (visit(child) === true) return child;
    const found = walk(child, visit);
    if (found) return found;
  }
  return null;
}
const byClass = (root, name) => (root.classList && root.classList.contains(name) ? root
  : walk(root, (n) => !!n.classList && n.classList.contains(name)));
const byId = (root, id) => (root.id === id ? root : walk(root, (n) => n.id === id));
/** 只认测试里用到的 closest 写法：标签名 / `.class` / `#id`。 */
function matchesSimple(node, selector) {
  if (!node) return false;
  if (selector.startsWith(".")) return !!(node.classList && node.classList.contains(selector.slice(1)));
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  return node.tagName === selector.toUpperCase();
}

/** 极简选择器匹配：只认放大态 Tab 围栏用到的那几种写法
 *  （标签名 / `tag[attr]` / `[tabindex]:not([tabindex='-1'])`）。 */
function matchesSelector(node, part) {
  const simple = part.match(
    /^([a-z0-9]*)(?:\[([a-z-]+)(?:=(['"]?)([^'"\]]*)\3)?\])?(?::not\(\[([a-z-]+)=(['"]?)([^'"\]]*)\6\]\))?$/i,
  );
  if (!simple) return false;
  const [, tag, attr, , attrValue, notAttr, , notValue] = simple;
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  const valueOf = (name) => {
    // 文本节点没有 attrs：一律当「没有这个属性」。
    if (name === "tabindex") return node.tabIndex ?? node.attrs?.tabindex ?? null;
    return node.attrs?.[name] ?? (name in node ? node[name] : null);
  };
  if (attr) {
    const actual = valueOf(attr);
    if (actual == null) return false;
    if (attrValue) return String(actual) === attrValue;
  }
  if (notAttr) {
    const actual = valueOf(notAttr);
    if (actual != null && String(actual) === notValue) return false;
  }
  return true;
}

/** 后代里按文档序取匹配项（同一节点只出现一次）。 */
function collectChildren(root, parts, out) {
  for (const child of root.children || []) {
    if (parts.some((part) => matchesSelector(child, part))) out.push(child);
    collectChildren(child, parts, out);
  }
}

function harness({ narrow = true, vvHeight = 640, coarse = false, createChatLink = null } = {}) {
  const byIdMap = new Map();
  let column = null;
  let narrowMode = narrow;
  const docNode = makeNode("html");
  docNode.visible = true;
  const body = makeNode("body");
  // 真实页面：body > main.hub > #online-lobby。遮罩必须和面板同处 main 这个
  // 层叠上下文（body > main { z-index:1 }），所以测试也把 main 建出来。
  const main = makeNode("main");
  main.className = "hub";
  // #online-hall 是稳定的层叠上下文壳（Kira 给它 isolation:isolate），
  // 遮罩和面板都必须在它里面；再往里才是会被轮询重绘的 #online-lobby。
  const hall = makeNode("section");
  hall.id = "online-hall";
  hall.className = "online-hall";
  const lobby = makeNode("div");
  lobby.id = "online-lobby";
  body.appendChild(main);
  main.appendChild(hall);
  hall.appendChild(lobby);
  const vvHandlers = new Map();
  const mqHandlers = new Map();
  const visualViewport = {
    height: vvHeight,
    offsetTop: 0,
    addEventListener(type, fn) { vvHandlers.set(type, fn); },
    removeEventListener(type) { vvHandlers.delete(type); },
    fire(type) { vvHandlers.get(type)?.(); },
  };
  const mediaQuery = {
    get matches() { return narrowMode; },
    media: NARROW,
    addEventListener(type, fn) { mqHandlers.set(type, fn); },
    removeEventListener(type) { mqHandlers.delete(type); },
    addListener(type, fn) { mqHandlers.set(type, fn); },
    fire(type) { mqHandlers.get(type)?.(); },
  };
  const window = {
    matchMedia: (query) => {
      if (query === NARROW) return mediaQuery;
      if (query === "(pointer: coarse)") return { ...mediaQuery, media: query, matches: coarse };
      return { ...mediaQuery, matches: false };
    },
    visualViewport,
    parent: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const resolve = (selector) => {
    if (selector === "#online-lobby .lobby-chat") return column;
    if (selector === ".hub-inner") return null;
    if (selector.startsWith("#online-lobby ")) {
      if (!column) return null;
      // 支持「#online-lobby .lobby-chat .compose-input」这种多级后代选择器。
      let scope = column;
      for (const part of selector.slice("#online-lobby ".length).split(/\s+/)) {
        if (!part) continue;
        scope = part.startsWith("#") ? byId(scope, part.slice(1))
          : part.startsWith(".") ? byClass(scope, part.slice(1))
            : null;
        if (!scope) return null;
      }
      return scope;
    }
    if (selector.startsWith("#")) {
      const id = selector.slice(1);
      // 单发选择器（#lobby-chat-expand 之类）先看登记的 id，再看当前聊天列里有没有。
      return byIdMap.get(id) || (column ? byId(column, id) : null);
    }
    if (selector.startsWith(".")) return byClass(body, selector.slice(1));
    return null;
  };
  /* document 上注册的监听：Esc / Tab 现在绑在这里（聊天列会被轮询重建，
   * 绑在节点上时重建后焦点回到 body，按键就收不到了）。 */
  const docHandlers = new Map();
  const document = {
    hidden: false,
    documentElement: docNode,
    body,
    activeElement: null,
    createElement: (tag) => makeNode(tag, document),
    createTextNode: (textContent) => ({ textContent }),
    getElementById: (id) => byIdMap.get(id) || null,
    querySelector: resolve,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docHandlers.has(type)) docHandlers.set(type, new Set());
      docHandlers.get(type).add(fn);
    },
    removeEventListener(type, fn) { docHandlers.get(type)?.delete(fn); },
  };
  for (const id of ["tab-local", "tab-online", "panel-local", "panel-online"]) byIdMap.set(id, makeNode("div"));
  byIdMap.set("online-lobby", lobby);
  byIdMap.set("online-hall", hall);

  const context = runInNewContext(`${hub}\n
    ({ ONLINE, lobbyChatColumn, ensureLobbyChatView, renderLobbyChatHistory,
       chatDayInfo, applyLobbyChatSheet, toggleLobbyChatSheet,
       applyLobbyChatDelta, startLobbyChatLink, setLobbyChatGap,
       openLobbyChatSheet, closeLobbyChatSheet, lobbyChatSheetOn, lobbyChatSheetNarrow,
       lobbyChatTouchFirst, syncLobbyChatSheetSize, bindLobbyChatSheet, resetOnlineChatState,
       showHubTab, setLobbyChatStatus, syncLobbyChatHead });`, {
    ...online, ...chatLive, ...(createChatLink ? { createChatLink } : {}), window, document, navigator: { onLine: true },
    location: { origin: "https://test.invalid" },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  });

  return {
    ...context,
    document,
    body,
    main,
    hall,
    lobby,
    window,
    visualViewport,
    mediaQuery,
    /* 把事件派发给 document 上的监听（Esc / Tab 走这条路）。 */
    fireDocument(type, payload = {}) {
      for (const fn of [...(docHandlers.get(type) || [])]) fn(payload);
      return payload;
    },
    documentListenerCount(type) { return docHandlers.get(type)?.size ?? 0; },
    setColumn(node) { column = node; },
    setNarrow(value) { narrowMode = !!value; },
    column: () => column,
    /* 每次重建都把「已见序号」清零，否则第二批行会带 is-new 动画类干扰断言。
     * 事件先过一遍真实的 normalizeLobbyEvents：页面拿到的就是这一层归一化后的行。 */
    build(raw) {
      context.ONLINE.lobbyNewCount = 0;
      context.ONLINE.lobbyScroll = { top: 0, atBottom: true };
      // 面板常驻：重新灌一次本地历史等同于首载/重连，节点本身不重建。
      const view = context.ensureLobbyChatView();
      view.store.setHistory(raw);
      context.renderLobbyChatHistory(view);
      column = view.col;
      return column;
    },
    scroller(node) { return byId(node, "lobby-chat"); },
    button(node) { return byId(node, "lobby-chat-expand"); },
    composer(node) { return byClass(node, "compose-input"); },
    backdrop() { return byClass(body, "lobby-chat-backdrop"); },
    backdrops() {
      const out = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (child.classList && child.classList.contains("lobby-chat-backdrop")) out.push(child);
          visit(child);
        }
      };
      visit(body);
      return out;
    },
    /* 放大态 Tab 围栏的可聚焦清单：选择器与实现同款，过滤也同款
     * （不可用/不可见的不算），测试据此算「第一个/最后一个」。 */
    focusables(node) {
      return node.querySelectorAll(
        "button, input, textarea, select, a[href], [tabindex]:not([tabindex='-1'])",
      ).filter((item) => !item.disabled && item.getClientRects().length);
    },
  };
}

/* ---------------- 时间夹具 ---------------- */

/** 本地时间某天正午（避开夏令时/跨零点）→ 秒级时间戳。 */
function noon(daysFromToday) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + daysFromToday);
  return Math.floor(d.getTime() / 1000);
}
/** 同一天内的某个时刻（秒级）。 */
function at(daysFromToday, hours, minutes, seconds = 0) {
  const d = new Date();
  d.setHours(hours, minutes, seconds, 0);
  d.setDate(d.getDate() + daysFromToday);
  return Math.floor(d.getTime() / 1000);
}
/** 行形状与插件 `/online/chat/history` 一致（ts 是 epoch 毫秒）。 */
const line = (seq, ts, { uid = "u1", display = "阿空", kind = "" } = {}) => ({
  id: `m-${seq}`, msg_id: `m-${seq}`, ts: ts ? ts * 1000 : 0,
  text: `第 ${seq} 句`, uid, sender: display,
  role: kind === "agent" ? "agent" : "player",
});

/* ---------------- 1. 天分隔 ---------------- */

test("chatDayInfo 用自然日说话：今天 / 昨天 / 月日 / 年月日，没有时间就不分隔", () => {
  const h = harness();
  assert.equal(h.chatDayInfo(noon(0)).label, "今天");
  assert.equal(h.chatDayInfo(noon(-1)).label, "昨天");
  const five = new Date(noon(-5) * 1000);
  const now = new Date();
  const fiveLabel = five.getFullYear() === now.getFullYear()
    ? `${five.getMonth() + 1}月${five.getDate()}日`
    : `${five.getFullYear()}年${five.getMonth() + 1}月${five.getDate()}日`;
  assert.equal(h.chatDayInfo(noon(-5)).label, fiveLabel);
  const old = new Date(noon(-400) * 1000);
  assert.equal(h.chatDayInfo(noon(-400)).label,
    `${old.getFullYear()}年${old.getMonth() + 1}月${old.getDate()}日`);
  // 同一个 key 的判定只看年月日：同一天的不同时刻必须一致。
  assert.equal(h.chatDayInfo(at(0, 0, 5)).key, h.chatDayInfo(at(0, 23, 55)).key);
  assert.notEqual(h.chatDayInfo(noon(-1)).key, h.chatDayInfo(noon(0)).key);
  for (const missing of [0, null, undefined, "", NaN]) {
    assert.equal(h.chatDayInfo(missing), null, `没有时间戳（${String(missing)}）不该分隔`);
  }
});

test("换天插一条 .chat-day 并断开分组，同一天内照常连写", () => {
  const h = harness();
  // 同一发送者：昨天连写两句 → 跨零点只隔 10 秒也不能并成一条 → 今天再连写一句。
  const column = h.build([
    line(1, at(-1, 12, 0, 0)),
    line(2, at(-1, 12, 1, 0)),
    line(3, at(-1, 23, 59, 55)),
    line(4, at(0, 0, 0, 5)),
    line(5, at(0, 0, 1, 5)),
  ]);
  const scroller = h.scroller(column);
  const shape = scroller.children.map((n) => n.className);
  assert.deepEqual(shape, [
    "chat-day",
    "online-line lobby-line",
    "online-line lobby-line is-grouped",
    "online-line lobby-line",
    "chat-day",
    "online-line lobby-line",
    "online-line lobby-line is-grouped",
  ]);
  assert.deepEqual(scroller.children.filter((n) => n.classList.contains("chat-day"))
    .map((n) => n.textContent), ["昨天", "今天"]);
  // 分隔行不是消息行：按行号取消息的下标不受影响。
  assert.deepEqual(scroller.children.filter((n) => n.classList.contains("lobby-line"))
    .map((n) => n.dataset.msgId), ["m-1", "m-2", "m-3", "m-4", "m-5"]);
  // 跨天那一条（m-4）虽然只比 m-3 晚 10 秒，仍然重新起一条。
  const fourth = scroller.children.filter((n) => n.classList.contains("lobby-line"))[3];
  assert.equal(fourth.classList.contains("is-grouped"), false);
});

test("同一天只有一条日期分隔；缺少时间戳的行不插分隔也不吞行", () => {
  const h = harness();
  const single = h.build([line(1, at(0, 9, 0)), line(2, at(0, 9, 30)), line(3, at(0, 10, 30))]);
  const first = h.scroller(single).children;
  assert.equal(first.filter((n) => n.classList.contains("chat-day")).length, 1);
  assert.equal(first[0].className, "chat-day");
  assert.equal(first[0].textContent, "今天");

  // 两条都没有 ts：不分隔（也没有「今天」冒充），行照常渲染。
  const noTs = h.build([
    { id: "a-1", msg_id: "a-1", text: "没有时间" },
    { id: "a-2", msg_id: "a-2", text: "也没有" },
  ]);
  const rows = h.scroller(noTs).children;
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((n) => n.classList.contains("chat-day")).length, 0);
  assert.deepEqual(rows.map((n) => n.dataset.msgId), ["a-1", "a-2"]);
});

/* ---------------- 1b. 增量顺序、乐观行与淘汰 ---------------- */

const chatRows = (view) => view.scroller.children
  .filter((node) => node.classList.contains("lobby-line"));

test("ACK 晚于历史刷新：历史已有权威行时只删乐观节点，不出现两条", () => {
  const h = harness();
  h.build([line(9, noon(0), { uid: "u1", display: "我" })]);
  const view = h.ensureLobbyChatView();
  const pending = view.store.send({ rid: "review-r1", text: "同一句", sender: "我", uid: "u1" });
  h.applyLobbyChatDelta(view, { added: [pending] });
  assert.equal(chatRows(view).length, 2, "ACK 前短暂并存");
  h.applyLobbyChatDelta(view, view.store.ack("review-r1", "m-9"));
  assert.deepEqual(chatRows(view).map((node) => node.dataset.msgId), ["m-9"]);
  assert.equal(view.nodes.has(pending.key), false);
  assert.equal(view.store.byId("m-9").key, "msg:m-9");
});

test("ACK 晚于他人实时行：本人节点按权威顺序移动，不留在末尾", () => {
  const h = harness();
  h.build([]);
  const view = h.ensureLobbyChatView();
  const pending = view.store.send({ rid: "r-order", text: "先发", sender: "我", uid: "u1" });
  h.applyLobbyChatDelta(view, { added: [pending] });
  h.applyLobbyChatDelta(view, view.store.appendLive(line(2, noon(0), { uid: "u2", display: "别人" })));
  h.applyLobbyChatDelta(view, view.store.ack("r-order", "m-1"));
  assert.deepEqual(chatRows(view).map((node) => node.dataset.msgId), ["m-1", "m-2"]);
});

test("实时迟到行按权威顺序插入，DOM 顺序始终等于 store.lines()", () => {
  const h = harness();
  h.build([line(3, noon(0)), line(4, noon(0))]);
  const view = h.ensureLobbyChatView();
  h.applyLobbyChatDelta(view, view.store.appendLive(line(7, noon(0))));
  h.applyLobbyChatDelta(view, view.store.appendLive(line(6, noon(0))));
  h.applyLobbyChatDelta(view, view.store.appendLive(line(5, noon(0))));
  assert.deepEqual(chatRows(view).map((node) => node.dataset.msgId), ["m-3", "m-4", "m-5", "m-6", "m-7"]);
  assert.deepEqual(view.store.lines().map((row) => row.msgId), ["m-3", "m-4", "m-5", "m-6", "m-7"]);
});

test("两条未 ACK 的乐观行按发送顺序排列，后发的不插到先发的前面", () => {
  const h = harness();
  h.build([]);
  const view = h.ensureLobbyChatView();
  const a = view.store.send({ rid: "a", text: "先发", sender: "我", uid: "u1" });
  h.applyLobbyChatDelta(view, { added: [a] });
  const b = view.store.send({ rid: "b", text: "后发", sender: "我", uid: "u1" });
  h.applyLobbyChatDelta(view, { added: [b] });
  const rows = chatRows(view);
  assert.equal(rows[0], view.nodes.get(a.key));
  assert.equal(rows[1], view.nodes.get(b.key));
  assert.deepEqual(view.store.lines().map((row) => row.text), ["先发", "后发"]);
});

test("实时窗口淘汰时同步删掉 DOM 节点与节点索引", () => {
  const h = harness();
  h.build([]);
  const view = h.ensureLobbyChatView();
  view.store = chatLive.createChatStore({ scope: "lobby", keepMax: 2 });
  h.renderLobbyChatHistory(view);
  h.applyLobbyChatDelta(view, view.store.appendLive(line(1, noon(0))));
  h.applyLobbyChatDelta(view, view.store.appendLive(line(2, noon(0))));
  h.applyLobbyChatDelta(view, view.store.appendLive(line(3, noon(0))));
  assert.deepEqual(chatRows(view).map((node) => node.dataset.msgId), ["m-2", "m-3"]);
  assert.equal(view.nodes.has("msg:m-1"), false);
  assert.equal(view.store.byId("m-1"), null);
});

test("历史/实时行保留 mentions 并渲染成 @ 胶囊", () => {
  const h = harness();
  h.ONLINE.data = { connected: true, writable: true, profiles: {}, lobby: { roster: [], rooms: [] } };
  const view = h.ensureLobbyChatView();
  view.store.setHistory([{
    ...line(1, noon(0)),
    text: "@Nori 在大厅",
    mentions: [{ identity_id: "id_ai", display: "Nori" }],
  }]);
  h.renderLobbyChatHistory(view);
  let rows = chatRows(view);
  let chip = byClass(rows[0], "chat-mention");
  assert.ok(chip, "历史行的 @ 目标渲染成胶囊");
  assert.equal(chip.textContent, "@Nori");
  assert.equal(chip.dataset.uid, "id_ai");

  h.applyLobbyChatDelta(view, view.store.appendLive({
    ...line(2, noon(0)),
    text: "@Nori 实时",
    mentions: [{ identity_id: "id_ai", display: "Nori" }],
  }));
  rows = chatRows(view);
  chip = byClass(rows[1], "chat-mention");
  assert.ok(chip, "实时行的 @ 目标也渲染成胶囊");
  assert.equal(chip.dataset.uid, "id_ai");
});

test("本机人类观战的历史/实时行渲染成「你」；agent 行永远不是", () => {
  const h = harness();
  h.ONLINE.data = {
    connected: true, writable: true, profiles: { human: { identity_id: "u1", display: "我" }, agent: null },
    lobby: { roster: [], rooms: [] },
  };
  const view = h.ensureLobbyChatView();
  view.store.setHistory([
    { ...line(1, noon(0)), role: "spectator", mine: true, uid: "u1", sender: "我" },
    { ...line(2, noon(0)), role: "agent", mine: true, uid: "id_ai", sender: "AI" },
  ]);
  h.renderLobbyChatHistory(view);
  let rows = chatRows(view);
  assert.equal(rows[0].classList.contains("is-me"), true, "历史观战行是「你」");
  assert.equal(rows[0].dataset.kind, "human");
  assert.equal(Boolean(byClass(rows[0], "line-you")), true, "历史观战行挂「你」标");
  assert.equal(rows[1].classList.contains("is-me"), false, "历史 agent 行不是「你」");
  assert.equal(rows[1].dataset.kind, "agent");

  h.applyLobbyChatDelta(view, view.store.appendLive(
    { ...line(3, noon(0)), role: "spectator", mine: true, uid: "u1", sender: "我" }));
  h.applyLobbyChatDelta(view, view.store.appendLive(
    { ...line(4, noon(0)), role: "agent", mine: true, uid: "id_ai", sender: "AI" }));
  rows = chatRows(view);
  assert.equal(rows[2].classList.contains("is-me"), true, "实时观战行是「你」");
  assert.equal(rows[3].classList.contains("is-me"), false, "实时 agent 行不是「你」");
});

test("历史同步成功后清掉旧的 gap 提示", () => {
  let callbacks = null;
  const h = harness({
    createChatLink: (opts) => {
      callbacks = opts;
      return { start() {}, stop() {} };
    },
  });
  const view = h.ensureLobbyChatView();
  h.ONLINE.data = { connected: true, writable: true, profiles: {}, lobby: { roster: [], rooms: [] } };
  h.startLobbyChatLink();
  assert.ok(callbacks, "链接已建立");
  h.setLobbyChatGap(view, { gap: true, attempt: 1, remaining: 1, exhausted: true });
  assert.equal(view.gap.classList.contains("hidden"), false, "缺口提示先可见");
  callbacks.onHistory({ lines: [line(1, noon(0))], window: 10, cursor: { epoch: "e", offset: 1 } });
  assert.equal(view.gap.classList.contains("hidden"), true, "成功同步后提示消失");
  assert.equal(h.ONLINE.lobbyChatGap, null);
});

test("大厅聊天链接报错时给出可见状态，恢复 live 后收起", () => {
  let callbacks = null;
  const h = harness({
    createChatLink: (opts) => {
      callbacks = opts;
      return { start() {}, stop() {} };
    },
  });
  const view = h.ensureLobbyChatView();
  h.ONLINE.data = { connected: true, writable: true, profiles: {}, lobby: { roster: [], rooms: [] } };
  h.startLobbyChatLink();
  assert.ok(callbacks, "链接已建立");

  callbacks.onStatus("error");
  assert.equal(view.status.classList.contains("hidden"), false, "WS error 不能被静默吞掉");
  assert.match(view.status.textContent, /聊天连接出错/);

  callbacks.onStatus("live");
  assert.equal(view.status.classList.contains("hidden"), true, "恢复后收起旧错误");
});

/* ---------------- 2. 整屏面板状态 ---------------- */

test("窄屏放大：按钮切到还原，轮询重建后状态写回新节点", () => {
  const h = harness({ narrow: true });
  h.bindLobbyChatSheet();
  const first = h.build([line(1, noon(0))]);
  h.applyLobbyChatSheet();
  const button = h.button(first);

  assert.ok(button, "大厅聊天抬头要有放大按钮");
  assert.equal(button.textContent, "放大");
  assert.equal(button.attrs["aria-expanded"], "false");
  assert.equal(first.classList.contains("is-expanded"), false);

  button.fire("click");
  assert.equal(h.ONLINE.chatExpanded, true);
  assert.equal(first.classList.contains("is-expanded"), true);
  assert.equal(button.textContent, "还原");
  assert.equal(button.attrs["aria-expanded"], "true");
  assert.equal(button.attrs["aria-label"], "还原聊天窗口");
  // 面板高度走视觉视口，CSS 变量由 JS 写。
  assert.equal(first.style.getPropertyValue("--chat-sheet-h"), "640px");
  assert.equal(first.style.getPropertyValue("--chat-sheet-top"), "0px");

  // 轮询重建：新节点 + 同一次 apply（renderLobbyBlocks 结尾就是这么做的）。
  const second = h.build([line(1, noon(0)), line(2, noon(0) + 60)]);
  h.applyLobbyChatSheet();
  assert.equal(second.classList.contains("is-expanded"), true, "重建出来的新面板也要是展开态");
  assert.equal(h.button(second).textContent, "还原");
  assert.equal(h.button(second).attrs["aria-expanded"], "true");
  assert.equal(second.style.getPropertyValue("--chat-sheet-h"), "640px");

  // 还原：状态、按钮、高度变量一起收回。
  h.button(second).fire("click");
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(second.classList.contains("is-expanded"), false);
  assert.equal(h.button(second).textContent, "放大");
  assert.equal(h.button(second).attrs["aria-expanded"], "false");
  assert.equal(second.style.getPropertyValue("--chat-sheet-h"), "");
});

test("面板离开大厅、切回本地视图、换服时都收回放大态", () => {
  // 进房间/观战后大厅聊天列从 DOM 里消失：下一次写状态就该归零。
  const room = harness({ narrow: true });
  room.build([line(1, noon(0))]);
  room.ONLINE.chatExpanded = true;
  room.applyLobbyChatSheet();
  assert.equal(room.ONLINE.chatExpanded, true);
  room.setColumn(null); // 房间视图把 #online-lobby 清空了
  room.applyLobbyChatSheet();
  assert.equal(room.ONLINE.chatExpanded, false, "面板不在了就不该留着展开状态");

  // 切回「本地游戏」标签：面板被藏起来，状态和类都要收回。
  const tab = harness({ narrow: true });
  const column = tab.build([line(1, noon(0))]);
  tab.button(column).fire("click");
  assert.equal(tab.ONLINE.chatExpanded, true);
  tab.showHubTab("local");
  assert.equal(tab.ONLINE.chatExpanded, false);
  assert.equal(column.classList.contains("is-expanded"), false);
  assert.equal(tab.button(column).textContent, "放大");

  // 换服/登出：resetOnlineChatState 归零，什么都不留。
  const reset = harness({ narrow: true });
  reset.build([line(1, noon(0))]);
  reset.ONLINE.chatExpanded = true;
  reset.resetOnlineChatState();
  assert.equal(reset.ONLINE.chatExpanded, false);
});

test("宽屏也能放大：状态落地、按钮可点，但几何交给 CSS（不写死高度变量）", () => {
  const h = harness({ narrow: false, vvHeight: 900 });
  h.bindLobbyChatSheet();
  const column = h.build([line(1, noon(0))]);
  h.applyLobbyChatSheet();
  const button = h.button(column);
  assert.ok(button, "桌面抬头也要有放大按钮");
  assert.equal(button.textContent, "放大");
  assert.equal(button.attrs["aria-expanded"], "false");

  button.fire("click");
  assert.equal(h.ONLINE.chatExpanded, true);
  assert.equal(column.classList.contains("is-expanded"), true);
  assert.equal(button.textContent, "还原");
  assert.equal(button.attrs["aria-expanded"], "true");
  // 桌面绝不写死高度：套一个 visualViewport 高度会把居中面板拉变形。
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "", "桌面不该写 --chat-sheet-h");
  assert.equal(column.style.getPropertyValue("--chat-sheet-top"), "", "桌面不该写 --chat-sheet-top");
  assert.equal(h.lobbyChatSheetNarrow(), false);

  // 视觉视口变化（桌面缩放/滚动）也不会突然写高度。
  h.visualViewport.height = 720;
  h.visualViewport.fire("resize");
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "");

  // 轮询重建：新节点仍是展开态，仍然没有高度变量。
  const second = h.build([line(1, noon(0)), line(2, noon(0) + 60)]);
  h.applyLobbyChatSheet();
  assert.equal(second.classList.contains("is-expanded"), true, "重建出来的新面板也要是展开态");
  assert.equal(h.button(second).textContent, "还原");
  assert.equal(second.style.getPropertyValue("--chat-sheet-h"), "");
});

test("跨断点改宽度：展开态不丢，窄屏才写高度，回到桌面再把变量收回", () => {
  const h = harness({ narrow: false, vvHeight: 700 });
  h.bindLobbyChatSheet();
  const column = h.build([line(1, noon(0))]);
  h.button(column).fire("click");
  assert.equal(column.classList.contains("is-expanded"), true);
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "");

  h.setNarrow(true); // 窗口缩到手机宽
  h.mediaQuery.fire("change");
  assert.equal(h.ONLINE.chatExpanded, true, "改宽度不该把面板关掉");
  assert.equal(column.classList.contains("is-expanded"), true);
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "700px");
  assert.equal(column.style.getPropertyValue("--chat-sheet-top"), "0px");

  h.setNarrow(false); // 再拉宽
  h.mediaQuery.fire("change");
  assert.equal(column.classList.contains("is-expanded"), true);
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "", "回到桌面要清掉窄屏量出来的高度");
  assert.equal(column.style.getPropertyValue("--chat-sheet-top"), "");
});

test("打开后焦点进输入框，Esc 还原并把焦点还回按钮", () => {
  const h = harness({ narrow: false });
  h.bindLobbyChatSheet(); // Esc 绑在 document 上：不 bind 就没有这条路径
  h.ONLINE.data = { writable: true, lobby: { roster: [] }, profiles: {} }; // 可写才有能聚焦的输入框
  const column = h.build([line(1, noon(0))]);
  const button = h.button(column);
  const input = h.composer(column);
  assert.ok(input, "大厅聊天要有输入框");
  assert.equal(input.disabled, false);

  button.fire("click");
  assert.equal(input.focused, true, "桌面开面板后焦点在输入框里");
  assert.equal(h.document.activeElement, input, "焦点同时在 document.activeElement 上");
  assert.equal(button.focused, undefined);

  // 输入框自己拦掉的 Esc（关 @ 候选，已经 preventDefault）不连带关面板。
  h.fireDocument("keydown", { key: "Escape", defaultPrevented: true, preventDefault() {} });
  assert.equal(h.ONLINE.chatExpanded, true, "被输入框消费掉的 Esc 不该关面板");

  const prevented = [];
  h.fireDocument("keydown", {
    key: "Escape",
    defaultPrevented: false,
    preventDefault() { prevented.push("esc"); },
  });
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(column.classList.contains("is-expanded"), false);
  assert.equal(button.textContent, "放大");
  assert.equal(button.focused, true, "关掉后焦点回按钮");
  assert.deepEqual(prevented, ["esc"], "Esc 要被吃掉，别让宿主页面也响应");
});

test("遮罩：放大时和面板同处大厅壳，点它还原，收起后不留节点", () => {
  const h = harness({ narrow: false });
  const column = h.build([line(1, noon(0))]);
  h.applyLobbyChatSheet();
  assert.equal(h.backdrop(), null, "没展开时不能有遮罩");

  h.button(column).fire("click");
  const backdrop = h.backdrop();
  assert.ok(backdrop, "展开后要有一个遮罩");
  assert.equal(backdrop.attrs["aria-hidden"], "true", "装饰层对读屏静音");
  // 只挂一个，而且不塞进 #online-lobby：大厅重绘清空子节点时不会把它带走，
  // 大厅节点子元素计数也不变（同 online-hub-layout 那类断言）。
  h.applyLobbyChatSheet();
  h.applyLobbyChatSheet();
  assert.equal(h.backdrops().length, 1, "反复写状态不能叠出多个遮罩");
  assert.equal(backdrop.contains(column), false, "聊天列不是遮罩的子节点");

  backdrop.fire("click");
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(column.classList.contains("is-expanded"), false);
  assert.equal(h.button(column).focused, true, "点遮罩关掉后焦点也回按钮");
  assert.equal(h.backdrop(), null, "收起后遮罩要移除");
  assert.deepEqual(h.backdrops(), [], "收起后 body/main 里都不留遮罩");

  // 换服/登出：状态归零时遮罩一起清掉，不留在 body/main 上。
  h.button(column).fire("click");
  assert.ok(h.backdrop());
  h.resetOnlineChatState();
  assert.equal(h.backdrop(), null, "resetOnlineChatState 也要收遮罩");
  // 只清状态不落 DOM 会留下整屏类和「还原」文案：换服后点一下反而展开无遮罩浮层。
  assert.equal(column.classList.contains("is-expanded"), false, "reset 后不能还留着整屏类");
  assert.equal(column.attrs.role, undefined, "reset 也要摘掉对话框语义");
  assert.equal(h.button(column).textContent, "放大", "reset 后按钮文案回到放大");
});

test("遮罩和面板在同一层叠上下文：挂进 #online-lobby 所在的大厅壳，点面板正文不关闭", () => {
  const h = harness({ narrow: false });
  const column = h.build([line(1, noon(0))]);
  h.applyLobbyChatSheet();
  h.button(column).fire("click");

  const backdrop = h.backdrop();
  assert.ok(backdrop, "展开后要有遮罩");
  // 真实浏览器里 #online-hall 才是面板所在的层叠上下文（Kira 给它
  // isolation:isolate）；遮罩挂 body 会以根层 39 压过它，点面板正文就落到遮罩上。
  assert.equal(backdrop.parentNode, h.hall, "遮罩要挂进大厅壳（和面板同一层叠上下文）");
  assert.notEqual(backdrop.parentNode, h.body, "不能直接挂在 body 上");
  assert.ok(h.main.contains(backdrop), "遮罩仍在大厅 main 里");
  assert.equal(backdrop.parentNode, h.document.querySelector("#online-lobby").closest("#online-hall"),
    "host 取自 #online-lobby 最近的大厅壳");
  assert.equal(h.lobby.contains(backdrop), false, "遮罩不进 #online-lobby");
  assert.equal(backdrop.contains(column), false, "遮罩不包住聊天列");

  // 行为兜底：点面板正文 / 消息区不会关面板（只有遮罩点击和 Esc 关）。
  h.scroller(column).fire("click");
  column.fire("click");
  assert.equal(h.ONLINE.chatExpanded, true, "点面板正文不能关掉面板");
  assert.equal(column.classList.contains("is-expanded"), true);

  // 源码守卫：不再把 host 写死成 document.body；保留 main 回退。
  assert.doesNotMatch(source, /const host = document\.body;/, "不能直接把遮罩挂 body");
  assert.match(source, /find\("#online-hall"\)/, "遮罩 host 优先找大厅壳");
  assert.match(source, /find\("main"\)/, "没有大厅壳时回退到 main");

  // 点遮罩才关。
  backdrop.fire("click");
  assert.equal(h.ONLINE.chatExpanded, false);
});

test("放大态是对话框：role / aria-modal 随开合加上与摘掉", () => {
  const h = harness({ narrow: false });
  h.bindLobbyChatSheet(); // Esc 绑在 document 上
  const column = h.build([line(1, noon(0))]);
  h.applyLobbyChatSheet();
  assert.equal(column.attrs.role, undefined, "收起时不是对话框");
  assert.equal(column.attrs["aria-modal"], undefined);
  assert.equal(column.attrs["aria-label"], "大厅聊天", "名字一直用原有的 aria-label");

  h.button(column).fire("click");
  assert.equal(column.attrs.role, "dialog", "展开态要被读屏当成对话框");
  assert.equal(column.attrs["aria-modal"], "true");
  assert.equal(column.attrs["aria-label"], "大厅聊天", "对话框的名字仍是原来的 aria-label");
  assert.equal(column.attrs["aria-labelledby"], "lobby-chat-title",
    "可见标题也是对话框的名字，读屏念的和看到的是同一句");
  assert.equal(column.classList.contains("is-expanded"), true);

  // 轮询重建后状态写回，角色也要跟着新节点一起回来。
  const second = h.build([line(1, noon(0)), line(2, noon(0) + 60)]);
  h.applyLobbyChatSheet();
  assert.equal(second.attrs.role, "dialog");
  assert.equal(second.attrs["aria-modal"], "true");

  // 点按钮还原：三个属性都要摘掉（不能留一个 aria-modal 卡住读屏）。
  h.button(second).fire("click");
  assert.equal(second.attrs.role, undefined);
  assert.equal(second.attrs["aria-modal"], undefined);
  assert.equal(second.attrs["aria-labelledby"], undefined);
  assert.equal(second.classList.contains("is-expanded"), false);

  // Esc 关掉也一样摘干净（Esc 绑在 document 上）。
  h.button(second).fire("click");
  assert.equal(second.attrs["aria-modal"], "true");
  h.fireDocument("keydown", { key: "Escape", defaultPrevented: false, preventDefault() {} });
  assert.equal(second.attrs.role, undefined);
  assert.equal(second.attrs["aria-modal"], undefined);
});

test("放大态 Tab 在面板内循环：末尾 Tab 回开头，开头 Shift+Tab 到末尾", () => {
  const h = harness({ narrow: false });
  h.bindLobbyChatSheet(); // Tab 围栏绑在 document 上
  h.ONLINE.data = { writable: true, lobby: { roster: [] }, profiles: {} }; // 可写才有能聚焦的输入框
  const column = h.build([line(1, noon(0)), line(2, noon(0) + 60)]);
  h.button(column).fire("click");
  assert.equal(column.attrs.role, "dialog");

  const items = h.focusables(column);
  assert.ok(items.length >= 4, `面板里应该有抬头按钮/消息区/输入框/发送：只有 ${items.length} 个`);
  assert.equal(items[0].id, "lobby-chat-expand", "第一个可聚焦元素是抬头按钮");
  assert.equal(items[items.length - 1].tagName, "BUTTON", "最后一个可聚焦元素是发送按钮");
  assert.equal(h.composer(column), items[items.length - 2], "发送按钮前面是输入框");

  // 末尾 Tab：拦下来，焦点回开头。
  const forward = [];
  h.document.activeElement = items[items.length - 1];
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: false, defaultPrevented: false, preventDefault() { forward.push("tab"); },
  });
  assert.deepEqual(forward, ["tab"], "末尾的 Tab 要被吃掉");
  assert.equal(h.document.activeElement, items[0], "焦点回到面板第一个元素");

  // 开头 Shift+Tab：拦下来，焦点跳末尾。
  const backward = [];
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: true, defaultPrevented: false, preventDefault() { backward.push("back"); },
  });
  assert.deepEqual(backward, ["back"], "开头的 Shift+Tab 要被吃掉");
  assert.equal(h.document.activeElement, items[items.length - 1], "焦点跳到面板最后一个元素");

  // 中间的焦点不拦：浏览器自己往下走。
  const middle = [];
  h.document.activeElement = items[1];
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: false, defaultPrevented: false, preventDefault() { middle.push("tab"); },
  });
  assert.deepEqual(middle, [], "中间元素之间的 Tab 不该被拦");
  assert.equal(h.document.activeElement, items[1]);

  // 不可见的不算终点（围栏按 getClientRects() 过滤）。
  const last = items[items.length - 1];
  last.visible = false;
  const hiddenEnd = [];
  h.document.activeElement = items[items.length - 2];
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: false, defaultPrevented: false, preventDefault() { hiddenEnd.push("tab"); },
  });
  assert.deepEqual(hiddenEnd, ["tab"], "隐藏的发送按钮不算最后一个");
  assert.equal(h.document.activeElement, items[0]);
  last.visible = true;

  // 收起后不再围栏：Tab 交回浏览器。
  h.button(column).fire("click");
  const closed = [];
  h.document.activeElement = last;
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: false, defaultPrevented: false, preventDefault() { closed.push("tab"); },
  });
  assert.deepEqual(closed, [], "没放大时 Tab 不该被拦");
});

test("重绘后焦点掉到 body：Esc 仍能关，Tab 把焦点拉回面板（监听不跟着节点走）", () => {
  const h = harness({ narrow: false });
  h.bindLobbyChatSheet();
  h.ONLINE.data = { writable: true, lobby: { roster: [] }, profiles: {} };
  const first = h.build([line(1, noon(0))]);
  h.button(first).fire("click");
  assert.equal(first.attrs["aria-modal"], "true");
  assert.equal(h.documentListenerCount("keydown"), 1, "document 上只该有一份 keydown");

  // 模拟一次轮询重绘：新节点 + 同一次 apply；焦点被甩到 body 上（旧实现就是从这儿开始失效）。
  const second = h.build([line(1, noon(0)), line(2, noon(0) + 60)]);
  h.applyLobbyChatSheet();
  h.document.activeElement = h.body;
  assert.equal(second.attrs["aria-modal"], "true", "重绘后仍是对话框");

  // 旧聊天列不再持有监听：在它上面按 Esc 什么都不该发生。
  const stale = [];
  first.fire("keydown", { key: "Escape", defaultPrevented: false, preventDefault() { stale.push("esc"); } });
  assert.deepEqual(stale, [], "keydown 不该还挂在聊天列节点上");
  assert.equal(h.ONLINE.chatExpanded, true);

  // Tab：焦点不在面板里 → 先拉回面板第一个可聚焦元素，而不是掉进背景的按钮。
  const items = h.focusables(second);
  const pulled = [];
  h.fireDocument("keydown", {
    key: "Tab", shiftKey: false, defaultPrevented: false, preventDefault() { pulled.push("tab"); },
  });
  assert.deepEqual(pulled, ["tab"], "焦点在面板外时 Tab 要被吃掉");
  assert.equal(h.document.activeElement, items[0], "焦点被拉回面板第一个元素");

  // Esc：焦点不在面板里也照样能关（这正是把监听挪到 document 的原因）。
  const closed = [];
  h.fireDocument("keydown", {
    key: "Escape", defaultPrevented: false, preventDefault() { closed.push("esc"); },
  });
  assert.deepEqual(closed, ["esc"]);
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(second.attrs.role, undefined);
  assert.equal(h.backdrop(), null);
});

test("软键盘/旋转：视觉视口变了，展开中的面板高度跟着改", () => {
  const h = harness({ narrow: true, vvHeight: 812 });
  h.bindLobbyChatSheet();
  const column = h.build([line(1, noon(0))]);
  h.button(column).fire("click");
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "812px");

  // 软键盘把可视区压到 480：监听只在不展开时提前返回，展开时必须同步。
  h.visualViewport.height = 480;
  h.visualViewport.offsetTop = 96;
  h.visualViewport.fire("resize");
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "480px");
  assert.equal(column.style.getPropertyValue("--chat-sheet-top"), "96px");

  // 收起后不再跟着视口改（也不报错）。
  h.button(column).fire("click");
  h.visualViewport.height = 700;
  h.visualViewport.fire("resize");
  assert.equal(column.style.getPropertyValue("--chat-sheet-h"), "");
});

/* ---------------- 2b. 放大态的抬头 / 滚动锁 / 空态 / 触屏焦点 ---------------- */

const rosterOf = (n) => Array.from({ length: n }, (_, i) => ({
  identity_id: `id_human_${i}`, display: `人${i}`, kind: i ? "human" : "agent", client_family: "web",
}));

test("放大态抬头有人数与连接状态；换服/重绘后仍按最新名册写回", () => {
  const h = harness({ narrow: false });
  h.ONLINE.data = { connected: true, writable: true, lobby: { roster: rosterOf(3) }, profiles: {} };
  const column = h.build([line(1, noon(0))]);
  // 折叠态不占抬头位置，只在放大后出现。
  h.applyLobbyChatSheet();
  assert.equal(h.button(column).textContent, "放大");
  const count = byId(column, "lobby-chat-count");
  const link = byId(column, "lobby-chat-link");
  assert.ok(count && link, "放大抬头要有「人数」与「连接状态」两枚胶囊");
  assert.equal(count.textContent, "3 人在线");
  assert.equal(link.dataset.state, "connecting", "还没收到链接状态时先写「准备中」");

  h.button(column).fire("click");
  assert.equal(byId(column, "lobby-chat-count").textContent, "3 人在线");

  // 链接状态：live / retrying / error 各有自己的语气，不靠颜色单独表达。
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "live");
  assert.equal(byId(column, "lobby-chat-link").dataset.state, "live");
  assert.equal(byId(column, "lobby-chat-link").textContent, "已连接");
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "retrying");
  assert.equal(byId(column, "lobby-chat-link").dataset.state, "warn");
  assert.equal(byId(column, "lobby-chat-link").textContent, "重连中");
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "live");

  // 名册变了：下一次渲染把人数写回同一份常驻抬头。
  h.ONLINE.data.lobby.roster = rosterOf(5);
  h.syncLobbyChatHead();
  assert.equal(byId(column, "lobby-chat-count").textContent, "5 人在线");

  // 没有名册时也不留一个空白胶囊。
  h.ONLINE.data.lobby.roster = [];
  h.syncLobbyChatHead();
  assert.equal(byId(column, "lobby-chat-count").textContent, "暂无人在线");
});

test("放大时锁住页面滚动，还原/换服时解锁（背景不在遮罩后面跟着滚）", () => {
  const h = harness({ narrow: false });
  h.ONLINE.data = { connected: true, writable: true, lobby: { roster: rosterOf(2) }, profiles: {} };
  const column = h.build([line(1, noon(0))]);
  h.button(column).fire("click");
  assert.equal(h.body.classList.contains("chat-expanded"), true);
  h.button(column).fire("click");
  assert.equal(h.body.classList.contains("chat-expanded"), false);

  h.button(column).fire("click");
  h.resetOnlineChatState();
  assert.equal(h.body.classList.contains("chat-expanded"), false, "换服后不能还锁着页面滚动");
});

test("空态是一块带图标的说明，不是一行裸文本；第一条消息进来就收掉", () => {
  const h = harness({ narrow: false });
  const column = h.build([]);
  const empty = byClass(column, "lobby-empty");
  assert.ok(empty, "空态要带 .lobby-empty，方便放大态排版");
  assert.equal(empty.querySelector(".lobby-empty-title").textContent, "大厅还没人说话，打个招呼吧");
  assert.match(empty.querySelector(".lobby-empty-note").textContent, /@/);
  assert.ok(empty.querySelector(".lobby-empty-mark"), "图标是 CSS 画的界面记号");

  // 还在同步时不能说「没人说话」：空态文案跟着链接状态换成「正在同步」。
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "loading");
  assert.match(byClass(column, "lobby-empty-title").textContent, /正在同步/, "加载中不该谎报空大厅");
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "retrying");
  assert.match(byClass(column, "lobby-empty-title").textContent, /重连/, "断线时空态要说明在重连");
  h.setLobbyChatStatus(h.ONLINE.lobbyChat, "live");
  assert.equal(byClass(column, "lobby-empty-title").textContent, "大厅还没人说话，打个招呼吧");

  h.ONLINE.lobbyChat.store.appendLive({ msg_id: "new-1", ts: noon(0) * 1000, sender: "阿空", uid: "u1", text: "来了" });
  h.renderLobbyChatHistory(h.ONLINE.lobbyChat);
  assert.equal(byClass(column, "lobby-empty"), null, "有消息后空态要消失");
});

test("触屏打开不抢输入框焦点（软键盘不该盖掉刚放大的面板）", () => {
  const touch = harness({ narrow: true, coarse: true });
  touch.ONLINE.data = { connected: true, writable: true, lobby: { roster: [] }, profiles: {} };
  const column = touch.build([line(1, noon(0))]);
  assert.equal(touch.lobbyChatTouchFirst(), true);
  touch.button(column).fire("click");
  assert.equal(touch.ONLINE.chatExpanded, true);
  assert.equal(touch.composer(column).focused, undefined, "触屏不自动聚焦输入框");
  assert.equal(touch.document.activeElement, touch.button(column), "焦点留在还原按钮上");

  // 桌面（指针精确）仍然打开即进输入框。
  const desktop = harness({ narrow: false, coarse: false });
  desktop.ONLINE.data = { connected: true, writable: true, lobby: { roster: [] }, profiles: {} };
  const col2 = desktop.build([line(1, noon(0))]);
  desktop.button(col2).fire("click");
  assert.equal(desktop.composer(col2).focused, true);
});

/* ---------------- 3/4. 样式与结构守卫 ---------------- */

/** 取条件以 prelude 开头的 @media 块的 [start, end) 区间。
 *  条件后面可能还跟着 `and (pointer: coarse)` 这类附加项，所以 prelude 之后
 *  允许任意非 `{` 字符：同一断点下的每个 @media 都算「在断点内」。 */
function mediaSpans(text, prelude) {
  const spans = [];
  const pattern = new RegExp(`${prelude.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^{]*\\{`, "g");
  let match;
  while ((match = pattern.exec(text))) {
    let depth = 0;
    let i = text.indexOf("{", match.index);
    for (; i < text.length; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
    }
    spans.push([match.index, i]);
    pattern.lastIndex = i;
  }
  return spans;
}

/** 取某个选择器的声明体（`选择器 {…}` 的花括号里）。 */
function ruleOf(text, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.match(new RegExp(`${esc}\\s*\\{([^}]*)\\}`))?.[1] || "";
}

test("app.css：桌面是随视口取宽的大面板，内容对齐同一条阅读列", () => {
  const base = ruleOf(css, ".lobby-chat.is-expanded");
  assert.match(base, /position:\s*fixed/);
  assert.match(base, /left:\s*50%/, "桌面面板水平居中");
  assert.match(base, /top:\s*50%/);
  assert.match(base, /transform:\s*translate\(\s*-50%\s*,\s*-50%\s*\)/);

  // 宽度：clamp(下限, 视口比例 + 偏移, 上限)，再让出两侧安全边。按实际公式重算目标档位。
  const width = base.match(/width:\s*min\(clamp\((\d+)px,\s*([\d.]+)vw\s*\+\s*(\d+)px,\s*(\d+)px\)/);
  assert.ok(width, "宽度要用 clamp(下限, 视口比例 + 偏移, 上限)，别写死一个 760px");
  const [, minW, vw, off, maxW] = width.map(Number);
  const widthAt = (w) => Math.min(Math.max(minW, (vw / 100) * w + off), maxW);
  assert.ok(widthAt(1280) >= 760, `1280 至少 760px（实际 ${widthAt(1280)}）`);
  assert.ok(widthAt(1920) >= 1000 && widthAt(1920) <= 1200, `1920 目标 1000–1200（实际 ${widthAt(1920)}）`);
  assert.ok(widthAt(2560) >= 1300 && widthAt(2560) <= 1500, `2560 目标 1300–1500（实际 ${widthAt(2560)}）`);
  assert.ok(widthAt(3440) >= 1600 && widthAt(3440) <= 1800, `3440 目标 1600–1800（实际 ${widthAt(3440)}）`);
  assert.ok(maxW <= 1800, "上限别超过 1800px");
  assert.match(base, /calc\(100vw - 96px\)/, "两侧始终留安全边");
  assert.match(base, /height:\s*min\(84vh,\s*\d+px\)/, "高度按视口走");
  assert.match(base, /max-height:[^;]*calc\(100vh - 48px\)/, "高度上限外再留 24px 上下边");
  assert.match(base, /border-radius:\s*20px/);
  assert.match(base, /z-index:\s*40/);
  // 桌面不依赖 JS 量出来的高度（否则一个固定 viewport 值会把居中面板拉变形）。
  assert.doesNotMatch(base, /--chat-sheet-[ht]/);
  assert.doesNotMatch(base, /(^|;)\s*(left|right):\s*0\s*;/, "桌面不能左右贴边");
  assert.doesNotMatch(base, /font-size:[^;]*vw/, "字号不许跟视口缩放");

  // 抬头 / 消息 / 发送读同一个 --chat-gutter，面板再宽也不会把一句话拉成 1600px。
  assert.match(css, /\.lobby-chat\.is-expanded > \.block-head\s*\{[^}]*var\(--chat-gutter\)/);
  assert.match(css, /\.lobby-chat\.is-expanded \.online-chat\s*\{[^}]*var\(--chat-gutter\)/);
  assert.match(css, /\.lobby-chat\.is-expanded \.lobby-compose\s*\{[^}]*var\(--chat-gutter\)/);
  // 只有消息区滚：面板与发送区不滚，消息区吃掉剩余高度。
  assert.match(css, /\.lobby-chat\.is-expanded \.online-chat\s*\{[^}]*max-height:\s*none/);
  assert.match(css, /#online-lobby > \.chat\.is-expanded\s*\{[^}]*min-height:\s*0/,
    "面板高度自己定，别被列宽那套 ID 规则兜住");
});

test("app.css：平板用带边距的 sheet，手机贴满视觉视口（软键盘时不盖住输入区）", () => {
  const inSheet = mediaSpans(css, "@media (max-width: 1024px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  // 断点里先用一条只改内边距的规则，几何规则在它后面，取最后一条声明体。
  const sheetRules = [...inSheet.matchAll(/\.lobby-chat\.is-expanded\s*\{([^}]*)\}/g)].map((m) => m[1]);
  // 断点里还有短横屏的贴边覆盖，取带 translateX 的那条 sheet 几何规则。
  const sheetRule = sheetRules.find((rule) => /translateX\(-50%\)/.test(rule)) || "";
  assert.match(inSheet, /\.lobby-chat\.is-expanded\s*\{[^}]*--chat-gutter:\s*16px/,
    "sheet 用固定 16px 内边距，不再套桌面那套 80% 阅读列");
  assert.match(sheetRule, /left:\s*50%/);
  assert.match(sheetRule, /transform:\s*translateX\(-50%\)/, "平板 sheet 水平居中");
  assert.match(sheetRule, /top:\s*calc\(var\(--chat-sheet-top/, "顶部走 JS 的视觉视口");
  assert.match(sheetRule, /height:\s*calc\(var\(--chat-sheet-h/, "高度要能被 JS 的视觉视口值覆盖");
  assert.match(sheetRule, /width:\s*min\(100% - 32px/);
  assert.match(sheetRule, /border-radius:\s*20px/);

  const inNarrow = mediaSpans(css, "@media (max-width: 720px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  const narrowRule = ruleOf(inNarrow, ".lobby-chat.is-expanded");
  assert.match(narrowRule, /left:\s*0/);
  assert.match(narrowRule, /right:\s*0/);
  assert.match(narrowRule, /top:\s*var\(--chat-sheet-top/, "手机顶部走 JS 的视觉视口");
  assert.match(narrowRule, /height:\s*var\(--chat-sheet-h/, "高度跟视觉视口走");
  assert.match(narrowRule, /transform:\s*none/, "整屏时不能还带着居中位移");
  assert.match(narrowRule, /width:\s*auto/);
  assert.match(narrowRule, /max-height:\s*none/);
  assert.match(narrowRule, /border-radius:\s*0/);
  assert.match(inNarrow, /\.lobby-chat\.is-expanded \.lobby-compose\s*\{[^}]*env\(safe-area-inset-bottom\)/,
    "发送区要给手机 Home 指示条留出安全区");
  assert.match(inNarrow, /\.lobby-chat\.is-expanded > \.block-head\s*\{[^}]*env\(safe-area-inset-top\)/,
    "刘海屏上抬头要让开状态栏");

  // 按钮：宽窄屏都可见，窄屏靠右（桌面后面还有「长按或右键可引用」提示）。
  assert.match(css, /\.lobby-chat \.chat-expand\s*\{[^}]*display:\s*inline-flex/,
    "放大按钮桌面也要出现");
  assert.match(inNarrow, /\.lobby-chat \.chat-expand,[^{]*\{[^}]*margin-left:\s*auto/,
    "窄屏提示收起后按钮靠右（折叠态与放大态同一套）");
  assert.doesNotMatch(css, /\.chat-expand\s*\{\s*display:\s*none/, "别再默认收起按钮");

  // 折叠态的触屏命中区：视觉仍是 32px 胶囊，靠透明外扩到 44px。
  const coarse = mediaSpans(css, "@media (pointer: coarse)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  assert.match(coarse, /\.lobby-chat \.chat-expand::after\s*\{[^}]*inset:\s*-6px/,
    "折叠态的放大按钮也要 44px 命中区");
  assert.match(inNarrow, /\.lobby-chat\.is-expanded \.chat-expand\s*\{\s*min-height:\s*36px/);
});

test("app.css：放大后的面板两套主题都是实色，不透出后面的页面", () => {
  const base = ruleOf(css, ".lobby-chat.is-expanded");
  assert.match(base, /background:\s*var\(--sheet-bg\)/, "放大态要用实色面板底色");
  assert.doesNotMatch(base, /--chip-bg/, "--chip-bg 是半透明的，放大态不能用");
  assert.doesNotMatch(base, /background:[^;]*(?:rgba\(|transparent)/, "底色不许半透明");
  assert.doesNotMatch(base, /backdrop-filter/, "不许靠毛玻璃遮丑");
  // 深色主题对 .hall-block 的覆盖优先级更高，面板底色必须在 ID 规则里再钉一次。
  const pinned = ruleOf(css, "#online-lobby > .chat.is-expanded");
  assert.match(pinned, /background:\s*var\(--sheet-bg\)/);
  assert.match(pinned, /background-color:\s*var\(--white\)/);
  // sheet 断点里也不把底色改回半透明（PC 与移动统一）。
  const inSheet = mediaSpans(css, "@media (max-width: 1024px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  assert.doesNotMatch(ruleOf(inSheet, ".lobby-chat.is-expanded"), /background/);

  // 令牌本身：浅色 / 深色都得是实色，否则两套主题里总有一套透。
  // 暗色主题的选择器两仓不同（Nori 是 html[data-theme="dark"]，本仓是 html.dark）。
  const lightAt = css.indexOf(":root {");
  const darkAt = ['html[data-theme="dark"] {', "html.dark {"]
    .map((selector) => css.indexOf(selector, lightAt))
    .find((at) => at > 0);
  assert.ok(darkAt, "找不到深色主题那一块");
  const blocks = {
    light: css.slice(lightAt, darkAt),
    dark: css.slice(darkAt, css.indexOf("color-scheme: dark", darkAt)),
  };
  for (const [theme, block] of Object.entries(blocks)) {
    const value = block.match(/--sheet-bg:\s*([^;]+);/)?.[1] || "";
    assert.ok(value, `${theme} 主题要有 --sheet-bg`);
    assert.doesNotMatch(value, /rgba\(|transparent/, `${theme} 主题的 --sheet-bg 必须是实色`);
  }

  // 遮罩：盖住页面、压不住面板（z-index 低于面板），点它才有关闭的可能。
  const backdrop = ruleOf(css, ".lobby-chat-backdrop");
  assert.match(backdrop, /position:\s*fixed/);
  assert.match(backdrop, /inset:\s*0/);
  assert.match(backdrop, /z-index:\s*39/);
  assert.ok(Number(backdrop.match(/z-index:\s*(\d+)/)[1]) < Number(base.match(/z-index:\s*(\d+)/)[1]),
    "遮罩必须在面板下面，否则会挡住输入框");
});

test("放大态抬头结构：标题 / 人数 / 状态都在抬头里，标题带 id 供读屏使用", () => {
  const h = harness({ narrow: false });
  h.ONLINE.data = { connected: true, writable: true, lobby: { roster: rosterOf(2) }, profiles: {} };
  const column = h.build([line(1, noon(0))]);
  const head = column.children[0];
  assert.equal(head.className, "block-head lobby-chat-head", "抬头是可定位的 .lobby-chat-head");
  const title = byId(head, "lobby-chat-title");
  assert.ok(title, "标题要有 id，左上角也是同一处文字");
  assert.equal(title.textContent, "大厅聊天");
  assert.ok(byId(head, "lobby-chat-count"), "抬头要有人数胶囊");
  assert.ok(byId(head, "lobby-chat-link"), "抬头要有连接状态胶囊");
  const button = h.button(column);
  assert.equal(button.attrs["aria-keyshortcuts"], "Escape", "按钮要说明 Esc 可以还原");
  // 三个信息件都在抬头里，不在滚动区/发送区（放大后标题与状态不能被滚走）。
  assert.ok(head.contains(byId(head, "lobby-chat-count")));
  assert.equal(h.scroller(column).querySelector("#lobby-chat-count"), null);
  assert.equal(head.querySelector(".block-hint").textContent, "长按或右键可引用");
  h.applyLobbyChatSheet();
  h.button(column).fire("click");
  assert.match(head.querySelector(".block-hint").textContent, /Esc/, "放大后提示要说明怎么还原");
});

test("app.css：房间卡片保持收紧后的行距，别被悄悄放大回去", () => {
  const card = css.match(/\.room-card\s*\{([^}]*)\}/)?.[1] || "";
  assert.match(card, /padding:\s*7px 10px/, "卡片内边距是 7px 10px");
  assert.match(card, /gap:\s*5px/, "卡片行距是 5px");
  assert.match(css, /\.room-title \{[^}]*line-height:\s*1\.3/, "标题紧行高");
  assert.match(css, /\.room-chip \{[^}]*line-height:\s*15px/, "徽标行高写死 15px");
  assert.match(css, /\.room-main \{[^}]*gap:\s*2px/, "标题/徽标之间的缝是 2px");
  // 卡片本身仍不写死宽高（自适应网格）。
  assert.doesNotMatch(card, /\bheight:\s*\d+px/);
});

test("app.css：开局前房间聊天抽屉在横屏短窗口里不越出视口（下限跟着 65vh 收）", () => {
  // <=719 的抽屉口径：fixed + max-height: 65vh（min-height 归零）。
  const drawerNarrow = mediaSpans(css, "@media (max-width: 719px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  const drawer = ruleOf(drawerNarrow, ".chat-win");
  assert.match(drawer, /position:\s*fixed/);
  assert.match(drawer, /max-height:\s*65vh/);
  assert.match(drawer, /min-height:\s*0/);

  // <=640 的开局前补丁不能再用绝对 px 下限反压 max-height：min-height 赢过
  // max-height，568x320 横屏时 360px 的面板会从底部 8px 处向上顶出视口，
  // 抬头与折叠按钮（都是 flex: none）就跟着跑到屏幕外。
  const mobile = mediaSpans(css, "@media (max-width: 640px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  const preGame = ruleOf(mobile, ".online-room .room-side.is-pre-game .side-chat .chat-win");
  assert.match(preGame, /min-height:\s*min\(\s*360px\s*,\s*65vh\s*\)/,
    "下限要和抽屉的 65vh 用同一个上限");
  assert.doesNotMatch(preGame, /min-height:\s*\d+px/, "绝对 px 下限会压过 max-height");

  // 抽屉贴着 bottom: 8px，可用高度就是 65vh：横屏短窗口取 65vh 才不会溢出，
  // 高视口（65vh > 360px）仍取 360px，保留可用消息区。
  const top = (vh) => vh - 8 - Math.min(360, vh * 0.65);
  assert.ok(top(320) >= 44, `568x320 的抽屉顶部要给抬头留位置：${top(320)}`);
  assert.ok(top(360) >= 44, `640x360 的抽屉顶部要给抬头留位置：${top(360)}`);
  assert.equal(Math.min(360, 320 * 0.65), 208, "320 高时取 65vh（208px），不取 360px");
  assert.equal(Math.min(360, 844 * 0.65), 360, "竖屏高视口仍按 360px 留可用高度");
  assert.equal(Math.min(360, 800 * 0.65), 360, "桌面高度不受影响");
});

test("放大按钮只挂在大厅聊天列，且带 aria 关联", () => {
  const h = harness({ narrow: true });
  const column = h.build([line(1, noon(0))]);
  const button = h.button(column);
  assert.ok(button, "聊天列要有放大按钮");
  assert.equal(button.type, "button");
  assert.equal(button.attrs["aria-controls"], "lobby-chat");
  assert.equal(button.id, "lobby-chat-expand");
  // 按钮在抬头里（第一层子节点），不在滚动区或发送区里。
  assert.ok(column.children[0].querySelector("#lobby-chat-expand"), "按钮要在块抬头里");
  assert.equal(h.scroller(column).querySelector("#lobby-chat-expand"), null);
  // 抬头标题与滚动区仍是原来的结构（放大没有搬动消息区）。
  assert.equal(column.children[0].querySelector("h3").textContent, "大厅聊天");
  assert.equal(h.scroller(column).id, "lobby-chat");
});

test("renderLobbyBlocks 挂回常驻聊天列并写回状态；天分隔插在增量里", () => {
  const render = source.slice(source.indexOf("function renderLobbyBlocks"));
  assert.match(render.slice(0, 1200), /appendChild\(lobbyChatColumn\(\)\)/, "聊天列是常驻节点，不能被每轮重建");
  assert.match(render.slice(0, 1200), /applyLobbyChatSheet\(\);/, "重建结尾必须写回放大状态");
  assert.match(render.slice(0, 1200), /startLobbyChatLink\(\);/, "大厅可见时才建立聊天链接");
  assert.doesNotMatch(render.slice(0, 1200), /slot\.textContent = ""/, "未变化的轮询不能清空整个大厅槽");
  const column = source.slice(source.indexOf("function appendLobbyChatLine"), source.indexOf("function updateLobbyChatLine"));
  assert.match(column, /el\("div", "chat-day", day\.label\)/, "天分隔要插在增量里");
  assert.match(column, /view\.last = null;/, "跨天要断开分组");
});

/* 房间/观战接管这一条只能读源码钉住：renderHall 要建整个大厅外壳（几十个 $ 节点），
 * 在单测里驱动它等于把整页 DOM 搬进来，反而更难看出「谁说谎」。行为侧另有两条
 * 兜底：面板不在时 applyLobbyChatSheet 收回状态、closeLobbyChatSheet 收遮罩与角色。 */
test("renderHall：房间/观战接管时收起放大态（不然房间会被遮罩盖住）", () => {
  const hall = source.slice(source.indexOf("function renderHall"));
  assert.ok(hall, "找不到 renderHall");
  // 两个仓的分支名不同（Nori：if (room || watching)，Kira：if (shown)），都认。
  // 上限 600 字：分支正文很短，超过了说明取到的是别的块，宁可红。
  const branch = hall.match(/if \((?:room \|\| watching|shown)\) \{([\s\S]{0,600}?)\n {2}\}/);
  assert.ok(branch, "找不到「进房间/观战」那个分支，先确认分支写法");
  assert.match(branch[1], /ONLINE\.lobbyNewCount = 0;/, "取到的应该就是接管分支（复位阅读锚点那段）");
  assert.match(branch[1], /closeLobbyChatSheet\(\);/, "接管时要收放大态和 body 遮罩");

  // 行为侧兜底：面板还在时 closeLobbyChatSheet 会把角色、遮罩、状态一起收干净。
  const h = harness({ narrow: false });
  const column = h.build([line(1, noon(0))]);
  h.button(column).fire("click");
  assert.equal(column.attrs["aria-modal"], "true");
  assert.ok(h.backdrop());
  h.closeLobbyChatSheet();
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(column.attrs["aria-modal"], undefined);
  assert.equal(h.backdrop(), null);
});
/* online-lobby-chat-sheet.test.js — 大厅群聊的「天分隔 + 窄屏整屏面板 + 样式守卫」。
 *
 * 与 online-lobby-catch-up.test.js 同一套做法：把 online-hub.js 的 import/export
 * 剥掉，在 runInNewContext 里配一份最小 DOM，直接调真实实现（不重写一份渲染）。
 * 覆盖：
 * 1) 换天才插 `.chat-day`，标签是今天/昨天/月日，跨天不并进上一条的连写；
 * 2) 窄屏「放大/还原」是面板状态类：轮询重建新节点后按状态写回，按钮与
 *    aria-expanded 同步；离开大厅/换视图/换服都收回；
 * 3) app.css 的守卫：整屏规则只在 ≤720px 里出现、发送区让开安全区、
 *    房间卡片的内边距不再被悄悄放大。
 *
 * Run: cd web && node --test tests/online-lobby-chat-sheet.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as online from "../shared/online-core.js";

const source = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

/* 只剥 import / export 关键字：这个模块没有自启动调用，只在 initOnlineHub 里绑节点。 */
const hub = source.replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "");

const NARROW = "(max-width: 720px)";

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

function makeNode(tag = "div") {
  const names = new Set();
  const props = new Map();
  const node = {
    tagName: String(tag).toUpperCase(),
    id: "",
    textContent: "",
    value: "",
    dataset: {},
    children: [],
    attrs: {},
    handlers: new Map(),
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
    appendChild(child) { node.children.push(child); return child; },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    getAttribute(name) { return node.attrs[name] ?? null; },
    removeAttribute(name) { delete node.attrs[name]; },
    addEventListener(type, fn) { node.handlers.set(type, fn); },
    removeEventListener(type) { node.handlers.delete(type); },
    fire(type, payload = {}) { return node.handlers.get(type)?.(payload); },
    focus() { node.focused = true; },
    blur() { node.focused = false; },
    remove() { node.isConnected = false; },
    getClientRects() { return node.visible ? [{ width: 390, height: 640 }] : []; },
    querySelector(selector) {
      if (selector.startsWith(".")) return byClass(node, selector.slice(1));
      if (selector.startsWith("#")) return byId(node, selector.slice(1));
      const tag = selector.toUpperCase();
      return walk(node, (n) => n.tagName === tag);
    },
  };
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
const byClass = (root, name) => walk(root, (n) => n.classList.contains(name));
const byId = (root, id) => (root.id === id ? root : walk(root, (n) => n.id === id));

function harness({ narrow = true, vvHeight = 640 } = {}) {
  const byIdMap = new Map();
  let column = null;
  const docNode = makeNode("html");
  docNode.visible = true;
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
    matches: narrow,
    media: NARROW,
    addEventListener(type, fn) { mqHandlers.set(type, fn); },
    removeEventListener(type) { mqHandlers.delete(type); },
    addListener(type, fn) { mqHandlers.set(type, fn); },
    fire(type) { mqHandlers.get(type)?.(); },
  };
  const window = {
    matchMedia: (query) => ({ ...mediaQuery, matches: query === NARROW ? narrow : false }),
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
      const rest = selector.slice("#online-lobby ".length);
      return rest.startsWith("#") ? byId(column, rest.slice(1))
        : rest.startsWith(".") ? byClass(column, rest.slice(1))
          : null;
    }
    if (selector.startsWith("#")) {
      const id = selector.slice(1);
      // 单发选择器（#lobby-chat-expand 之类）先看登记的 id，再看当前聊天列里有没有。
      return byIdMap.get(id) || (column ? byId(column, id) : null);
    }
    return null;
  };
  const document = {
    hidden: false,
    documentElement: docNode,
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createTextNode: (textContent) => ({ textContent }),
    getElementById: (id) => byIdMap.get(id) || null,
    querySelector: resolve,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  for (const id of ["tab-local", "tab-online", "panel-local", "panel-online"]) byIdMap.set(id, makeNode("div"));

  const context = runInNewContext(`${hub}\n
    ({ ONLINE, lobbyChatColumn, chatDayInfo, applyLobbyChatSheet, toggleLobbyChatSheet,
       lobbyChatSheetOn, syncLobbyChatSheetSize, bindLobbyChatSheet, resetOnlineChatState,
       showHubTab });`, {
    ...online, window, document, navigator: { onLine: true },
    location: { origin: "https://test.invalid" },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    setTimeout: (fn) => { void fn; return 0; },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  });

  return {
    ...context,
    document,
    window,
    visualViewport,
    mediaQuery,
    setColumn(node) { column = node; },
    column: () => column,
    /* 每次重建都把「已见序号」清零，否则第二批行会带 is-new 动画类干扰断言。
     * 事件先过一遍真实的 normalizeLobbyEvents：页面拿到的就是这一层归一化后的行。 */
    build(raw) {
      context.ONLINE.lobbySeenSeq = 0;
      context.ONLINE.lobbyNewCount = 0;
      context.ONLINE.lobbyScroll = { top: 0, atBottom: true };
      const next = context.lobbyChatColumn(online.normalizeLobbyEvents(raw));
      column = next;
      return next;
    },
    scroller(node) { return byId(node, "lobby-chat"); },
    button(node) { return byId(node, "lobby-chat-expand"); },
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
const line = (seq, ts, { uid = "u1", display = "阿空", kind = "" } = {}) => ({
  msg_id: `m-${seq}`, seq, ts, text: `第 ${seq} 句`,
  sender: { identity_id: uid, display, kind },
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
    { msg_id: "a-1", seq: 1, text: "没有时间" },
    { msg_id: "a-2", seq: 2, text: "也没有" },
  ]);
  const rows = h.scroller(noTs).children;
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((n) => n.classList.contains("chat-day")).length, 0);
  assert.deepEqual(rows.map((n) => n.dataset.msgId), ["a-1", "a-2"]);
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

test("宽屏永远不会进整屏态：matchMedia 不匹配时状态自己收回", () => {
  const h = harness({ narrow: false });
  const column = h.build([line(1, noon(0))]);
  h.ONLINE.chatExpanded = true;
  h.applyLobbyChatSheet();
  assert.equal(h.lobbyChatSheetOn(), false);
  assert.equal(h.ONLINE.chatExpanded, false);
  assert.equal(column.classList.contains("is-expanded"), false);
  assert.equal(h.button(column).textContent, "放大");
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

test("app.css：整屏规则只在 ≤720px 里，发送区让开安全区", () => {
  const inNarrow = mediaSpans(css, "@media (max-width: 720px)")
    .map(([from, to]) => css.slice(from, to)).join("\n");
  assert.match(inNarrow, /\.lobby-chat\.is-expanded\s*\{/, "整屏面板必须在窄屏断点里");
  assert.match(inNarrow, /\.lobby-chat\.is-expanded\s*\{[^}]*position:\s*fixed/);
  assert.match(inNarrow, /\.lobby-chat\.is-expanded\s*\{[^}]*height:\s*var\(--chat-sheet-h/,
    "高度要能被 JS 的视觉视口值覆盖");
  assert.match(inNarrow, /\.lobby-chat\.is-expanded \.lobby-compose\s*\{[^}]*env\(safe-area-inset-bottom\)/,
    "发送区要给手机 Home 指示条留出安全区");
  assert.match(inNarrow, /\.lobby-chat \.chat-expand\s*\{[^}]*display:\s*inline-flex/,
    "放大按钮只在窄屏出现");

  // 断点之外不许有整屏规则（否则桌面会莫名铺满）。
  // 从后往前删：先删靠前的区间会让后面 span 的下标整体位移，守卫会误红或假绿。
  const outside = mediaSpans(css, "@media (max-width: 720px)")
    .sort((a, b) => b[0] - a[0])
    .reduce((text, [from, to]) => `${text.slice(0, from)}\u0000${text.slice(to)}`, css);
  assert.match(outside, /\.room-card\s*\{/, "剥掉断点后仍应留下基础规则（证明没有切错区间）");
  assert.doesNotMatch(outside, /\.lobby-chat\.is-expanded/, "整屏规则不能漏到断点外");
  assert.match(css, /\.chat-expand\s*\{\s*display:\s*none;/, "默认（桌面）收起放大按钮");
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

test("renderLobbyBlocks 每次重建都把状态写回，天分隔真的插在消息循环里", () => {
  // DOM 单测只能替它调一次 apply；这里钉住页面侧那一行，删掉就会红。
  const render = source.slice(source.indexOf("function renderLobbyBlocks"));
  assert.match(render.slice(0, 700), /applyLobbyChatSheet\(\);/, "重建结尾必须写回放大状态");
  const column = source.slice(source.indexOf("function lobbyChatColumn"), source.indexOf("function updateChatJump"));
  assert.match(column, /el\("div", "chat-day", day\.label\)/, "天分隔要插在消息循环里");
  assert.match(column, /prev = null;/, "跨天要断开分组");
});
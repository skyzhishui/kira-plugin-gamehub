/* tests/uno.test.js — UNO 页面纯逻辑 + 注册表 + 契约守门（node:test，零依赖）。
 *
 * 覆盖：
 * 1) 牌 ID / 颜色解析、手牌排序、规范 move ↔ 中文；
 * 2) 合法动作只认 view.legal（playableMap / colorsFor / selectionMoveOf）；
 * 3) 阶段与回合判断、抽牌与挑战视图；
 * 4) registry 目录模块、封面候选与 ?v=；
 * 5) match.js / hub.js / shared/matches.js 的 GAME_NAMES 与牌类分支隔离。
 *
 * 运行：node --test tests/uno.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  COLOR_LABELS,
  cardLabel,
  canActNow,
  canPlayCard,
  colorsFor,
  countOf,
  discardFan,
  drawnOf,
  fitOf,
  lastMoveText,
  logTextOf,
  moveForCard,
  moveText,
  myTurnOf,
  needText,
  parseCard,
  parseMove,
  phaseOf,
  playableMap,
  seatNameOf,
  selectionMoveOf,
  sortHand,
  symbolOf,
  topColor,
  topOf,
  winnerSeat,
  youOf,
} from "../games/uno/logic.js";
import { mountTable } from "../games/uno/table.js";

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const hasPr5Ui = () => fs.existsSync(new URL("../shared/match-render.js", import.meta.url));

/** These cross-layer tests read the PR5 UI. In the PR3 minimal compat stack
 * shared/match-render.js is intentionally absent, so skip explicitly; the
 * final stack still runs every assertion. */
function skipWithoutPr5Ui(t) {
  if (hasPr5Ui()) return false;
  t.skip("shared/match-render.js is not part of this PR stack");
  return true;
}

/* ---------------- 牌面 ---------------- */

test("牌 ID：数字 / 功能牌 / Wild 全解析，非法值返回 null", () => {
  assert.equal(parseCard("R5").kind, "number");
  assert.equal(parseCard("R5").rank, "5");
  assert.equal(parseCard("r5").id, "R5", "大小写宽容");
  assert.equal(parseCard("Y0").kind, "number");
  assert.equal(parseCard("RS").kind, "skip");
  assert.equal(parseCard("RR").kind, "reverse");
  assert.equal(parseCard("RD2").kind, "draw2");
  assert.equal(parseCard("BD2").label, "蓝 +2");
  assert.equal(parseCard("W").kind, "wild");
  assert.equal(parseCard("W").isWild, true);
  assert.equal(parseCard("WD4").kind, "wild4");
  for (const bad of ["", "Z5", "R10", "Y10", "G10", "B10", "R11", "R", "S3", null, undefined, "5R"]) {
    assert.equal(parseCard(bad), null, `应拒绝 ${String(bad)}`);
  }
  assert.equal(parseCard({ id: "R10" }), null);
  const parsed = parseCard("B9");
  assert.equal(parseCard(parsed), parsed);
  assert.equal(symbolOf("RS"), "skip");
  assert.equal(symbolOf("WD4"), "wild4");
  assert.equal(symbolOf("R5"), "");
  assert.equal(cardLabel("W"), "万能牌");
});

test("手牌排序：R→Y→G→B，同色数字升序，功能牌在后，Wild 最后", () => {
  const hand = ["W", "R9", "G5", "R0", "RR", "Y3", "WD4", "R5"];
  assert.deepEqual(sortHand(hand), ["R0", "R5", "R9", "RR", "Y3", "G5", "W", "WD4"]);
  assert.deepEqual(hand, ["W", "R9", "G5", "R0", "RR", "Y3", "WD4", "R5"], "不改入参");
  assert.deepEqual(sortHand(["bad", null, "B2"]), ["B2"]);
});

test("叠压档位：牌越多越紧", () => {
  assert.equal(fitOf(7), "xl");
  assert.equal(fitOf(9), "lg");
  assert.equal(fitOf(13), "sm");
  assert.equal(fitOf(19), "xs");
  assert.equal(fitOf(26), "xxs");
  assert.equal(fitOf(0), "xl");
});

/* ---------------- move 解析与人话 ---------------- */

test("parseMove：规范形式与宽容别名", () => {
  assert.deepEqual(parseMove("play R5"), { verb: "play", card: "R5", color: "", raw: "play R5" });
  assert.equal(parseMove("play w red").color, "R");
  assert.equal(parseMove("出 W 红").color, "R");
  assert.equal(parseMove("R5").verb, "play");
  assert.equal(parseMove("draw").verb, "draw");
  assert.equal(parseMove("抽一张").verb, "draw");
  assert.equal(parseMove("过").verb, "end");
  assert.equal(parseMove("挑战").verb, "challenge");
  assert.equal(parseMove("接受").verb, "pass");
  assert.equal(parseMove(""), null);
  assert.equal(parseMove("nonsense"), null);
  assert.equal(parseMove("play R10"), null);
});

test("moveText：日志显示中文，不出现英文协议", () => {
  assert.equal(moveText("play R5"), "出 红 5");
  assert.equal(moveText("play RS"), "出 红 禁止");
  assert.equal(moveText("play RD2"), "出 红 +2");
  assert.equal(moveText("play W R"), "出 万能牌 · 改红");
  assert.equal(moveText("play WD4 B"), "出 万能 +4 · 改蓝");
  assert.equal(moveText("draw"), "抽一张");
  assert.equal(moveText("end"), "不出");
  assert.equal(moveText("challenge"), "挑战 +4");
  assert.equal(moveText("pass"), "接受 +4");
  assert.equal(moveText("resign"), "认输");
  assert.doesNotMatch(moveText("play W G"), /play|G/, "不残留英文/色码");
});

test("logTextOf：线上 log 只有规范 move，中文由前端独立翻译", () => {
  // 线上契约 {seat, move, t}：没有 text、没有 cards
  const wire = [
    ["play R5", "出 红 5"],
    ["play RS", "出 红 禁止"],
    ["play RR", "出 红 反转"],
    ["play BD2", "出 蓝 +2"],
    ["play W R", "出 万能牌 · 改红"],
    ["play WD4 G", "出 万能 +4 · 改绿"],
    ["draw", "抽一张"],
    ["end", "不出"],
    ["challenge", "挑战 +4"],
    ["pass", "接受 +4"],
    ["resign", "认输"],
  ];
  for (const [move, text] of wire) {
    assert.equal(logTextOf({ seat: 0, move, t: 1 }), text, move);
    // 契约外的字段不得影响公开文案（防止将来两份文案分叉）
    assert.equal(logTextOf({ seat: 0, move, t: 1, text: "外部文案", cards: ["R5"] }), text, move);
  }
  assert.equal(logTextOf({ seat: 0, t: 1 }), "", "没有 move 就没有文案");
  assert.equal(logTextOf({ seat: 0, move: "something-else", t: 1 }), "", "认不出的 move 交给占位符");
  assert.equal(logTextOf(null), "");
  assert.doesNotMatch(logTextOf({ seat: 0, move: "play W R" }), /play|\bR\b/, "不残留英文协议/色码");
});

test("lastMoveText：服务端中文直接显示，旧帧的规范 move 才就地翻", () => {
  assert.equal(lastMoveText({ lastMove: "出 万能牌 · 改绿" }), "出 万能牌 · 改绿");
  assert.equal(lastMoveText({ lastMove: "play WD4 G" }), "出 万能 +4 · 改绿");
  assert.equal(lastMoveText({ lastMove: "" }), "");
  assert.equal(lastMoveText({}), "");
});

/* ---------------- 合法动作（唯一来源 view.legal） ---------------- */

const view = (over = {}) => ({
  phase: "play",
  players: 2,
  current: 0,
  direction: 1,
  top: { card: "G7", color: "G" },
  discardTop: [
    { card: "R5", color: "R" },
    { card: "G7", color: "G" },
  ],
  counts: [8, 7],
  hand: ["R5", "R7", "Y3", "G5", "W", "WD4"],
  drawn: null,
  legal: ["play R7", "play G5", "play W R", "play W Y", "play W G", "play W B", "play WD4 G", "draw"],
  myTurn: true,
  you: 0,
  pendingDraw: 0,
  challenge: null,
  winner: null,
  lastMove: "",
  ...over,
});

const match = { id: "uno1", kind: "uno", me: 0, seats: [{ kind: "human", name: "阿空" }, { kind: "ai", name: "诺里" }], view: view() };

test("topOf / topColor / discardFan：读服务端有效颜色", () => {
  assert.equal(topOf(view()).card.id, "G7");
  assert.equal(topColor(view()), "G");
  const wildTop = topOf(view({ top: { card: "W", color: "B" } }));
  assert.equal(wildTop.card.id, "W");
  assert.equal(topColor(view({ top: { card: "W", color: "B" } })), "B");
  assert.deepEqual(discardFan(view(), 4).map((x) => x.card.id), ["R5", "G7"]);
  assert.equal(topOf(view({ top: null })), null);
  assert.equal(topColor(view({ top: { card: "W", color: "" } })), "");
});

test("playableMap / canPlayCard：只认 legal 里明确给出的牌", () => {
  const map = playableMap(view());
  assert.ok(map.has("R7"));
  assert.ok(map.has("G5"));
  assert.ok(map.has("W"));
  assert.ok(!map.has("R5"), "顶牌 G7 下 R5 不在 legal");
  assert.ok(!map.has("Y3"));
  assert.deepEqual(colorsFor(view(), "W"), ["R", "Y", "G", "B"]);
  assert.deepEqual(colorsFor(view(), "R7"), []);
  assert.equal(canPlayCard(view(), "R7"), true);
  assert.equal(canPlayCard(view(), "R5"), false);
  assert.equal(canPlayCard(view(), "W"), true);
  const noWild = view({ legal: ["play R7", "draw"] });
  assert.equal(canPlayCard(noWild, "W"), false, "Wild 没有颜色就不能出");
});

test("selectionMoveOf：普通牌/万能牌都要命中 legal 才返回 move", () => {
  assert.equal(selectionMoveOf(view(), "R7", ""), "play R7");
  assert.equal(selectionMoveOf(view(), "R5", ""), "");
  assert.equal(selectionMoveOf(view(), "W", ""), "", "没选色不给 move");
  assert.equal(selectionMoveOf(view(), "W", "B"), "play W B");
  assert.equal(selectionMoveOf(view(), "W", "G"), "play W G");
  assert.equal(selectionMoveOf(view({ legal: ["play W G"] }), "W", "R"), "");
  assert.equal(selectionMoveOf(view({ legal: ["draw"] }), "R7", ""), "");
});

test("moveForCard：规范形式（Wild 带颜色，未选色不带）", () => {
  assert.equal(moveForCard("R5"), "play R5");
  assert.equal(moveForCard("W", "Y"), "play W Y");
  assert.equal(moveForCard("W", ""), "play W");
  assert.equal(moveForCard("nope"), "");
});

/* ---------------- 回合 / 阶段 / 抽牌 / 挑战 ---------------- */

test("youOf / myTurnOf / phaseOf / countOf / seatNameOf", () => {
  assert.equal(youOf(view(), match), 0);
  assert.equal(youOf(view({ you: null }), match), null, "view.you=null 即观战，不被 match.me 翻案");
  assert.equal(myTurnOf(view(), 0), true);
  assert.equal(myTurnOf(view({ myTurn: false }), 0), false);
  assert.equal(phaseOf(view({ phase: "challenge" })), "challenge");
  assert.equal(phaseOf(view({ phase: "weird" })), "");
  assert.equal(countOf(view(), 1), 7);
  assert.equal(countOf(view(), 9), null);
  assert.equal(seatNameOf(match, 1), "诺里");
  assert.equal(seatNameOf({ seats: [] }, 2), "玩家 3");
});

test("drawnOf：只有抽牌者本人能看到抽到的牌", () => {
  const v = view({ drawn: { seat: 0, card: "B7" }, legal: ["play B7", "end"] });
  assert.equal(drawnOf(v, 0).card.id, "B7");
  assert.equal(drawnOf(v, 1), null);
  assert.equal(drawnOf(view(), 0), null);
});

test("挑战视图：challenge 公开字段与文案", () => {
  const v = view({
    phase: "challenge",
    current: 0,
    challenge: { by: 0, of: 1, card: "WD4", prevColor: "G" },
    legal: ["challenge", "pass"],
    myTurn: true,
    top: { card: "WD4", color: "B" },
  });
  assert.equal(v.challenge.prevColor, "G");
  assert.match(needText(v, match, 0), /要挑战吗/);
  assert.match(needText({ ...v, myTurn: false }, match, 1), /等待/);
  assert.equal(canActNow(v, { canAct: true, you: 0 }), true);
  assert.equal(canActNow({ ...v, myTurn: false }, { canAct: true, you: 1 }), false);
});

test("needText / canActNow：出牌、观战、终局", () => {
  assert.match(needText(view(), match, 0), /轮到你出牌/);
  assert.match(needText(view({ myTurn: false, current: 1 }), match, 0), /等待 诺里 出牌/);
  assert.equal(canActNow(view(), { canAct: false, you: 0 }), false);
  assert.equal(canActNow(view(), { canAct: true, busy: true, you: 0 }), false);
  assert.equal(canActNow(view({ legal: [] }), { canAct: true, you: 0 }), false);
  assert.equal(winnerSeat(view({ phase: "over", winner: 1 })), 1);
  assert.equal(winnerSeat(view()), null);
});

/* ---------------- 注册表 / 模块契约 ---------------- */

test("registry：uno 是目录模块，封面/素材带 ?v=u1", async () => {
  const { DIR_MODULES, moduleUrls, cardCoverCandidates, gameAssetPath, loadGameModule } = await import(
    "../games/registry.js"
  );
  assert.equal(DIR_MODULES.has("uno"), true);
  assert.match(moduleUrls("uno")[0], /\/games\/uno\/index\.js$/);
  assert.match(moduleUrls("uno")[1], /\/games\/uno\.js$/);
  assert.deepEqual(cardCoverCandidates("uno"), [
    "./games/uno/assets/card-uno.png?v=u1",
    "./games/uno/assets/card-uno.svg?v=u1",
    "./assets/card-uno.png",
  ]);
  assert.equal(gameAssetPath("uno", "sticker-paw.png"), "./games/uno/assets/sticker-paw.png");
  const mod = await loadGameModule("uno");
  assert.ok(mod && mod.default && mod.default.kind === "uno");
});

test("模块契约：kind/moveHint/mount 同形，文案不含内部术语", async () => {
  const mod = await import("../games/uno/index.js");
  const d = mod.default;
  assert.equal(d.kind, "uno");
  assert.equal(typeof d.mount, "function");
  assert.equal(typeof d.moveHint, "string");
  assert.ok(d.moveHint.length > 0);
  assert.doesNotMatch(d.moveHint, /AI|artificial|provider|runtime|hidden_information|bot/i);
  assert.ok(d.moveHint.includes("颜色"), "要提醒万能牌选色");
});

test("GAME_NAMES：唯一一份在 shared/matches.js，两个页面都从它导入", (t) => {
  if (skipWithoutPr5Ui(t)) return;
  assert.match(read("shared/matches.js"), /uno:\s*"UNO"/, "shared/matches.js 的 GAME_NAMES 缺少 uno");
  for (const file of ["hub.js", "match.js"]) {
    const src = read(file);
    assert.ok(src.includes("GAME_NAMES"), `${file} 必须使用共享 GAME_NAMES`);
    assert.match(src, /from "\.\/shared\/matches\.js/, `${file} 必须从 shared/matches.js 导入`);
    assert.doesNotMatch(src, /const GAME_NAMES = \{/, `${file} 不得再存一份 GAME_NAMES`);
  }
});

test("单例导入：hub/match/shared-matches 都使用 mode.js?v=k19", () => {
  const expected = {
    "hub.js": "./shared/mode.js?v=k19",
    "match.js": "./shared/mode.js?v=k19",
    "shared/matches.js": "./mode.js?v=k19",
  };
  for (const [file, specifier] of Object.entries(expected)) {
    const found = [...read(file).matchAll(/from "([^"]*mode\.js[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(found, [specifier], `${file} must import the singleton ${specifier}`);
  }
});

test("对局渲染核心：牌类分支用 CARD_KINDS 且 UNO 走独立日志口径", (t) => {
  if (skipWithoutPr5Ui(t)) return;
  // 座位/状态/记录渲染核心在 shared/match-render.js（本地对局与在线房间共用）。
  const src = read("shared/match-render.js");
  assert.match(src, /CARD_KINDS\s*=\s*new Set\(\["doudizhu",\s*"uno"\]\)/);
  assert.match(src, /function isCardGame\(match\) \{\s*return CARD_KINDS\.has\(/);
  assert.match(src, /function isDoudizhu\(match\) \{/);
  assert.match(src, /logTextOf as unoLogText/);
  // UNO 的日志行必须在 doudizhu 牌面解析之前分流
  const logBlock = src.slice(src.indexOf("export function logModels("));
  const unoAt = logBlock.indexOf("if (isUno(match))");
  const dzParseAt = logBlock.indexOf("tokens.map(");
  assert.ok(unoAt > 0 && unoAt < dzParseAt, "UNO 日志必须先于斗地主解析分支");
  assert.match(logBlock, /unoLogText\(entry\)/);
  // 斗地主专属的阵营片必须仍由 isDoudizhu 守门
  assert.match(src, /if \(isDoudizhu\(match\) && three && !\(thinking && !isMine\)\)/);
});

test("hub.js：大厅牌类文案同一口径（UNO 的 view.current 兜底）", (t) => {
  if (skipWithoutPr5Ui(t)) return;
  const src = read("hub.js");
  assert.match(src, /CARD_KINDS\s*=\s*new Set\(\["doudizhu",\s*"uno"\]\s*\)/);
  assert.match(src, /function isCardGame\(match\) \{\s*return CARD_KINDS\.has\(/);
  assert.match(src, /function cardThinkingVerb\(match\)/);
  assert.match(src, /function unoSeatOf\(match\)/);
});

test("对局页：UNO 日志只按规范 move 翻，不读 text/cards", (t) => {
  if (skipWithoutPr5Ui(t)) return;
  const src = read("shared/match-render.js");
  const logBlock = src.slice(src.indexOf("export function logModels("));
  const unoAt = logBlock.indexOf("if (isUno(match))");
  const dzParseAt = logBlock.indexOf("tokens.map(");
  assert.ok(unoAt > 0 && unoAt < dzParseAt, "UNO 日志必须先于斗地主解析分支");
  const unoBranch = logBlock.slice(unoAt, logBlock.indexOf("// 牌类：出牌记录"));
  assert.match(unoBranch, /unoLogText\(entry\)/);
  assert.doesNotMatch(unoBranch, /entry\.text|entry\.cards/, "线上没有 text/cards，不得渲染");
  assert.doesNotMatch(unoBranch, /doudizhuParseCard|doudizhuMoveText|doudizhuCardChip/);
});

test("match.html：加载 uno/table.css 且版本化", (t) => {
  if (skipWithoutPr5Ui(t)) return;
  const html = read("match.html");
  assert.match(html, /games\/uno\/table\.css\?v=u5/);
});

test("uno/table.css：作用域 + 四色 + 断点 + reduced-motion", () => {
  const css = read("games/uno/table.css");
  for (const height of [940, 820]) {
    assert.equal(css.split(`@media (min-width: 881px) and (max-height: ${height}px)`).length - 1, 1);
  }
  assert.match(css, /\.uno-shell\s*\{/);
  for (const token of ["--uno-red", "--uno-yellow", "--uno-green", "--uno-blue", "--uno-wild"]) {
    assert.ok(css.includes(token), `缺少 ${token}`);
  }
  for (const bp of ["max-width: 880px", "max-width: 480px", "max-width: 360px", "min-width: 1200px", "min-width: 1600px"]) {
    assert.ok(css.includes(bp), `缺少断点 ${bp}`);
  }
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /html\.dark/, "KiraAI 深色选择器是 html.dark");
  assert.doesNotMatch(css, /https?:\/\//, "不得引用远程图片");
  assert.doesNotMatch(css, /card-back\.jpg/, "KiraAI 牌背用 CSS 渐变，不复用 nori 位图");
});

test("uno/table.css：长手牌可横向滚动，弃牌记录保留功能牌符号", () => {
  const css = read("games/uno/table.css");
  // F12: 25+ cards (and 22+ on narrow screens) scroll instead of relying on a fixed step.
  assert.match(css, /\.uno-table\[data-fit="xxs"\] \.uno-hand \{[^}]*overflow-x: auto;/, "xxs long hands must scroll");
  assert.match(css, /\.uno-table\[data-fit="xs"\] \.uno-hand \{[^}]*overflow-x: auto;/, "narrow xs long hands must scroll");
  assert.match(css, /\.uno-table\[data-fit="xxs"\] \.uno-hand-row \{[^}]*width: max-content;/);
  assert.match(
    css,
    /\.uno-table\[data-fit="xxs"\] \.uno-hand \{ --uno-overlap: calc\(var\(--uno-card-w\) - 7px\); \}/,
    "xxs overlap must resolve against the hand card width"
  );
  // F13: discard chips hide corners, so the symbol image (or its CSS fallback) must stay.
  assert.match(css, /\.uno-recent-card \.uno-symbol \{ display: block; \}/);
  assert.doesNotMatch(css, /\.uno-recent-card \.uno-symbol \{ display: none; \}/);
});

/* ---------------- Duplicate-face buttons (fake DOM) ---------------- */

class UnoClassList {
  constructor() {
    this.set = new Set();
  }
  set value(v) {
    this.set = new Set(String(v == null ? "" : v).split(/\s+/).filter(Boolean));
  }
  get value() {
    return [...this.set].join(" ");
  }
  add(...names) {
    names.forEach((n) => n && this.set.add(String(n)));
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(String(n)));
  }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class UnoEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this.classList = new UnoClassList();
    this.textContentRaw = "";
    this.disabled = false;
    this.title = "";
    this.type = "";
  }
  set className(v) {
    this.classList.value = v;
  }
  get className() {
    return this.classList.value;
  }
  set textContent(v) {
    this.textContentRaw = String(v == null ? "" : v);
    this.children = [];
  }
  get textContent() {
    return this.textContentRaw + this.children.map((c) => c.textContent).join("");
  }
  appendChild(node) {
    if (!node) return node;
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn({ target: this, ...event });
  }
  click() {
    if (!this.disabled) this.dispatch("click");
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] != null ? this.attributes[name] : null;
  }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    }
    this.parentElement = null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 40, height: 60 };
  }
  querySelectorAll(selector) {
    const m = /^((?:\.[\w-]+)+)(?:\[data-([\w-]+)="([^"]*)"\])?$/.exec(selector);
    if (!m) return [];
    const classes = m[1].slice(1).split(".");
    const attr = m[2];
    const value = m[3];
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (classes.every((c) => child.classList.contains(c)) && (!attr || child.dataset[attr] === value)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

let unoAnimations = [];

function installUnoDom() {
  const prev = {
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
  };
  unoAnimations = [];
  UnoEl.prototype.animate = function animate() {
    let resolve;
    const finished = new Promise((r) => { resolve = r; });
    const anim = { finished, finish: () => resolve() };
    unoAnimations.push(anim);
    return anim;
  };
  globalThis.document = {
    createElement(tag) {
      return new UnoEl(tag);
    },
    createTextNode(text) {
      const node = new UnoEl("#text");
      node.textContent = String(text);
      return node;
    },
  };
  globalThis.getComputedStyle = () => ({ transform: "none", getPropertyValue: () => "" });
  return {
    restore() {
      globalThis.document = prev.document;
      globalThis.getComputedStyle = prev.getComputedStyle;
      UnoEl.prototype.animate = undefined;
      unoAnimations = [];
    },
  };
}

function unoNodes(root) {
  const out = [];
  const visit = (node) => {
    out.push(node);
    node.children.forEach(visit);
  };
  visit(root);
  return out;
}

function unoByClass(root, cls) {
  return unoNodes(root).filter((n) => n.classList.contains(cls));
}

function unoView(over = {}) {
  return {
    you: 0,
    current: 0,
    myTurn: true,
    phase: "play",
    players: 2,
    hand: ["R5", "R5", "Y7", "G2"],
    counts: [4, 7],
    legal: ["play R5", "draw", "end"],
    top: { card: "Y6", color: "Y" },
    discardTop: [{ card: "Y6", color: "Y" }],
    direction: 1,
    ...over,
  };
}

function unoMatch(view, version) {
  return {
    id: "uno-test",
    kind: "uno",
    me: 0,
    seats: [{ kind: "human", name: "阿空" }, { kind: "ai", name: "汐祈" }],
    view,
    version,
  };
}

test("uno/table.js：两张 R5 同时选中，动效结束后同时恢复可点", async () => {
  const dom = installUnoDom();
  try {
    const host = new UnoEl("div");
    const moves = [];
    const ctl = mountTable(host, { onPlace: (p) => moves.push(p) });
    const opts = { canAct: true, busy: false, over: false, delegated: false, hostName: "汐祈" };
    ctl.update(unoMatch(unoView(), 1), opts);
    const root = unoByClass(host, "uno-table")[0];
    const r5s = () => unoNodes(root).filter((n) => n.tagName === "BUTTON" && n.dataset.card === "R5");

    assert.equal(r5s().length, 2);
    assert.deepEqual(r5s().map((n) => n.getAttribute("aria-pressed")), ["false", "false"]);

    r5s()[0].click();
    assert.deepEqual(r5s().map((n) => n.getAttribute("aria-pressed")), ["true", "true"]);
    assert.ok(r5s().every((n) => n.classList.contains("selected")));
    assert.equal(root.dataset.selected, "R5");

    // An opponent play changes the top card and triggers the settle animation.
    ctl.update(
      unoMatch(
        unoView({
          top: { card: "R7", color: "R" },
          discardTop: [{ card: "Y6", color: "Y" }, { card: "R7", color: "R" }],
          counts: [4, 6],
        }),
        2
      ),
      opts
    );
    assert.equal(root.dataset.settling, "1");
    assert.deepEqual(r5s().map((n) => n.disabled), [true, true], "animation locks both copies");

    unoAnimations[0].finish();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(root.dataset.settling, "");
    assert.deepEqual(r5s().map((n) => n.disabled), [false, false], "both copies unlock");
    assert.deepEqual(r5s().map((n) => n.getAttribute("aria-pressed")), ["true", "true"]);
    assert.equal(moves.length, 0);
  } finally {
    dom.restore();
  }
});

test("assets/README.md：记录复用件与已交付正式素材，不含密钥与角色素材", () => {
  const md = read("games/uno/assets/README.md");
  assert.match(md, /table-wood\.jpg/);
  assert.doesNotMatch(md, /sticker-nori-/, "KiraAI 不带角色贴纸");
  assert.doesNotMatch(md, /\|\s*`card-back/, "KiraAI 不用牌背位图");
  assert.match(md, /card-uno\.png/);
  assert.match(md, /symbol-wild4\.png/);
  assert.doesNotMatch(md, /sk-[A-Za-z0-9]{8,}|Bearer\s+\S{12,}/, "不得写入密钥");
  const req = JSON.parse(read("games/uno/assets/uno-art-request.json"));
  assert.equal(req.model, "gpt-image-2.5");
  assert.equal(req.status, "generated-and-integrated");
  assert.doesNotMatch(JSON.stringify(req), /https?:\/\//, "不得写接口地址");
  assert.doesNotMatch(JSON.stringify(req), /card-back\.jpg/, "KiraAI 不交付牌背位图");
});

test("正式素材已落地：封面 / 五个符号尺寸与压缩口径", () => {
  const dir = new URL("../games/uno/assets/", import.meta.url);
  const read = (file) => fs.readFileSync(new URL(file, dir));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const cover = read("card-uno.png");
  assert.ok(cover.subarray(0, 4).equals(png), "封面必须是 PNG");
  assert.ok(cover.length > 300_000 && cover.length < 1_500_000, `封面大小异常：${cover.length}`);
  for (const n of ["skip", "reverse", "draw2", "wild", "wild4"]) {
    const f = read(`symbol-${n}.png`);
    assert.ok(f.subarray(0, 4).equals(png), `${n} 必须是 PNG`);
    assert.ok(f.length > 1_000 && f.length < 40_000, `${n} 体积异常：${f.length}`);
  }
});

test("COLOR_LABELS 覆盖四色", () => {
  assert.deepEqual(COLOR_LABELS, { R: "红", Y: "黄", G: "绿", B: "蓝" });
});

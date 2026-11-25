/* tests/uno-browser.test.js — UNO 牌桌 DOM/交互定向测试（node:test，零依赖）。
 *
 * 用最小 DOM 桩驱动真实模块（games/uno/index.js → table.js），覆盖：
 * 1) 出普通牌：只有 legal 里的牌可点，选中后「出牌」提交 play R7；
 * 2) 万能牌：选中后必须选色，选完提交 play W B；
 * 3) 抽牌 / 不出：按 legal 出现按钮并提交 draw / end；
 * 4) 抽到的牌单独展示、可点可出；
 * 5) +4 挑战：challenge / pass 两个出口；
 * 6) 非本人回合、观战、终局：不出现越权按钮，终局显示结果面板；
 * 7) 销毁幂等、宿主 class 复位。
 *
 * 运行：node --test tests/uno-browser.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

/* ---------------- 最小 DOM 桩 ---------------- */

class FakeClassList {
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
    const has = this.set.has(name);
    const on = force === undefined ? !has : !!force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this.classList = new FakeClassList();
    this.textContentRaw = "";
    this.disabled = false;
    this.title = "";
    this.type = "";
    this.src = "";
    this.alt = "";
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
    if (this.disabled) return;
    this.dispatch("click");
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
}

function walk(node, out = []) {
  out.push(node);
  for (const child of node.children) walk(child, out);
  return out;
}

function findAll(root, pred) {
  return walk(root).filter(pred);
}

function byClass(root, cls) {
  return findAll(root, (n) => n.classList.contains(cls));
}

const byRole = (root, cls) => byClass(root, cls)[0] || null;

function installDom() {
  const prev = { document: globalThis.document };
  globalThis.document = {
    createElement(tag) {
      return new FakeEl(tag);
    },
    createTextNode(text) {
      const n = new FakeEl("#text");
      n.textContent = String(text);
      return n;
    },
  };
  return {
    restore() {
      globalThis.document = prev.document;
    },
  };
}

/* ---------------- fixtures ---------------- */

const SEATS = [
  { kind: "human", name: "阿空(我)", joined: true },
  { kind: "ai", name: "诺里", joined: true },
];

const HAND = ["R5", "R7", "Y3", "G5", "B2", "RS", "W", "WD4"];

function view(over = {}) {
  return {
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
    hand: HAND.slice(),
    drawn: null,
    legal: ["play R7", "play G5", "play W R", "play W Y", "play W G", "play W B", "play WD4 G", "draw"],
    myTurn: true,
    you: 0,
    pendingDraw: 0,
    challenge: null,
    winner: null,
    lastMove: "出 绿 7",
    ...over,
  };
}

const matchOf = (v) => ({ id: "uno1", kind: "uno", me: 0, seats: SEATS, view: v });

async function mount(over = {}, opts = { canAct: true, busy: false, over: false, delegated: false }) {
  const dom = installDom();
  const mod = await import("../games/uno/index.js");
  const host = new FakeEl("div");
  const placed = [];
  const ctl = mod.default.mount(host, { onPlace: ({ move }) => placed.push(move) });
  ctl.update(matchOf(view(over)), opts);
  return { dom, ctl, host, placed, root: host.children[0] };
}

const cardButton = (root, id) => findAll(root, (n) => n.tagName === "BUTTON" && n.dataset.card === id)[0] || null;

/* ---------------- 出普通牌 ---------------- */

test("出普通牌：只有 legal 里的牌可点，选中后提交 play R7", async () => {
  const { dom, root, placed } = await mount();
  try {
    assert.equal(root.dataset.handCount, "8");
    assert.equal(root.dataset.canAct, "1");
    assert.equal(root.dataset.phase, "play");

    const g5 = cardButton(root, "G5");
    assert.ok(g5 && !g5.disabled, "同色 G5 可点");
    const y3 = cardButton(root, "Y3");
    assert.ok(y3 && y3.disabled, "Y3 不在 legal，禁用");
    const b2 = cardButton(root, "B2");
    assert.ok(b2 && b2.disabled, "B2 不在 legal，禁用");

    const playBtn = byRole(root, "uno-play");
    assert.equal(playBtn.disabled, true, "未选牌不能出");

    g5.click();
    assert.equal(g5.classList.contains("selected"), true);
    assert.equal(g5.getAttribute("aria-pressed"), "true");
    assert.equal(playBtn.disabled, false);
    assert.match(byRole(root, "uno-sel").textContent, /已选 绿 5/);

    playBtn.click();
    assert.deepEqual(placed, ["play G5"]);
  } finally {
    dom.restore();
  }
});

test("出普通牌：点同一张再点一次取消选中", async () => {
  const { dom, root } = await mount();
  try {
    const r7 = cardButton(root, "R7");
    r7.click();
    assert.equal(r7.classList.contains("selected"), true);
    r7.click();
    assert.equal(r7.classList.contains("selected"), false);
    assert.equal(byRole(root, "uno-play").disabled, true);
  } finally {
    dom.restore();
  }
});

/* ---------------- 万能牌选色 ---------------- */

test("万能牌：选中后必须选色，选完提交 play W B", async () => {
  const { dom, root, placed } = await mount();
  try {
    const picker = byRole(root, "uno-picker");
    assert.equal(picker.classList.contains("hidden"), true, "未选万能牌时不展开选色");

    cardButton(root, "W").click();
    assert.equal(picker.classList.contains("hidden"), false);
    const colors = findAll(byRole(root, "uno-picker-row"), (n) => n.tagName === "BUTTON");
    assert.deepEqual(colors.map((b) => b.dataset.color), ["R", "Y", "G", "B"]);
    assert.equal(byRole(root, "uno-play").disabled, true, "没选颜色不能出");

    colors.find((b) => b.dataset.color === "B").click();
    assert.equal(byRole(root, "uno-play").disabled, false);
    byRole(root, "uno-play").click();
    assert.deepEqual(placed, ["play W B"]);
  } finally {
    dom.restore();
  }
});

test("万能牌：取消选色清空选中，不提交", async () => {
  const { dom, root, placed } = await mount();
  try {
    cardButton(root, "WD4").click();
    const cancel = byRole(root, "uno-picker-cancel");
    assert.ok(cancel);
    cancel.click();
    assert.equal(byRole(root, "uno-picker").classList.contains("hidden"), true);
    assert.equal(byRole(root, "uno-play").disabled, true);
    assert.equal(byRole(root, "uno-sel").textContent, "点牌选中");
    assert.deepEqual(placed, []);
  } finally {
    dom.restore();
  }
});

/* ---------------- 抽牌 / 不出 ---------------- */

test("抽牌：legal 有 draw 才出现按钮，点击提交 draw", async () => {
  const { dom, root, placed } = await mount();
  try {
    const draw = byRole(root, "uno-draw");
    assert.equal(draw.classList.contains("hidden"), false);
    draw.click();
    assert.deepEqual(placed, ["draw"]);
  } finally {
    dom.restore();
  }
});

test("抽到的牌：单独展示，可打出或不出", async () => {
  const v = {
    top: { card: "B3", color: "B" },
    counts: [9, 7],
    drawn: { seat: 0, card: "B7" },
    legal: ["play B7", "end"],
  };
  const { dom, root, placed } = await mount(v);
  try {
    const drawn = byRole(root, "uno-drawn");
    assert.equal(drawn.classList.contains("hidden"), false);
    assert.match(drawn.textContent, /刚抽到/);
    assert.match(drawn.textContent, /蓝 7/);

    const end = byRole(root, "uno-end");
    assert.equal(end.classList.contains("hidden"), false);
    assert.equal(byRole(root, "uno-draw").classList.contains("hidden"), true, "追加阶段不再抽牌");
    assert.ok(cardButton(root, "R7").disabled, "追加阶段不能打手里别的牌");

    const drawnCard = byRole(root, "uno-drawn-card");
    assert.ok(drawnCard && drawnCard.tagName === "BUTTON");
    drawnCard.click();
    assert.equal(drawnCard.classList.contains("selected"), true);
    byRole(root, "uno-play").click();
    assert.deepEqual(placed, ["play B7"]);
  } finally {
    dom.restore();
  }
});

test("抽到的牌不能出：只给「不出」", async () => {
  const v = { drawn: { seat: 0, card: "B7" }, legal: ["end"], counts: [9, 7] };
  const { dom, root, placed } = await mount(v);
  try {
    assert.match(byRole(root, "uno-drawn").textContent, /这张不能出/);
    assert.equal(byRole(root, "uno-play").classList.contains("hidden"), true);
    byRole(root, "uno-end").click();
    assert.deepEqual(placed, ["end"]);
  } finally {
    dom.restore();
  }
});

/* ---------------- +4 挑战 ---------------- */

test("最近一手：view.lastMove 是公开中文，原样显示；规范 move 才翻", async () => {
  const zh = await mount({ lastMove: "出 万能牌 · 改蓝" });
  try {
    assert.equal(byRole(zh.root, "uno-last").textContent, "最近：出 万能牌 · 改蓝");
    assert.equal(byRole(zh.root, "uno-last").classList.contains("hidden"), false);
  } finally {
    zh.dom.restore();
  }
  const canonical = await mount({ lastMove: "play WD4 G" });
  try {
    assert.equal(byRole(canonical.root, "uno-last").textContent, "最近：出 万能 +4 · 改绿");
  } finally {
    canonical.dom.restore();
  }
  const none = await mount({ lastMove: "" });
  try {
    assert.equal(byRole(none.root, "uno-last").classList.contains("hidden"), true);
  } finally {
    none.dom.restore();
  }
});

test("+4 挑战：挑战/接受两颗按钮各自提交", async () => {
  const v = {
    phase: "challenge",
    current: 0,
    challenge: { by: 0, of: 1, card: "WD4", prevColor: "G" },
    top: { card: "WD4", color: "G" },
    legal: ["challenge", "pass"],
    myTurn: true,
  };
  const { dom, root, placed } = await mount(v);
  try {
    assert.match(byRole(root, "uno-challenge").textContent, /要挑战吗/);
    assert.equal(byRole(root, "uno-draw").classList.contains("hidden"), true);
    byRole(root, "uno-challenge-btn").click();
    assert.deepEqual(placed, ["challenge"]);
  } finally {
    dom.restore();
  }
});

test("+4 挑战：接受提交 pass", async () => {
  const v = {
    phase: "challenge",
    current: 0,
    challenge: { by: 0, of: 1, card: "WD4", prevColor: "G" },
    legal: ["challenge", "pass"],
    myTurn: true,
  };
  const { dom, root, placed } = await mount(v);
  try {
    byRole(root, "uno-accept").click();
    assert.deepEqual(placed, ["pass"]);
  } finally {
    dom.restore();
  }
});

test("+4 挑战：对手在决定时不出按钮，只写等待", async () => {
  const v = {
    phase: "challenge",
    current: 1,
    challenge: { by: 1, of: 0, card: "WD4", prevColor: "R" },
    legal: [],
    myTurn: false,
    hand: [],
  };
  const { dom, root } = await mount(v);
  try {
    assert.equal(byRole(root, "uno-challenge-btn").classList.contains("hidden"), true);
    assert.equal(byRole(root, "uno-accept").classList.contains("hidden"), true);
    assert.match(byRole(root, "uno-wait").textContent, /等待 诺里 决定/);
  } finally {
    dom.restore();
  }
});

/* ---------------- 越权 / 观战 / 终局 ---------------- */

test("非本人回合：手牌禁用、无操作按钮", async () => {
  const v = { myTurn: false, current: 1, legal: [] };
  const { dom, root } = await mount(v, { canAct: false, busy: false, over: false, delegated: false });
  try {
    assert.equal(byRole(root, "uno-actions-row").classList.contains("hidden"), true);
    assert.ok(cardButton(root, "R7").disabled);
    assert.match(byRole(root, "uno-need").textContent, /等待 诺里/);
  } finally {
    dom.restore();
  }
});

test("观战：hand=[]、you=null，不出现手牌与操作", async () => {
  const v = { hand: [], you: null, myTurn: false, legal: [] };
  const { dom, root } = await mount(v, { canAct: false, busy: false, over: false, delegated: false });
  try {
    assert.equal(root.classList.contains("spectator"), true);
    assert.match(byRole(root, "uno-hand-empty").textContent, /观战中/);
    assert.equal(byRole(root, "uno-me").classList.contains("hidden"), false);
  } finally {
    dom.restore();
  }
});

test("终局：结果面板显示胜者，操作区收起", async () => {
  const v = { phase: "over", winner: 0, counts: [0, 3], hand: [], legal: [], myTurn: false };
  const { dom, root } = await mount(v, { canAct: false, busy: false, over: true, delegated: false });
  try {
    const over = byRole(root, "uno-over");
    assert.equal(over.classList.contains("hidden"), false);
    assert.match(over.textContent, /阿空\(我\) 出完手牌/);
    assert.equal(byRole(root, "uno-me").classList.contains("hidden"), false, "overlaid 由 CSS 收起");
  } finally {
    dom.restore();
  }
});

/* ---------------- 生命周期 ---------------- */

test("销毁：移除牌桌、复位宿主 class，幂等", async () => {
  const { dom, ctl, host } = await mount();
  try {
    assert.equal(host.classList.contains("uno-shell"), true);
    assert.equal(host.children.length, 1);
    ctl.destroy();
    ctl.destroy();
    assert.equal(host.classList.contains("uno-shell"), false);
    assert.equal(host.children.length, 0);
  } finally {
    dom.restore();
  }
});

test("重复 update 同帧不重建牌桌（保留选中态）", async () => {
  const { dom, ctl, host } = await mount();
  try {
    const root = host.children[0];
    cardButton(root, "R7").click();
    ctl.update(matchOf(view()), { canAct: true, busy: false, over: false, delegated: false });
    assert.equal(host.children[0], root, "同局面不重建 DOM");
    assert.equal(cardButton(root, "R7").classList.contains("selected"), true);
  } finally {
    dom.restore();
  }
});

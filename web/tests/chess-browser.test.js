/* tests/chess-browser.test.js — 国际象棋 DOM/交互定向测试（node:test，零依赖）。
 *
 * 与 chess.test.js 的分工：那边测纯逻辑；这里用最小 DOM 桩驱动真实模块
 * （games/chess/index.js → board.js），覆盖：
 * 1) 挂载：8×8 棋盘、初始 20 个合法着法、信息条两行固定结构；
 * 2) 走子：点 e2 → 点 e4 提交 {x,y,move:"e2e4"}；非合法落点/对手回合不提交；
 * 3) 升变：a7→a8 弹 q/r/b/n 面板（默认高亮后、焦点在「后」），选马提交
 *    "a7a8n"；Esc 关闭并把焦点还给棋盘；
 * 4) 键盘：方向键移光标、回车选子/走子；直接键入 e2e4 回车提交；Esc 取消；
 * 5) 被将高亮/终局禁用/观战只读；reduced-motion 静态不崩；
 * 6) 销毁：canvas 与升变面板移除、信息条复位（destroy 幂等）。
 *
 * Run: cd web && node --test
 */
import test from "node:test";
import assert from "node:assert/strict";

const REDUCED = { value: false };

function classListFor(node) {
  const read = () => String(node.className || "").split(/\s+/).filter(Boolean);
  return {
    add(...names) {
      const set = new Set(read());
      names.forEach((c) => set.add(c));
      node.className = [...set].join(" ");
    },
    remove(...names) {
      const set = new Set(read());
      names.forEach((c) => set.delete(c));
      node.className = [...set].join(" ");
    },
    toggle(name, force) {
      const set = new Set(read());
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name);
      else set.delete(name);
      node.className = [...set].join(" ");
      return on;
    },
    contains(name) {
      return read().includes(name);
    },
  };
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.textContent = "";
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.listeners = new Map();
    this.parent = null;
    this.value = "";
    this.type = "";
    this.maxLength = 0;
    this.autocomplete = "";
    this.spellcheck = true;
    this.placeholder = "";
    this.disabled = false;
    this.offsetWidth = 268;
    this.offsetHeight = 140;
    this.clientWidth = 320;
    this.clientHeight = 320;
    this.classList = classListFor(this);
  }
  appendChild(node) {
    node.parent = this;
    this.children.push(node);
    return node;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  contains(node) {
    for (; node; node = node.parent) if (node === this) return true;
    return false;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type, event = {}) {
    const parent = this.parent;
    for (const fn of this.listeners.get(type) || []) fn(event);
    if (event.bubbles && !event.stopped) parent?.dispatch(type, event);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }
  querySelectorAll() {
    return [];
  }
}

class FakeCanvas extends FakeNode {
  constructor() {
    super("canvas");
    this.clientWidth = 320;
    this.clientHeight = 320;
    this.clientLeft = 6;
    this.clientTop = 6;
    this.width = 320;
    this.height = 320;
    this.tabIndex = -1;
    this.ctx = fakeContext();
  }
  getContext() {
    return this.ctx;
  }
}

class FakeImage {
  constructor() {
    this.complete = false;
    this.naturalWidth = 0;
    this.listeners = new Map();
    this._src = "";
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  dispatch(type) {
    for (const fn of this.listeners.get(type) || []) fn();
  }
  set src(value) {
    this._src = String(value);
  }
  get src() {
    return this._src;
  }
}

function fakeContext() {
  const noop = () => {};
  const grad = { addColorStop: noop };
  return new Proxy(
    {
      canvas: null,
      createRadialGradient: () => grad,
      createLinearGradient: () => grad,
      measureText: () => ({ width: 10 }),
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        return noop;
      },
      set(target, key, value) {
        target[key] = value;
        return true;
      },
    }
  );
}

class FakeHost extends FakeNode {
  constructor(width = 320, height = 320) {
    super("div");
    this.width = width;
    this.height = height;
    this.clientWidth = width;
    this.clientHeight = height;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height };
  }
}

function installDom() {
  const g = globalThis;
  let rafQueue = [];
  const prev = {
    document: g.document,
    window: g.window,
    getComputedStyle: g.getComputedStyle,
    ResizeObserver: g.ResizeObserver,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    performance: g.performance,
    Image: g.Image,
  };
  g.document = {
    createElement(tag) {
      return tag === "canvas" ? new FakeCanvas() : new FakeNode(tag);
    },
    activeElement: null,
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
  };
  g.window = {
    devicePixelRatio: 2,
    matchMedia: () => ({
      matches: REDUCED.value,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
  g.getComputedStyle = () => ({ getPropertyValue: () => "" });
  let resizeCallback;
  g.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {
      resizeCallback = this.callback;
    }
    disconnect() {}
  };
  g.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  g.cancelAnimationFrame = (id) => {
    if (id > 0) rafQueue[id - 1] = null;
  };
  g.performance = g.performance || { now: () => Date.now() };
  g.__imgs = [];
  g.Image = class extends FakeImage {
    constructor() {
      super();
      g.__imgs.push(this);
    }
  };
  const metaSlot = new FakeNode("div");
  metaSlot.classList.add("hidden");
  return {
    metaSlot,
    images: [],
    resize: () => resizeCallback && resizeCallback(),
    flushOnce: () => {
      const cb = rafQueue.shift();
      if (typeof cb === "function") cb(Date.now());
    },
    restore: () => {
      rafQueue = [];
      Object.assign(g, prev);
    },
    allImages() {
      return this.images;
    },
    trackImages() {
      // 记录所有创建的图片，便于模拟加载完成
      const Created = FakeImage;
      g.Image = class extends Created {
        constructor() {
          super();
          rafQueue.push(() => {});
          globalThis.__imgs.push(this);
        }
      };
      globalThis.__imgs = [];
    },
  };
}

/* ---------------- fixture（与后端 view 同形） ---------------- */

const OPEN_BOARD = "rnbqkbnrpppppppp" + ".".repeat(32) + "PPPPPPPPRNBQKBNR";
const OPEN_LEGAL = [
  "a2a3", "a2a4", "b2b3", "b2b4", "c2c3", "c2c4", "d2d3", "d2d4",
  "e2e3", "e2e4", "f2f3", "f2f4", "g2g3", "g2g4", "h2h3", "h2h4",
  "b1a3", "b1c3", "g1f3", "g1h3",
];

function openView(over = {}) {
  return {
    board: OPEN_BOARD,
    turn: "w",
    castling: "KQkq",
    ep: null,
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    plies: 0,
    moveNumber: 1,
    halfmove: 0,
    check: false,
    checkSquare: null,
    legal: OPEN_LEGAL,
    captured: { w: "", b: "" },
    material: { w: 39, b: 39 },
    over: false,
    you: "w",
    ...over,
  };
}

const MATCH = (view, me = 0) => ({ id: "m-ch", kind: "chess", me, labels: ["白方", "黑方"], view });

async function mountChess() {
  const dom = installDom();
  const mod = await import("../games/chess/index.js");
  const host = new FakeHost();
  const places = [];
  const ctl = mod.default.mount(host, {
    onPlace: (p) => places.push(p),
    meta: dom.metaSlot,
  });
  dom.flushOnce();
  const canvas = host.children.find((c) => c.className.includes("board-canvas"));
  return { mod, host, canvas, places, ctl, dom };
}

function clickCell(canvas, index) {
  const [x0, y0, cell] = canvas.dataset.geom.split(",").map(Number);
  const x = x0 + ((index % 8) + 0.5) * cell;
  const y = y0 + (Math.floor(index / 8) + 0.5) * cell;
  canvas.dispatch("click", { clientX: x + canvas.clientLeft, clientY: y + canvas.clientTop });
}

function promoPanel(host) {
  return host.children.find((c) => c.className.includes("ch-promo"));
}

/* ---------------- 用例 ---------------- */

test("all sixteen gutter labels are drawn in the current theme's coordinate color", async () => {
  const { canvas, ctl, dom } = await mountChess();
  try {
    const drawn = [];
    canvas.ctx.fillText = (text) => drawn.push([text, canvas.ctx.fillStyle]);
    for (const color of ["rgb(46, 84, 120)", "rgb(214, 230, 248)"]) {
      globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => name === "--ch-coord" ? color : "" });
      drawn.length = 0;
      ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
      const gutter = drawn.filter(([text]) => /^[a-h1-8]$/.test(text));
      assert.deepEqual(gutter.map(([text]) => text).sort(), [..."12345678abcdefgh"]);
      assert.ok(gutter.every(([, actual]) => actual === color));
    }
  } finally {
    dom.restore();
  }
});

test("挂载：8×8 棋盘 + 20 个合法着法 + 信息条两行（执色/行棋方/回合/子力）", async () => {
  const { canvas, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    assert.equal(canvas.dataset.kind, "chess");
    assert.equal(canvas.dataset.turn, "w");
    assert.equal(canvas.dataset.legalCount, "20");
    assert.equal(canvas.dataset.you, "w");
    assert.equal(canvas.dataset.canPlay, "1");
    assert.equal(canvas.dataset.over, "0");
    assert.equal(canvas.dataset.check, "0");
    assert.ok(canvas.dataset.geom, "几何暴露给 E2E 点击换算");
    assert.equal(dom.metaSlot.className, "board-meta ch-meta");
    assert.equal(dom.metaSlot.classList.contains("hidden"), false);
    const row = dom.metaSlot.children[0];
    const note = dom.metaSlot.children[1];
    assert.equal(row.children[0].textContent, "你执白");
    assert.equal(row.children[1].textContent, "白方行棋");
    assert.equal(row.children[2].textContent, "第 1 回合");
    assert.equal(row.children[3].textContent, "子力持平");
    assert.match(note.textContent, /易位/);
    assert.equal(dom.metaSlot.dataset.you, "w");
    assert.ok(canvas.getAttribute("aria-label").includes("可走 20 步"));
  } finally {
    dom.restore();
  }
});

test("走子：点 e2 → 点 e4 提交 e2e4；非合法落点/对手回合不提交", async () => {
  const { canvas, places, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    clickCell(canvas, 52); // e2
    assert.equal(canvas.dataset.selected, "52");
    assert.equal(canvas.dataset.targets, "36,44", "e3/e4 两个落点");
    clickCell(canvas, 36); // e4
    assert.deepEqual(places, [{ x: 4, y: 4, move: "e2e4" }]);
    assert.equal(canvas.dataset.selected, "");

    // 非己方棋子/空点不进入选中
    clickCell(canvas, 0); // a8 黑车
    assert.equal(canvas.dataset.selected, "");
    clickCell(canvas, 36); // 空 e4（无着法起点）
    assert.equal(canvas.dataset.selected, "");
    assert.equal(places.length, 1);

    // 对手回合：完全不接交互
    ctl.update(MATCH(openView({ turn: "b" }), 0), { canAct: true, busy: false, over: false });
    assert.equal(canvas.dataset.canPlay, "0");
    clickCell(canvas, 52);
    clickCell(canvas, 36);
    assert.equal(places.length, 1);
  } finally {
    dom.restore();
  }
});

test("升变：a7→a8 弹 q/r/b/n（默认后、焦点在「后」），选马提交 a7a8n；Esc 归还焦点", async () => {
  const { host, canvas, places, ctl, dom } = await mountChess();
  try {
    const view = openView({
      board: ".".repeat(8) + "P......." + ".".repeat(40) + ".......p" + "K.....k.",
      turn: "w",
      castling: "",
      plies: 78,
      moveNumber: 40,
      legal: ["a7a8q", "a7a8r", "a7a8b", "a7a8n", "a1a2", "a1b1", "a1b2"],
      material: { w: 1, b: 1 },
      you: "w",
    });
    ctl.update(MATCH(view), { canAct: true, busy: false, over: false });
    clickCell(canvas, 8); // a7
    clickCell(canvas, 0); // a8 → 升变
    const panel = promoPanel(host);
    assert.ok(panel, "应出现升变选择器");
    assert.equal(canvas.dataset.promo, "qrbn");
    const buttons = panel.children.find((c) => c.className.includes("ch-promo-row")).children;
    assert.deepEqual(buttons.map((b) => b.dataset.promo), ["q", "r", "b", "n"]);
    assert.equal(buttons[0].classList.contains("on"), true, "默认高亮后");
    assert.equal(buttons[0].getAttribute("aria-pressed"), "true");
    assert.equal(globalThis.document.activeElement, buttons[0], "焦点默认在「后」");
    assert.equal(places.length, 0, "选择前不提交");

    buttons[3].dispatch("click", {});
    assert.deepEqual(places, [{ x: 0, y: 0, move: "a7a8n" }]);
    assert.equal(promoPanel(host), undefined, "提交后面板关闭");
    assert.equal(globalThis.document.activeElement, canvas);
    assert.equal(canvas.dataset.promo, "");

    // 再次打开 → Esc 关闭，焦点回到棋盘
    ctl.update(MATCH(view), { canAct: true, busy: false, over: false });
    clickCell(canvas, 8);
    clickCell(canvas, 0);
    const again = promoPanel(host);
    assert.ok(again);
    const esc = { key: "Escape", bubbles: true, preventDefault() {}, stopPropagation() { this.stopped = true; } };
    again.children.find((c) => c.className.includes("ch-promo-row")).children[0].dispatch("keydown", esc);
    assert.equal(promoPanel(host), undefined);
    assert.equal(globalThis.document.activeElement, canvas);
    assert.equal(places.length, 1, "Esc 不提交");
  } finally {
    dom.restore();
  }
});

test("升变文本输入：面板内直接键入 a7a8b 并提交（保留文本路径）", async () => {
  const { host, canvas, places, ctl, dom } = await mountChess();
  try {
    const view = openView({
      board: ".".repeat(8) + "P......." + ".".repeat(40) + ".......p" + "K.....k.",
      turn: "w",
      castling: "",
      plies: 78,
      moveNumber: 40,
      legal: ["a7a8q", "a7a8r", "a7a8b", "a7a8n", "a1a2", "a1b1", "a1b2"],
      material: { w: 1, b: 1 },
      you: "w",
    });
    ctl.update(MATCH(view), { canAct: true, busy: false, over: false });
    clickCell(canvas, 8);
    clickCell(canvas, 0);
    const panel = promoPanel(host);
    const form = panel.children.find((c) => c.className.includes("ch-promo-text"));
    const input = form.children[0].children[0];
    assert.equal(input.placeholder, "a7a8q", "占位示例默认后");
    input.value = "a7a8b";
    form.dispatch("submit", { preventDefault() {} });
    assert.deepEqual(places, [{ x: 0, y: 0, move: "a7a8b" }]);
    assert.equal(promoPanel(host), undefined);
    assert.equal(globalThis.document.activeElement, canvas);
    // 非法输入：面板保留、标记 aria-invalid、不提交
    ctl.update(MATCH(view), { canAct: true, busy: false, over: false });
    clickCell(canvas, 8);
    clickCell(canvas, 0);
    const panel2 = promoPanel(host);
    const form2 = panel2.children.find((c) => c.className.includes("ch-promo-text"));
    const input2 = form2.children[0].children[0];
    input2.value = "a7a8k";
    form2.dispatch("submit", { preventDefault() {} });
    assert.equal(places.length, 1, "非法后缀不提交");
    assert.equal(input2.getAttribute("aria-invalid"), "true");
    assert.ok(promoPanel(host), "面板保留让用户改");
    input2.dispatch("keydown", { key: "ArrowLeft", bubbles: true, preventDefault: () => assert.fail("leave input navigation alone") });
    assert.equal(globalThis.document.activeElement, input2);
    input2.dispatch("keydown", { key: "Escape", bubbles: true, preventDefault() {}, stopPropagation() { this.stopped = true; } });
    assert.equal(promoPanel(host), undefined);
    assert.equal(globalThis.document.activeElement, canvas);
    assert.equal(places.length, 1);
    clickCell(canvas, 8);
    clickCell(canvas, 0);
    assert.ok(promoPanel(host));
    ctl.update(MATCH(view), { canAct: false, busy: true, over: false });
    assert.equal(promoPanel(host), undefined, "a replacement frame can cancel the picker");
    assert.equal(globalThis.document.activeElement, canvas);
  } finally {
    dom.restore();
  }
});

test("typed promotion accepts only q/r/b/n in slot five and sends the exact UCI", async () => {
  const { host, canvas, places, ctl, dom } = await mountChess();
  try {
    const view = openView({ legal: ["a7a8q", "a7a8r", "a7a8b", "a7a8n"] });
    ctl.update(MATCH(view), { canAct: true, busy: false, over: false });
    const key = (key) => canvas.dispatch("keydown", { key, preventDefault() {} });
    for (const ch of "qrnb") key(ch);
    assert.equal(canvas.dataset.typed, "b", "b is a coordinate file here; other promotion letters are ignored");
    key("Backspace");
    for (const ch of "a7a8k1c") key(ch);
    assert.equal(canvas.dataset.typed, "a7a8", "reject other fifth characters");
    key("Enter");
    assert.ok(promoPanel(host), "four-character promotion opens the picker");
    assert.deepEqual(places, [], "the picker must not implicitly submit a queen");
    promoPanel(host).dispatch("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
    key("Escape"); // clear the four-character input after closing the picker
    for (const suffix of "qrbn") {
      for (const ch of `a7a8${suffix}`) key(ch);
      assert.equal(canvas.dataset.typed, `a7a8${suffix}`);
      key("Enter");
      assert.equal(promoPanel(host), undefined);
    }
    assert.deepEqual(places.map(({ move }) => move), ["a7a8q", "a7a8r", "a7a8b", "a7a8n"]);
  } finally {
    dom.restore();
  }
});

test("键盘：方向键移光标、回车选子/走子；键入 e2e4 回车提交；Esc 取消", async () => {
  const { canvas, places, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    globalThis.document.activeElement = canvas;
    const key = (k) => canvas.dispatch("keydown", { key: k, preventDefault() {} });
    // 光标从中心 (3,3) → 上移到 e4? 用精确操作：先键入 E2 再方向回车更稳
    key("ArrowUp"); // y 3 → 2
    assert.match(canvas.getAttribute("aria-label"), /光标/);
    // 键入 e2e4（文本路径）：回车提交
    for (const ch of "e2e4") key(ch);
    assert.equal(canvas.dataset.typed, "e2e4");
    assert.equal(dom.metaSlot.dataset.typing, "1");
    key("Enter");
    assert.deepEqual(places, [{ x: 4, y: 4, move: "e2e4" }]);
    assert.equal(canvas.dataset.typed, "");

    // 方向键 + 回车选择 e2 再走 e4
    ctl.update(MATCH(openView({ plies: 2 }), 0), { canAct: true, busy: false, over: false });
    // 光标沿用上一手 e4 (4,4)：下移两格到 e2 (4,6)
    key("ArrowDown");
    key("ArrowDown");
    key("Enter"); // 光标落在 e2（52）
    assert.equal(canvas.dataset.selected, "52");
    key("ArrowUp");
    key("ArrowUp");
    key("Enter"); // e4（36）
    assert.deepEqual(places[1], { x: 4, y: 4, move: "e2e4" });

    // Esc 清除输入
    key("Escape");
    assert.equal(canvas.dataset.typed, "");
    assert.equal(canvas.dataset.selected, "");

    // 对手回合不接键盘落子
    ctl.update(MATCH(openView({ turn: "b" }), 0), { canAct: true, busy: false, over: false });
    key("Enter");
    assert.equal(places.length, 2);
    globalThis.document.activeElement = null;
  } finally {
    dom.restore();
  }
});

test("被将高亮与终局：checkSquare 暴露；终局不接交互、信息条显示结果", async () => {
  const { canvas, places, ctl, dom } = await mountChess();
  try {
    ctl.update(
      MATCH(
        openView({
          board: "....k..." + ".".repeat(48) + "....r..." + "....K...",
          castling: "",
          check: true,
          checkSquare: 60,
          plies: 58,
          moveNumber: 30,
          legal: ["e1d1", "e1f1", "e1e2"],
          material: { w: 0, b: 5 },
        })
      ),
      { canAct: true, busy: false, over: false }
    );
    assert.equal(canvas.dataset.check, "1");
    assert.equal(canvas.dataset.checkSquare, "60");
    assert.match(dom.metaSlot.children[1].textContent, /将军/);
    assert.equal(dom.metaSlot.dataset.check, "1");
    assert.match(canvas.getAttribute("aria-label"), /被将军/);

    // 终局
    ctl.update(
      MATCH(
        openView({
          over: true,
          legal: [],
          check: true,
          checkSquare: 60,
          result: { winner: "b", text: "将死" },
          moveNumber: 3,
        })
      ),
      { canAct: true, busy: false, over: true }
    );
    assert.equal(canvas.dataset.over, "1");
    assert.equal(canvas.dataset.canPlay, "0");
    assert.equal(dom.metaSlot.children[1].textContent.includes("黑方胜 · 将死"), true);
    assert.equal(dom.metaSlot.children[1].classList.contains("over"), true);
    clickCell(canvas, 52);
    clickCell(canvas, 36);
    assert.equal(places.length, 0);
  } finally {
    dom.restore();
  }
});

test("观战：you=null 不着色、不接交互；信息条显示「观战」", async () => {
  const { canvas, places, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView({ you: null }), null), { canAct: false, busy: false, over: false });
    assert.equal(canvas.dataset.you, "");
    assert.equal(canvas.dataset.canPlay, "0");
    assert.equal(dom.metaSlot.children[0].children[0].textContent, "观战");
    assert.equal(dom.metaSlot.dataset.you, "");
    clickCell(canvas, 52);
    clickCell(canvas, 36);
    assert.equal(places.length, 0);
  } finally {
    dom.restore();
  }
});

test("动效：reduced-motion 下不启动移动动画，状态帧重放不崩", async () => {
  const { canvas, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    REDUCED.value = true;
    const played = openView({
      plies: 1,
      turn: "b",
      last: { from: 52, to: 36, uci: "e2e4", san: "e4" },
      board: "rnbqkbnrpppppppp" + ".".repeat(32) + "PPPP1PPP" + "RNBQKBNR".replace("RNBQ", "RNBQ"),
      legal: ["a7a6"],
    });
    ctl.update(MATCH(played), { canAct: true, busy: false, over: false });
    assert.equal(canvas.dataset.animating, "0");
    assert.equal(canvas.dataset.plies, "1");
    // 同局面重放（聊天/代下状态帧）不报错
    ctl.update(MATCH(played), { canAct: false, busy: false, over: false });
    assert.equal(canvas.dataset.plies, "1");
  } finally {
    REDUCED.value = false;
    dom.restore();
  }
});

test("图片未就绪时用文字棋子兜底；加载完成重绘并记录数量", async () => {
  const { canvas, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    assert.equal(canvas.dataset.assets, "0");
    const imgs = globalThis.__imgs || [];
    assert.equal(imgs.length, 12, "预载 12 枚棋子图");
    for (const img of imgs) {
      img.complete = true;
      img.naturalWidth = 152;
      img.dispatch("load");
    }
    assert.equal(canvas.dataset.assets, "12");
  } finally {
    dom.restore();
  }
});

test("销毁：canvas 与升变面板移除、信息条复位（destroy 幂等）", async () => {
  const { host, canvas, ctl, dom } = await mountChess();
  try {
    ctl.update(MATCH(openView()), { canAct: true, busy: false, over: false });
    clickCell(canvas, 52);
    assert.equal(host.children.length, 1);
    ctl.destroy();
    assert.equal(host.children.length, 0);
    assert.equal(dom.metaSlot.className, "board-meta hidden");
    ctl.destroy();
  } finally {
    dom.restore();
  }
});

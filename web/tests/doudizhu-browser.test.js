/* tests/doudizhu-browser.test.js — focused doudizhu table play-animation tests
 * (node:test, zero dependencies).
 *
 * Regression coverage added during PR3 review (the old browser test was
 * deleted; only the animation/lifecycle parts are restored here):
 * 1) trickSigOf: seat + cards + hand number, empty table yields "";
 * 2) signature gating: first frame and repeated pushes do not replay, a new
 *    trick does;
 * 3) settling lock: hand and action buttons are disabled during the animation
 *    and unlocked when it finishes;
 * 4) destroy: destroying mid-animation leaves no residue, repeated destroy is
 *    idempotent.
 *
 * Run: cd web && node --test
 */
import test from "node:test";
import assert from "node:assert/strict";

/* ---------------- Minimal DOM stub ---------------- */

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
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 40, height: 60 };
  }
  querySelectorAll(selector) {
    const match = /^\.([\w-]+)(?:\[data-([\w-]+)="([^"]*)"\])?$/.exec(selector);
    if (!match) return [];
    const [, cls, attr, value] = match;
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.classList.contains(cls) && (!attr || child.dataset[attr] === value)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function walk(node, out = []) {
  out.push(node);
  node.children.forEach((c) => walk(c, out));
  return out;
}

function findAll(root, pred) {
  return walk(root).filter(pred);
}

function byClass(root, cls) {
  return findAll(root, (n) => n.classList.contains(cls));
}

/* Manually-resolved WAAPI stand-in: lets tests freeze mid-animation. */
let animations = [];
function installDom() {
  const prev = {
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
  };
  animations = [];
  FakeEl.prototype.animate = function animate() {
    let resolve;
    const finished = new Promise((r) => { resolve = r; });
    const anim = { finished, finish: () => resolve() };
    animations.push(anim);
    return anim;
  };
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
  globalThis.getComputedStyle = () => ({ transform: "none", getPropertyValue: () => "" });
  return {
    restore() {
      globalThis.document = prev.document;
      globalThis.getComputedStyle = prev.getComputedStyle;
      FakeEl.prototype.animate = undefined;
      animations = [];
    },
  };
}

/* ---------------- fixtures ---------------- */

const HAND = [
  "S3", "H3", "C3", "S4", "D4", "S5", "H6", "C7", "S8",
  "D9", "S10", "HJ", "SQ", "DK", "CA", "S2", "BJ",
];

const SEATS = [
  { kind: "human", name: "阿空(我)", joined: true },
  { kind: "ai", name: "汐祈（Seki）", joined: true },
  { kind: "ai", name: "蕾依（Raiy）", joined: true },
];

function view(over = {}) {
  return {
    viewer: 0,
    you: 0,
    hand: HAND.slice(),
    counts: [17, 17, 17],
    bottom: ["S2", "BJ", "RJ"],
    phase: "play",
    handNo: 1,
    hands: 1,
    firstBidder: 0,
    redeals: 0,
    bid: 3,
    bidder: 0,
    bids: [{ seat: 0, bid: 3 }],
    landlord: 0,
    turn: 0,
    trick: null,
    latest: null,
    recent: [],
    bombs: 0,
    multiplier: 3,
    scores: [0, 0, 0],
    results: [],
    myTurn: true,
    legalBids: [],
    hints: [],
    canPass: false,
    ...over,
  };
}

const TRICK_A = { seat: 1, cards: ["S10"], combo: { type: "single" }, name: "单 10", n: 1 };
const TRICK_B = { seat: 2, cards: ["SQ"], combo: { type: "single" }, name: "单 Q", n: 1 };

const matchOf = (v, version = 1) => ({ id: "dz1", kind: "doudizhu", me: 0, seats: SEATS, view: v, version });
const OPTS = { canAct: true, busy: false, over: false, delegated: false };

async function mount(over = {}, opts = OPTS) {
  const dom = installDom();
  const { mountTable, trickSigOf } = await import("../games/doudizhu/table.js");
  const host = new FakeEl("div");
  const moves = [];
  const ctl = mountTable(host, { onPlace: (p) => moves.push(p) });
  ctl.update(matchOf(view(over), 1), opts);
  const root = byClass(host, "dz-table")[0];
  return { dom, host, ctl, root, moves, trickSigOf };
}

/* ---------------- Play signature ---------------- */

test("trickSigOf：局号|座位|牌|牌型；空桌面为空串", () => {
  return (async () => {
    const { dom, trickSigOf } = await mount();
    try {
      assert.equal(trickSigOf(view()), "");
      assert.equal(trickSigOf({ trick: { seat: 1, cards: [] } }), "", "没有牌不算一手");
      assert.equal(trickSigOf(view({ trick: TRICK_A })), "1|1|S10|单 10");
      assert.equal(trickSigOf(view({ trick: TRICK_A, handNo: 2 })), "2|1|S10|单 10", "换局要换签名");
      assert.notEqual(trickSigOf(view({ trick: TRICK_A })), trickSigOf(view({ trick: TRICK_B })));
    } finally {
      dom.restore();
    }
  })();
});

/* ---------------- Animation gating / settling lock ---------------- */

test("出牌动效：首帧不补播；同一手重复推送不重播；新的一手播放并锁住手牌", async () => {
  // First frame already has a table trick (first render after reconnect): record the signature, do not replay.
  const first = await mount({ trick: TRICK_A, turn: 1, myTurn: false });
  try {
    assert.equal(first.root.dataset.settling, undefined);
    assert.equal(animations.length, 0, "重连首帧不补播");
  } finally {
    first.ctl.destroy();
    first.dom.restore();
  }

  const { dom, ctl, root, moves } = await mount();
  try {
    assert.equal(root.dataset.settling, undefined, "首帧还没有桌面牌");
    assert.equal(animations.length, 0);

    // Opponent plays, now my turn: a new trick plays the animation and locks the hand/buttons.
    ctl.update(matchOf(view({ trick: TRICK_A, turn: 0, myTurn: true }), 2), OPTS);
    assert.equal(animations.length, 1, "新的一手播一次");
    assert.equal(root.dataset.settling, "1");
    const cards = findAll(root, (n) => n.tagName === "BUTTON" && n.dataset.card);
    assert.ok(cards.length > 0);
    assert.ok(cards.every((n) => n.disabled), "动效期间所有手牌不可点");
    assert.equal(byClass(root, "dz-play")[0].disabled, true);

    cards[0].click();
    assert.equal(root.dataset.selected, "", "动效期间点击不进入选中态");
    assert.deepEqual(moves, []);

    // Animation ends: unlock, hand becomes clickable again, settling clears.
    animations[0].finish();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(root.dataset.settling, "", "动画结束清除 settling");
    assert.ok(findAll(root, (n) => n.tagName === "BUTTON" && n.dataset.card).every((n) => !n.disabled));

    // Same trick pushed again (version changed, table trick did not): do not replay.
    ctl.update(matchOf(view({ trick: TRICK_A, turn: 0, myTurn: true, multiplier: 4 }), 3), OPTS);
    assert.equal(animations.length, 1, "同一手不重复播");

    // A genuinely new trick: play again.
    ctl.update(matchOf(view({ trick: TRICK_B, turn: 1, myTurn: false }), 4), OPTS);
    assert.equal(animations.length, 2, "新的一手再播");
  } finally {
    dom.restore();
  }
});

/* ---------------- Destroy ---------------- */

test("销毁：动效进行中也能清理，动画随后结束不报错；重复销毁幂等", async () => {
  const { dom, host, ctl, root } = await mount();
  try {
    ctl.update(matchOf(view({ trick: TRICK_A, turn: 1, myTurn: false }), 2), OPTS);
    assert.equal(animations.length, 1);
    assert.equal(root.dataset.settling, "1");

    ctl.destroy();
    assert.equal(host.classList.contains("dz-shell"), false);
    assert.equal(host.children.length, 0, "牌桌节点全部移除");
    ctl.destroy(); // idempotent

    // Late animation callback: must not touch the destroyed table or throw.
    animations[0].finish();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(host.children.length, 0);
  } finally {
    dom.restore();
  }
});
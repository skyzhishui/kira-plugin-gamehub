import test from "node:test";
import assert from "node:assert/strict";
import aeroplane from "../games/aeroplane/index.js";

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.animations = [];
    this.classList = { remove: (cls) => { this.className = this.className.split(" ").filter((c) => c !== cls).join(" "); } };
  }
  appendChild(el) { this.children.push(el); el.parentElement = this; }
  replaceChildren() { for (const c of [...this.children]) c.remove(); }
  remove() {
    const parent = this.parentElement;
    if (parent) parent.children = parent.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  contains(el) { return !!el && (el === this || this.children.some((c) => c.contains(el))); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(k, cb) { this.listeners[k] = cb; }
  animate(frames, opts) {
    const anim = { frames, opts, cancelled: false, cancel() { this.cancelled = true; } };
    this.animations.push(anim);
    return anim;
  }
  getAnimations() { return this.animations.filter((a) => !a.cancelled); }
  focus() { document.activeElement = this; }
  getScreenCTM() { return { inverse: () => ({}) }; }
  find(fn) { return fn(this) ? this : this.children.map((n) => n.find(fn)).find(Boolean); }
  all(fn) { return [...(fn(this) ? [this] : []), ...this.children.flatMap((n) => n.all(fn))]; }
}

test("mounted board exposes phase, roll, choices and home counts; gates keyboard and pointer actions", () => {
  const body = new Element("body");
  const prev = [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia];
  globalThis.document = { body, activeElement: body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  globalThis.DOMPoint = class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } };
  globalThis.matchMedia = () => ({ matches: true });
  const host = new Element("div"), meta = new Element("div");
  meta.className = "board-meta hidden";
  body.appendChild(host);
  body.appendChild(meta);
  const sent = [], ctl = aeroplane.mount(host, { meta, onPlace: (p) => sent.push(p.move) });
  const match = { id: "aero", me: 1, seats: [{ name: "第一席" }, { name: "本方" }], view: {
    you: 1, toMove: 1, phase: "roll", roll: null, colours: [0, 2], turn: 2, events: [],
    players: [0, 2].map((colour, seat) => ({ seat, colour, label: ["墨", "朱"][seat], home: 0, planes: [{ n: 1, progress: -1 }] })),
  } };
  try {
    ctl.update(match, { canAct: true });
    const svg = host.find((n) => n.tag === "svg");
    assert.equal(svg.attrs["aria-label"], "飞行棋棋盘");
    assert.equal(svg.attrs["data-rotation"], "2");
    assert.equal(svg.all((n) => n.attrs["data-aero-cell"] === "loop").length, 52);
    assert.equal(svg.all((n) => n.attrs["data-aero-cell"] === "runway").length, 24);
    assert.match(meta.find((n) => n.attrs.role === "status").textContent, /掷骰/);
    assert.ok(meta.find((n) => n.attrs["aria-label"]?.includes("0 架到家")));
    const chips = meta.all((n) => n.className === "chip");
    assert.equal(chips.length, 2);
    // 双人非连续色 [0,2]：旧文案「墨/朱」不得覆盖棋色索引对应的色名。
    assert.match(chips[0].children.at(-1).textContent, /第一席 · 粉 0\/4/, "颜色说明由棋色索引决定，不被服务端旧 label 覆盖");
    assert.match(chips[1].children.at(-1).textContent, /你 · 金 0\/4/);
    assert.equal(chips[0].children[0].className, "aero-dot", "颜色说明前带棋色小点");
    assert.deepEqual(chips.map((chip) => chip.children[0].style.background), ["#f04b8f", "#f0a91e"], "色点按 colour 索引取粉/金，而不是 seat");
    svg.listeners.click({ clientX: 7, clientY: 7 });
    const roll = meta.find((n) => n.dataset.move === "roll");
    roll.focus();
    roll.listeners.click();
    assert.deepEqual(sent, ["roll"], "duplicate action rejected before update");
    ctl.update(match, { busy: true });
    assert.equal(meta.find((n) => n.tag === "button"), undefined);
    assert.equal(document.activeElement.attrs.role, "status");
    Object.assign(match.view, { phase: "choose", roll: 6, events: [{ k: "roll", seat: 1, value: 6 }], choices: [{ move: "launch 1", kind: "launch", plane: 1, to: 0 }] });
    ctl.update(match, { canAct: true });
    assert.match(meta.find((n) => n.attrs.role === "status").textContent, /掷出 6.*1 个合法动作/);
    assert.equal(document.activeElement.dataset.move, "launch 1");
    assert.ok(svg.find((n) => n.attrs["data-ghost"] === "launch 1"));
    document.activeElement.listeners.click();
    assert.deepEqual(sent, ["roll", "launch 1"]);
    match.me = null;
    match.view.you = null;
    ctl.update(match, { canAct: true });
    assert.equal(meta.find((n) => n.tag === "button"), undefined);
    assert.equal(svg.find((n) => n.attrs["data-ghost"]), undefined);
    svg.listeners.click({ clientX: 7, clientY: 7 });
    assert.equal(sent.length, 2);
    ctl.destroy();
    ctl.destroy();
    assert.equal(host.children.length, 0);
    assert.equal(meta.className, "board-meta hidden");
  } finally {
    [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia] = prev;
  }
});

test("四位玩家的颜色徽标按 view.players[].colour 取色，不受 seat 或旧 label 影响", () => {
  const body = new Element("body");
  const prev = [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia];
  globalThis.document = { body, activeElement: body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  globalThis.DOMPoint = class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } };
  globalThis.matchMedia = () => ({ matches: true });
  const host = new Element("div"), meta = new Element("div");
  meta.className = "board-meta hidden";
  body.appendChild(host);
  body.appendChild(meta);
  // 故意的错位：seat 顺序 ≠ 棋色索引；label 也故意用旧文案。
  const colours = [3, 0, 2, 1];
  const match = { id: "aero4", me: 0, seats: [{ name: "甲" }, { name: "乙" }, { name: "丙" }, { name: "丁" }], view: {
    you: 0, toMove: 0, phase: "roll", roll: null, colours, turn: 1, events: [],
    players: colours.map((colour, seat) => ({ seat, colour, label: ["墨", "灰", "乳", "朱"][seat], home: 0, planes: [{ n: 1, progress: -1 }] })),
  } };
  const ctl = aeroplane.mount(host, { meta, onPlace() {} });
  try {
    ctl.update(match, { canAct: true });
    const chips = meta.all((n) => n.className === "chip");
    assert.deepEqual(
      chips.map((chip) => chip.children.at(-1).textContent),
      ["你 · 紫 0/4", "乙 · 粉 0/4", "丙 · 金 0/4", "丁 · 蓝 0/4"],
      "徽标必须按 colour 取色，不能按 seat 或服务端旧 label",
    );
    assert.deepEqual(
      chips.map((chip) => chip.children[0].style.background),
      ["#8a5cf0", "#f04b8f", "#f0a91e", "#2f8fe8"],
      "色点与色名同源",
    );
  } finally {
    ctl.destroy();
    [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia] = prev;
  }
});

test("动效：忙态只抖骰子且不重建飞机；确认显示真点数；起飞复用节点并飞行", () => {
  const body = new Element("body");
  const prev = [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia];
  globalThis.document = { body, activeElement: body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  globalThis.DOMPoint = class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } };
  globalThis.matchMedia = () => ({ matches: false });
  const host = new Element("div"), meta = new Element("div");
  meta.className = "board-meta hidden";
  body.appendChild(host);
  body.appendChild(meta);
  const sent = [];
  const ctl = aeroplane.mount(host, { meta, onPlace: (p) => sent.push(p.move) });
  const planes = (progress) => [0, 2].map((colour, seat) => ({
    seat, colour, label: ["粉", "金"][seat], home: 0,
    planes: [1, 2, 3, 4].map((n) => ({ n, progress: progress[seat] })),
  }));
  const view = (extra = {}) => ({ you: 0, toMove: 0, phase: "roll", roll: null, colours: [0, 2], turn: 1, events: [], players: planes([-1, -1]), ...extra });
  const match = (v) => ({ id: "aero-motion", me: 0, seats: [{ name: "甲" }, { name: "乙" }], view: v });
  try {
    ctl.update(match(view()), { canAct: true });
    const svg = host.find((n) => n.tag === "svg");
    const die = host.find((n) => n.attrs["data-aero-die"] != null);
    assert.equal(die.animations.length, 0, "初始化不重播");
    assert.equal(host.find((n) => n.attrs["data-aero-plane"] === "0:1").animations.length, 0);

    svg.listeners.click({ clientX: 7, clientY: 7 });
    assert.deepEqual(sent, ["roll"]);
    const anchorBefore = host.find((n) => n.attrs["data-aero-plane"] === "0:1");
    ctl.update(match(view()), { busy: true });
    const shake = die.getAnimations();
    assert.equal(shake.length, 1, "本地掷骰时抖动");
    assert.equal(shake[0].opts.iterations, Infinity);
    assert.equal(die.attrs["data-aero-die"], "", "忙态不造假点数");
    assert.equal(host.find((n) => n.attrs["data-aero-plane"] === "0:1"), anchorBefore, "忙态不重建飞机层");

    const roll = { k: "roll", seat: 0, value: 5 };
    const choices = [1, 2, 3, 4].map((plane) => ({ move: `launch ${plane}`, plane, kind: "launch", to: 0 }));
    ctl.update(match(view({ phase: "choose", roll: 5, events: [roll], choices })), { canAct: true });
    assert.equal(die.attrs["data-aero-die"], "5", "确认后显示真点数");
    assert.equal(die.all((n) => n.tag === "circle").length, 5, "点数是服务器给的真实值");
    assert.ok(die.getAnimations().every((a) => a.opts.iterations !== Infinity), "确认后停止翻滚");
    assert.ok(die.getAnimations().length <= 1, "最多一个落定动画");

    meta.find((n) => n.dataset.move === "launch 1").listeners.click();
    ctl.update(match(view({ phase: "choose", roll: 5, events: [roll], choices })), { busy: true });
    ctl.update(match(view({ phase: "roll", toMove: 1, roll: 5, turn: 2, events: [roll, { k: "launch", seat: 0, plane: 1 }], players: planes([0, -1]) })), { canAct: false });
    const anchorAfter = host.find((n) => n.attrs["data-aero-plane"] === "0:1");
    assert.equal(anchorAfter, anchorBefore, "同一架飞机复用同一节点");
    const flight = anchorAfter.children[0];
    assert.equal(flight.attrs["data-aero-flight"], "", "动效挂在 flight 层");
    const flightAnims = flight.getAnimations();
    assert.equal(flightAnims.length, 1, "起飞有飞行动画");
    assert.notEqual(flightAnims[0].frames[0].transform, flightAnims[0].frames.at(-1).transform);
    assert.equal(flightAnims[0].frames.at(-1).transform, "translate(0px, 0px) scale(1)");

    const remoteRoll = { k: "roll", seat: 1, value: 6 };
    ctl.update(match(view({ turn: 3, toMove: 0, roll: 6, prev: { events: [roll, { k: "launch", seat: 0, plane: 1 }] },
      events: [remoteRoll], players: planes([0, 0]) })), { canAct: false });
    assert.equal(die.attrs["data-aero-die"], "6", "远端掷骰确认也翻面");
    assert.ok(die.getAnimations().length === 1, "远端确认也有一段落定动画");
  } finally {
    ctl.destroy();
    [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia] = prev;
  }
});

test("reduced motion：忙态与起飞都不产生动画，最终位置照常落到新格子", () => {
  const body = new Element("body");
  const prev = [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia];
  globalThis.document = { body, activeElement: body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  globalThis.DOMPoint = class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } };
  globalThis.matchMedia = () => ({ matches: true });
  const host = new Element("div"), meta = new Element("div");
  meta.className = "board-meta hidden";
  body.appendChild(host);
  body.appendChild(meta);
  const ctl = aeroplane.mount(host, { meta, onPlace() {} });
  const players = (progress) => [0, 2].map((colour, seat) => ({ seat, colour, label: ["粉", "金"][seat], home: 0, planes: [1, 2, 3, 4].map((n) => ({ n, progress: progress[seat] })) }));
  const view = (extra = {}) => ({ you: 0, toMove: 0, phase: "roll", roll: null, colours: [0, 2], turn: 1, events: [], players: players([-1, -1]), ...extra });
  const match = (v) => ({ id: "aero-rm", me: 0, seats: [{ name: "甲" }, { name: "乙" }], view: v });
  try {
    ctl.update(match(view()), { canAct: true });
    const svg = host.find((n) => n.tag === "svg");
    const die = host.find((n) => n.attrs["data-aero-die"] != null);
    svg.listeners.click({ clientX: 7, clientY: 7 });
    ctl.update(match(view()), { busy: true });
    assert.equal(die.animations.length, 0, "reduced motion 不抖骰");
    const roll = { k: "roll", seat: 0, value: 5 };
    ctl.update(match(view({ phase: "choose", roll: 5, events: [roll], choices: [{ move: "launch 1", plane: 1, kind: "launch", to: 0 }] })), { canAct: true });
    ctl.update(match(view({ phase: "roll", toMove: 1, roll: 5, turn: 2, events: [roll, { k: "launch", seat: 0, plane: 1 }], players: players([0, -1]) })), { canAct: false });
    const anchor = host.find((n) => n.attrs["data-aero-plane"] === "0:1");
    assert.equal(anchor.children[0].animations.length, 0, "reduced motion 无飞行动画");
    assert.match(anchor.attrs.transform, /^translate\(/);
  } finally {
    ctl.destroy();
    [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia] = prev;
  }
});

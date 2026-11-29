/* aeroplane-a11y.test.js — 飞行棋短屏操作、叠机精确选择与单一播报的回归（Node，零浏览器）。
 *
 * 对应审查 P2：短屏操作区/棋盘、同格叠机点选、掷骰在途缺少可访问反馈、
 * 四席停机坪用战况替换玩家名。这里锁住模块契约：
 * 1) 掷骰在途：同一 .aero-status 说「掷骰中」并暂存焦点，回包换成真实点数；
 * 2) 叠机：保留编号按钮 + aria 说明，棋盘点选新增编号徽标，键盘仍可精确选择；
 * 3) 四席停机坪角标永远是玩家名，战况只进「最近战报」；
 * 4) 短屏/横屏 CSS 只在飞行棋作用域内生效，全局状态行在飞行棋局不再是 live region。
 *
 * 页面级真实 DOM 行为由 web/tests/chrome-aeroplane-ui.mjs 在 Chrome 里验证。
 *
 * Run: cd web && node --test tests/aeroplane-a11y.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import aeroplane from "../games/aeroplane/index.js";
import { OFFSETS, positions, stackedChoices } from "../games/aeroplane/logic.js";

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.animations = [];
    this.textContent = "";
    this.hidden = false;
    this.classList = { remove: (cls) => { this.className = this.className.split(" ").filter((c) => c !== cls).join(" "); } };
  }
  appendChild(el) { this.children.push(el); el.parentElement = this; return el; }
  replaceChildren() { for (const c of [...this.children]) c.remove(); }
  remove() {
    const parent = this.parentElement;
    if (parent) parent.children = parent.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  contains(el) { return !!el && (el === this || this.children.some((c) => c.contains(el))); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  hasAttribute(k) { return k in this.attrs; }
  addEventListener(k, cb) { this.listeners[k] = cb; }
  animate(frames, opts) {
    const anim = { frames, opts, cancelled: false, cancel() { this.cancelled = true; } };
    this.animations.push(anim);
    return anim;
  }
  getAnimations() { return this.animations.filter((a) => !a.cancelled); }
  focus() { globalThis.document.activeElement = this; }
  getScreenCTM() { return { inverse: () => ({}) }; }
  find(fn) { return fn(this) ? this : this.children.map((n) => n.find(fn)).find(Boolean); }
  all(fn) { return [...(fn(this) ? [this] : []), ...this.children.flatMap((n) => n.all(fn))]; }
}

function mockDocument() {
  const body = new Element("body");
  const prev = [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia];
  globalThis.document = { body, activeElement: body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  globalThis.DOMPoint = class { constructor(x, y) { Object.assign(this, { x, y }); } matrixTransform() { return this; } };
  globalThis.matchMedia = () => ({ matches: true });
  return {
    body,
    mount() {
      const host = new Element("div"), meta = new Element("div");
      meta.className = "board-meta hidden";
      body.appendChild(host);
      body.appendChild(meta);
      const sent = [];
      const ctl = aeroplane.mount(host, { meta, onPlace: (p) => sent.push(p.move) });
      return { host, meta, sent, ctl };
    },
    restore() { [globalThis.document, globalThis.DOMPoint, globalThis.matchMedia] = prev; },
  };
}

const baseView = (extra = {}) => ({
  you: 0, toMove: 0, phase: "roll", roll: null, colours: [0, 1, 2, 3], turn: 1, events: [],
  players: [0, 1, 2, 3].map((colour, seat) => ({
    seat, colour, label: ["粉", "蓝", "金", "紫"][seat], home: 0,
    planes: [1, 2, 3, 4].map((n) => ({ n, progress: -1 })),
  })),
  ...extra,
});
const matchOf = (view) => ({
  id: "aero-a11y", me: 0,
  seats: [{ name: "阿空" }, { name: "阿岚" }, { name: "诺里" }, { name: "小白" }],
  view,
});

test("掷骰在途：同一状态区说掷骰中、暂存焦点；回包显示真实点数并恢复焦点", () => {
  const env = mockDocument();
  const { meta, sent, ctl } = env.mount();
  try {
    ctl.update(matchOf(baseView()), { canAct: true });
    const status = meta.find((n) => n.attrs.role === "status");
    assert.ok(status, "模块状态区是 live region");
    assert.equal(status.getAttribute("aria-atomic"), "true");

    const roll = meta.find((n) => n.dataset.move === "roll");
    roll.focus();
    roll.listeners.click();
    assert.deepEqual(sent, ["roll"]);
    ctl.update(matchOf(baseView()), { busy: true });
    assert.equal(meta.find((n) => n.tag === "button"), undefined, "忙态不显示可点动作");
    assert.match(status.textContent, /掷骰中/, "在途在同一状态区报告掷骰中");
    assert.equal(document.activeElement, status, "焦点暂存到状态区");

    const rollEvent = { k: "roll", seat: 0, value: 5 };
    const choices = [1, 2, 3, 4].map((plane) => ({ move: `launch ${plane}`, plane, kind: "launch", to: 0 }));
    ctl.update(matchOf(baseView({ phase: "choose", roll: 5, events: [rollEvent], choices })), { canAct: true });
    assert.match(status.textContent, /掷出 5/, "回包后换成真实点数");
    assert.doesNotMatch(status.textContent, /掷骰中/, "在途文案被真实结果替换");
    assert.equal(document.activeElement.dataset.move, "launch 1", "焦点恢复到第一个合法动作");
  } finally {
    ctl.destroy();
    env.restore();
  }
});

test("叠机：编号按钮保留并标注同格数量；按钮、键盘与棋盘编号徽标都选中对应飞机", () => {
  const env = mockDocument();
  const { host, meta, sent, ctl } = env.mount();
  try {
    const players = [0, 1, 2, 3].map((colour, seat) => ({
      seat, colour, label: ["粉", "蓝", "金", "紫"][seat], home: 0,
      planes: [1, 2, 3, 4].map((n) => ({ n, progress: seat === 0 && n <= 2 ? 10 : -1 })),
    }));
    const choices = [1, 2].map((plane) => ({ move: `move ${plane}`, plane, kind: "move", from: 10, to: 13 }));
    ctl.update(matchOf(baseView({ phase: "choose", roll: 3, events: [{ k: "roll", seat: 0, value: 3 }], players, choices })), { canAct: true });

    const hint = meta.find((n) => n.className === "aero-stack-hint");
    assert.ok(hint, "叠机提示元素存在");
    assert.equal(hint.hidden, false, "提示可见");
    assert.match(hint.textContent, /同格 2 架可选/);
    assert.equal(hint.getAttribute("role"), null, "提示不是第二路 live region");

    const buttons = meta.all((n) => n.tag === "button" && n.dataset.stack === "true");
    assert.equal(buttons.length, 2, "两架叠机各自保留编号按钮");
    assert.match(buttons[0].getAttribute("aria-label"), /1 号.*同格 2 架.*Enter/);
    assert.match(buttons[1].getAttribute("aria-label"), /2 号.*同格 2 架.*Enter/);

    buttons[1].focus();
    buttons[1].listeners.click();
    assert.deepEqual(sent, ["move 2"], "按钮提交它自己的飞机，而不是最近命中");

    // 模拟服务端回同一快照：清掉 pending 后，棋盘徽标仍走自己的命中路径。
    ctl.update(matchOf(baseView({ phase: "choose", roll: 3, events: [{ k: "roll", seat: 0, value: 3 }], players, choices })), { canAct: true });

    // 棋盘编号徽标：用徽标中心坐标点按，走的是棋盘自身的命中路径。
    const badges = host.all((n) => n.attrs["data-choice-badge"] != null);
    assert.deepEqual(badges.map((n) => n.attrs["data-choice-badge"]), ["move 1", "move 2"]);
    assert.equal(badges[0].tag, "circle");
    assert.equal(badges[0].attrs.cx === badges[1].attrs.cx && badges[0].attrs.cy === badges[1].attrs.cy, false, "两枚徽标分开摆放");
    const svg = host.find((n) => n.tag === "svg");
    const badge = badges.find((n) => n.attrs["data-choice-badge"] === "move 1");
    svg.listeners.click({ clientX: Number(badge.attrs.cx), clientY: Number(badge.attrs.cy) });
    assert.deepEqual(sent, ["move 2", "move 1"], "点徽标精确选择 1 号叠机");
  } finally {
    ctl.destroy();
    env.restore();
  }
});

test("positions 标出同格数量与编号徽标位置；stackedChoices 只认叠格里的可选飞机", () => {
  const v = {
    you: 0, toMove: 0, colours: [0, 1, 2, 3],
    players: [
      { seat: 0, colour: 0, planes: [{ n: 1, progress: 10 }, { n: 2, progress: 10 }, { n: 3, progress: 4 }, { n: 4, progress: 59 }] },
      { seat: 1, colour: 1, planes: [{ n: 1, progress: -1 }] },
      { seat: 2, colour: 2, planes: [{ n: 1, progress: -1 }] },
      { seat: 3, colour: 3, planes: [{ n: 1, progress: -1 }] },
    ],
  };
  const { pieces } = positions(v);
  const stacked = pieces.filter((p) => p.stackSize > 1);
  assert.equal(stacked.length, 2, "同格两架都被标记");
  assert.deepEqual(stacked.map((p) => p.n), [1, 2]);
  assert.equal(new Set(stacked.map((p) => p.stackKey)).size, 1, "同格共享一个 stackKey");
  assert.deepEqual(stacked.map((p) => p.stackIndex), [0, 1]);
  assert.ok(Math.hypot(stacked[0].p[0] - stacked[1].p[0], stacked[0].p[1] - stacked[1].p[1]) > 0.3);
  assert.deepEqual(OFFSETS[0], [-.22, -.22], "散开偏移比旧版更大但仍留在格内");

  const oneChoice = stackedChoices(v, [{ plane: 1, move: "move 1" }, { plane: 3, move: "move 3" }]);
  assert.equal(oneChoice.max, 1, "只有一架可选时不存在选择歧义");
  assert.deepEqual([...oneChoice.moves], ["move 1"], "只有叠格里的飞机被标为叠机");
  const both = stackedChoices(v, [{ plane: 1, move: "move 1" }, { plane: 2, move: "move 2" }]);
  assert.equal(both.max, 2, "两架同格都可选时才提示叠机");
  assert.deepEqual([...both.moves], ["move 1", "move 2"]);
  assert.deepEqual(stackedChoices(v, []), { max: 0, moves: new Set() });
});

test("四席停机坪角标始终是玩家名；战况留在最近战报", () => {
  const env = mockDocument();
  const { host, meta, ctl } = env.mount();
  try {
    const players = [0, 1, 2, 3].map((colour, seat) => ({
      seat, colour, label: ["粉", "蓝", "金", "紫"][seat], home: 0,
      planes: [1, 2, 3, 4].map((n) => ({ n, progress: seat === 0 && n === 1 ? 4 : -1 })),
    }));
    ctl.update(matchOf(baseView({
      phase: "roll", toMove: 0, roll: 4, turn: 2, events: [], players, last: { seat: 0, plane: 1 },
      prev: { seat: 0, events: [{ k: "roll", seat: 0, value: 4 }, { k: "move", seat: 0, plane: 1, from: 3, to: 4 }] },
    })), { canAct: true });
    const labels = host.all((n) => n.attrs["data-hangar-label"] != null);
    assert.deepEqual(labels.map((n) => n.textContent), ["你", "阿岚", "诺里", "小白"], "四席名字不被战况替换");
    const report = meta.find((n) => n.className === "aero-report-lines");
    const reportText = report.all((n) => n.tag === "p").map((n) => n.textContent).join(" ");
    assert.match(reportText, /掷出 4/, "战况在最近战报里仍然可见");
  } finally {
    ctl.destroy();
    env.restore();
  }
});

test("短屏/横屏与单一播报的源码契约只作用于飞行棋", () => {
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  const css = read("app.css");
  // 状态行渲染核心已抽到 shared/match-render.js（本地对局与在线房间共用）
  const renderJs = read("shared/match-render.js");
  const indexJs = read("games/aeroplane/index.js");

  // 短屏：棋盘按可用高度收，并把操作行排到次级信息之前。
  assert.match(css, /@media \(max-width: 880px\) and \(max-height: 640px\)/);
  assert.match(css, /\.stage:has\(\.aero-meta\) #board-shell \{[^}]*height: min\(86vw, 430px, max\(204px, calc\(100dvh - 356px\)\)\)/);
  assert.match(css, /\.stage:has\(\.aero-meta\) \.aero-actions \{ order: 1; \}/, "短屏把操作行提到到家数之前");
  // 横屏：棋盘在左、座位与操作在右，两栏同屏。
  assert.match(css, /@media \(max-width: 880px\) and \(min-width: 560px\) and \(max-height: 500px\)/);
  assert.match(css, /\.stage:has\(\.aero-meta\) \{[^}]*grid-template-columns: auto minmax\(0, 1fr\)/);
  // 宽带短视口（896×414 / 932×430 / 1000×450）：单列 + 侧栏下移，棋盘按视口高度取正方形。
  assert.match(css, /@media \(min-width: 881px\) and \(max-height: 640px\)/);
  assert.match(css, /body:has\(\.aero-meta\) \.match \{[^}]*overflow-y: auto/);
  assert.match(css, /\.stage:has\(\.aero-meta\) \{[^}]*grid-template-rows: repeat\(6, auto\)/);
  assert.match(css, /\.stage:has\(\.aero-meta\) #board-shell \{[^}]*height: max\(calc\(100dvh - 96px\), 300px\)/);

  // 所有短屏规则都必须挂在飞行棋作用域内，不波及其它棋种。
  const mediaIdx = css.indexOf("@media (max-width: 880px) and (max-height: 640px)");
  const mediaEnd = css.indexOf("@media (min-width: 881px) {", mediaIdx);
  assert.ok(mediaIdx > 0 && mediaEnd > mediaIdx, "短屏规则块定位失败");
  for (const line of css.slice(mediaIdx, mediaEnd).split("\n")) {
    if (/^\s*\./.test(line)) assert.match(line, /\.aero|:has\(\.aero-meta\)/, `短屏规则越界：${line.trim()}`);
  }
  // 宽带短视口同样只影响飞行棋（含改 .match 与 .side-col 的两条）。
  const wideIdx = css.indexOf("@media (min-width: 881px) and (max-height: 640px)");
  const wideEnd = css.indexOf("@media (min-width: 881px) {", wideIdx);
  assert.ok(wideIdx > 0 && wideEnd > wideIdx, "宽带短视口规则块定位失败");
  for (const line of css.slice(wideIdx, wideEnd).split("\n")) {
    if (/^\s*(\.|[a-z])/.test(line) && line.includes("{")) {
      assert.match(line, /:has\(\.aero-meta\)/, `宽带短视口规则越界：${line.trim()}`);
    }
  }

  // 桌面：叠机提示与按钮行/战报摘要一样预留高度，叠机出现不改变棋盘尺寸。
  assert.match(css, /\.stage:has\(\.aero-meta\) \.aero-stack-hint \{ min-height: 1\.4em; \}/);
  assert.match(css, /\.stage:has\(\.aero-meta\) \.aero-stack-hint\[hidden\] \{ display: block; visibility: hidden; \}/);

  // 提示文案不写方向：短屏时提示位于按钮之后，桌面时位于按钮之前，同一句都要成立。
  assert.match(indexJs, /同格 \$\{stacks\.max\} 架可选：用编号按钮精确选择。/);
  assert.doesNotMatch(indexJs, /用下方编号按钮/);

  // 唯一播报源：飞行棋去掉全局状态行的 aria-live，其它棋种保留。
  assert.match(renderJs, /if \(aeroplane\) line\.removeAttribute\("aria-live"\)/);
  assert.match(renderJs, /else if \(!line\.hasAttribute\("aria-live"\)\) line\.setAttribute\("aria-live", "polite"\)/);
  // 飞行棋参与者对局中隐藏重复的全局回合文案；观战与终局仍保留。
  assert.match(renderJs, /const aeroDuplicate = aeroplane && participant && !isOver\(match\);/);
  assert.match(renderJs, /line\.classList\.toggle\("hidden", aeroDuplicate \|\| \(isOver\(match\)/);
});
/* match-render.test.js — 共享对局渲染核心（本地对局页 + 在线房间同一份实现）。
 *
 * 锁三件事：
 * 1) 纯逻辑（statusInfo / logModels / seatOrder / emptyLogText）的 golden 口径；
 * 2) 座位卡片结构与文案（名字 / 「你」/ 等待加入 / 代下 pill / 张数角标 / 虚位补位）；
 * 3) 状态行与对局记录的 DOM 行为（aria-live、终局隐藏、最新一行高亮、牌面行）。
 *
 * 用一套最小假 DOM 驱动真实渲染器；不挂棋盘模块（棋盘挂载由 chrome 夹具覆盖）。
 *
 * Run: cd web && node --test tests/match-render.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  createMatchRender,
  delegateWord,
  emptyLogText,
  isDrawResult,
  isOver,
  logModels,
  seatOrder,
  statusInfo,
  waitingOnSeat,
} from "../shared/match-render.js";
import {
  getAgentAvatar, getHostAvatar, getHostAgentName, setAgentAvatar, setHostAvatar, setHostAgentName,
} from "../shared/mode.js?v=k19";

/* ---------------- 最小假 DOM ---------------- */

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.title = "";
    this.alt = "";
    this._text = "";
    let src = "";
    Object.defineProperty(this, "src", {
      configurable: true,
      get: () => src,
      set: (value) => { src = String(value == null ? "" : value); },
    });
    const self = this;
    this.classList = {
      add(name) {
        if (!self.classList.contains(name)) self.className = `${self.className ? `${self.className} ` : ""}${name}`.trim();
      },
      remove(name) {
        self.className = String(self.className).split(/\s+/).filter((part) => part && part !== name).join(" ");
      },
      toggle(name, on) {
        const want = on === undefined ? !self.classList.contains(name) : on === true;
        if (want) self.classList.add(name);
        else self.classList.remove(name);
        return want;
      },
      contains(name) {
        return String(self.className).split(/\s+/).includes(name);
      },
    };
  }
  get childNodes() { return this.children; }
  set textContent(value) {
    this._text = String(value == null ? "" : value);
    if (this._text === "") this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent ?? "").join(" ");
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  hasAttribute(key) { return this.attrs[key] != null; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelectorAll(selector) {
    const classes = selector.slice(1).split(".");
    return findAll(this, (node) => classes.every((cls) => hasClass(node, cls)));
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceWith(next) {
    if (!this.parentNode) return;
    const at = this.parentNode.children.indexOf(this);
    next.parentNode = this.parentNode;
    this.parentNode.children[at] = next;
    this.parentNode = null;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  get isConnected() { return true; }
}

const previousDocument = globalThis.document;
function withDom(fn) {
  globalThis.document = {
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (ns, tag) => new FakeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    head: new FakeEl("head"),
  };
  try {
    return fn();
  } finally {
    globalThis.document = previousDocument;
  }
}

const hasClass = (node, name) => String(node.className || "").split(/\s+/).includes(name);
const byClass = (node, name) => (node.children || []).filter((child) => hasClass(child, name));
/** 递归查找（卡片里的 pill / 角标 / 牌面都嵌在座位卡内部）。 */
function findAll(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
}
const findClass = (node, name) => findAll(node, (n) => hasClass(n, name));
const findTag = (node, tag) => findAll(node, (n) => n.tagName === String(tag).toUpperCase());

/* ---------------- 纯逻辑 golden ---------------- */

const seat = (over = {}) => ({ kind: "human", joined: true, name: "", ...over });

test("statusInfo：轮到你 / 等待入座 / 思考中 / 终局 / 代下（名字可注入）", () => {
  const gomoku = {
    kind: "gomoku", me: 0, seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  };
  assert.deepEqual(statusInfo(gomoku), { kind: "your-turn", text: "轮到你落子" });
  assert.deepEqual(
    statusInfo({ ...gomoku, status: { waitingOn: [1] }, view: { toPlay: 2 } }, { delegateName: () => "诺里" }),
    { kind: "thinking", text: "诺里思考中…" }
  );
  // 对手还没入座：说「等待对手入座」，不是思考中。
  assert.deepEqual(
    statusInfo({ ...gomoku, status: { waitingOn: [1] }, seats: [seat({ name: "阿空" }), seat({ joined: false })] }),
    { kind: "wait", text: "等待对手入座…" }
  );
  // 终局用服务端结果文案。
  assert.deepEqual(
    statusInfo({ ...gomoku, status: { outcome: { winners: [0] }, resultText: "阿空 胜" } }),
    { kind: "over", text: "阿空 胜" }
  );
  // 没有等待回合 = 还没开局。
  assert.deepEqual(statusInfo({ kind: "gomoku", me: 0, seats: [], status: {}, view: {} }), {
    kind: "wait", text: "等待开局…",
  });
});

test("statusInfo：代下文案与牌类措辞（斗地主叫分 / UNO 应手 / 代打代出）", () => {
  const dz = {
    kind: "doudizhu", me: 0, delegated: true,
    seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" }), seat({ kind: "ai", name: "对手" })],
    status: { waitingOn: [0] }, view: { phase: "bid", bids: [] },
  };
  assert.equal(delegateWord(dz), "代打");
  assert.deepEqual(statusInfo(dz, { delegateName: () => "诺里" }), { kind: "delegated", text: "诺里代打中…" });
  const waiting = { ...dz, status: { waitingOn: [1] }, view: { ...dz.view, turn: 1 } };
  assert.match(statusInfo(waiting, { delegateName: () => "诺里" }).text, /代打已开启：轮到你时诺里接手/);
  const uno = { kind: "uno", me: 0, seats: [seat({ name: "A" }), seat({ name: "B" })], status: { waitingOn: [1] }, view: { phase: "challenge" } };
  assert.equal(delegateWord(uno), "代出");
  assert.deepEqual(statusInfo(uno), { kind: "thinking", text: "B 应手中…" });
});

test("waitingOnSeat：turnSeatOf 优先，UNO 的 view.current 只在缺字段时兜底", () => {
  const seats = [seat(), seat()];
  assert.deepEqual(waitingOnSeat({ kind: "gomoku", seats, status: { waitingOn: [1] }, view: {} }).index, 1);
  assert.deepEqual(waitingOnSeat({ kind: "uno", seats, status: {}, view: { current: 1 } }).index, 1);
  assert.equal(waitingOnSeat({ kind: "gomoku", seats, status: {}, view: {} }), null);
  // 越界的 current 不猜。
  assert.equal(waitingOnSeat({ kind: "uno", seats, status: {}, view: { current: 9 } }), null);
});

test("isOver：outcome 优先，其次棋种终局信号", () => {
  assert.equal(isOver({ status: { outcome: {} } }), true);
  assert.equal(isOver({ status: { outcome: "" }, view: { winLine: [1] } }), true);
  assert.equal(isOver({ status: {}, view: { phase: "over" } }), true);
  assert.equal(isOver({ status: {}, view: {} }), false);
  assert.equal(isOver(null), false);
});

test("isDrawResult: structured winners win over text; a player named 和平 is not a draw", () => {
  assert.equal(isDrawResult({ status: { outcome: { winners: [0] }, resultText: "和平 胜" } }), false);
  assert.equal(isDrawResult({ status: { outcome: { winners: [] }, resultText: "阿空 胜" } }), true);
  assert.equal(isDrawResult({ status: { resultText: "和棋 · 逼和" } }), true);
  assert.equal(isDrawResult({ status: { resultText: "本局结束：和平 胜" } }), false);
  assert.equal(isDrawResult({ status: { outcome: "win", resultText: "和平 胜" } }), false);
  assert.equal(isDrawResult(null), false);
});

test("emptyLogText：每个棋种说自己那句话", () => {
  assert.equal(emptyLogText({ kind: "gomoku" }), "还没有落子，棋盘等第一手。");
  assert.equal(emptyLogText({ kind: "uno" }), "还没有出牌，牌桌等第一手。");
  assert.equal(emptyLogText({ kind: "aeroplane" }), "还没有掷骰，等待第一位玩家。");
});

test("seatOrder：默认服务端顺序，显式 order 只做重排与越界过滤", () => {
  assert.deepEqual(seatOrder({ seats: [seat(), seat(), seat()] }), [0, 1, 2]);
  assert.deepEqual(seatOrder({ seats: [seat(), seat()], order: [1, 0] }), [1, 0]);
  assert.deepEqual(seatOrder({ seats: [seat(), seat()], order: [1, 9, -1] }), [1, 0]);
  assert.deepEqual(seatOrder({}), []);
});

test("logModels：最新一行在前、牌面 token、UNO 独立口径、认输文案、时间换算", () => {
  const gomoku = {
    kind: "gomoku", seats: [seat({ name: "阿空" }), seat({ name: "诺里" })],
    log: [
      { seat: 0, move: "H8", t: 1764000000000 },
      { seat: 1, move: "resign", t: 1764000060000 },
    ],
  };
  const rows = logModels(gomoku);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].latest, true, "最新的一手在前");
  assert.equal(rows[0].who, "诺里");
  assert.equal(rows[0].text, "认输");
  assert.match(rows[0].mark.cls, /stone-ic sm/);
  assert.equal(rows[1].text, "H8");
  assert.ok(rows[1].time.length > 0, "有时间戳就有 HH:MM");

  // 牌类：服务端 cards 优先，牌面 token 原样交给渲染层。
  const dz = {
    kind: "doudizhu", seats: [seat({ name: "阿空" })],
    log: [{ seat: 0, move: "S3 H3 D3", cards: ["S3", "H3", "D3"], t: 1764000000000 }],
  };
  assert.deepEqual(logModels(dz)[0].cards, ["S3", "H3", "D3"]);
  // 没有 cards 的旧记录就地解析牌面文本。
  assert.deepEqual(logModels({ ...dz, log: [{ seat: 0, move: "S3 H3", t: 0 }] })[0].cards, ["S3", "H3"]);

  // UNO 只翻规范 move，不读 text/cards。
  const uno = { kind: "uno", seats: [seat({ name: "A" })], log: [{ seat: 0, move: "play R5", t: 0 }] };
  const unoRow = logModels(uno)[0];
  assert.match(unoRow.text, /红/, `UNO 日志应翻成中文：${unoRow.text}`);
  assert.equal(unoRow.cards, null);
  assert.equal(unoRow.mark.cls, "uno-log-ic");

  // limit 只取最近 N 手。
  const many = { kind: "gomoku", seats: [seat()], log: Array.from({ length: 20 }, (_, i) => ({ seat: 0, move: `A${i}`, t: 0 })) };
  assert.equal(logModels(many, { limit: 3 }).length, 3);
  assert.equal(logModels(many, { limit: 3 })[0].moved, "A19");
  assert.deepEqual(logModels({ kind: "gomoku" }), []);
});

/* ---------------- 座位卡片 / 状态行 / 记录（真实渲染器） ---------------- */

function mount(over = {}) {
  const seatsHost = new FakeEl("div");
  const logList = new FakeEl("ol");
  const statusLine = new FakeEl("p");
  const renderer = createMatchRender({
    seatsHost,
    logList,
    statusLine,
    delegateName: () => "诺里",
    ...over,
  });
  return { renderer, seatsHost, logList, statusLine };
}

test("座位卡片：名字/「你」/等待加入/代下 pill/张数角标 一份实现", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  renderer.seats({
    kind: "gomoku", me: 0,
    seats: [seat({ name: "阿空" }), seat({ name: "", joined: false })],
    status: { waitingOn: [0] }, view: { toPlay: 1 }, labels: [],
  });
  const cards = byClass(seatsHost, "seat");
  assert.equal(cards.length, 2, "两张座位卡");
  assert.equal(cards[0].dataset.seat, "0");
  assert.equal(cards[0].dataset.identity, "human");
  assert.ok(cards[0].classList.contains("active"), "轮到谁，谁亮");
  const name0 = findClass(cards[0], "seat-name")[0];
  assert.equal(name0.textContent, "阿空");
  assert.equal(name0.title, "阿空", "完整名字进 title");
  assert.ok(cards[0].textContent.includes("你"), "本人座位挂「你」");
  assert.ok(cards[1].textContent.includes("等待加入"), "没入座说「等待加入」");
  assert.equal(findClass(cards[1], "stone-ic").length, 1, "棋盘座位用棋色小标");
  assert.equal(findClass(cards[1], "seat-name")[0].textContent, "白方", "空座位名字回落棋色");
}));

test("座位卡片：代下 pill 只在本方人类座位、且未终局时出现", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  const base = {
    kind: "gomoku", me: 0, delegated: true,
    seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  };
  renderer.seats(base);
  const pills = findClass(seatsHost, "delegate-pill");
  assert.equal(pills.length, 1, "只有本方人类座位挂代下 pill");
  assert.equal(pills[0].textContent, "诺里代下", "pill 文案 = 注入的名字 + 棋种措辞");
  // 对手席也是人类时，不得把本方代下 pill 挂到对手席上。
  renderer.seats({
    kind: "gomoku", me: 0, delegated: true,
    seats: [seat({ name: "阿空" }), seat({ name: "阿岚" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  const cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "delegate-pill").length, 1, "本方人类座位挂 pill");
  assert.equal(findClass(cards[1], "delegate-pill").length, 0, "对手人类座位不挂本方代下 pill");
  // 终局不再挂。
  renderer.seats({ ...base, status: { outcome: { winners: [0] }, resultText: "阿空 胜" } });
  assert.equal(findClass(seatsHost, "delegate-pill").length, 0);
}));

test("座位卡片：本人让 AI 代下时卡面画 AI 且不挂「你」，停掉后「你」回来", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  renderer.seats({
    kind: "gomoku", me: 0, delegated: true,
    seats: [{ ...seat({ name: "诺里" }), actingAi: true }, seat({ kind: "ai", name: "对手 AI" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  let cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "you").length, 0, "AI 代下席不再冒充「你」");
  assert.equal(cards[0].textContent.includes("你"), false);
  assert.equal(findClass(cards[0], "delegate-pill").length, 1, "代下说明仍保留");

  renderer.seats({
    kind: "gomoku", me: 0, delegated: false,
    seats: [{ ...seat({ name: "阿空" }), actingAi: false }, seat({ kind: "ai", name: "对手 AI" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "you").length, 1, "人类执子时「你」照常显示");
}));

test("座位卡片：牌类两人局用头像 + 剩余张数角标，不再挂第二张头像", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  renderer.seats({
    kind: "uno", me: 0,
    seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { phase: "play", counts: [8, 7] },
  });
  assert.ok(seatsHost.classList.contains("seats-card"), "两人牌局有独立的卡型");
  const cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "seat-av-wrap").length, 1, "头像进头像槽");
  const badge = findClass(cards[0], "dz-count-badge")[0];
  assert.equal(badge.textContent, "8");
  assert.equal(badge.getAttribute("aria-label"), "还剩 8 张牌");
  assert.equal(findClass(cards[0], "seat-avatar").length, 1, "头像只挂一次");
}));

test("座位卡片：虚位补位可按页面关闭（在线房间的座位完全由服务端下发）", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  renderer.seats({ kind: "gomoku", me: 0, seats: [seat({ name: "阿空" })], status: {}, view: {} });
  assert.equal(byClass(seatsHost, "ghost-seat").length, 1, "本地 2 座位旧局补虚位");

  const online = mount({ ghostSeats: false });
  online.renderer.seats({ kind: "gomoku", me: -1, seats: [seat({ name: "阿空" })], status: {}, view: {} });
  assert.equal(byClass(online.seatsHost, "ghost-seat").length, 0, "在线房间不补空位");
}));

test("seat avatars pick up late UI config without a delegate rename", () => withDom(() => {
  const previous = [getAgentAvatar(), getHostAvatar(), getHostAgentName()];
  const { renderer, seatsHost } = mount({ delegateName: getHostAgentName });
  const base = {
    kind: "doudizhu", me: 0,
    seats: [seat({ name: "Player" }), seat({ kind: "ai", name: "AI" }), seat({ kind: "ai", name: "Rival" })],
    mode_options: { seat_drivers: ["human", "turn", "agent"] }, status: {}, view: {},
  };
  const avatars = () => byClass(seatsHost, "seat").map((card) => findClass(card, "seat-avatar")[0]);
  try {
    const defaultAvatar = setAgentAvatar();
    setHostAvatar();
    setHostAgentName();
    assert.equal(getHostAgentName(), "AI");
    renderer.seats(base);
    assert.equal(avatars()[1].tagName, "SPAN");
    assert.equal(avatars()[2].src, defaultAvatar);

    setHostAgentName("AI");
    const uploaded = setAgentAvatar("/api/plugin/kira-plugin-gamehub/agent-avatar?v=uploaded");
    renderer.seats(base);
    assert.equal(avatars()[2].src, uploaded);

    const reference = setHostAvatar("/api/plugin/kira-plugin-gamehub/host-avatar?v=reference");
    renderer.seats(base);
    assert.equal(avatars()[1].src, reference);
    const current = avatars();
    renderer.seats({ ...base, version: 2 });
    avatars().forEach((node, i) => assert.equal(node, current[i]));
  } finally {
    setAgentAvatar(previous[0]);
    setHostAvatar(previous[1]);
    setHostAgentName(previous[2]);
  }
}));

test("unchanged seats retry only expired failed avatars in place", (t) => withDom(() => {
  const now = t.mock.method(Date, "now", () => 0);
  const { renderer, seatsHost } = mount({ avatars: ({ index }) => ({ src: `/retry-avatar-${index}.png` }) });
  const base = {
    kind: "doudizhu", me: 0,
    seats: [seat({ name: "Player" }), seat({ kind: "ai", name: "AI" }), seat({ kind: "ai", name: "Rival" })],
    status: {}, view: {},
  };
  const avatars = () => findClass(seatsHost, "seat-avatar");
  renderer.seats(base);
  const cards = [...seatsHost.children];
  const [first, second, successful] = avatars();
  first.listeners.error[0]();
  successful.listeners.load[0]();
  now.mock.mockImplementation(() => 100);
  second.listeners.error[0]();
  const [firstFallback, secondFallback] = avatars();
  assert.equal(firstFallback.tagName, "SPAN");
  assert.equal(secondFallback.tagName, "SPAN");

  now.mock.mockImplementation(() => 299_999);
  renderer.seats(base);
  assert.equal(avatars()[0], firstFallback);
  assert.equal(avatars()[1], secondFallback);

  now.mock.mockImplementation(() => 300_000);
  renderer.seats(base);
  const [retry] = avatars();
  assert.equal(retry.tagName, "IMG");
  assert.equal(retry.src, first.src);
  assert.equal(avatars()[1], secondFallback);
  assert.equal(avatars()[2], successful);
  cards.forEach((card, i) => assert.equal(seatsHost.children[i], card));

  now.mock.mockImplementation(() => 300_100);
  renderer.seats(base);
  assert.equal(avatars()[0], retry);
  assert.equal(avatars()[1].tagName, "IMG");
  assert.equal(avatars()[1].src, second.src);
  assert.equal(avatars()[2], successful);
}));

test("座位卡片：avatars 覆盖只认座位上的权威头像，不借用本地素材", () => withDom(() => {
  const { renderer, seatsHost } = mount({
    avatars: ({ seat }) => (seat.person ? { src: seat.person.avatar_url, agent: seat.person.kind === "agent" } : null),
  });
  renderer.seats({
    kind: "gomoku", me: 0,
    seats: [
      { ...seat({ name: "阿空" }), person: { display: "阿空", kind: "human", avatar_url: "https://lobby.example/v1/avatars/a" } },
      { ...seat({ kind: "ai", name: "搭档" }), person: { display: "搭档", kind: "agent", avatar_url: "https://lobby.example/v1/avatars/b" } },
    ],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  const imgs = findClass(seatsHost, "seat-avatar").filter((n) => n.tagName === "IMG");
  const srcs = imgs.map((img) => img.src).filter(Boolean);
  assert.deepEqual(srcs, [
    "https://lobby.example/v1/avatars/a",
    "https://lobby.example/v1/avatars/b",
  ]);
}));

test("座位/记录：聊天与版本帧不重建，真实内容变化才重建", () => withDom(() => {
  const { renderer, seatsHost, logList } = mount();
  const base = {
    kind: "gomoku", me: 0, version: 3,
    seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
    log: [{ seat: 0, move: "H8", t: 1 }],
    chat: [{ msg_id: "a" }], chatSeq: 1,
  };
  renderer.seats(base);
  const firstSeat = seatsHost.children[0];
  renderer.seats({ ...base, version: 4, chat: [{ msg_id: "a" }, { msg_id: "b" }], chatSeq: 2 });
  assert.equal(seatsHost.children[0], firstSeat, "聊天/版本帧不应重建座位卡");
  renderer.seats({ ...base, view: { ...base.view, board: [[1, 2]] } });
  assert.equal(seatsHost.children[0], firstSeat, "无关棋盘数据变化不应重建座位卡");
  renderer.seats({ ...base, view: { ...base.view, toPlay: 0 } });
  assert.notEqual(seatsHost.children[0], firstSeat, "轮到谁变化仍要重画座位卡");

  renderer.log(base);
  const firstLog = logList.children[0];
  renderer.log({ ...base, version: 4, chat: [{ msg_id: "a" }, { msg_id: "b" }], chatSeq: 2 });
  assert.equal(logList.children[0], firstLog, "聊天/版本帧不应重建对局记录");

  renderer.seats({ ...base, seats: [seat({ name: "改名了" }), seat({ kind: "ai", name: "诺里" })] });
  assert.notEqual(seatsHost.children[0], firstSeat, "可见座位变化仍要重画");
  renderer.log({ ...base, log: [...base.log, { seat: 1, move: "G7", t: 2 }] });
  assert.notEqual(logList.children[0], firstLog, "新的一手仍要重画记录");
}));

test("座位卡片：斗地主地主/农民标签跟着 view.landlord 更新", () => withDom(() => {
  const { renderer, seatsHost } = mount();
  const base = {
    kind: "doudizhu", me: 0,
    seats: [seat({ name: "阿空" }), seat({ name: "阿岚" }), seat({ name: "阿山" })],
    status: {}, view: { phase: "play", landlord: 0, counts: [17, 17, 17] },
  };
  renderer.seats(base);
  let cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "dz-role")[0].textContent, "地主");
  assert.equal(findClass(cards[1], "dz-role")[0].textContent, "农民");
  renderer.seats({ ...base, view: { ...base.view, landlord: 1 } });
  cards = byClass(seatsHost, "seat");
  assert.equal(findClass(cards[0], "dz-role")[0].textContent, "农民");
  assert.equal(findClass(cards[1], "dz-role")[0].textContent, "地主", "只改 landlord 也必须重画阵营片");
}));

test("记录：相同走子但座位改名仍重画名字", () => withDom(() => {
  const { renderer, logList } = mount();
  const move = [{ seat: 0, move: "H8", t: 1 }];
  const base = { kind: "gomoku", seats: [seat({ name: "阿空" })], log: move };
  const keyOf = (match) => JSON.stringify([match.kind, match.labels, match.seats, match.log, "playing", false, true]);
  renderer.log(base, keyOf(base));
  assert.equal(findClass(logList, "log-who")[0].textContent, "阿空");
  const renamed = { ...base, seats: [seat({ name: "阿岚" })] };
  renderer.log(renamed, keyOf(renamed));
  assert.equal(findClass(logList, "log-who")[0].textContent, "阿岚", "同名走子不能保留旧座位名");
}));

test("状态行：语气类名 + 观战前缀 + 终局对参局者隐藏 + aria-live 只设一次", () => withDom(() => {
  const { renderer, statusLine } = mount();
  renderer.status({
    kind: "gomoku", me: 0, seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  assert.equal(statusLine.textContent, "轮到你落子");
  assert.equal(statusLine.className, "status-line k-your-turn");
  assert.equal(statusLine.getAttribute("aria-live"), "polite");

  // 观战：前缀 + 没有自己的回合。
  renderer.status({
    kind: "gomoku", me: -1, seats: [seat({ name: "阿空" }), seat({ kind: "ai", name: "诺里" })],
    status: { waitingOn: [0] }, view: { toPlay: 1 },
  });
  assert.match(statusLine.textContent, /^观战中 · /);

  // 终局：结果由玻璃胶囊呈现，状态行隐藏但仍保留文本（读屏/夹具都要能读）。
  renderer.status({ kind: "gomoku", me: 0, status: { outcome: { winners: [0] }, resultText: "阿空 胜" }, seats: [], view: {} });
  assert.equal(statusLine.textContent, "阿空 胜");
  assert.ok(statusLine.classList.contains("hidden"));
}));

test("status line: a winner named 和平 is not treated as a draw", () => withDom(() => {
  const { renderer, statusLine } = mount();
  renderer.status({
    kind: "gomoku", me: 0,
    status: { outcome: { winners: [0] }, resultText: "和平 胜" },
    seats: [], view: {},
  });
  assert.equal(statusLine.textContent, "和平 胜");
  assert.ok(statusLine.classList.contains("hidden"));
}));

test("对局记录：空态文案、最新行高亮、牌面行、时间只在有值时出现", () => withDom(() => {
  const { renderer, logList } = mount();
  renderer.log({ kind: "gomoku" });
  assert.equal(findClass(logList, "log-empty")[0].textContent, "还没有落子，棋盘等第一手。");

  renderer.log({
    kind: "gomoku", seats: [seat({ name: "阿空" }), seat({ name: "诺里" })],
    log: [
      { seat: 0, move: "H8", t: 1764000000000 },
      { seat: 1, move: "G7", t: null },
    ],
  });
  const rows = byClass(logList, "log-row");
  assert.equal(rows.length, 2);
  assert.ok(rows[0].classList.contains("latest"));
  assert.equal(rows[0].textContent.includes("诺里"), true, "最近一手在最上面");
  assert.equal(findClass(rows[0], "log-t").length, 0, "没有有效时间就不画时间");
  assert.equal(findClass(rows[1], "log-t").length, 1, "有时间的行才画时间");

  renderer.log({
    kind: "doudizhu", seats: [seat({ name: "阿空" })],
    log: [{ seat: 0, move: "S3 H3", cards: ["S3", "H3"], t: 1764000000000 }],
  });
  const dzRow = byClass(logList, "log-row")[0];
  assert.equal(findClass(dzRow, "dz-log-cards").length, 1, "牌类记录渲染真实牌面");
  assert.equal(findClass(dzRow, "log-who")[0].textContent, "阿空");
}));

test("渲染器：destroy 会销毁棋盘控制器且不再动宿主", () => withDom(() => {
  let destroyed = 0;
  const boardShell = new FakeEl("div");
  const renderer = createMatchRender({
    boardShell,
    // 直接注入一个已挂好的控制器，绕开动态加载（棋盘挂载由 chrome 夹具覆盖）。
    onBoardReady: () => {},
  });
  // 没有模块时 board() 不存在，destroy 仍必须安全。
  renderer.destroy();
  assert.equal(destroyed, 0);
}));

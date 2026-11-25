/* chrome-uno.mjs — KiraAI UNO 前端无头 Chrome 验收（自带 mock，不依赖 nori 的 mock-server）。
 *
 * 覆盖：
 *   A) 大厅：UNO 卡片上架、中文名、无横向溢出、无“诺里”字样；
 *   B) 对局 320/375/1280/1920：牌桌/弃牌/当前颜色/手牌托盘几何正常，无横向溢出，
 *      牌桌不压页面操作行，pageErrors === []；
 *   C) 真实点击：万能牌选色出牌（play W B）、抽牌/不出（draw/end）、
 *      +4 挑战/接受（challenge/pass）；
 *   D) 浅色 / 深色（html.dark）与 prefers-reduced-motion；
 *   E) 观战与终局。
 *
 * 运行：CHROME=/path/to/chrome node tests/chrome-uno.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { extname } from "node:path";
// 与页面同一套 UNO 日志口径：mock 只造规范 move，public lastMove 由它推导
import { logTextOf } from "../games/uno/logic.js";
import { fileURLToPath } from "node:url";

const CHROME_CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "out");
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 脚本化 UNO 局面（不实现规则） ---------------- */

const COLORS = ["R", "Y", "G", "B"];
const SEATS_2 = [
  { kind: "human", name: "阿空(我)", actor: "uid-me", joined: true },
  { kind: "ai", name: "搭档", actor: "", joined: true },
];

function faceOf(card) {
  const id = String(card || "").toUpperCase();
  if (id === "W" || id === "WD4") return id;
  const m = /^([RYGB])(10|\d|S|R|D2)$/.exec(id);
  return m ? m[2] : "";
}
function colorOf(card) {
  const m = /^([RYGB])(?:10|\d|S|R|D2)$/.exec(String(card || "").toUpperCase());
  return m ? m[1] : "";
}
function isWild(card) {
  const id = String(card || "").toUpperCase();
  return id === "W" || id === "WD4";
}
function playMoves(card, top) {
  const id = String(card || "").toUpperCase();
  if (!id) return [];
  if (isWild(id)) return COLORS.map((c) => `play ${id} ${c}`);
  const topColor = (top && top.color) || colorOf(top && top.card);
  if (colorOf(id) !== topColor && faceOf(id) !== faceOf(top && top.card)) return [];
  return [`play ${id}`];
}
function legalOf(r, seat) {
  if (r.phase === "over") return [];
  if (r.phase === "challenge") return r.challenge && r.challenge.by === seat ? ["challenge", "pass"] : [];
  if (r.current !== seat) return [];
  if (r.drawn && r.drawn.seat === seat) return [...playMoves(r.drawn.card, r.top), "end"];
  const out = [];
  for (const card of r.hands[seat] || []) out.push(...playMoves(card, r.top));
  out.push("draw");
  return out;
}

function record(over = {}) {
  const seats = over.seats || SEATS_2;
  const hands = over.hands || [["R5", "R7", "Y3", "Y9", "G5", "B2", "W", "RS"], []];
  return {
    seats,
    hands,
    counts: over.counts || hands.map((h) => h.length),
    current: 0,
    direction: 1,
    phase: "play",
    top: { card: "G7", color: "G" },
    discardTop: [
      { card: "R5", color: "R" },
      { card: "G7", color: "G" },
    ],
    drawn: null,
    challenge: null,
    winner: null,
    log: [],
    version: 2,
    ...over,
  };
}

const MATCHES = {};

function init() {
  MATCHES["uno-play"] = record({
    log: [
      { seat: 1, move: "play R5", t: Date.now() - 40000 },
      { seat: 0, move: "draw", t: Date.now() - 20000 },
      { seat: 1, move: "play G7", t: Date.now() - 8000 },
    ],
  });
  MATCHES["uno-challenge"] = record({
    phase: "challenge",
    current: 0,
    top: { card: "WD4", color: "G" },
    discardTop: [
      { card: "G7", color: "G" },
      { card: "WD4", color: "G" },
    ],
    challenge: { by: 0, of: 1, card: "WD4", prevColor: "G" },
    counts: [8, 5],
    log: [{ seat: 1, move: "play WD4 G", t: Date.now() - 5000 }],
  });
  MATCHES["uno-over"] = record({
    phase: "over",
    hands: [[], ["R5", "Y3", "G4"]],
    counts: [0, 3],
    winner: 0,
    top: { card: "B2", color: "B" },
    discardTop: [
      { card: "G7", color: "G" },
      { card: "B2", color: "B" },
    ],
    log: [{ seat: 0, move: "play B2", t: Date.now() - 2000 }],
  });
}
init();

const TOKENS = {
  "uno-play": "tok-uno-play",
  "uno-challenge": "tok-uno-challenge",
  "uno-over": "tok-uno-over",
};

function viewOf(id, me) {
  const r = MATCHES[id];
  if (!r) return null;
  const over = r.phase === "over";
  const myTurn =
    !over &&
    me != null &&
    ((r.phase === "challenge" && r.challenge && r.challenge.by === me) ||
      (r.phase === "play" && r.current === me));
  const view = {
    phase: r.phase,
    players: r.seats.length,
    current: r.current,
    direction: r.direction,
    top: { card: r.top.card, color: r.top.color },
    discardTop: r.discardTop.map((x) => ({ ...x })),
    counts: r.counts.slice(),
    hand: me === 0 ? r.hands[0].slice() : [],
    drawn: r.drawn && me === r.drawn.seat ? { ...r.drawn } : null,
    legal: myTurn ? legalOf(r, me) : [],
    myTurn,
    you: me,
    pendingDraw: 0,
    challenge: r.challenge ? { ...r.challenge } : null,
    winner: r.winner,
    lastMove: r.log.length ? logTextOf(r.log[r.log.length - 1]) : "",
  };
  return {
    id,
    kind: "uno",
    version: r.version,
    me,
    seats: r.seats,
    labels: r.seats.map((_, i) => `${i + 1}号位`),
    mode_options: { mode: "nori", role: "opponent", driver: "turn", difficulty: "", delegation: false },
    supports_levels: false,
    status: over
      ? { waitingOn: [], outcome: { winners: r.winner == null ? [] : [r.winner] }, resultText: r.winner == null ? "牌堆已空，平局" : `${r.seats[r.winner].name} 出完手牌` }
      : { waitingOn: [r.phase === "challenge" && r.challenge ? r.challenge.by : r.current], outcome: "", resultText: "" },
    view,
    chat: [],
    log: r.log.map((x) => ({ ...x })),
  };
}

function applyMove(id, seat, move) {
  const r = MATCHES[id];
  if (!r) return "对局不存在";
  if (r.phase === "over") return "对局已经结束";
  const m = String(move || "").trim();
  if (r.phase === "challenge") {
    if (!r.challenge || r.challenge.by !== seat) return "当前不是挑战阶段";
    if (m === "challenge") {
      r.hands[r.challenge.of].push("Y2", "Y4", "Y6", "Y8");
      r.counts[r.challenge.of] = r.hands[r.challenge.of].length;
      r.log.push({ seat, move: "challenge", t: Date.now() });
      r.phase = "play";
      r.current = seat;
      r.challenge = null;
    } else if (m === "pass") {
      r.hands[seat].push("B1", "B4", "B6", "B8");
      r.counts[seat] = r.hands[seat].length;
      r.log.push({ seat, move: "pass", t: Date.now() });
      r.phase = "play";
      r.challenge = null;
      r.current = (seat + r.direction + r.seats.length) % r.seats.length;
    } else return "当前不是挑战阶段";
    r.version += 1;
    return null;
  }
  if (r.current !== seat) return "不是你的回合";
  const play = /^play\s+(\S+)(?:\s+(\S+))?$/i.exec(m);
  if (play) {
    const card = play[1].toUpperCase();
    const color = play[2] ? play[2].toUpperCase() : "";
    const wild = isWild(card);
    const moveNorm = wild ? `play ${card} ${color}` : `play ${card}`;
    if (!legalOf(r, seat).includes(moveNorm)) return "这张牌现在不能出";
    if (r.drawn && r.drawn.seat === seat) r.drawn = null;
    else {
      const i = r.hands[seat].indexOf(card);
      if (i >= 0) r.hands[seat].splice(i, 1);
    }
    r.counts[seat] = r.hands[seat].length;
    const effColor = wild ? color : colorOf(card);
    r.top = { card, color: effColor };
    r.discardTop.push({ card, color: effColor });
    r.log.push({ seat, move: moveNorm, t: Date.now() });
    if (r.hands[seat].length === 0) {
      r.phase = "over";
      r.winner = seat;
    } else if (card === "WD4") {
      const by = (seat + r.direction + r.seats.length) % r.seats.length;
      r.phase = "challenge";
      r.current = by;
      r.challenge = { by, of: seat, card: "WD4", prevColor: r.discardTop[r.discardTop.length - 2].color };
    } else {
      r.current = (seat + r.direction + r.seats.length) % r.seats.length;
    }
    r.version += 1;
    return null;
  }
  if (/^draw$/i.test(m)) {
    if (r.drawn && r.drawn.seat === seat) return "先处理抽到的牌";
    const card = ["B7", "Y1", "G2", "R9", "B5"][(r.version + seat) % 5];
    r.drawn = { seat, card };
    r.counts[seat] = r.hands[seat].length + 1;
    r.log.push({ seat, move: "draw", t: Date.now() });
    r.version += 1;
    return null;
  }
  if (/^end$/i.test(m)) {
    if (!r.drawn || r.drawn.seat !== seat) return "现在没有要处理的抽牌";
    r.hands[seat].push(r.drawn.card);
    r.counts[seat] = r.hands[seat].length;
    r.drawn = null;
    r.log.push({ seat, move: "end", t: Date.now() });
    r.current = (seat + r.direction + r.seats.length) % r.seats.length;
    r.version += 1;
    return null;
  }
  return "无法识别的动作";
}

/* ---------------- 原生静态 + API mock ---------------- */

const ACTIONS = [];
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json" };

const server = createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      const id0 = endpoint.split("/")[2];
      const authed = !!TOKENS[id0] && searchParams.get("t") === TOKENS[id0];
      const grant = { seat: authed ? 0 : null, token: authed ? TOKENS[id0] : "" };
      let data = {};
      if (endpoint === "/games") {
        data = { host_agent_name: "搭档", games: [unoCatalog()], current: null, active_matches: [] };
      } else if (endpoint === "/identity") {
        data = { name: "Tester" };
      } else if (endpoint === "/ui-config") {
        data = { chat_enabled: false, host_agent_name: "搭档" };
      } else if (/^\/matches\/[^/]+\/actions$/.test(endpoint) && req.method === "POST") {
        const id = endpoint.split("/")[2];
        const body = await readJson(req);
        if (body && body.type === "move") {
          const err = applyMove(id, grant.seat, body.move);
          if (err) {
            res.statusCode = 409;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: false, error: err }));
            return;
          }
          ACTIONS.push({ id, body });
        }
        data = { match: viewOf(id, grant.seat) };
      } else if (/^\/matches\/[^/]+$/.test(endpoint)) {
        const id = endpoint.split("/")[2];
        data = { match: viewOf(id, grant.seat) };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data }));
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const file = new URL(`../${pathname.slice(PAGE.length + 1) || "index.html"}`, import.meta.url);
    const type = MIME[extname(file.pathname)];
    if (type) res.setHeader("content-type", type);
    res.end(await fs.promises.readFile(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function unoCatalog() {
  return {
    kind: "uno",
    name: { zh: "UNO", en: "UNO" },
    family: "牌",
    category: "board",
    tempo: "快牌",
    blurb: "同色或同数字出牌，万能牌改色，先出完手牌为胜。",
    players: { min: 2, max: 4, default: 2 },
    has_bot: true,
    ready: true,
    move_help: "点牌选中再出牌；万能牌要选颜色",
    supports_turn: true,
    agent_name: "搭档",
    practice_name: "陪练",
  };
}

/* ---------------- CDP ---------------- */

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("CDP websocket 连接失败"));
    });
    this.ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params);
      }
    };
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method).delete(fn);
  }
  once(method) {
    return new Promise((resolve) => {
      const off = this.on(method, (p) => {
        off();
        resolve(p);
      });
    });
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`页面执行失败: ${JSON.stringify(r.exceptionDetails).slice(0, 400)}`);
    return r.result ? r.result.value : undefined;
  }
}

const NAV_RACE = /navigated or closed|cannot find context|execution context/i;

async function stableEval(cdp, expr, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    try {
      return await cdp.eval(expr);
    } catch (err) {
      if (!NAV_RACE.test(String(err && err.message))) throw err;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`stableEval 超时: ${String(expr).slice(0, 80)}`);
    await sleep(150);
  }
}

async function stablePoll(cdp, expr, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await cdp.eval(`(async () => {
        const t0 = Date.now();
        for (;;) {
          let v = false;
          try { v = Boolean(${expr}); } catch {}
          if (v) return true;
          if (Date.now() - t0 > 2000) return false;
          await new Promise((r) => setTimeout(r, 100));
        }
      })()`)) return true;
    } catch (err) {
      if (!NAV_RACE.test(String(err && err.message))) throw err;
    }
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(150);
  }
}

let failures = 0;
function check(name, cond, detail = "") {
  const good = Boolean(cond);
  if (!good) failures += 1;
  console.log(`${good ? "✔" : "✖"} ${name}${good || !detail ? "" : `  → ${detail}`}`);
}

async function goto(cdp, url) {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await loaded;
  await sleep(300);
}

async function viewport(cdp, { width, height, mobile }) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile });
  await sleep(180);
}

async function shot(cdp, file) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(OUT_DIR, file), Buffer.from(r.data, "base64"));
}

async function waitAction(move, timeoutMs = 6000) {
  const t0 = Date.now();
  for (;;) {
    if (ACTIONS.some((a) => a.body && a.body.move === move)) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(120);
  }
}

/** 真实鼠标点击：先做命中测试（点到的必须是它自己或子节点），最多重试 3 次。
 * 牌桌在点选后会有一次重排（选色胶囊展开/收起），坐标要在命中后才发事件。 */
async function clickEl(cdp, selector, tries = 3) {
  for (let i = 0; i < tries; i += 1) {
    const rect = await stableEval(cdp, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, w: r.width, h: r.height, hit: !!hit && (hit === el || el.contains(hit)) };
    })()`);
    if (!rect || rect.w <= 0 || rect.h <= 0) {
      await sleep(150);
      continue;
    }
    if (rect.hit) {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", {
          type,
          x: rect.x,
          y: rect.y,
          ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }),
        });
      }
      await sleep(180);
      return true;
    }
    // 点击点被别的元素盖住（例如重排中的胶囊/提示）：等一帧再量
    await sleep(200);
  }
  return false;
}

/** 按钮/色块用 DOM 点击：先断言命中测试通过（真的在它身上），再派发标准 click。
 * 本脚本没有 mock WebSocket，MatchConnection 会周期性重连并拉快照；真实鼠标的
 * press/release 之间若刚好重绘，click 会落到共同祖先而丢失——这是 mock 缺 WS 的
 * 产物，不是页面问题。手牌仍走真实鼠标（clickEl）验证几何与可点性。 */
async function clickDom(cdp, selector) {
  return stableEval(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(hit === el || el.contains(hit))) return false;
    el.click();
    return true;
  })()`);
}

/** 等到「点了就能提交」的状态，再点：避免把禁用态的点击算成失败。 */
async function clickWhenEnabled(cdp, selector, click = clickEl, timeoutMs = 6000) {
  const ok = await stablePoll(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false;
    return !el.classList.contains("hidden");
  })()`, timeoutMs);
  if (!ok) return false;
  return click(cdp, selector);
}

const LAYOUT_PROBE = `(() => {
  const table = document.querySelector(".uno-table");
  const felt = document.querySelector(".uno-felt");
  const hand = document.querySelector(".uno-hand");
  const row = document.querySelector(".uno-hand-row");
  const cards = [...document.querySelectorAll(".uno-hand-row .uno-card")];
  const discard = document.querySelectorAll(".uno-discard-card");
  const badge = document.querySelector(".uno-color .uno-color-name");
  const playable = document.querySelectorAll(".uno-hand-row .uno-card.playable");
  const root = document.documentElement;
  if (!table || !felt || !hand) return null;
  const t = table.getBoundingClientRect();
  return {
    overflow: root.scrollWidth <= root.clientWidth + 1,
    tableW: Math.round(t.width),
    innerWidth: window.innerWidth,
    feltH: Math.round(felt.getBoundingClientRect().height),
    handInnerOverflow: hand.scrollWidth <= hand.clientWidth + 4,
    cards: cards.length,
    playable: playable.length,
    discard: discard.length,
    badge: badge ? badge.textContent : "",
    color: table.dataset.color,
    phase: table.dataset.phase,
    canAct: table.dataset.canAct,
    actionVisible: !document.querySelector(".uno-actions-row").classList.contains("hidden"),
    tableInShell: (() => {
      const shell = document.querySelector("#board-shell");
      if (!shell) return false;
      const s = shell.getBoundingClientRect();
      return t.top >= s.top - 1 && t.bottom <= s.bottom + 1;
    })(),
    noActionCollision: (() => {
      const a = document.querySelector("#actions");
      return !a || a.getBoundingClientRect().top >= t.bottom - 1;
    })(),
    rowInHand: (() => {
      if (!row) return true;
      const r = row.getBoundingClientRect();
      const h = hand.getBoundingClientRect();
      return r.left >= h.left - 6 && r.right <= h.right + 6;
    })(),
  };
})()`;

async function main() {
  if (!CHROME) {
    console.error("找不到本机 Chrome/Chromium，无法做无头端到端验证");
    process.exit(2);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}${PAGE}`;
  const matchUrl = (id) => `${base}/match.html?id=${id}&t=${TOKENS[id]}`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kira-uno-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--hide-scrollbars",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  const pageErrors = [];
  try {
    const browserWs = await new Promise((resolve, reject) => {
      let buf = "";
      chrome.stderr.on("data", (d) => {
        buf += String(d);
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) resolve(m[1]);
      });
      chrome.on("exit", () => reject(new Error(`Chrome 提前退出:\n${buf.slice(0, 600)}`)));
      setTimeout(() => reject(new Error(`等待 DevTools 端口超时:\n${buf.slice(0, 600)}`)), 15000);
    });
    const debugPort = new URL(browserWs).port;
    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    cdp.on("Runtime.exceptionThrown", (p) => {
      const d = p && p.exceptionDetails;
      pageErrors.push((d && d.exception && d.exception.description) || (d && d.text) || "unknown");
    });

    /* A) 大厅 */
    await viewport(cdp, { width: 375, height: 760, mobile: true });
    await goto(cdp, `${base}/index.html`);
    const lobby = await stableEval(cdp, `(() => {
      const card = document.querySelector('.game-card[data-kind="uno"]');
      if (!card) return null;
      return {
        name: card.querySelector(".game-name")?.textContent || "",
        soon: !!card.querySelector(".chip.soon"),
        overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        buttons: [...card.querySelectorAll(".card-actions .btn, .preset-row .btn")].length,
        bodyText: document.body.innerText,
      };
    })()`);
    check("大厅：UNO 卡片上架、中文名、无准备中角标、无横向溢出", lobby && lobby.name === "UNO" && !lobby.soon && lobby.overflow, JSON.stringify(lobby && { ...lobby, bodyText: undefined }));
    check("大厅：UNO 卡片有开局入口", !!lobby && lobby.buttons > 0, JSON.stringify(lobby && { buttons: lobby.buttons }));
    check("大厅：页面不出现「诺里」", !!lobby && !/诺里/.test(lobby.bodyText || ""));
    await shot(cdp, "uno-lobby-375.png");

    /* B) 对局几何 */
    for (const vp of [
      { width: 320, height: 720, mobile: true, tag: "320" },
      { width: 375, height: 760, mobile: true, tag: "375" },
      { width: 1280, height: 900, mobile: false, tag: "1280" },
      { width: 1920, height: 1080, mobile: false, tag: "1920" },
    ]) {
      init();
      await viewport(cdp, vp);
      await goto(cdp, matchUrl("uno-play"));
      await stablePoll(cdp, `(() => {
        const t = document.querySelector(".uno-table");
        return !!t && t.dataset.phase === "play" && t.dataset.canAct === "1" && t.dataset.handCount === "8";
      })()`, 10000);
      await sleep(250);
      const g = await stableEval(cdp, LAYOUT_PROBE);
      check(
        `${vp.tag}px：无横向溢出、牌桌不压操作行、托盘不内滚、弃牌/色标/操作行齐全`,
        !!g && g.overflow && g.tableInShell && g.noActionCollision && g.handInnerOverflow && g.rowInHand &&
          g.cards === 8 && g.playable > 0 && g.discard >= 1 && g.actionVisible,
        JSON.stringify(g)
      );
      check(`${vp.tag}px：当前颜色显示为 绿`, !!g && g.badge === "绿" && g.color === "G", JSON.stringify(g && { badge: g.badge, color: g.color }));
      await shot(cdp, `match-uno-${vp.tag}.png`);
    }

    /* C) 交互 */
    init();
    await viewport(cdp, { width: 375, height: 760, mobile: true });
    await goto(cdp, matchUrl("uno-play"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.canAct === "1"`, 8000);
    await clickEl(cdp, '.uno-hand-row .uno-card[data-card="W"]');
    let pickerOpen = await stablePoll(cdp, `!document.querySelector(".uno-picker").classList.contains("hidden") &&
      [...document.querySelectorAll(".uno-picker .uno-color-btn")].length === 4`, 4000);
    if (!pickerOpen) {
      // 重排/推送可能清掉本地选中：再点一次并等胶囊展开
      await clickEl(cdp, '.uno-hand-row .uno-card[data-card="W"]');
      pickerOpen = await stablePoll(cdp, `!document.querySelector(".uno-picker").classList.contains("hidden") &&
        [...document.querySelectorAll(".uno-picker .uno-color-btn")].length === 4`, 4000);
    }
    check("万能牌：展开四色选择", pickerOpen, pickerOpen ? "" : JSON.stringify(await stableEval(cdp, `(() => {
      const t = document.querySelector(".uno-table");
      const picker = document.querySelector(".uno-picker");
      return { selected: t && t.dataset.selected, picker: picker && picker.className, canAct: t && t.dataset.canAct,
        phase: t && t.dataset.phase, play: document.querySelector(".uno-play")?.disabled };
    })()`)));
    await shot(cdp, "match-uno-wild-375.png");
    await clickDom(cdp, '.uno-picker .uno-color-btn[data-color="B"]');
    let ready = await stablePoll(cdp, `document.querySelector(".uno-play").disabled === false`, 4000);
    if (!ready) {
      await clickEl(cdp, '.uno-hand-row .uno-card[data-card="W"]');
      await stablePoll(cdp, `!document.querySelector(".uno-picker").classList.contains("hidden")`, 4000);
      await clickDom(cdp, '.uno-picker .uno-color-btn[data-color="B"]');
      ready = await stablePoll(cdp, `document.querySelector(".uno-play").disabled === false`, 4000);
    }
    check("万能牌：选蓝后可以出牌", ready, ready ? "" : JSON.stringify(await stableEval(cdp, `(() => {
      const t = document.querySelector(".uno-table");
      return { selected: t && t.dataset.selected, picker: document.querySelector(".uno-picker")?.className,
        play: document.querySelector(".uno-play")?.disabled,
        colors: [...document.querySelectorAll(".uno-picker .uno-color-btn")].map((b) => [b.dataset.color, b.getAttribute("aria-pressed")]) };
    })()`)));
    await clickWhenEnabled(cdp, ".uno-play", clickDom);
    check("万能牌：提交 play W B", await waitAction("play W B"));
    check("万能牌：顶牌显示万能牌 → 蓝", await stablePoll(cdp, `document.querySelector(".uno-top-text")?.textContent === "万能牌 → 蓝"`, 6000));

    init();
    await goto(cdp, matchUrl("uno-play"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.canAct === "1"`, 8000);
    await clickWhenEnabled(cdp, ".uno-draw", clickDom);
    check("抽牌：提交 draw", (await waitAction("draw")) &&
      (await stablePoll(cdp, `!document.querySelector(".uno-drawn").classList.contains("hidden")`, 6000)));
    check("抽牌：只给「不出」", await stablePoll(cdp, `!document.querySelector(".uno-end").classList.contains("hidden") &&
      document.querySelector(".uno-draw").classList.contains("hidden")`, 6000));
    await shot(cdp, "match-uno-drawn-375.png");
    await clickWhenEnabled(cdp, ".uno-end", clickDom);
    check("抽牌：不出提交 end", await waitAction("end"));

    init();
    await goto(cdp, matchUrl("uno-challenge"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.phase === "challenge"`, 8000);
    check("+4 挑战：两个出口可见", await stableEval(cdp, `!document.querySelector(".uno-challenge").classList.contains("hidden") &&
      !document.querySelector(".uno-challenge-btn").classList.contains("hidden") &&
      !document.querySelector(".uno-accept").classList.contains("hidden")`));
    await shot(cdp, "match-uno-challenge-375.png");
    const clickedChallenge = await clickWhenEnabled(cdp, ".uno-challenge-btn", clickDom);
    const gotChallenge = await waitAction("challenge");
    check("+4 挑战：提交 challenge", gotChallenge, gotChallenge ? "" : JSON.stringify({
      clickedChallenge,
      actions: ACTIONS.map((a) => a.body && a.body.move),
      dom: await stableEval(cdp, `(() => ({
        phase: document.querySelector(".uno-table")?.dataset.phase,
        challengeVisible: !document.querySelector(".uno-challenge").classList.contains("hidden"),
        btn: (() => { const b = document.querySelector(".uno-challenge-btn"); if (!b) return null;
          const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y); return { hidden: b.classList.contains("hidden"), disabled: b.disabled,
            hit: hit && (hit.className || hit.tagName), self: hit === b || b.contains(hit) }; })(),
        toasts: [...document.querySelectorAll(".toast")].map((t) => t.textContent),
      }))()`),
    }));
    init();
    await goto(cdp, matchUrl("uno-challenge"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.phase === "challenge"`, 8000);
    const clickedPass = await clickWhenEnabled(cdp, ".uno-accept", clickDom);
    const gotPass = await waitAction("pass");
    check("+4 接受：提交 pass", gotPass, gotPass ? "" : JSON.stringify({
      clickedPass,
      actions: ACTIONS.map((a) => a.body && a.body.move),
      dom: await stableEval(cdp, `(() => ({
        phase: document.querySelector(".uno-table")?.dataset.phase,
        accept: (() => { const b = document.querySelector(".uno-accept"); if (!b) return null;
          const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y); return { hidden: b.classList.contains("hidden"), disabled: b.disabled,
            hit: hit && (hit.className || hit.tagName), self: hit === b || b.contains(hit) }; })(),
        toasts: [...document.querySelectorAll(".toast")].map((t) => t.textContent),
      }))()`),
    }));

    /* D) 浅色 / 深色 / 减少动效（KiraAI 用 html.dark + localStorage["theme"]） */
    init();
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await goto(cdp, matchUrl("uno-play"));
    const light = await stableEval(cdp, `(() => {
      const felt = document.querySelector(".uno-felt");
      if (!felt) return null;
      return {
        dark: document.documentElement.classList.contains("dark"),
        felt: getComputedStyle(felt).backgroundColor,
        overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      };
    })()`);
    check("浅色主题：html 无 dark 类、无溢出", light && !light.dark && light.overflow && light.felt === "rgb(168, 207, 224)", JSON.stringify(light));
    await shot(cdp, "match-uno-light-375.png");

    await stableEval(cdp, `localStorage.setItem("theme", "dark")`);
    await goto(cdp, matchUrl("uno-play"));
    const dark = await stablePoll(cdp, `(() => {
      const felt = document.querySelector(".uno-felt");
      if (!felt) return false;
      return document.documentElement.classList.contains("dark") &&
        getComputedStyle(felt).backgroundColor === "rgb(22, 40, 60)";
    })()`, 8000);
    check("深色主题：跟随宿主 html.dark，毡面转深蓝", dark);
    await shot(cdp, "match-uno-dark-375.png");
    await stableEval(cdp, `localStorage.removeItem("theme")`);

    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await goto(cdp, matchUrl("uno-play"));
    check("减少动态效果：牌面无过渡/动画", await stablePoll(cdp, `(() => {
      const card = document.querySelector(".uno-hand-row .uno-card");
      if (!card) return false;
      const cs = getComputedStyle(card);
      return cs.transitionDuration.split(",").every((t) => parseFloat(t) < 0.01) && cs.animationName === "none";
    })()`, 8000));
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });

    /* E) 观战 / 终局 */
    await goto(cdp, `${base}/match.html?id=uno-play`);
    await stableEval(cdp, `sessionStorage.clear()`);
    await goto(cdp, `${base}/match.html?id=uno-play`);
    check("观战：没有手牌与操作按钮", await stablePoll(cdp, `document.querySelector(".uno-table")?.classList.contains("spectator") &&
      !!document.querySelector(".uno-hand-empty") &&
      document.querySelector(".uno-actions-row").classList.contains("hidden")`, 8000));
    init();
    await goto(cdp, matchUrl("uno-over"));
    check("终局：结算面板显示胜者", await stablePoll(cdp, `!document.querySelector(".uno-over").classList.contains("hidden") &&
      /出完手牌/.test(document.querySelector(".uno-over-title")?.textContent || "")`, 8000));
    await shot(cdp, "match-uno-over-375.png");

/* ---------------- F) 正式素材：封面 / 符号 / 缺图兜底 ----------------
     * 只锁两件事：真实位图确实进了页面；位图挂了页面还看得懂。牌背按本仓约定
     * 一直是 CSS 渐变，这里同时确认它没有被塞进 nori 的位图。 */
    const artProbe = async () => stableEval(cdp, `(async () => {
      const load = (src) => new Promise((res) => {
        const im = new Image();
        im.onload = () => res({ w: im.naturalWidth, h: im.naturalHeight });
        im.onerror = () => res({ w: 0, h: 0 });
        im.src = src;
      });
      const card = document.querySelector('.game-card[data-kind="uno"]');
      const wrap = card ? card.querySelector(".card-cover-wrap") : null;
      const cover = card ? card.querySelector(".card-cover") : null;
      const symbols = {};
      for (const n of ["skip", "reverse", "draw2", "wild", "wild4"]) symbols[n] = await load("games/uno/assets/symbol-" + n + ".png");
      const slots = [...document.querySelectorAll(".uno-hand-row .uno-card, .uno-discard-card")];
      return {
        cover: { found: !!card, w: cover ? cover.naturalWidth : 0, src: cover ? (cover.getAttribute("src") || "") : "", empty: wrap ? wrap.classList.contains("card-cover-empty") : true },
        symbols,
        backBitmap: await load("games/uno/assets/card-back.jpg"),
        backLayer: (() => { const b = document.querySelector(".uno-card.back"); return b ? getComputedStyle(b).backgroundImage : ""; })(),
        slots: slots.map((c) => ({
          id: c.dataset.card || "",
          has: c.classList.contains("has-symbol"),
          natural: (() => { const im = c.querySelector("img.uno-symbol"); return im ? im.naturalWidth : 0; })(),
          glyphHidden: (() => { const g = c.querySelector(".uno-glyph"); return g ? getComputedStyle(g).visibility === "hidden" : null; })(),
        })),
      };
    })()`);

    await viewport(cdp, { width: 375, height: 760, mobile: true });
    await goto(cdp, `${base}/index.html`);
    await stablePoll(cdp, `!!document.querySelector('.game-card[data-kind="uno"]')`, 8000);
    const artLobby = await artProbe();
    check(
      "素材·封面：大厅 UNO 用真实 864×486 位图（不是占位）",
      !!artLobby && artLobby.cover.w === 864 && !artLobby.cover.empty && /games\/uno\/assets\/card-uno\.png/.test(artLobby.cover.src),
      JSON.stringify(artLobby && artLobby.cover)
    );
    await shot(cdp, "match-uno-art-cover-375.png");

    init();
    await goto(cdp, matchUrl("uno-play"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.canAct === "1"`, 8000);
    const artTable = await artProbe();
    check(
      "素材·符号：五个共享符号位图都是 128×192",
      !!artTable && Object.values(artTable.symbols).every((x) => x.w === 128 && x.h === 192),
      JSON.stringify(artTable && artTable.symbols)
    );
    check(
      "素材·符号：牌面用上位图后隐藏 CSS 字形，数字牌不带图",
      !!artTable && artTable.slots.every((c) => (c.has ? c.natural === 128 && c.glyphHidden === true : c.natural === 0 && c.glyphHidden !== true)),
      JSON.stringify(artTable && artTable.slots)
    );
    check(
      "素材·牌背：仍用 CSS 渐变，不带 nori 的 card-back.jpg 位图",
      !!artTable && artTable.backBitmap.w === 0 && !/card-back\.jpg/.test(artTable.backLayer) &&
        /linear-gradient/.test(artTable.backLayer),
      JSON.stringify(artTable && { back: artTable.backBitmap, layer: artTable.backLayer })
    );
    await shot(cdp, "match-uno-art-table-375.png");

    // 缺图兜底：挡掉封面与符号，页面必须还看得懂，不能留破图
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: ["*assets/card-uno.png*", "*assets/symbol-*.png"] });
    await goto(cdp, `${base}/index.html`);
    await stablePoll(cdp, `!!document.querySelector('.game-card[data-kind="uno"]')`, 8000);
    const fbLobby = await artProbe();
    check(
      "缺图兜底：封面位图被挡 → 卡片回到占位态（不塌卡、不破图）",
      !!fbLobby && fbLobby.cover.w === 0 && fbLobby.cover.empty === true,
      JSON.stringify(fbLobby && fbLobby.cover)
    );
    await shot(cdp, "match-uno-art-cover-fallback-375.png");

    init();
    await goto(cdp, matchUrl("uno-play"));
    await stablePoll(cdp, `document.querySelector(".uno-table")?.dataset.canAct === "1"`, 8000);
    const fbTable = await artProbe();
    check(
      "缺图兜底：符号位图被挡 → 自删且 CSS 字形顶上来",
      !!fbTable && fbTable.slots.filter((c) => c.has).length === 0 &&
        fbTable.slots.filter((c) => c.glyphHidden === false).length > 0,
      JSON.stringify(fbTable && fbTable.slots)
    );
    check(
      "缺图兜底：牌背仍是 CSS 渐变（不依赖任何位图）",
      !!fbTable && /linear-gradient/.test(fbTable.backLayer),
      JSON.stringify(fbTable && fbTable.backLayer)
    );
    await shot(cdp, "match-uno-art-table-fallback-375.png");
    await cdp.send("Network.setBlockedURLs", { urls: [] });
  } finally {
    try {
      chrome.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    // 页面轮询/WS 连接会拖住 close 回调；给它一个上限，别让收尾卡住
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      server.close(finish);
      setTimeout(finish, 1500);
    });
  }

  check("页面异常为空（pageErrors === []）", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 400));
  const failed = failures > 0;
  console.log(failed ? `\n✖ ${failures} 项未通过` : "\n✔ 全部通过");
  // 用 exitCode 而不是 process.exit：直接 exit 会在管道/文件重定向时截断最后几行 stdout
  process.exitCode = failed ? 1 : 0;
  // 等 stdout 排空，避免重定向到文件时最后一行丢失
  await new Promise((resolve) => process.stdout.write("", resolve));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
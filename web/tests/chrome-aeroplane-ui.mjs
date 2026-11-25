/* chrome-aeroplane-ui.mjs — Kira 飞行棋短屏/横屏、叠机选择与无障碍反馈的 mock Chrome 回归。
 *
 * 只证明「真实 match.html + 模块 + mock 插件 API」在桌面/移动视口下的页面行为：
 * - 320×568 四席、667×375、844×390、896×414 / 932×430 / 1000×450（宽带短视口）：棋盘与掷骰/选飞机同屏可用，无横向溢出；
 * - 掷骰在途：唯一 live region 显示「掷骰中」，减少动效下不翻滚，焦点暂存到状态区；
 * - 回包：同一 live region 显示真实点数，骰面=真实点数，焦点回到第一个合法动作；
 * - 四席停机坪始终保留玩家名，战况仍在「最近战报」；
 * - 同格两架可选：编号按钮 + 键盘 Enter 与棋盘编号徽标三路一致。
 *
 * mock + Chrome CDP 的页面证据，不是实体设备、iOS Safari 或真实读屏器验收。
 * 与 chrome-aeroplane.mjs 分开命名，避免与其它 lanes 的验证交叉。
 *
 * 运行：cd web && node tests/chrome-aeroplane-ui.mjs
 * CHROME 可覆盖浏览器路径；AEROPLANE_SHOT_DIR=目录 可另存各视口截图。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp" };

/* ---------------- mock 数据（只覆盖新回归需要的四席与叠机） ---------------- */

const COLUMNS = ["粉", "蓝", "金", "紫"];
const PLAN = {
  preset: "four", names: ["你", "阿岚", "nori", "陪练"], drivers: ["human", "turn", "agent", "bot"],
  noriSeat: 1, noriRole: "player", colours: [0, 1, 2, 3],
};
const launchChoices = () => [1, 2, 3, 4].map((n) => ({
  move: `launch ${n}`, plane: n, kind: "launch", from: -1, land: 0, to: 0,
  jump: null, fly: null, captures: [], bounce: false, home: false, sentBack: false,
}));

function freshRecord({ stack = false } = {}) {
  return {
    over: false, version: 1, phase: stack ? "choose" : "roll", toMove: 0,
    roll: stack ? 3 : null, rollBy: stack ? 0 : null, turn: 1,
    events: stack ? [{ k: "roll", seat: 0, value: 3 }] : [], prev: null, last: null,
    takeoff: [5, 6],
    planes: stack
      ? Array.from({ length: 4 }, (_, seat) => [seat === 0 ? 10 : -1, seat === 0 ? 10 : -1, -1, -1])
      : Array.from({ length: 4 }, () => [-1, -1, -1, -1]),
    choices: stack ? [1, 2].map((n) => ({
      move: `move ${n}`, plane: n, kind: "move", from: 10, land: 13, to: 13,
      jump: null, fly: null, captures: [], bounce: false, home: false, sentBack: false,
    })) : [],
    log: [],
  };
}

function playerView(record, seat) {
  const colour = PLAN.colours[seat];
  const planes = record.planes[seat].map((progress, i) => ({ n: i + 1, progress, where: progress < 0 ? "hangar" : "loop", square: null, step: null, toGo: progress < 0 ? null : 59 - progress }));
  return { seat, colour, label: COLUMNS[colour], planes, home: record.planes[seat].filter((p) => p === 59).length };
}

function matchView(id, record) {
  if (!record) return null;
  const over = record.over;
  return {
    id, kind: "aeroplane", version: record.version, me: 0, supports_levels: false,
    seats: PLAN.names.map((name, i) => ({ kind: PLAN.drivers[i] === "human" ? "human" : PLAN.drivers[i] === "bot" ? "bot" : "ai", name, joined: true })),
    mode_options: { schema: 2, preset: PLAN.preset, seat_drivers: [...PLAN.drivers], nori_seat: PLAN.noriSeat, nori_role: PLAN.noriRole, delegation: false },
    status: over ? { waitingOn: [], outcome: { winners: [0], text: "认输" }, resultText: "你 胜 · 认输" } : { waitingOn: [record.toMove], outcome: null, resultText: "" },
    log: record.log, chat: [],
    view: {
      takeoff: [...record.takeoff], colours: [...PLAN.colours], toMove: record.toMove, phase: record.phase,
      planes: record.planes.map((p) => [...p]), roll: record.roll, rollBy: record.rollBy, sixes: 0,
      turn: record.turn, events: record.events.map((e) => ({ ...e })), prev: record.prev, last: record.last,
      winner: over ? 0 : null, you: 0,
      players: PLAN.names.map((_, seat) => playerView(record, seat)),
      choices: record.choices.map((c) => ({ ...c })),
    },
  };
}

const matches = new Map();
let createdSeq = 0;
const requests = [];

function applyAction(record, body) {
  const move = String((body && body.move) || "").trim();
  if (record.phase === "roll" && move === "roll") {
    record.phase = "choose"; record.roll = 5; record.rollBy = record.toMove; record.version += 1;
    record.events = [{ k: "roll", seat: record.toMove, value: 5 }];
    record.choices = launchChoices();
    return null;
  }
  const launch = /^launch ([1-4])$/.exec(move);
  if (record.phase === "choose" && launch) {
    const plane = Number(launch[1]);
    record.planes[record.toMove][plane - 1] = 0;
    record.phase = "roll"; record.choices = []; record.last = { seat: record.toMove, plane };
    record.events = [...record.events, { k: "launch", seat: record.toMove, plane }];
    record.toMove = 1; record.version += 1;
    return null;
  }
  const step = /^move ([1-4])$/.exec(move);
  if (record.phase === "choose" && step) {
    const plane = Number(step[1]);
    record.planes[record.toMove][plane - 1] = 13;
    record.phase = "roll"; record.choices = []; record.last = { seat: record.toMove, plane };
    record.events = [...record.events, { k: "move", seat: record.toMove, plane, from: 10, to: 13 }];
    record.toMove = 1; record.version += 1;
    return null;
  }
  return { status: 409, error: "这一步现在不能走" };
}

/* ---------------- mock server ---------------- */

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let buf = "";
    req.on("data", (chunk) => { buf += chunk; });
    req.on("end", () => { try { resolveBody(buf ? JSON.parse(buf) : {}); } catch (err) { reject(err); } });
    req.on("error", reject);
  });
}
function wsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  return Buffer.concat([header, payload]);
}

const sockets = new Map();
const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      const send = (data, code = 200) => {
        res.statusCode = code;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: code < 400, ...(code < 400 ? { data } : { error: data }) }));
      };
      if (endpoint === "/games") {
        send({
          agent_name: "nori", host_agent_name: "阿岚",
          games: [{
            kind: "aeroplane", name: { zh: "飞行棋", en: "Aeroplane Chess" }, family: "骰",
            blurb: "掷骰子起飞，四架飞机先回家者胜。", ready: true, players: { min: 2, max: 4, default: 4 },
            options: [{ key: "takeoff", label: "起飞", default: "6", choices: [{ value: "6", label: "掷 6 起飞" }, { value: "56", label: "掷 5 或 6 起飞" }] }],
            supports_turn: true, supports_levels: false, has_bot: true,
            seat_presets: [
              { id: "duel_turn", label: "与阿岚对战", players: 2, seat_drivers: ["human", "turn"], nori_seat: 1, nori_role: "player" },
              { id: "duel_agent", label: "阿岚支招 · nori 上桌", players: 2, seat_drivers: ["human", "agent"], nori_seat: null, nori_role: "coach" },
              { id: "trio", label: "三人同桌", players: 3, seat_drivers: ["human", "turn", "agent"], nori_seat: 1, nori_role: "player" },
              { id: "four", label: "四人同桌", players: 4, seat_drivers: ["human", "turn", "agent", "bot"], nori_seat: 1, nori_role: "player", default: true },
            ],
          }],
          active_matches: [], current: null,
        });
        return;
      }
      if (endpoint === "/identity") { send({ name: "Tester" }); return; }
      if (endpoint === "/ui-config") { send({ agent_name: "nori", host_agent_name: "阿岚", agent_avatar: "", host_avatar: "", chat_enabled: false, bubble_hold_s: 3 }); return; }
      if (endpoint === "/chat") { if (req.method === "POST") await readBody(req); send({ enabled: false, messages: [] }); return; }
      if (endpoint === "/matches" && req.method === "POST") {
        const body = await readBody(req);
        const id = `m-aero-ui-${++createdSeq}`;
        const record = freshRecord({ stack: body.options?.stack === true });
        if (body.options?.takeoff === "6") record.takeoff = [6];
        matches.set(id, record);
        requests.push({ id, body });
        send({ match: matchView(id, record), token: `tok-${id}` });
        return;
      }
      const action = /^\/matches\/([^/]+)\/actions$/.exec(endpoint);
      if (action) {
        const body = await readBody(req);
        const id = decodeURIComponent(action[1]);
        const record = matches.get(id);
        if (!record) { send("对局不存在", 404); return; }
        requests.push({ id, body });
        const result = applyAction(record, body);
        if (result) send(result.error, result.status); else send({ match: matchView(id, record) });
        return;
      }
      const chat = /^\/matches\/([^/]+)\/chat$/.exec(endpoint);
      if (chat) { send({ enabled: false, messages: [] }); return; }
      const invite = /^\/matches\/([^/]+)\/invite$/.exec(endpoint);
      if (invite) { send({ url: `http://localhost/${invite[1]}` }); return; }
      const match = /^\/matches\/([^/]+)$/.exec(endpoint);
      if (match) {
        const data = matchView(decodeURIComponent(match[1]), matches.get(decodeURIComponent(match[1])));
        if (data) send({ match: data }); else send("对局不存在", 404);
        return;
      }
      send("未知接口", 404);
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`) && pathname !== PAGE) throw new Error("not found");
    const rel = pathname === PAGE ? "index.html" : pathname.slice(PAGE.length + 1) || "index.html";
    const file = join(WEB_ROOT, rel);
    if (!file.startsWith(WEB_ROOT)) throw new Error("not found");
    const type = MIME[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(readFileSync(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

server.on("upgrade", (req, socket) => {
  try {
    const { pathname } = new URL(req.url, "http://localhost");
    const m = /^\/ws\/plugin\/kira-plugin-gamehub\/matches\/([^/]+)\/ws$/.exec(pathname);
    if (!m) { socket.destroy(); return; }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    const id = decodeURIComponent(m[1]);
    sockets.set(id, socket);
    socket.on("data", () => {});
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(id));
    const frame = () => { try { socket.write(wsFrame(JSON.stringify({ type: "match", match: matchView(id, matches.get(id)) }))); } catch { /* closed */ } };
    setTimeout(frame, 20);
    const timer = setInterval(frame, 800);
    socket.on("close", () => clearInterval(timer));
  } catch { try { socket.destroy(); } catch { /* ignore */ } }
});

/* ---------------- Chrome/CDP ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(probe, name) {
  for (let i = 0; i < 150; i++) {
    const value = await probe();
    if (value) return value;
    await sleep(60);
  }
  throw new Error(`Timed out: ${name}`);
}
const binary = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
assert.ok(binary, "Set CHROME to the Chrome/Chromium executable");

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "kira-aeroplane-ui-"));
const chrome = spawn(binary, ["--headless=new", "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let socket;
try {
  const port = await wait(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome");
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => { socket.onopen = resolveOpen; socket.onerror = reject; });
  const pending = new Map(), errors = [], paused = [];
  let seq = 0;
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails);
    if (msg.method === "Fetch.requestPaused") { paused.push(msg.params.requestId); return; }
    const cb = pending.get(msg.id);
    if (cb) { pending.delete(msg.id); cb(msg); }
  };
  const cdp = (method, params = {}) => {
    const id = ++seq;
    return new Promise((resolveCall, reject) => {
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 6000);
      pending.set(id, (m) => { clearTimeout(timeout); if (m.error) reject(new Error(JSON.stringify(m.error))); else resolveCall(m.result); });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  const evaluate = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  // 版面切换有 0.01ms 的全局过渡：测量前等三帧，避免读到过渡起点。
  const settle = () => evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))");
  const until = (expression) => wait(async () => {
    try { return await evaluate(expression); } catch (err) {
      if (/context|navigated|destroyed/i.test(err.message)) return null;
      throw err;
    }
  }, expression);
  const viewport = (width, height) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 560 });
  const goto = (path) => cdp("Page.navigate", { url: `${base}${PAGE}/${path}` });
  const shot = async (name) => {
    if (!process.env.AEROPLANE_SHOT_DIR) return;
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.AEROPLANE_SHOT_DIR, `${name}.png`), Buffer.from(data, "base64"));
  };
  async function createMatch(options = {}) {
    const res = await fetch(`${base}${API}/matches`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "aeroplane", players: 4, options: { takeoff: "56", ...options }, mode_options: { preset: "four" } }),
    });
    const body = await res.json();
    assert.ok(body.ok, `mock create failed: ${body.error}`);
    return body.data;
  }
  async function openMatch(id, token) {
    await goto(`match.html?id=${id}&t=${token}`);
    await until(`!!document.querySelector('[data-aero-die]') && document.querySelectorAll('#seats .seat').length === 4`);
  }
  async function actionMoves(id) {
    return requests.filter((r) => r.id === id && r.body && r.body.type === "move").map((r) => r.body.move);
  }
  async function tapSelector(selector) {
    const pt = await evaluate(`(() => {
      const n = document.querySelector(${JSON.stringify(selector)});
      if (!n) return null;
      n.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = n.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, `tap target missing: ${selector}`);
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [pt] });
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  const layout = `(() => {
    const rect = (sel) => { const n = document.querySelector(sel); if (!n) return null; const r = n.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    return {
      vw: innerWidth, vh: innerHeight,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      board: rect('.aero-board'), roll: rect('.aero-actions button[data-move="roll"]'),
      seats: document.querySelectorAll('#seats .seat').length,
      hangars: [...document.querySelectorAll('[data-hangar-label]')].map((n) => n.textContent),
      statusLive: document.querySelector('#status-line').getAttribute('aria-live'),
      statusHidden: document.querySelector('#status-line').classList.contains('hidden'),
      aeroRole: document.querySelector('.aero-status').getAttribute('role'),
    };
  })()`;
  async function assertLayout(label) {
    const m = await evaluate(layout);
    assert.equal(m.overflowX, false, `${label}: 横向溢出`);
    assert.equal(m.seats, 4, `${label}: 四席`);
    assert.ok(m.board && m.board.width > 200 && m.board.height > 200, `${label}: 棋盘尺寸 ${JSON.stringify(m.board)}`);
    assert.ok(m.board.left >= -1 && m.board.right <= m.vw + 1, `${label}: 棋盘横向越界`);
    assert.ok(m.board.top >= -1 && m.board.bottom <= m.vh + 1, `${label}: 棋盘纵向越界`);
    assert.ok(m.roll && m.roll.top >= 0 && m.roll.bottom <= m.vh + 1, `${label}: 掷骰按钮不在首屏 ${JSON.stringify(m.roll)}`);
    assert.equal(m.statusLive, null, `${label}: 全局状态行不应再是 live region`);
    assert.equal(m.statusHidden, true, `${label}: 飞行棋参与者不再显示重复的全局回合行`);
    assert.equal(m.aeroRole, "status", `${label}: 模块状态区是唯一 live region`);
    return m;
  }
  const keyboardEnter = async () => {
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };

  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-color-scheme", value: "light" },
  ] });

  /* 1) 四席布局：320×568（竖屏短视口）、667×375 / 844×390（横屏）、
   *    896×414 / 932×430 / 1000×450（宽带短视口，≥881px）、1280×720（桌面）。 */
  const { match: _four, token } = await createMatch();
  const fourId = _four.id;
  await viewport(320, 568);
  await openMatch(fourId, token);
  for (const [w, h, theme] of [[320, 568, "light"], [667, 375, "dark"], [844, 390, "light"], [896, 414, "light"], [932, 430, "dark"], [1000, 450, "light"], [1280, 720, "dark"]]) {
    await viewport(w, h);
    await evaluate(`localStorage.setItem('theme', '${theme}')`);
    await cdp("Page.reload");
    await until(`!!document.querySelector('[data-aero-die]') && document.querySelectorAll('#seats .seat').length === 4`);
    await settle();
    const label = `${w}×${h} ${theme}`;
    assert.equal(await evaluate("document.documentElement.classList.contains('dark')"), theme === "dark", `${label}: 主题跟随 localStorage`);
    const m = await assertLayout(label);
    assert.deepEqual(m.hangars, ["你", "阿岚", "nori", "陪练"], `${w}×${h}: 四席停机坪保留玩家名`);
    await shot(`four-${w}x${h}-${theme}`);
  }

  /* 1b) 选飞机阶段：横屏与宽带短视口下编号按钮与棋盘同时可用。 */
  const chooseMatch = await createMatch();
  await viewport(844, 390);
  await evaluate("localStorage.setItem('theme', 'light')");
  await openMatch(chooseMatch.match.id, chooseMatch.token);
  await evaluate("document.querySelector('.aero-actions [data-move=roll]').click()");
  await until("document.querySelectorAll('.aero-actions button[data-move^=\"launch\"]').length === 4");
  const choiceBoxes = `[...document.querySelectorAll('.aero-actions button[data-move^="launch"]')].map((b) => { const r = b.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; })`;
  for (const [w, h] of [[844, 390], [667, 375], [896, 414], [932, 430], [1000, 450]]) {
    await viewport(w, h);
    await cdp("Page.reload");
    await until(`document.querySelectorAll('.aero-actions button[data-move^="launch"]').length === 4`);
    await settle();
    for (const b of await evaluate(choiceBoxes)) assert.ok(b.top >= 0 && b.bottom <= h + 1, `${w}×${h}: 选飞机按钮在首屏 ${JSON.stringify(b)}`);
    const m = await evaluate(layout);
    assert.ok(m.board && m.board.width > 200 && m.board.height > 200, `${w}×${h}: 选飞机阶段棋盘仍可见`);
    await shot(`choose-${w}x${h}`);
  }

  /* 2) 掷骰在途 / 回包：单一 live region、减少动效、焦点暂存与恢复。 */
  await viewport(320, 568);
  await openMatch(fourId, token);
  await until(`document.querySelectorAll('.aero-actions button[data-move="roll"]').length === 1`);
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/actions*", requestStage: "Request" }] });
  await evaluate("document.querySelector('.aero-actions [data-move=roll]').focus()");
  await keyboardEnter();
  for (let i = 0; i < 200 && !paused.length; i++) await sleep(25);
  assert.ok(paused.length, "掷骰请求进入 pending");
  const pendingState = await evaluate(`(() => {
    const status = document.querySelector('.aero-status');
    const die = document.querySelector('[data-aero-die]');
    return {
      text: status.textContent,
      buttons: document.querySelectorAll('.aero-actions button').length,
      focusedStatus: document.activeElement === status,
      dieAnimations: die.getAnimations().length,
      liveRegions: [...document.querySelectorAll('.stage [aria-live], .stage [role=status]')]
        .filter((n) => n.getClientRects().length && n.getAttribute('aria-live') !== 'off')
        .map((n) => n.className),
      statusLineLive: document.querySelector('#status-line').getAttribute('aria-live'),
    };
  })()`);
  assert.match(pendingState.text, /掷骰中/, "在途时同一状态区显示掷骰中");
  assert.equal(pendingState.buttons, 0, "忙态不再显示可点动作");
  assert.equal(pendingState.focusedStatus, true, "焦点暂存到状态区，回包后可恢复");
  assert.equal(pendingState.dieAnimations, 0, "减少动效下不翻滚");
  assert.equal(pendingState.statusLineLive, null, "全局状态行不参与重复播报");
  assert.deepEqual(pendingState.liveRegions, ["aero-status"], "舞台内只有一个可播报状态区");
  await cdp("Fetch.continueRequest", { requestId: paused.shift() });
  await until(`document.querySelectorAll('.aero-actions button[data-move^="launch"]').length === 4`);
  await cdp("Fetch.disable");
  const settled = await evaluate(`(() => {
    const die = document.querySelector('[data-aero-die]');
    return {
      text: document.querySelector('.aero-status').textContent,
      face: die.dataset.aeroDie,
      pips: die.querySelectorAll('circle').length,
      infinite: die.getAnimations().some((a) => a.effect.getTiming().iterations === Infinity),
      focusedMove: document.activeElement?.dataset?.move || '',
      report: document.querySelector('.aero-report')?.textContent || '',
      hangars: [...document.querySelectorAll('[data-hangar-label]')].map((n) => n.textContent),
    };
  })()`);
  assert.match(settled.text, /掷出 5/, "回包后显示真实点数");
  assert.equal(settled.face, "5", "骰面是服务器真实点数");
  assert.equal(settled.pips, 5, "骰面点数与真实结果一致");
  assert.equal(settled.infinite, false, "回包后停止翻滚");
  assert.equal(settled.focusedMove, "launch 1", "焦点恢复到第一个合法动作");
  for (const b of await evaluate(choiceBoxes)) assert.ok(b.top >= 0 && b.bottom <= 568 + 1, `320×568: 选飞机按钮在首屏 ${JSON.stringify(b)}`);
  assert.match(settled.report, /掷出 5/, "战况仍在最近战报");
  assert.deepEqual(settled.hangars, ["你", "阿岚", "nori", "陪练"], "四席名字不因战况被替换");
  await shot("four-320x568-choose");

  /* 3) 键盘选择飞机：仍是精确路径。 */
  await keyboardEnter();
  await until("document.querySelector('.aero-status').textContent.includes('等阿岚掷骰')");
  assert.deepEqual(await actionMoves(fourId), ["roll", "launch 1"], "键盘 Enter 选择了 1 号飞机");

  /* 4) 同格叠机：320px 下两架可选，编号徽标/按钮/键盘三路一致。 */
  const stackA = await createMatch({ stack: true });
  await viewport(320, 568);
  await openMatch(stackA.match.id, stackA.token);
  await until("document.querySelectorAll('.aero-actions button[data-stack=true]').length === 2");
  const overlap = await evaluate(`(() => {
    const center = (sel) => { const n = document.querySelector(sel); if (!n) return null; const r = n.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
    const badge = (move) => center('[data-choice-badge="' + move + '"]');
    return {
      plane1: center('[data-aero-plane="0:1"]'), plane2: center('[data-aero-plane="0:2"]'),
      badge1: badge('move 1'), badge2: badge('move 2'),
      hint: document.querySelector('.aero-stack-hint')?.textContent || '',
      hintVisible: !document.querySelector('.aero-stack-hint')?.hidden,
      labels: [...document.querySelectorAll('.aero-actions button[data-stack=true]')].map((b) => b.textContent + '|' + b.getAttribute('aria-label')),
      buttons: document.querySelectorAll('.aero-actions button[data-stack=true]').length,
    };
  })()`);
  assert.ok(overlap.plane1 && overlap.plane2, "两架同格飞机都渲染");
  assert.ok(Math.hypot(overlap.plane1.x - overlap.plane2.x, overlap.plane1.y - overlap.plane2.y) > 0, "两架机身不完全重合");
  assert.ok(overlap.badge1 && overlap.badge2, "同格可选飞机有独立编号徽标");
  assert.ok(Math.hypot(overlap.badge1.x - overlap.badge2.x, overlap.badge1.y - overlap.badge2.y) > 8, "编号徽标间距足够手指区分");
  assert.equal(overlap.hintVisible, true, "叠机提示可见");
  assert.match(overlap.hint, /同格 2 架可选/);
  assert.match(overlap.hint, /编号按钮/, "提示指向编号按钮");
  assert.doesNotMatch(overlap.hint, /下方/, "提示文案不带方向（短屏时按钮在提示上方，桌面相反）");
  assert.equal(overlap.buttons, 2, "保留两个编号按钮");
  assert.match(overlap.labels[0], /1 号.*同格 2 架/);
  assert.match(overlap.labels[1], /2 号.*同格 2 架/);
  await evaluate("[...document.querySelectorAll('.aero-actions button[data-move=\"move 2\"]')][0].focus()");
  await keyboardEnter();
  await until("document.querySelector('.aero-status').textContent.includes('等阿岚掷骰')");
  assert.deepEqual(await actionMoves(stackA.match.id), ["move 2"], "键盘精确选择 2 号叠机");

  const stackB = await createMatch({ stack: true });
  await openMatch(stackB.match.id, stackB.token);
  await until("document.querySelectorAll('[data-choice-badge]').length === 2");
  await shot("four-320x568-stack");
  await tapSelector('[data-choice-badge="move 1"]');
  await wait(async () => (await actionMoves(stackB.match.id)).length > 0, "叠机徽标点击");
  assert.deepEqual(await actionMoves(stackB.match.id), ["move 1"], "点编号徽标精确选择 1 号叠机");

  /* 5) 桌面：叠机提示出现/消失不改变棋盘尺寸（提示行预留高度）；宽带短视口棋盘同样不塌。 */
  const boardSize = "(() => document.querySelector('.aero-board').getBoundingClientRect().height)()";
  for (const [w, h] of [[1280, 720], [1440, 900]]) {
    const plain = await createMatch();
    await viewport(w, h);
    await openMatch(plain.match.id, plain.token);
    await settle();
    const rollH = await evaluate(boardSize);
    const stacked = await createMatch({ stack: true });
    await openMatch(stacked.match.id, stacked.token);
    await until("document.querySelectorAll('[data-choice-badge]').length === 2");
    await settle();
    const stackH = await evaluate(boardSize);
    const toggled = await evaluate(`(() => { const hint = document.querySelector('.aero-stack-hint'); hint.hidden = true; return document.querySelector('.aero-board').getBoundingClientRect().height; })()`);
    assert.ok(Math.abs(rollH - stackH) < 1, `${w}×${h}: 叠机提示出现不应改变棋盘高度（roll=${rollH}, stack=${stackH}）`);
    assert.ok(Math.abs(stackH - toggled) < 1, `${w}×${h}: 叠机提示隐藏后棋盘高度也不变（${stackH} -> ${toggled}）`);
    assert.ok(rollH > 200, `${w}×${h}: 桌面棋盘尺寸正常（${rollH}）`);
  }

  // 宽带短视口：原来被压到 70-106px 的棋盘，现在按视口高度取正方形并保持可点。
  for (const [w, h] of [[896, 414], [932, 430], [1000, 450]]) {
    const m0 = await createMatch();
    await viewport(w, h);
    await openMatch(m0.match.id, m0.token);
    await settle();
    const g = await evaluate(`(() => {
      const b = document.querySelector('.aero-board').getBoundingClientRect();
      const roll = document.querySelector('.aero-actions [data-move=roll]').getBoundingClientRect();
      const meta = document.querySelector('#board-meta').getBoundingClientRect();
      return { board: Math.min(b.width, b.height), rollTop: roll.top, rollBottom: roll.bottom, metaW: meta.width, vh: innerHeight };
    })()`);
    assert.ok(g.board >= 300, `${w}×${h}: 棋盘不再被压扁（${g.board}）`);
    assert.ok(g.rollTop >= 0 && g.rollBottom <= g.vh + 1, `${w}×${h}: 掷骰按钮在首屏 ${JSON.stringify(g)}`);
    assert.ok(g.metaW >= 240, `${w}×${h}: 右侧信息条有足够宽度 ${g.metaW}`);
  }

  assert.deepEqual(errors, [], "Uncaught browser errors");
  console.log("Kira aeroplane UI mock: 320×568 four-seat, 667×375/844×390 landscape, 896×414/932×430/1000×450 wide-short, 1280 desktop, pending/settled live region, reduced motion, focus recovery, keyboard + badge stack selection, four-seat names and report, stable desktop board with stack hint passed");
} finally {
  socket?.close();
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const closed = new Promise((r) => chrome.once("close", r));
    chrome.kill("SIGKILL");
    await closed;
  }
  for (const s of sockets.values()) { try { s.destroy(); } catch { /* ignore */ } }
  await new Promise((r) => server.close(r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}

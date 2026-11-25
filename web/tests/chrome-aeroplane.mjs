/* chrome-aeroplane.mjs — 飞行棋在 Kira 真实页面上的 mock Chrome 验证。
 *
 * 目的（不是全量回归）：用真实 index.html / match.html + mock 插件 API/WS 覆盖
 * - 大厅座位预设（四项、默认四人、无对手三选一）+ 起飞选项 + 开局载荷；
 * - 对局页阶段（掷骰 → 选飞机）与真实键盘操作、代下入口、四席座位布局；
 * - 现有多人座位 CSS（三席 .seats-3）与终局结果层；
 * - 320/375/1280/1920 宽度与明暗主题下的溢出/棋盘可见性。
 *
 * 真实后端（KiraAI 插件 API）尚未提供座位预设时，本脚本只证明前端接线与页面
 * 行为，不冒充真实后端通过证据。
 *
 * 运行：cd web && node tests/chrome-aeroplane.mjs
 * Chrome 路径可用 CHROME 环境变量覆盖；AEROPLANE_SHOT_DIR=目录 可另存各宽度截图。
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
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

/* ---------------- mock 数据 ---------------- */

const COLUMNS = ["粉", "蓝", "金", "紫"];
const PLANS = {
  duel_turn: { preset: "duel_turn", names: ["你", "阿岚"], drivers: ["human", "turn"], noriSeat: 1, noriRole: "player", colours: [0, 2] },
  duel_agent: { preset: "duel_agent", names: ["你", "nori"], drivers: ["human", "agent"], noriSeat: null, noriRole: "coach", colours: [0, 2] },
  trio: { preset: "trio", names: ["你", "阿岚", "nori"], drivers: ["human", "turn", "agent"], noriSeat: 1, noriRole: "player", colours: [0, 1, 2] },
  four: { preset: "four", names: ["你", "阿岚", "nori", "陪练"], drivers: ["human", "turn", "agent", "bot"], noriSeat: 1, noriRole: "player", colours: [0, 1, 2, 3] },
};

const presets = [
  { id: "duel_turn", label: "与阿岚对战", players: 2, seat_drivers: ["human", "turn"], nori_seat: 1, nori_role: "player" },
  { id: "duel_agent", label: "阿岚支招 · nori 上桌", players: 2, seat_drivers: ["human", "agent"], nori_seat: null, nori_role: "coach" },
  { id: "trio", label: "三人同桌", players: 3, seat_drivers: ["human", "turn", "agent"], nori_seat: 1, nori_role: "player" },
  { id: "four", label: "四人同桌", players: 4, seat_drivers: ["human", "turn", "agent", "bot"], nori_seat: 1, nori_role: "player", default: true },
];

function freshPlanes(seats) {
  return Array.from({ length: seats }, () => [-1, -1, -1, -1]);
}

function makeRecord(plan, { over = false } = {}) {
  return {
    ...plan,
    over,
    version: over ? 9 : 3,
    phase: over ? "over" : "roll",
    toMove: 0,
    roll: null,
    rollBy: null,
    turn: 1,
    events: [],
    prev: null,
    last: null,
    choices: [],
    takeoff: plan.preset === "duel_agent" ? [5, 6] : [6],
    planes: freshPlanes(plan.names.length),
    log: over ? [{ seat: 0, move: "1 号起飞", t: Date.now() - 60000 }] : [],
  };
}

const records = {
  duel: makeRecord(PLANS.duel_agent),
  trio: makeRecord(PLANS.trio),
  four: makeRecord(PLANS.four),
  over: makeRecord(PLANS.four, { over: true }),
};
const created = { id: "", record: null };
const requests = { creates: [], actions: [] };

function playerView(record, seat) {
  const colour = record.colours[seat];
  const planes = record.planes[seat].map((progress, i) => ({ n: i + 1, progress, where: progress < 0 ? "hangar" : "loop", square: null, step: null, toGo: progress < 0 ? null : 59 - progress }));
  return { seat, colour, label: COLUMNS[colour], planes, home: record.planes[seat].filter((p) => p === 59).length };
}

function matchView(id) {
  const record = id === created.id ? created.record : records[id];
  if (!record) return null;
  const over = record.over;
  return {
    id,
    kind: "aeroplane",
    version: record.version,
    me: 0,
    supports_levels: false,
    seats: record.names.map((name, i) => ({
      kind: record.drivers[i] === "human" ? "human" : record.drivers[i] === "bot" ? "bot" : "ai",
      name,
      joined: true,
    })),
    mode_options: {
      schema: 2,
      preset: record.preset,
      seat_drivers: [...record.drivers],
      nori_seat: record.noriSeat,
      nori_role: record.noriRole,
      delegation: false,
    },
    status: over
      ? { waitingOn: [], outcome: { winners: [0], text: "4 架全部到家" }, resultText: "你 胜 · 4 架全部到家" }
      : { waitingOn: [record.toMove], outcome: null, resultText: "" },
    log: record.log,
    chat: [],
    view: {
      takeoff: [...record.takeoff],
      colours: [...record.colours],
      toMove: record.toMove,
      phase: record.phase,
      planes: record.planes.map((p) => [...p]),
      roll: record.roll,
      rollBy: record.rollBy,
      sixes: 0,
      turn: record.turn,
      events: record.events.map((e) => ({ ...e })),
      prev: record.prev,
      last: record.last,
      winner: over ? 0 : null,
      you: 0,
      players: record.names.map((_, seat) => playerView(record, seat)),
      choices: record.choices.map((c) => ({ ...c })),
    },
  };
}

function applyAction(id, body) {
  const record = id === created.id ? created.record : records[id];
  if (!record) return { status: 404, error: "对局不存在" };
  const move = String((body && body.move) || "").trim();
  if (body && body.type === "move" && record.phase === "roll" && move === "roll") {
    record.phase = "choose";
    record.roll = 6;
    record.rollBy = record.toMove;
    record.version += 1;
    record.events = [{ k: "roll", seat: record.toMove, value: 6 }];
    record.choices = [1, 2, 3, 4].map((n) => ({
      move: `launch ${n}`, plane: n, kind: "launch", from: -1, land: 0, to: 0,
      jump: null, fly: null, captures: [], bounce: false, home: false, sentBack: false,
    }));
    return { ok: true };
  }
  const launch = /^launch ([1-4])$/.exec(move);
  if (body && body.type === "move" && record.phase === "choose" && launch) {
    const plane = Number(launch[1]);
    record.planes[record.toMove][plane - 1] = 0;
    record.phase = "roll";
    record.choices = [];
    record.last = { seat: record.toMove, plane };
    record.events = [...record.events, { k: "launch", seat: record.toMove, plane }];
    record.log = [...record.log, { seat: record.toMove, move: `${plane} 号起飞`, t: Date.now() }];
    record.version += 1;
    return { ok: true };
  }
  return { status: 409, error: "这一步现在不能走" };
}

/* ---------------- mock server ---------------- */

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let buf = "";
    req.on("data", (chunk) => { buf += chunk; });
    req.on("end", () => {
      try { resolveBody(buf ? JSON.parse(buf) : {}); } catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

function wsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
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
          agent_name: "nori",
          host_agent_name: "阿岚",
          games: [{
            kind: "aeroplane",
            name: { zh: "飞行棋", en: "Aeroplane Chess" },
            family: "骰",
            blurb: "掷骰子起飞，四架飞机先回家者胜。",
            ready: true,
            players: { min: 2, max: 4, default: 4 },
            options: [{
              key: "takeoff",
              label: "起飞",
              default: "6",
              choices: [{ value: "6", label: "掷 6 起飞" }, { value: "56", label: "掷 5 或 6 起飞" }],
            }],
            supports_turn: true,
            supports_levels: false,
            has_bot: true,
            seat_presets: presets,
          }],
          active_matches: [{
            id: "four",
            kind: "aeroplane",
            game_name: "飞行棋",
            mode_options: { schema: 2, preset: "four", seat_drivers: [...PLANS.four.drivers], nori_seat: 1, nori_role: "player" },
            players: PLANS.four.names.map((name, seat) => ({ seat, kind: seat === 0 ? "human" : "ai", actor: seat === 0 ? "uid-me" : "", name })),
            source: { kind: "webui", platform: "", session_id: "" },
            status: { outcome: "", resultText: "" },
            move_count: 3,
            turn_text: "轮到 你 掷骰",
            notice_target: { session_id: "room-fixed", platform: "web", status: "default", error: "" },
            can_control: true,
          }],
          current: null,
        });
        return;
      }
      if (endpoint === "/identity") { send({ name: "Tester" }); return; }
      if (endpoint === "/chat") {
        if (req.method === "POST") {
          await readBody(req);
          send({ message: { id: "c-1", ts: Date.now(), role: "player", sender: "Tester", text: "" } });
        } else {
          send({ enabled: false, messages: [] });
        }
        return;
      }
      if (endpoint === "/ui-config") {
        send({ agent_name: "nori", host_agent_name: "阿岚", agent_avatar: "", host_avatar: "", chat_enabled: false, bubble_hold_s: 3 });
        return;
      }
      if (endpoint === "/matches" && req.method === "POST") {
        const body = await readBody(req);
        requests.creates.push(body);
        created.id = `m-aero-${requests.creates.length}`;
        const plan = PLANS[String(body.mode_options && body.mode_options.preset)] || PLANS.duel_turn;
        created.record = makeRecord(plan);
        if (body.options && body.options.takeoff) created.record.takeoff = body.options.takeoff === "56" ? [5, 6] : [6];
        send({ match: matchView(created.id), token: `tok-${created.id}` });
        return;
      }
      const action = /^\/matches\/([^/]+)\/actions$/.exec(endpoint);
      if (action) {
        const body = await readBody(req);
        requests.actions.push({ id: decodeURIComponent(action[1]), body });
        const result = applyAction(decodeURIComponent(action[1]), body);
        if (result.error) send(result.error, result.status);
        else send({ match: matchView(decodeURIComponent(action[1])) });
        return;
      }
      const chat = /^\/matches\/([^/]+)\/chat$/.exec(endpoint);
      if (chat) { send({ enabled: false, messages: [] }); return; }
      const invite = /^\/matches\/([^/]+)\/invite$/.exec(endpoint);
      if (invite) { send({ url: `http://localhost/${invite[1]}` }); return; }
      const match = /^\/matches\/([^/]+)$/.exec(endpoint);
      if (match) {
        const data = matchView(decodeURIComponent(match[1]));
        if (data) send({ match: data });
        else send("对局不存在", 404);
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
    socket.on("data", () => { /* Client pings are ignored; the snapshot already rendered. */ });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(id));
    const frame = () => {
      try { socket.write(wsFrame(JSON.stringify({ type: "match", match: matchView(id) }))); } catch { /* closed */ }
    };
    setTimeout(frame, 20);
    const timer = setInterval(frame, 500);
    socket.on("close", () => clearInterval(timer));
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
});

/* ---------------- Chrome/CDP ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(probe, name) {
  for (let i = 0; i < 120; i++) {
    const value = await probe();
    if (value) return value;
    await sleep(80);
  }
  throw new Error(`Timed out: ${name}`);
}

const binary = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"]
  .find((p) => p && existsSync(p));
assert.ok(binary, "Set CHROME to the Chrome/Chromium executable");

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "kira-aeroplane-"));
const chrome = spawn(binary, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });

let socket;
try {
  const port = await wait(() => {
    try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; }
  }, "Chrome DevTools port");
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => { socket.onopen = resolveOpen; socket.onerror = reject; });
  const pending = new Map();
  const errors = [];
  const paused = [];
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
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 8000);
      pending.set(id, (m) => {
        clearTimeout(timeout);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolveCall(m.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  const evaluate = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const until = (expression) => wait(async () => {
    try { return await evaluate(expression); } catch (err) {
      if (/context|navigated|destroyed/i.test(err.message)) return null;
      throw err;
    }
  }, expression);
  const viewport = (width) => cdp("Emulation.setDeviceMetricsOverride", { width, height: width < 500 ? 880 : 1080, deviceScaleFactor: 1, mobile: width < 500 });
  const goto = async (path) => {
    await cdp("Page.navigate", { url: `${base}${PAGE}/${path}` });
  };
  const noOverflow = "document.documentElement.scrollWidth <= document.documentElement.clientWidth";
  /* 颜色徽标只看「色名 + 色点」，不绑座位显示名（真实后端/各预设的座位名不同）。 */
  const CHIPS = "[...document.querySelectorAll('.aero-stats .chip')].map((c) => c.textContent.split(' · ')[1] + '|' + getComputedStyle(c.querySelector('.aero-dot')).backgroundColor)";
  const shotDir = process.env.AEROPLANE_SHOT_DIR;
  const shot = async (name) => {
    if (!shotDir) return;
    const { data } = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(shotDir, `${name}.png`), Buffer.from(data, "base64"));
  };
  const boardVisible = `(() => {
    const svg = document.querySelector('.aero-board');
    if (!svg) return false;
    const r = svg.getBoundingClientRect();
    return (${noOverflow}) && r.width > 200 && r.height > 200 && r.left >= -1 && r.right <= innerWidth + 1;
  })()`;

  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await viewport(1280);

  /* 1) 大厅：预设、默认四人、起飞选项、现有多人操作台座位序号 */
  await goto("index.html");
  await until("document.querySelectorAll('[data-kind=aeroplane] [data-preset]').length === 4");
  await until("document.querySelector('[data-kind=aeroplane] img.card-cover')?.naturalWidth > 0");
  assert.match(
    await evaluate("document.querySelector('[data-kind=aeroplane] img.card-cover')?.src || ''"),
    /\/games\/aeroplane\/assets\/card-aeroplane\.png\?v=a2$/,
    "大厅封面走新美术的缓存失效 URL",
  );
  await shot("lobby");
  assert.equal(await evaluate("document.querySelector('[data-kind=aeroplane] [data-preset][aria-checked=true]').dataset.preset"), "four");
  assert.equal(await evaluate("document.querySelectorAll('[data-kind=aeroplane] [data-opponent]').length"), 0, "预设卡不再摆对手三选一");
  assert.deepEqual(
    await evaluate("[...document.querySelectorAll('[data-kind=aeroplane] [data-option=takeoff] option')].map((o) => o.value)"),
    ["6", "56"],
  );
  assert.deepEqual(
    await evaluate("(() => { const row = document.querySelector('.am-card[data-match-id=four]'); return row ? [...row.querySelectorAll('.am-seat-ord')].map((n) => n.textContent) : null; })()"),
    ["1", "2", "3", "4"],
    "大厅操作台沿用现有多人座位序号（四席）",
  );
  assert.ok(await evaluate(noOverflow), "1280 lobby overflow");
  await viewport(320);
  assert.ok(await evaluate(noOverflow), "320 lobby overflow");
  assert.equal(await evaluate("document.querySelectorAll('[data-kind=aeroplane] [data-preset]').length"), 4);
  await viewport(1280);

  /* 2) 预选 coach 局 + 起飞 56 → 开局载荷 */
  await evaluate(`(() => {
    document.querySelector('[data-kind=aeroplane] [data-preset=duel_agent]').click();
    const select = document.querySelector('[data-kind=aeroplane] [data-option=takeoff]');
    select.value = '56';
    select.dispatchEvent(new Event('change'));
    document.querySelector('[data-kind=aeroplane] .mode-start').click();
  })()`);
  await until("location.pathname.endsWith('match.html') && !!document.querySelector('.aero-board')");
  const matchId = await evaluate("new URL(location.href).searchParams.get('id')");
  // 棋盘底图：装饰层必须是首个 <image>、覆盖 viewBox、不拦截指针，且静态服务能取到。
  assert.deepEqual(
    await evaluate("(() => { const i = document.querySelector('.aero-board image.aero-art'); return i && { x: +i.getAttribute('x'), y: +i.getAttribute('y'), w: +i.getAttribute('width'), h: +i.getAttribute('height'), pe: i.getAttribute('pointer-events'), par: i.getAttribute('preserveAspectRatio') }; })()"),
    { x: -0.7, y: -0.7, w: 15.4, h: 15.4, pe: "none", par: "xMidYMid meet" },
    "棋盘底图覆盖 viewBox 且不接收指针",
  );
  assert.equal(await evaluate("document.querySelectorAll('.aero-board image.aero-art').length"), 1);
  await until("performance.getEntriesByType('resource').some((e) => /board-aeroplane\\.png$/.test(e.name))");
  assert.equal(await evaluate("document.querySelectorAll('#seats .seat').length"), 2, "coach 预设是两席");
  assert.equal(await evaluate("document.querySelector('#mate-zone').classList.contains('hidden')"), false, "主 AI 在队友区");
  assert.deepEqual(
    await evaluate("[...document.querySelectorAll('#seats .seat')].map((s) => s.querySelector('.seat-name-row .pill:not(.you)')?.textContent || '')"),
    ["", "对手"],
    "coach 局对手座位标「对手」，绝不挂宿主名冒充",
  );
  assert.ok(await evaluate("!!document.querySelector('#actions [data-act=delegate]')"), "coach 预设可代下");
  // 双人非连续棋色 [0,2]：徽标按 colour 索引取粉/金，不按 seat 退化成黑白子。
  assert.deepEqual(
    await evaluate(CHIPS),
    ["粉 0/4|rgb(240, 75, 143)", "金 0/4|rgb(240, 169, 30)"],
    "两席徽标按棋色索引取粉/金",
  );
  assert.equal(
    await evaluate("document.querySelector('#seats .seat[data-seat=\"0\"] .stone-ic')?.className"),
    "stone-ic c-pink",
    "两席座位色标按棋色名取粉，不再走黑白子兜底",
  );
  assert.match(await evaluate("document.querySelector('#status-line').textContent"), /轮到你掷骰/);
  assert.ok(await evaluate("!!document.querySelector('.aero-board [data-aero-die]')"), "骰子层已挂载");
  assert.ok(await evaluate(boardVisible), "1280 棋盘在视口内");

  /* 3) 真实点击掷骰 → 选飞机；键盘 Enter 起飞 */
  await evaluate("document.querySelector('.aero-actions [data-move=roll]').click()");
  await until("!!document.querySelector('.aero-actions [data-move=\"launch 1\"]')");
  assert.match(await evaluate("document.querySelector('.aero-status').textContent"), /掷出 6.*4 个合法动作/);
  assert.equal(await evaluate("document.querySelectorAll('[data-ghost]').length"), 4);
  assert.equal(await evaluate("document.querySelector('[data-aero-die]').dataset.aeroDie"), "6");
  await evaluate("document.querySelector('.aero-actions [data-move=\"launch 1\"]').focus({ preventScroll: true })");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until("!!document.querySelector('[data-last-plane=\"1\"]')");
  await shot("match-duel");

  assert.deepEqual(requests.creates[0], {
    kind: "aeroplane",
    players: 2,
    options: { takeoff: "56" },
    mode_options: { preset: "duel_agent" },
  }, "开局载荷统一为 preset + players + options");
  assert.deepEqual(
    requests.actions.filter((a) => a.id === matchId).map((a) => a.body.move),
    ["roll", "launch 1"],
    "掷骰与起飞都走动作端点",
  );

  /* 4) 四席布局 + 窄屏/宽屏、明暗主题不溢出；三席旧 CSS 保留 */
  for (const [width, theme] of [[320, "light"], [375, "light"], [1280, "light"], [1920, "dark"]]) {
    await viewport(width);
    await goto(`match.html?id=four&t=test`);
    await until("!!document.querySelector('.aero-board') && document.querySelectorAll('#seats .seat').length === 4");
    await evaluate(`localStorage.setItem('theme', '${theme}')`);
    await cdp("Page.reload");
    await until("!!document.querySelector('.aero-board') && document.querySelectorAll('#seats .seat').length === 4");
    const state = await evaluate(`(() => {
      const seats = document.querySelector('#seats');
      return {
        dark: document.documentElement.classList.contains('dark'),
        columns: getComputedStyle(seats).gridTemplateColumns.split(' ').length,
        visible: (${boardVisible}),
      };
    })()`);
    assert.equal(state.dark, theme === "dark", `${width} 主题跟随 localStorage`);
    assert.equal(state.columns, width <= 719 ? 2 : 4, `${width} 四席列数`);
    assert.ok(state.visible, `${width} ${theme} 棋盘溢出或不可见`);
    await shot(`match-four-${width}-${theme}`);
  }

  await viewport(1280);
  await goto("match.html?id=four&t=test");
  await until("!!document.querySelector('.aero-board') && document.querySelectorAll('#seats .seat').length === 4");
  assert.deepEqual(
    await evaluate(CHIPS),
    ["粉 0/4|rgb(240, 75, 143)", "蓝 0/4|rgb(47, 143, 232)", "金 0/4|rgb(240, 169, 30)", "紫 0/4|rgb(138, 92, 240)"],
    "四席徽标按 view.players[].colour 取粉/蓝/金/紫",
  );

  /* 桌面（1280）棋盘尺寸：掷骰 → 选飞机 → 展开战报都不应缩放（信息条高度固定）。 */
  const artSize = "(() => { const r = document.querySelector('.aero-board image.aero-art').getBoundingClientRect(); return Math.round(r.width * 10) / 10 + 'x' + Math.round(r.height * 10) / 10; })()";
  const artBefore = await evaluate(artSize);
  await evaluate("document.querySelector('.aero-actions [data-move=roll]').click()");
  await until("document.querySelectorAll('.aero-actions button[data-move^=\"launch\"]').length === 4");
  const artChoosing = await evaluate(artSize);
  await evaluate("document.querySelector('.aero-report summary').click()");
  const artReport = await evaluate(artSize);
  await evaluate("document.querySelector('.aero-report summary').click()");
  assert.equal(artChoosing, artBefore, "1280 掷骰→选飞机：棋盘不缩放");
  assert.equal(artReport, artBefore, "1280 展开战报：棋盘不缩放（浮层展开）");

  await viewport(1280);
  await goto("match.html?id=trio&t=test");
  await until("document.querySelectorAll('#seats .seat').length === 3");
  assert.equal(await evaluate("document.querySelector('#seats').classList.contains('seats-3')"), true, "三席沿用现有 .seats-3");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#seats')).gridTemplateColumns.split(' ').length"), 3);
  assert.equal(await evaluate("document.querySelectorAll('#seats .seat-compact').length"), 3);

  /* 5) 终局：结果层出现、状态行收起 */
  await goto("match.html?id=over&t=test");
  await until("!!document.querySelector('.result-glass')");
  assert.match(await evaluate("document.querySelector('.result-glass .result-text').textContent"), /你 胜/);
  assert.match(await evaluate("document.querySelector('.aero-status').textContent"), /对局结束/);
  assert.equal(await evaluate("document.querySelector('#status-line').classList.contains('hidden')"), true);

  /* 动效：pending 翻滚（不造假点）→ 确认真点数；起飞同一节点从机场飞到起点。 */
  await viewport(1280);
  await goto("index.html");
  await until("document.querySelectorAll('[data-kind=aeroplane] [data-preset]').length === 4");
  await evaluate(`(() => {
    document.querySelector('[data-kind=aeroplane] [data-preset=duel_agent]').click();
    const sel = document.querySelector('[data-kind=aeroplane] [data-option=takeoff]');
    sel.value = '56';
    sel.dispatchEvent(new Event('change'));
    document.querySelector('[data-kind=aeroplane] .mode-start').click();
  })()`);
  await until("location.pathname.endsWith('match.html') && !!document.querySelector('[data-aero-die]')");
  await until("document.querySelectorAll('.aero-actions button[data-move=roll]').length === 1");
  const artSizeAnim = "(() => { const r = document.querySelector('.aero-board image.aero-art').getBoundingClientRect(); return Math.round(r.width * 10) / 10 + 'x' + Math.round(r.height * 10) / 10; })()";
  const sizeBeforePending = await evaluate(artSizeAnim);
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/actions*", requestStage: "Request" }] });
  await evaluate("document.querySelector('.aero-actions [data-move=roll]').click()");
  for (let i = 0; i < 200 && !paused.length; i++) await sleep(25);
  assert.ok(paused.length, "掷骰请求进入 pending");
  const pendingDie = await evaluate(`(() => {
    const d = document.querySelector('[data-aero-die]');
    return { face: d.dataset.aeroDie,
      shake: d.getAnimations().some((a) => a.effect.getTiming().iterations === Infinity),
      buttons: document.querySelectorAll('.aero-actions button').length };
  })()`);
  assert.deepEqual({ face: pendingDie.face, buttons: pendingDie.buttons }, { face: "", buttons: 0 }, "pending：忙态、无假点数");
  assert.equal(pendingDie.shake, true, "本地掷骰有翻滚动画");
  assert.equal(await evaluate(artSizeAnim), sizeBeforePending, "pending 不改变棋盘尺寸");
  await cdp("Fetch.continueRequest", { requestId: paused.shift() });
  await until("document.querySelectorAll('.aero-actions button[data-move^=\"launch\"]').length === 4");
  await cdp("Fetch.disable");
  const confirmedDie = await evaluate(`(() => {
    const d = document.querySelector('[data-aero-die]');
    return { face: d.dataset.aeroDie, pips: d.querySelectorAll('circle').length,
      infinite: d.getAnimations().some((a) => a.effect.getTiming().iterations === Infinity) };
  })()`);
  const rolled = Number((await evaluate("document.querySelector('.aero-status').textContent")).match(/掷出 (\d)/)?.[1]);
  assert.ok(rolled >= 1 && rolled <= 6, "状态行给出真实点数");
  assert.equal(confirmedDie.face, String(rolled), "确认后骰面是真实点数");
  assert.equal(confirmedDie.pips, rolled, "点数与骰面一致，不造假");
  assert.equal(confirmedDie.infinite, false, "确认后停止翻滚");

  await evaluate(`(() => {
    const node = document.querySelector('[data-aero-plane="0:1"] [data-aero-flight]');
    window.__flightNode = node;
    window.__flight = [];
    const r = node.getBoundingClientRect();
    window.__flightStart = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    (function tick() {
      const b = node.getBoundingClientRect();
      window.__flight.push({ x: b.x + b.width / 2, y: b.y + b.height / 2,
        anims: node.getAnimations().length, same: node === window.__flightNode });
      if (window.__flight.length < 60) requestAnimationFrame(tick);
    })();
  })()`);
  await evaluate("document.querySelector('.aero-actions [data-move=\"launch 1\"]').click()");
  await until("!!document.querySelector('[data-last-plane=\"1\"]')");
  await shot("flight-mid");
  await sleep(360);
  const flight = await evaluate(`(() => {
    const f = window.__flight;
    const b = window.__flightNode.getBoundingClientRect();
    const final = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    return { frames: f.length, moving: f.filter((s) => s.anims > 0).length, same: f.every((s) => s.same),
      distinct: new Set(f.map((s) => Math.round(s.x) + ',' + Math.round(s.y))).size,
      fromStart: dist(window.__flightStart, final),
      firstGap: dist(f[0], window.__flightStart), lastGap: dist(f.at(-1), final),
      midway: f.some((s) => dist(s, window.__flightStart) > 4 && dist(s, final) > 4),
      alive: !!document.querySelector('[data-aero-plane="0:1"] [data-aero-flight]') };
  })()`);
  assert.ok(flight.frames >= 6, "起飞动画采样足够");
  assert.ok(flight.moving >= 2, "飞行期间有动画帧");
  assert.equal(flight.same, true, "同一架飞机始终是同一节点");
  assert.ok(flight.fromStart > 12, "机场到起点的位移足够观察");
  assert.ok(flight.firstGap <= 2, "起点帧在机场原位");
  assert.ok(flight.lastGap <= 2, "终点帧落在起飞格");
  assert.ok(flight.midway, "存在既非起点也非终点的中间帧");
  assert.ok(flight.distinct >= 4, "位置逐帧变化");
  assert.equal(flight.alive, true, "飞行后节点仍存在");

  assert.deepEqual(errors, [], "Uncaught browser errors");
  console.log("Kira aeroplane: presets (default four), takeoff option, coach delegation, roll/choose phases, 4-seat and 3-seat seats, 320/375/1280/1920 px, light/dark, endgame passed");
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
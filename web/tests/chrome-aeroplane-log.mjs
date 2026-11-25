/* chrome-aeroplane-log.mjs — 飞行棋「对局记录」专项验收（Kira 真实页面 + 最小 mock）。
 *
 * 只验记录区，不重复整局回归；覆盖：
 * - 空记录：飞行棋说「掷骰」而不是五子棋的「落子」，也不再摆黑白棋子图标；
 * - 非空记录：掷骰/起飞的引擎措辞原样保留、顺序最新在上；
 * - 行首棋色圆点按 match.view.players[].colour 取色（双人局座位 1 是金，不是蓝/白），
 *   颜色说明（粉方/金方/蓝方/紫方）与 info 条同源（games/aeroplane/logic.js）；
 * - 旧快照缺 players/colour：中性空点，不误标颜色；
 * - 五子棋的记录仍走黑白棋子，不受飞行棋改动影响。
 *
 * mock 只回放对局快照与 WS 帧，不复制引擎规则；记录文案照抄
 * engine/games/aeroplane/rules.py 的实际输出形状。
 * 运行：cd web && node tests/chrome-aeroplane-log.mjs
 * CHROME 可覆盖浏览器路径；AEROPLANE_LOG_SHOT_DIR=目录 可另存截图人工复查。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COLOUR_LABELS, COLOUR_THEME } from "../games/aeroplane/logic.js";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const API = "/api/plugin/kira-plugin-gamehub";
const WS_RE = /^\/ws\/plugin\/kira-plugin-gamehub\/matches\/([^/]+)\/ws$/;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/* ---------------- mock 对局数据 ---------------- */

const now = Date.now();

function planes(seed = -1) {
  return [seed, -1, -1, -1].map((progress, i) => ({
    n: i + 1,
    progress,
    where: progress < 0 ? "hangar" : "start",
    square: null,
    step: null,
  }));
}

function aeroplaneMatch({ id, colours, seats, log, withPlayers = true }) {
  const players = colours.map((colour, seat) => ({
    seat,
    colour,
    label: COLOUR_LABELS[colour],
    home: 0,
    planes: planes(seat === 0 ? 0 : -1),
  }));
  return {
    id,
    kind: "aeroplane",
    version: 3,
    me: 0,
    supports_levels: false,
    labels: colours.map((c) => COLOUR_LABELS[c]),
    seats,
    mode_options: {
      schema: 2,
      preset: seats.length === 4 ? "four" : "duel_turn",
      seat_drivers: seats.map((s) => (s.kind === "human" ? "human" : "turn")),
      nori_seat: seats.length > 1 ? 1 : null,
      nori_role: "player",
      driver: seats.length > 1 ? "turn" : "",
      mode: "nori",
      difficulty: "",
      delegation: false,
    },
    status: { waitingOn: [0], outcome: null, resultText: "" },
    log,
    chat: [],
    view: {
      takeoff: [6],
      colours: [...colours],
      toMove: 0,
      phase: "roll",
      planes: colours.map((_, seat) => planes(seat === 0 ? 0 : -1).map((p) => p.progress)),
      roll: null,
      rollBy: null,
      sixes: 0,
      turn: 1,
      events: [],
      prev: null,
      last: seats.length > 1 ? { seat: 0, plane: 1 } : null,
      winner: null,
      you: 0,
      labels: colours.map((c) => COLOUR_LABELS[c]),
      // 旧快照没有 players：色号无从查起，记录行必须保持中性。
      ...(withPlayers ? { players } : {}),
      choices: [],
    },
  };
}

const twoSeats = [
  { kind: "human", name: "阿空", joined: true },
  { kind: "ai", name: "nori", joined: true },
];
const fourSeats = [
  { kind: "human", name: "阿空", joined: true },
  { kind: "ai", name: "nori", joined: true },
  { kind: "ai", name: "阿岚", joined: true },
  { kind: "bot", name: "陪练", joined: true },
];

/* 文案照抄 engine/games/aeroplane/rules.py：roll 记「掷出 N」，起手是
 * 「掷出 6，1 号飞机起飞，再掷一次」，前进是「掷出 N，X 号飞机前进到 <格>」。 */
const duelLog = [
  { seat: 0, move: "掷出 6，1 号飞机起飞，再掷一次", t: now - 9000 },
  { seat: 1, move: "掷出 4，2 号飞机前进到 23", t: now - 6000 },
  { seat: 0, move: "掷出 2，1 号飞机前进到 20", t: now - 3000 },
];

/* 四席各一条，座位号与色号不再一一相同，专门验证「按 colour 取色」不是巧合。 */
const fourLog = [
  { seat: 0, move: "掷出 6，1 号飞机起飞，再掷一次", t: now - 9000 },
  { seat: 1, move: "掷出 4，2 号飞机前进到 23", t: now - 6000 },
  { seat: 2, move: "掷出 2，3 号飞机前进到 20", t: now - 3000 },
  { seat: 3, move: "掷出 1，4 号飞机前进到 18", t: now - 1000 },
];

function gomokuMatch({ id, log }) {
  return {
    id,
    kind: "gomoku",
    version: 5,
    me: 0,
    supports_levels: true,
    labels: ["黑", "白"],
    seats: twoSeats,
    mode_options: { mode: "nori", role: "opponent", driver: "turn", difficulty: "", delegation: false },
    status: { waitingOn: [0], outcome: "", resultText: "" },
    log,
    chat: [],
    view: { size: 15, cells: Array(225).fill(0), toPlay: 1, moves: [], you: 1 },
  };
}

const MATCHES = new Map(
  [
    aeroplaneMatch({ id: "aero-empty", colours: [0, 2], seats: twoSeats, log: [] }),
    aeroplaneMatch({ id: "aero-log", colours: [0, 2], seats: twoSeats, log: duelLog }),
    aeroplaneMatch({ id: "aero-four", colours: [0, 1, 2, 3], seats: fourSeats, log: fourLog }),
    aeroplaneMatch({
      id: "aero-legacy",
      colours: [0, 2],
      seats: twoSeats,
      withPlayers: false,
      log: [
        { seat: 1, move: "掷出 5，3 号飞机前进到 30", t: now - 3000 },
        // 连座位都没有的旧记录：既无色号也无人，图标/名字都要老实留白。
        { move: "掷出 2，1 号飞机前进到 20", t: now - 1500 },
      ],
    }),
    gomokuMatch({ id: "gomoku-empty", log: [] }),
    gomokuMatch({
      id: "gomoku-log",
      log: [
        { seat: 0, move: "H8", t: now - 4000 },
        { seat: 1, move: "I9", t: now - 2000 },
      ],
    }),
  ].map((match) => [match.id, match])
);

/* ---------------- mock server ---------------- */

function readBody(req) {
  return new Promise((resolveBody) => {
    let buf = "";
    req.on("data", (chunk) => {
      buf += chunk;
    });
    req.on("end", () => {
      try {
        resolveBody(buf ? JSON.parse(buf) : {});
      } catch {
        resolveBody({});
      }
    });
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
      if (endpoint === "/ui-config") {
        // 聊天关闭：只验记录区，不牵出聊天面板的其它接口。
        send({
          agent_name: "nori",
          host_agent_name: "阿岚",
          agent_avatar: "",
          host_avatar: "",
          chat_enabled: false,
          bubble_hold_s: 3,
        });
        return;
      }
      if (endpoint === "/identity") {
        send({ actor: "uid-me", name: "阿空", effective_name: "阿空", page_session: "s-1" });
        return;
      }
      if (endpoint === "/chat") {
        if (req.method === "POST") {
          await readBody(req);
          send({ message: { id: "c-1", ts: Date.now(), role: "player", sender: "阿空", text: "" } });
        } else {
          send({ enabled: false, messages: [] });
        }
        return;
      }
      const chat = /^\/matches\/([^/]+)\/chat$/.exec(endpoint);
      if (chat) {
        send({ enabled: false, messages: [], read_only: true });
        return;
      }
      const match = /^\/matches\/([^/]+)$/.exec(endpoint);
      if (match) {
        const data = MATCHES.get(decodeURIComponent(match[1]));
        if (data) send({ match: structuredClone(data) });
        else send("对局不存在", 404);
        return;
      }
      send("mock 未提供该接口", 404);
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`) && pathname !== PAGE) throw new Error("not found");
    const rel = pathname === PAGE || pathname === `${PAGE}/` ? "index.html" : pathname.slice(PAGE.length + 1);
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
    const m = WS_RE.exec(pathname);
    if (!m) {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    const id = decodeURIComponent(m[1]);
    sockets.set(id, socket);
    // 客户端 ping 不解帧：快照帧已足够，连接只用于保持「实时同步」态。
    socket.on("data", () => {});
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(id));
    const frame = () => {
      const data = MATCHES.get(id);
      if (!data) return;
      try {
        socket.write(wsFrame(JSON.stringify({ type: "match", match: structuredClone(data) })));
      } catch {
        /* closed */
      }
    };
    setTimeout(frame, 20);
    const timer = setInterval(frame, 2000);
    socket.on("close", () => clearInterval(timer));
  } catch {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
});

/* ---------------- Chrome / CDP ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(probe, name) {
  for (let i = 0; i < 120; i++) {
    const value = await probe();
    if (value) return value;
    await sleep(80);
  }
  throw new Error(`Timed out: ${name}`);
}

const binary = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find((p) => p && existsSync(p));
assert.ok(binary, "Set CHROME to the Chrome/Chromium executable");

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "kira-aero-log-"));
const chrome = spawn(
  binary,
  [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--hide-scrollbars",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" }
);

const rgbOf = (hex) => {
  const n = parseInt(String(hex).replace("#", ""), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

let socket;
try {
  const port = await wait(() => {
    try {
      return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    } catch {
      return null;
    }
  }, "Chrome DevTools port");
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    socket.onopen = resolveOpen;
    socket.onerror = reject;
  });
  const pending = new Map();
  const errors = [];
  let seq = 0;
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails);
    const cb = pending.get(msg.id);
    if (cb) {
      pending.delete(msg.id);
      cb(msg);
    }
  };
  const cdp = (method, params = {}) => {
    const id = ++seq;
    return new Promise((resolveCall, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 8000);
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
  const until = (expression) =>
    wait(async () => {
      try {
        return await evaluate(expression);
      } catch (err) {
        if (/context|navigated|destroyed/i.test(err.message)) return null;
        throw err;
      }
    }, expression);
  const shot = async (name) => {
    const dir = process.env.AEROPLANE_LOG_SHOT_DIR;
    if (!dir) return;
    const { data } = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(dir, `${name}.png`), Buffer.from(data, "base64"));
  };
  /** 打开一局并等座位/记录渲染完成（快照或 WS 帧都会触发 renderLog）。 */
  const open = async (id, seats) => {
    await cdp("Page.navigate", { url: `${base}${PAGE}/match.html?id=${id}&t=mock-seat-token` });
    await until(`document.querySelectorAll('#seats .seat').length === ${seats}`);
    await until("document.querySelectorAll('#log-list > li').length > 0");
    await sleep(120); // 留一帧给 WS 快照重渲染
  };
  /* 每行记录的可观测事实：行首图标类型、棋色圆点的取色与颜色说明、文字与顺序。 */
  const readRows = `[...document.querySelectorAll('#log-list .log-row')].map((row) => {
    const dot = row.querySelector('.aero-dot');
    const cs = dot ? getComputedStyle(dot) : null;
    return {
      who: row.querySelector('.log-who')?.textContent ?? '',
      move: row.querySelector('.mv')?.textContent ?? '',
      latest: row.classList.contains('latest'),
      stones: row.querySelectorAll('.stone-ic').length,
      cardMarks: row.querySelectorAll('.dz-log-ic').length,
      dot: dot
        ? {
            bg: cs.backgroundColor,
            width: cs.width,
            radius: cs.borderRadius,
            title: dot.getAttribute('title'),
            label: dot.getAttribute('aria-label'),
            role: dot.getAttribute('role'),
          }
        : null,
    };
  })`;

  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  /* 1) 空记录：飞行棋的说法是「掷骰」，不是「落子」；也不摆黑白棋子图标。 */
  await open("aero-empty", 2);
  assert.equal(
    await evaluate("document.querySelector('#log-list .log-empty')?.textContent ?? ''"),
    "还没有掷骰，等待第一位玩家。",
    "飞行棋空记录用掷骰文案"
  );
  assert.equal(await evaluate("document.querySelectorAll('#log-list .log-row').length"), 0, "空记录没有行动行");
  assert.equal(await evaluate("document.querySelectorAll('#log-list .stone-ic, #log-list .aero-dot').length"), 0, "空记录不摆棋子/色点");
  await shot("aero-empty");

  /* 2) 双人非空记录：座位 0 粉、座位 1 金（不是蓝、也不是白棋子）。 */
  await open("aero-log", 2);
  const duelRows = await evaluate(readRows);
  assert.equal(duelRows.length, 3, "三条记录都在");
  assert.deepEqual(
    duelRows.map((r) => r.move),
    ["掷出 2，1 号飞机前进到 20", "掷出 4，2 号飞机前进到 23", "掷出 6，1 号飞机起飞，再掷一次"],
    "行动文字原样保留，最新在上"
  );
  assert.deepEqual(duelRows.map((r) => r.who), ["阿空", "nori", "阿空"], "记录行仍显示玩家名");
  assert.deepEqual(duelRows.map((r) => r.latest), [true, false, false], "最新一条高亮");
  assert.deepEqual(duelRows.map((r) => r.stones), [0, 0, 0], "飞行棋记录不再用黑白棋子图标");
  assert.deepEqual(duelRows.map((r) => r.cardMarks), [0, 0, 0], "不串牌类图标");
  assert.deepEqual(
    duelRows.map((r) => r.dot && r.dot.bg),
    [rgbOf(COLOUR_THEME[0].mid), rgbOf(COLOUR_THEME[2].mid), rgbOf(COLOUR_THEME[0].mid)],
    "棋色圆点按 players[].colour 取色：粉 / 金 / 粉"
  );
  assert.notEqual(duelRows[1].dot.bg, rgbOf(COLOUR_THEME[1].mid), "第二席是金，不是座位号换算的蓝");
  assert.deepEqual(
    duelRows.map((r) => r.dot && r.dot.title),
    ["粉方", "金方", "粉方"],
    "颜色说明跟棋盘同一套口径"
  );
  assert.deepEqual(duelRows.map((r) => r.dot && r.dot.label), ["粉方", "金方", "粉方"], "色点对读屏有颜色说明");
  assert.deepEqual(duelRows.map((r) => r.dot && r.dot.role), ["img", "img", "img"], "色点是可读图形");
  assert.equal(duelRows[0].dot.width, "9px", "沿用现有 .aero-dot 尺寸");
  assert.equal(duelRows[0].dot.radius, "50%", "沿用现有 .aero-dot 圆点");
  assert.equal(await evaluate("document.querySelectorAll('#log-list .log-empty').length"), 0, "有记录就不显示空态");
  await shot("aero-log-duel");

  /* 3) 四席：座位 0..3 依次粉/蓝/金/紫，色号仍以 players[].colour 为准。 */
  await open("aero-four", 4);
  const fourRows = await evaluate(readRows);
  assert.deepEqual(
    fourRows.map((r) => r.dot && r.dot.title),
    ["紫方", "金方", "蓝方", "粉方"],
    "四席局四条记录各自按座位取色（最新在上）"
  );
  assert.deepEqual(
    fourRows.map((r) => r.dot && r.dot.bg),
    [
      rgbOf(COLOUR_THEME[3].mid),
      rgbOf(COLOUR_THEME[2].mid),
      rgbOf(COLOUR_THEME[1].mid),
      rgbOf(COLOUR_THEME[0].mid),
    ],
    "四席局：座位 0..3 依次粉/蓝/金/紫"
  );
  assert.deepEqual(
    fourRows.map((r) => r.who),
    ["陪练", "阿岚", "nori", "阿空"],
    "四席记录行名字与座位对应"
  );

  /* 4) 旧快照缺 players：色号查不到，留中性空点，不猜颜色也不写错说明。 */
  await open("aero-legacy", 2);
  const legacyRows = await evaluate(readRows);
  assert.equal(legacyRows.length, 2);
  assert.deepEqual(
    legacyRows.map((r) => r.move),
    ["掷出 2，1 号飞机前进到 20", "掷出 5，3 号飞机前进到 30"],
    "无色/无座也不影响行动文字与顺序"
  );
  assert.deepEqual(legacyRows.map((r) => r.who), ["—", "nori"], "缺座位记「—」，有座位仍显示名字");
  assert.ok(
    legacyRows.every((r) => r.dot),
    "有记录就有行首位置"
  );
  assert.deepEqual(
    legacyRows.map((r) => r.dot.bg),
    ["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"],
    "无色时是中性空点，不涂任何棋色"
  );
  assert.deepEqual(legacyRows.map((r) => r.dot.title), [null, null], "无色不写颜色说明");
  assert.deepEqual(legacyRows.map((r) => r.dot.label), [null, null], "无色对读屏也不谎报颜色");
  assert.deepEqual(legacyRows.map((r) => r.stones), [0, 0], "不会退化成黑白棋子误标");

  /* 5) 其它棋种不受影响：五子棋空态文案与黑白棋子图标保持原样。 */
  await open("gomoku-empty", 2);
  assert.equal(
    await evaluate("document.querySelector('#log-list .log-empty')?.textContent ?? ''"),
    "还没有落子，棋盘等第一手。",
    "五子棋空记录文案不变"
  );
  await open("gomoku-log", 2);
  const gomokuRows = await evaluate(readRows);
  assert.deepEqual(
    gomokuRows.map((r) => r.move),
    ["I9", "H8"],
    "五子棋记录顺序不变"
  );
  assert.deepEqual(gomokuRows.map((r) => r.dot), [null, null], "五子棋不出现棋色圆点");
  assert.deepEqual(
    await evaluate(`[...document.querySelectorAll('#log-list .log-row .stone-ic')].map((s) => s.className)`),
    ["stone-ic sm s2", "stone-ic sm s1"],
    "五子棋仍是黑白棋子（座位 1 白、座位 0 黑）"
  );

  assert.deepEqual(errors, [], "Uncaught browser errors");
  console.log(
    "Kira aeroplane log: empty copy, engine roll/launch lines, seat→colour dots (2P pink/gold, 4P all four), neutral dot without colours, gomoku unchanged passed"
  );
} finally {
  socket?.close();
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const closed = new Promise((resolve) => chrome.once("close", resolve));
    chrome.kill("SIGKILL");
    await closed;
  }
  for (const s of sockets.values()) {
    try {
      s.destroy();
    } catch {
      /* ignore */
    }
  }
  await new Promise((r) => server.close(r));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
/* chrome-match-golden.mjs — 本地对局页的整页 golden（渲染核心抽取后的回归底线）。
 *
 * 渲染核心搬到 shared/match-render.js 之后，对局页上「座位卡 / 状态行 / 对局记录」
 * 到底长什么样不能再靠源码字符串猜：这里起一个真浏览器，用固定快照画一次页面，
 * 断言三件事：
 * 1) #seats 的座位数与「你」小片（谁在座、我是哪一席）；
 * 2) #status-line 的文案与语气类名（轮到谁）；
 * 3) #log-list 的最新一行（谁 + 手数 + latest 高亮）。
 *
 * 顺带锁住窄屏 375 不横向溢出（座位条与整页都不得撑破视口）。
 *
 * Run: cd web && node tests/chrome-match-golden.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const CHROME = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find((candidate) => candidate && existsSync(candidate));
assert.ok(CHROME, "Set CHROME to a Chrome/Chromium executable");

const WEB = fileURLToPath(new URL("../", import.meta.url));
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const MID = "golden-match-1";
const T0 = 1764000000000;

const HUMAN = { kind: "human", joined: true, name: "阿空", seat: 0 };
const RIVAL = { kind: "ai", joined: true, name: "搭档", seat: 1 };

/** 固定快照：我执黑（seat 0）轮到我落子，记录里已有两手。 */
const MATCH = {
  id: MID, kind: "gomoku", me: 0, version: 7,
  labels: ["黑方", "白方"],
  seats: [HUMAN, RIVAL],
  status: { waitingOn: [0], outcome: null, resultText: "" },
  mode_options: { mode: "nori", nori_seat: 1, nori_role: "player", seat_drivers: ["human", "turn"], delegation: false },
  view: { size: 15, toPlay: 1, cells: new Array(225).fill(0), moves: 2 },
  log: [
    { seat: 0, move: "H8", t: T0 + 1000 },
    { seat: 1, move: "G7", t: T0 + 6000 },
  ],
  chat: [],
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      const json = (data) => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true, data }));
      };
      if (endpoint === "/ui-config") {
        return json({ agent_name: "nori", host_agent_name: "搭档", chat_enabled: false, bubble_hold_s: 3 });
      }
      if (endpoint === "/chat") return json({ enabled: false, messages: [] });
      if (endpoint === "/ping") return json({ ok: true });
      if (/^\/matches\/[^/]+$/.test(endpoint)) return json({ match: MATCH });
      return json({});
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const file = join(WEB, pathname.slice(PAGE.length + 1) || "index.html");
    const type = MIME[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(readFileSync(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

/** 极简服务端 WS 文本帧（未掩码；够用即可）。 */
function wsTextFrame(text) {
  const payload = Buffer.from(String(text), "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// 对局页会开一条 WS：按标准 accept 握手，然后推一帧权威快照（连接片转 live）。
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n"));
  socket.on("error", () => {});
  setTimeout(() => {
    try {
      socket.write(wsTextFrame(JSON.stringify({ type: "match", match: MATCH })));
    } catch { /* 客户端已经走了 */ }
  }, 60);
});

const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("CDP websocket failed"));
    });
    this.ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    };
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
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
}

function waitForDevTools(chrome) {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Chrome DevTools")), 15000);
    chrome.once("exit", () => { clearTimeout(timer); reject(new Error(`Chrome exited: ${stderr.slice(0, 400)}`)); });
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(new URL(match[1]).port); }
    });
  });
}

/** 整页 golden：一次导航抓三块（座位 / 状态行 / 记录）加一条布局底线。 */
const PROBE = `(() => {
  const seats = [...document.querySelectorAll("#seats .seat")];
  const logRows = [...document.querySelectorAll("#log-list .log-row")];
  const status = document.getElementById("status-line");
  return {
    seatCount: seats.length,
    seatNames: seats.map((n) => n.querySelector(".seat-name")?.textContent || ""),
    youPill: seats.map((n) => !!n.querySelector(".pill.you")),
    logCount: logRows.length,
    latest: logRows[0] ? {
      latest: logRows[0].classList.contains("latest"),
      who: logRows[0].querySelector(".log-who")?.textContent || "",
      move: logRows[0].querySelector(".mv")?.textContent || "",
    } : null,
    status: { text: status?.textContent || "", cls: status?.className || "" },
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    board: !!document.querySelector("#board-shell canvas"),
    conn: (document.getElementById("conn-chip")?.className || ""),
  };
})()`;

async function run() {
  const profile = mkdtempSync(join(tmpdir(), "kira-match-golden-"));
  const chrome = spawn(CHROME, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1280,900", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let cdp;
  try {
    const devPort = await waitForDevTools(chrome);
    const target = await (await fetch(`http://127.0.0.1:${devPort}/json/new?about:blank`, { method: "PUT" })).json();
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${PAGE}/match.html?id=${MID}&t=seat-token` });

    const deadline = Date.now() + 12000;
    let snap = null;
    while (Date.now() < deadline) {
      try {
        const candidate = await cdp.eval(PROBE);
        if (candidate && candidate.seatCount === 2 && candidate.logCount === 2 && candidate.board) { snap = candidate; break; }
      } catch { /* 页面还在导航 */ }
      await sleep(100);
    }
    assert.ok(snap, "对局页没画出来（座位/记录/棋盘未就绪）");
    // 等 WS 握手完成（连接片变 live），再取最终快照。
    const liveEnd = Date.now() + 6000;
    while (Date.now() < liveEnd) {
      const chip = await cdp.eval(`(document.getElementById("conn-chip")?.className || "")`);
      if (/conn-chip live/.test(chip)) break;
      await sleep(100);
    }
    await sleep(200);
    snap = await cdp.eval(PROBE);

    // 1) 座位：两席 + 只有我在自己那一席挂「你」
    assert.equal(snap.seatCount, 2, `座位数：${JSON.stringify(snap)}`);
    assert.deepEqual(snap.seatNames, ["阿空", "搭档"]);
    assert.deepEqual(snap.youPill, [true, false], "「你」只挂本人座位");
    // 2) 状态行：轮到我落子 + 语气类名
    assert.match(snap.status.text, /^轮到你落子$/, `状态行：${JSON.stringify(snap.status)}`);
    assert.match(snap.status.cls, /status-line k-your-turn/);
    // 3) 对局记录：最新一手在最上面并高亮
    assert.equal(snap.logCount, 2);
    assert.deepEqual(snap.latest, { latest: true, who: "搭档", move: "G7" }, "最新一行是白方 G7");
    assert.equal(snap.overflowX, false, "桌面不得横向溢出");
    // WS 握手成功后连接片是 live（不是「重连中」/「已暂停」）。
    assert.match(snap.conn, /conn-chip live/, `连接片：${snap.conn}`);

    // 窄屏：座位条换行但不撑破视口
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await sleep(400);
    const narrow = await cdp.eval(PROBE);
    assert.equal(narrow.seatCount, 2, "窄屏仍是两席");
    assert.equal(narrow.overflowX, false, "375 不得横向溢出");
    assert.match(narrow.status.text, /轮到你落子/);

    console.log(JSON.stringify({ ok: true, desktop: snap, narrow }, null, 2));
  } finally {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill("SIGKILL");
      await exited;
    }
    server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

await run();
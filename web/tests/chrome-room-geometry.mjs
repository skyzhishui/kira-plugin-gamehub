/* Focused Chrome geometry probe: opening a room action label change or a button
 * disappearing must not resize/move the chess board or a card table. Uses the
 * real match page + app.css; the probe only drives existing page buttons and
 * then removes one action button to simulate an appear/disappear transition. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
assert.ok(CHROME, "Set CHROME to a Chrome/Chromium executable");
const WEB = fileURLToPath(new URL("../", import.meta.url));
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";

const chess = {
  id: "geom-chess", kind: "chess", me: 0, version: 2,
  labels: ["白方", "黑方"], status: {},
  seats: [{ kind: "human", name: "Me", joined: true }, { kind: "ai", name: "Rival", joined: true }],
  view: { you: "w", turn: "w", board: ".".repeat(64), legal: [] },
};
const uno = {
  id: "geom-uno", kind: "uno", me: 0, version: 3, labels: [], status: {},
  seats: [{ kind: "human", name: "Me", joined: true }, { kind: "ai", name: "Rival", joined: true }],
  view: {
    players: 2, current: 0, direction: 1, phase: "play",
    top: { card: "G7", color: "G" },
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }],
    counts: [8, 0], hand: ["R5", "R7", "Y3", "Y9", "G5", "B2", "W", "RS"],
    drawn: null, legal: ["play R5"], myTurn: true, you: 0,
    challenge: null, pendingDraw: 0, winner: null, lastMove: null,
  },
};

const probe = (kind) => `<script>
(() => {
  const rect = (sel) => {
    const e = document.querySelector(sel);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  };
  const snap = () => ({
    viewport: { iw: innerWidth, ih: innerHeight, cw: document.documentElement.clientWidth,
      ch: document.documentElement.clientHeight, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight },
    board: rect(${JSON.stringify(kind === "chess" ? ".ch-board" : ".uno-table")}),
    actions: rect("#actions"), seats: rect("#seats"), status: rect("#status-line"), level: rect("#level-row"), meta: rect("#board-meta"), chatStatus: rect("#chat-status"), top: rect(".topbar"), shell: rect("#board-shell"),
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async () => {
    for (let i = 0; i < 80; i += 1) {
      if (!document.querySelector("#recon-banner:not(.hidden)")
        && document.querySelector("#actions [data-act=resign]")
        && (${JSON.stringify(kind)} === "uno"
          ? document.querySelector(".uno-table") : document.querySelector(".ch-board"))) break;
      await wait(100);
    }
    await document.fonts.ready;
    let last = "";
    for (let i = 0; i < 60; i += 1) {
      await wait(120);
      const now = JSON.stringify(snap());
      if (now === last) break;
      last = now;
    }
    const before = snap();
    const resign = document.querySelector("#actions [data-act=resign]");
    if (resign) resign.click();
    await wait(350);
    const armed = snap();
    const lastBtn = document.querySelector("#actions .btn:last-child, #actions a.btn:last-child");
    if (lastBtn && lastBtn.parentNode === document.querySelector("#actions")) lastBtn.remove();
    await wait(350);
    const removed = snap();
    document.body.dataset.roomGeometry = JSON.stringify({ kind: ${JSON.stringify(kind)}, before, armed, removed });
  };
  run().catch((e) => { document.body.dataset.roomGeometry = JSON.stringify({ error: String(e) }); });
})();
</script>`;

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  try {
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      const id = /^\/matches\/([^/]+)/.exec(endpoint)?.[1] || "";
      const match = id === chess.id ? chess : id === uno.id ? uno : null;
      const data = endpoint === "/ui-config"
        ? { agent_name: "AI", host_agent_name: "Host", chat_enabled: false, seat_count: 2 }
        : endpoint === "/ping" ? { ok: true }
        : endpoint === "/chat" ? { enabled: false, messages: [] }
        : match ? { match } : {};
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data }));
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const relative = pathname.slice(PAGE.length + 1) || "index.html";
    const file = join(WEB, relative);
    let body = await readFile(file);
    if (relative === "match.html") {
      const kind = searchParams.get("id") === uno.id ? "uno" : "chess";
      body = Buffer.from(String(body).replace("</body>", `${probe(kind)}</body>`));
    }
    const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" }[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
});
const listen = () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("CDP websocket failed"));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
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
      const off = this.on(method, (p) => { off(); resolve(p); });
    });
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result ? r.result.value : undefined;
  }
}

async function measure(url, width, height) {
  const profile = await mkdtemp(`${tmpdir()}/gamehub-geom-`);
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--force-prefers-reduced-motion", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let devtools = "";
  chrome.stderr.on("data", (d) => { devtools += String(d); });
  const t0 = Date.now();
  while (!(devtools.match(/DevTools listening on (ws:\/\/\S+)/)) && Date.now() - t0 < 10000) await sleep(50);
  const browserWs = devtools.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
  assert.ok(browserWs, `no DevTools URL: ${devtools.slice(0, 300)}`);
  const debugPort = new URL(browserWs).port;
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  try {
    await cdp.open;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: width < 600,
    });
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url });
    await loaded;
    let raw = "";
    const deadline = Date.now() + 14000;
    while (!raw && Date.now() < deadline) {
      raw = await cdp.eval("document.body.dataset.roomGeometry || ''");
      if (!raw) await sleep(120);
    }
    assert.ok(raw, `no geometry probe result for ${url}`);
    return JSON.parse(raw);
  } finally {
    try { await cdp.send("Browser.close"); } catch { /* ignore */ }
    chrome.kill();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

const same = (a, b, label) => {
  for (const key of ["x", "y", "w", "h"]) assert.ok(Math.abs(a[key] - b[key]) <= 0.5, `${label}: ${key} moved ${a[key]} -> ${b[key]}`);
};
const port = await listen();
try {
  const checks = [];
  const width = Number(process.env.GEOM_WIDTH || "1280");
  const height = Number(process.env.GEOM_HEIGHT || "900");
  for (const id of [chess.id, uno.id]) {
    const result = await measure(`http://127.0.0.1:${port}${PAGE}/match.html?id=${id}&t=tok-${id}`, width, height);
    assert.ok(result.before.board, `${id}: board/table not rendered`);
    assert.ok(result.before.viewport.sw <= result.before.viewport.cw + 1, `${id}: horizontal overflow`);
    same(result.before.board, result.armed.board, `${id}: armed label`);
    same(result.before.board, result.removed.board, `${id}: removed action`);
    assert.equal(result.before.actions.h, result.armed.actions.h, `${id}: action band height`);
    assert.equal(result.before.actions.h, result.removed.actions.h, `${id}: action band height after removal`);
    checks.push({ id, before: result.before, armed: result.armed, removed: result.removed });
  }
  console.log(JSON.stringify({ ok: true, checks }, null, 2));
} finally {
  server.close();
}

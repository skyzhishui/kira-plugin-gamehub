/* Focused Chrome geometry probe for the real online room (Kira hub route).
 * The room action band changes constantly (delegate label, resign appears or
 * disappears, takeover appears, read-only disables) while the chess board and
 * UNO table above it must keep the exact same rect at a fixed viewport. This
 * drives the production page through controllable mock snapshots instead of
 * only the standalone match.html.
 *
 * Run: cd web && node tests/chrome-online-room-geometry.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
assert.ok(CHROME, "Set CHROME to a Chrome/Chromium executable");
const WEB = fileURLToPath(new URL("../", import.meta.url));
const OUT = fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const HOST_TAG = process.env.HOST_TAG || "kira";
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";

const HUMAN = { identity_id: "human-1", display: "Me", kind: "human", avatar_url: "" };
const AGENT = { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "" };
const ROOM = "gm3k5m7p4r2tqv6x";
const VIEWS = {
  chess: { you: "w", turn: "w", board: ".".repeat(64), legal: ["e2e4"], moveNumber: 1, over: false },
  uno: {
    players: 2, current: 0, direction: 1, phase: "play",
    top: { card: "G7", color: "G" },
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }],
    counts: [8, 0], hand: ["R5", "R7", "Y3", "Y9", "G5", "B2", "W", "RS"],
    drawn: null, legal: ["play R5"], myTurn: true, you: 0,
    challenge: null, pendingDraw: 0, winner: null, lastMove: null,
  },
};
const BOARD_SELECTOR = { chess: ".ch-board", uno: ".uno-table" };

let kind = "chess";
let revision = 3;
let seq = 10;
let scenario = { delegate: false, writable: true, aiSeat: false };

function currentState() {
  const chairs = scenario.aiSeat
    ? [{ seat: 0, occupied: true, ready: true, profile: AGENT },
       { seat: 1, occupied: true, ready: true, profile: HUMAN }]
    : [{ seat: 0, occupied: true, ready: true, profile: HUMAN },
       { seat: 1, occupied: true, ready: true, profile: AGENT }];
  return {
    configured: true, connected: true, writable: scenario.writable,
    profiles: { human: HUMAN, agent: AGENT },
    lobby: { roster: [], rooms: [], events: [] },
    room: {
      room_id: ROOM, kind, status: "playing", viewer_role: "player", seat: 0,
      chair_epoch: 2, host_identity: HUMAN.identity_id,
      seq, version: revision,
      chairs,
      view: VIEWS[kind],
      chat: { seq: 2, events: [] },
      turn: { seat: 0, turn_id: revision, deadline: Math.floor(Date.now() / 1000) + 60 },
      outcome: null,
      agent_driving: scenario.delegate,
      ...(scenario.aiSeat ? { takeover: { seat: 0, expected_chair_epoch: 2 } } : {}),
    },
    agent_room: null, spectator_room: null, installation_seated_rooms: [],
  };
}

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  try {
    if (pathname === "/__scenario") {
      kind = searchParams.get("kind") || kind;
      scenario = {
        delegate: searchParams.get("delegate") === "1",
        writable: searchParams.get("writable") !== "0",
        aiSeat: searchParams.get("aiseat") === "1",
      };
      revision += 1;
      seq += 1;
      res.setHeader("content-type", "application/json");
      res.end("{}");
      return;
    }
    if (pathname.startsWith(`${API}/`)) {
      res.setHeader("content-type", "application/json");
      const endpoint = pathname.slice(API.length);
      if (endpoint === "/online" || endpoint === "/online/login") {
        res.end(JSON.stringify({ ok: true, data: currentState() }));
        return;
      }
      if (endpoint === "/online/command") {
        // Drain the body so the browser request completes; the geometry probe
        // only refreshes authoritative snapshots, it does not assert commands.
        for await (const _chunk of req) { /* drain */ }
        res.end(JSON.stringify({ ok: true, data: {} }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: {} }));
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const relative = pathname.slice(PAGE.length + 1) || "index.html";
    const file = join(WEB, relative);
    const body = await readFile(file);
    const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" }[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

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

async function waitFor(cdp, label, expression, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await cdp.eval(expression)) return;
    } catch { /* page still navigating */ }
    await sleep(100);
  }
  throw new Error(`timeout: ${label}`);
}

const sleepStable = async (cdp, expression, rounds = 5) => {
  let last = "";
  for (let i = 0; i < rounds; i += 1) {
    await sleep(140);
    const now = await cdp.eval(expression);
    if (now === last) return now;
    last = now;
  }
  return last;
};

async function measure(width, height, boardKind) {
  kind = boardKind;
  revision = 3;
  seq = 10;
  scenario = { delegate: false, writable: true, aiSeat: false };
  const profile = mkdtempSync(`${tmpdir()}/gamehub-roomgeom-`);
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--force-prefers-reduced-motion", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let devtools = "";
  chrome.stderr.on("data", (d) => { devtools += String(d); });
  const t0 = Date.now();
  while (!/DevTools listening on (ws:\/\/\S+)/.test(devtools) && Date.now() - t0 < 10000) await sleep(50);
  const browserWs = /DevTools listening on (ws:\/\/\S+)/.exec(devtools)?.[1];
  assert.ok(browserWs, `no DevTools URL: ${devtools.slice(0, 300)}`);
  const target = await (await fetch(`http://127.0.0.1:${new URL(browserWs).port}/json/new?about:blank`,
    { method: "PUT" })).json();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  const boardSel = JSON.stringify(BOARD_SELECTOR[boardKind]);
  const snapExpr = `(() => {
    const q = (sel) => document.querySelector(sel);
    const rect = (node) => {
      const e = typeof node === "string" ? q(node) : node;
      if (!e) return null;
      const b = e.getBoundingClientRect();
      return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
    };
    const buttons = [...document.querySelectorAll("#online-room .action-row .btn")]
      .filter((b) => b.getClientRects().length)
      .map((b) => {
        const r = rect(b);
        const top = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
        return { id: b.id, text: (b.textContent || "").trim(), disabled: !!b.disabled, rect: r,
          hit: !!top && (top === b || b.contains(top)) };
      });
    const hub = q(".hub");
    return {
      viewport: {
        iw: innerWidth, ih: innerHeight,
        cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight,
        sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight,
      },
      hub: hub ? { ch: hub.clientHeight, sh: hub.scrollHeight } : null,
      board: rect(${boardSel}),
      boardHost: rect("#online-room .board-shell"),
      room: rect("#online-room"),
      roomGrid: rect("#online-room .room-shell"),
      // 舞台上（座位/棋盘/状态/操作）与右侧栏（记录/聊天）两列。
      columns: [...document.querySelectorAll("#online-room .room-shell > .room-stage, #online-room .room-shell > .room-side")].map((e) => rect(e)),
      actions: rect("#online-room .action-row"),
      buttons,
      note: (q("#online-room .action-row .online-note")?.textContent || "").trim(),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  })()`;
  try {
    await cdp.open;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${PAGE}/index.html` });
    await loaded;
    await waitFor(cdp, "online module boot",
      `(() => { const s = document.getElementById("online-state"); return !!s && !/未连接/.test(s.textContent); })()`);
    await cdp.eval(`document.getElementById("online").open = true; document.getElementById("tab-online").click(); true`);
    await waitFor(cdp, "room + board mounted",
      `!document.getElementById("panel-online").classList.contains("hidden")
        && !!document.querySelector(${boardSel}) && document.querySelector(${boardSel}).getBoundingClientRect().width > 0`);
    // Collapse the own-AI drawer so its unrelated content (profile rename
    // controls disappear in read-only) cannot shift the page under test.
    await cdp.eval(`document.getElementById("online").open = false; true`);
    await sleepStable(cdp, snapExpr);

    const applied = async (name, ready) => {
      await cdp.eval(`fetch("/__scenario?${name}").then(() => { document.getElementById("online-refresh").click(); return true; })`);
      await waitFor(cdp, `scenario ${name}`, ready);
      await sleepStable(cdp, snapExpr);
      return cdp.eval(snapExpr);
    };
    const baseline = await cdp.eval(snapExpr);
    const delegated = await applied("delegate=1", `document.getElementById("online-delegate")?.textContent.includes("停止")`);
    const restored = await applied("delegate=0", `document.getElementById("online-delegate")?.textContent.includes("让") && !!document.getElementById("online-resign")`);
    const aiSeat = await applied("aiseat=1", `!!document.getElementById("online-takeover")`);
    const readonly = await applied("writable=0", `document.getElementById("online-room-leave")?.disabled === true`);

    await cdp.eval(`document.querySelector("#online-room .action-row").scrollIntoView({ block: "end" }); true`);
    await sleep(140);
    const actionsShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `room-actions-${HOST_TAG}-${boardKind}-${width}.png`), Buffer.from(actionsShot.data, "base64"));
    await applied("delegate=0&writable=1", `document.getElementById("online-room-leave")?.disabled === false`);
    await cdp.eval(`document.querySelector("#online-room .room-stage").scrollIntoView({ block: "start" }); true`);
    await sleep(140);
    const boardShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `room-${HOST_TAG}-${boardKind}-${width}.png`), Buffer.from(boardShot.data, "base64"));
    await writeFile(join(OUT, `room-geometry-${HOST_TAG}-${boardKind}-${width}.json`),
      `${JSON.stringify({ width, height, kind: boardKind, baseline, delegated, restored, aiSeat, readonly }, null, 2)}\n`);
    return { width, height, kind: boardKind, baseline, delegated, restored, aiSeat, readonly };
  } finally {
    // Closing the browser would often drop the CDP response; close the socket
    // and stop the process instead so the fixture cannot hang in finally.
    try { cdp.ws.close(); } catch { /* ignore */ }
    chrome.kill();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

/* Compare inside-room geometry only: the own-AI drawer above the hall may
 * legitimately reflow (it is in normal page flow), but a room button appearing
 * or disappearing must never move or resize the board/table inside the room. */
const rel = (rect, origin) => (rect && origin
  ? { x: +(rect.x - origin.x).toFixed(1), y: +(rect.y - origin.y).toFixed(1), w: rect.w, h: rect.h }
  : null);
const same = (a, b, label) => {
  assert.ok(a && b, `${label}: missing rect`);
  for (const key of ["x", "y", "w", "h"]) {
    assert.ok(Math.abs(a[key] - b[key]) <= 0.6, `${label}: ${key} moved ${a[key]} -> ${b[key]}`);
  }
};
const ids = (snap) => snap.buttons.map((b) => b.id);
const button = (snap, id) => snap.buttons.find((b) => b.id === id);

try {
  const checks = [];
  for (const boardKind of ["chess", "uno"]) {
    for (const [width, height] of [[1280, 900], [375, 812], [320, 720]]) {
      const result = await measure(width, height, boardKind);
      const label = `${boardKind} ${width}px`;
      assert.ok(result.baseline.board && result.baseline.board.w > 0, `${label}: board/table not rendered`);
      assert.equal(result.baseline.overflow, false, `${label}: baseline horizontal overflow`);
      // 与本地对局同构：舞台在左（座位 → 棋盘 → 状态 → 操作），侧栏在右（记录 → 聊天）。
      // 窄屏两区上下堆叠，页面滚动由 .hub 承担。
      assert.equal(result.baseline.columns.length, 2, `${label}: room needs exactly the stage + side rail`);
      if (width >= 1041) {
        assert.ok(result.baseline.columns[0].x < result.baseline.columns[1].x,
          `${label}: stage sits left of the side rail`);
        assert.ok(Math.abs(result.baseline.columns[0].y - result.baseline.columns[1].y) <= 1,
          `${label}: stage and side rail share a top edge`);
        assert.ok(result.baseline.columns.every((c) => c.x >= result.baseline.roomGrid.x - 0.6
          && c.x + c.w <= result.baseline.roomGrid.x + result.baseline.roomGrid.w + 0.6),
          `${label}: both columns stay inside the room shell`);
        const viewport = result.baseline.viewport;
        const roomBottom = result.baseline.room.y + result.baseline.room.h;
        const actionsBottom = result.baseline.actions.y + result.baseline.actions.h;
        assert.ok(result.baseline.hub.sh <= result.baseline.hub.ch + 1,
          `${label}: room must not scroll the hub (${result.baseline.hub.sh} > ${result.baseline.hub.ch})`);
        assert.ok(viewport.sh <= viewport.ih + 1, `${label}: page must not grow a scrollbar`);
        assert.ok(roomBottom <= viewport.ih + 1,
          `${label}: room bottom ${roomBottom} beyond viewport ${viewport.ih}`);
        assert.ok(actionsBottom <= viewport.ih + 1,
          `${label}: action band bottom ${actionsBottom} beyond viewport ${viewport.ih}`);
        assert.ok(result.baseline.board.w > 0 && result.baseline.board.h > 0,
          `${label}: board/table needs a positive rect`);
        for (const control of result.baseline.buttons) {
          assert.equal(control.hit, true, `${label}: ${control.id} is not hit-testable at baseline`);
        }
      } else {
        assert.ok(result.baseline.columns[0].y < result.baseline.columns[1].y,
          `${label}: narrow rooms stack the stage above the side rail`);
        assert.ok(result.baseline.columns.every((c) => c.w <= result.baseline.roomGrid.w + 1),
          `${label}: narrow room columns stay inside the shell`);
      }

      // Baseline room controls: delegate + resign + leave.
      assert.deepEqual(ids(result.baseline).sort(), ["online-delegate", "online-resign", "online-room-leave"], `${label}: baseline controls`);
      assert.match(button(result.baseline, "online-delegate").text, /让AI代(?:下|出|打)/, `${label}: baseline delegate label`);

      // Label change + resign disappears; board/action band must not move.
      assert.ok(button(result.delegated, "online-resign"), `${label}: manual resign remains available under AI control`);
      assert.match(button(result.delegated, "online-delegate").text, /停止AI代(?:下|出|打)/, `${label}: delegated label`);
      assert.ok(ids(result.restored).includes("online-resign"), `${label}: resign returns when delegation stops`);

      // Own-AI seat makes the takeover entry appear in the same action band.
      assert.ok(ids(result.aiSeat).includes("online-takeover"), `${label}: takeover entry appears for the own AI seat`);
      // 措辞与本地对局页统一：棋类「走棋/落子」、牌类「出牌」、代下「代下」。
      assert.match(result.aiSeat.note, /换席|代下|走棋|走子|落子|出牌/, `${label}: takeover note stays human readable`);

      // Read-only disables the controls without hiding them.
      assert.equal(button(result.readonly, "online-delegate").disabled, true, `${label}: delegate disabled in read-only`);
      assert.equal(button(result.readonly, "online-resign").disabled, true, `${label}: resign disabled in read-only`);
      assert.equal(button(result.readonly, "online-room-leave").disabled, true, `${label}: leave disabled in read-only`);

      for (const [name, snap] of Object.entries({
        delegated: result.delegated, restored: result.restored, aiSeat: result.aiSeat, readonly: result.readonly,
      })) {
        // Kira's own-AI drawer stays inside the hero row, so the fixed viewport
        // must not move the table at all; assert absolute + inside-room geometry.
        same(result.baseline.board, snap.board, `${label} ${name}: board/table absolute`);
        same(rel(result.baseline.board, result.baseline.room), rel(snap.board, snap.room),
          `${label} ${name}: board/table inside room`);
        same(rel(result.baseline.boardHost, result.baseline.room), rel(snap.boardHost, snap.room),
          `${label} ${name}: board host inside room`);
        // The action band may sit lower when a room notice appears, but its
        // width/height (the reserved band) must stay identical.
        const actionsBefore = rel(result.baseline.actions, result.baseline.room);
        const actionsNow = rel(snap.actions, snap.room);
        for (const key of ["x", "w", "h"]) {
          assert.ok(Math.abs(actionsBefore[key] - actionsNow[key]) <= 0.6,
            `${label} ${name}: action band ${key} ${actionsBefore[key]} -> ${actionsNow[key]}`);
        }
        assert.equal(snap.overflow, false, `${label} ${name}: horizontal overflow`);
        for (const control of snap.buttons) {
          assert.ok(control.rect.h > 0 && control.rect.w > 0, `${label} ${name}: clipped ${control.id}`);
          assert.ok(control.rect.x >= -0.6, `${label} ${name}: off-screen left ${control.id}`);
          assert.ok(control.rect.x + control.rect.w <= snap.viewport.cw + 0.6,
            `${label} ${name}: clipped right ${control.id} (${JSON.stringify(control.rect)})`);
          if (width >= 1041) {
            assert.ok(control.rect.y >= -0.6 && control.rect.y + control.rect.h <= snap.viewport.ih + 0.6,
              `${label} ${name}: action button below the fold ${control.id}`);
            assert.equal(control.hit, true, `${label} ${name}: ${control.id} is not hit-testable`);
          }
        }
      }
      checks.push({
        width, kind: boardKind,
        board: result.baseline.board,
        actions: result.baseline.actions,
        roomGrid: result.baseline.roomGrid,
        columns: result.baseline.columns,
        states: {
          delegated: ids(result.delegated),
          restored: ids(result.restored),
          aiSeat: ids(result.aiSeat),
          readonly: result.readonly.buttons.map((b) => `${b.id}:${b.disabled ? "off" : "on"}`),
        },
      });
    }
  }
  console.log(JSON.stringify({ ok: true, tag: HOST_TAG, out: OUT, checks }, null, 2));
} finally {
  server.close();
}

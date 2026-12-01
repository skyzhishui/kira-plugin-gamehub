/* Focused Chrome fixture for the own-AI playing spectator takeover (Kira).
 * The takeover entry may appear only when the authoritative `spectator_room`
 * carries `takeover_available: true`; the click must send `room.takeover` with
 * no payload (seat / chair_epoch are resolved by the host backend). The same
 * fixture keeps the waiting-room seat-transfer path covered.
 *
 * Run: cd web && node tests/chrome-spectate-takeover.mjs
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
const VIEW = { board: ".".repeat(64), legal: [], turn: "b" };

let scenario = "hidden"; // hidden | shown | string | waiting | join
let revision = 3;
let seq = 10;
const commands = [];

function currentState() {
  const waiting = scenario === "waiting";
  const vacancy = {
    room_id: ROOM, kind: "gomoku", status: "playing", viewer_role: "spectator",
    seat: null, chair_epoch: null, seq, version: revision,
    chairs: [
      { seat: 0, occupied: true, ready: true, profile: AGENT },
      { seat: 1, occupied: true, ready: true, profile: HUMAN },
    ],
    participants: [AGENT, HUMAN],
    takeover_available: scenario === "shown",
    view: VIEW,
    chat: { seq: 0, events: [] },
    outcome: null,
  };
  const waitingRoom = {
    room_id: ROOM, kind: "gomoku", status: "waiting", viewer_role: "spectator",
    seat: null, chair_epoch: null, seq, room_version: revision,
    chairs: [], occupants: [
      { identity_id: "agent-1", seat: null, ready: false, profile: AGENT },
      { identity_id: "human-1", seat: null, ready: false, profile: HUMAN },
    ],
    seat_transfer: { owner: "human", expected_version: revision },
    view: null,
    chat: { seq: 0, events: [] },
    outcome: null,
  };
  return {
    configured: true, connected: true, writable: true,
    profiles: { human: HUMAN, agent: AGENT },
    lobby: { roster: [], rooms: [], events: [] },
    room: null,
    agent_room: { id: ROOM, kind: "gomoku", status: waiting ? "waiting" : "playing",
      owned: true, ready: true, can_start: false, seated: true, agent_driving: true },
    spectator_room: scenario === "join" ? null : waiting ? waitingRoom : vacancy,
    installation_seated_rooms: [ROOM],
  };
}

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  try {
    if (pathname === "/__scenario") {
      scenario = searchParams.get("name") || "hidden";
      // A raw string "true" is not a positive host hint; keep it distinct from
      // the strict boolean so the fixture proves the page does not coerce it.
      if (scenario === "string") {
        currentState().spectator_room.takeover_available = "true";
      }
      revision += 1;
      seq += 1;
      res.setHeader("content-type", "application/json");
      res.end("{}");
      return;
    }
    if (pathname === "/__commands") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(commands));
      return;
    }
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      res.setHeader("content-type", "application/json");
      if (endpoint === "/online" || endpoint === "/online/login") {
        const state = currentState();
        if (scenario === "string") state.spectator_room.takeover_available = "true";
        res.end(JSON.stringify({ ok: true, data: state }));
        return;
      }
      if (endpoint === "/online/command") {
        let body = "";
        for await (const chunk of req) body += chunk;
        commands.push(JSON.parse(body));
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

async function measure() {
  const profile = mkdtempSync(`${tmpdir()}/gamehub-spectate-`);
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
  try {
    await cdp.open;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${PAGE}/index.html` });
    await loaded;
    await waitFor(cdp, "online module boot",
      `(() => { const s = document.getElementById("online-state"); return !!s && !/未连接/.test(s.textContent); })()`);
    await cdp.eval(`document.getElementById("online").open = true; document.getElementById("tab-online").click(); true`);
    await waitFor(cdp, "spectator room visible",
      `!document.getElementById("panel-online").classList.contains("hidden")
        && !document.getElementById("online-room").classList.contains("hidden")`);

    const snap = () => cdp.eval(`({
      roomTitle: (document.getElementById("hall-title")?.textContent || "").trim(),
      hasTakeover: !!document.getElementById("online-spectate-takeover"),
      takeoverText: (document.getElementById("online-spectate-takeover")?.textContent || "").trim(),
      hasTransfer: !!document.getElementById("online-seat-transfer"),
      transferText: (document.getElementById("online-seat-transfer")?.textContent || "").trim(),
      note: (document.querySelector("#online-room .online-note")?.textContent || "").trim(),
      actionIds: [...document.querySelectorAll("#online-room .action-row .btn")].map((b) => b.id),
      joinText: (document.getElementById("online-agent-join-seat")?.textContent || "").trim(),
    })`);

    const apply = async (name, ready) => {
      await cdp.eval(`fetch("/__scenario?name=${name}").then(() => { document.getElementById("online-refresh").click(); return true; })`);
      await waitFor(cdp, `scenario ${name}`, ready);
      await sleep(250);
      return snap();
    };

    const hidden = await snap();
    assert.equal(hidden.hasTakeover, false, "hidden: takeover must not appear without the host hint");
    assert.match(hidden.note, /只读|主 AI/, "hidden: the note should explain the own-AI read-only state");

    const shown = await apply("shown", `!!document.getElementById("online-spectate-takeover")`);
    await cdp.eval(`document.getElementById("online-room").scrollIntoView({ block: "start" }); true`);
    await sleep(120);
    const takeoverShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `spectate-takeover-${HOST_TAG}.png`), Buffer.from(takeoverShot.data, "base64"));
    assert.equal(shown.hasTakeover, true, "shown: takeover must appear for takeover_available:true");
    assert.match(shown.note, /换席|接手/, "shown: note should describe taking over");
    assert.ok(shown.actionIds.includes("online-spectate-takeover"), "shown: button is inside the room action band");

    await cdp.eval(`document.getElementById("online-spectate-takeover").click(); true`);
    await waitFor(cdp, "takeover command",
      `fetch("/__commands").then((r) => r.json()).then((c) => c.some((x) => x.type === "room.takeover"))`, 6000);
    const takeoverCommand = (await (await fetch(`http://127.0.0.1:${port}/__commands`)).json())
      .find((c) => c.type === "room.takeover");
    assert.ok(takeoverCommand, "takeover sends room.takeover");
    assert.equal(takeoverCommand.room, ROOM, "takeover names the room");
    assert.ok(!Object.prototype.hasOwnProperty.call(takeoverCommand, "payload"), "takeover payload must be absent");
    for (const key of ["seat", "chair_epoch", "expected_chair_epoch", "expected_version", "version"]) {
      assert.ok(!JSON.stringify(takeoverCommand).includes(key), `takeover must not echo CAS field ${key}`);
    }

    // A string "true" is not the positive boolean hint and must not enable it.
    const coerced = await apply("string", `!document.getElementById("online-spectate-takeover")`);
    assert.equal(coerced.hasTakeover, false, "string: takeover_available must be a strict boolean");

    // Retained waiting-room transfer coverage: the transfer entry appears in
    // the same spectator view and still sends only {owner}.
    const waiting = await apply("waiting", `!!document.getElementById("online-seat-transfer")`);
    assert.equal(waiting.hasTransfer, true, "waiting: transfer button must be present");
    assert.equal(waiting.hasTakeover, false, "waiting: no playing takeover entry");
    assert.match(waiting.transferText, /换我入座|交给 AI 入座/, "waiting: transfer label");
    await cdp.eval(`document.getElementById("online-seat-transfer").click(); true`);
    await waitFor(cdp, "transfer command",
      `fetch("/__commands").then((r) => r.json()).then((c) => c.some((x) => x.type === "room.seat.transfer"))`, 6000);
    const transferCommand = (await (await fetch(`http://127.0.0.1:${port}/__commands`)).json())
      .find((c) => c.type === "room.seat.transfer");
    assert.equal(transferCommand.type, "room.seat.transfer", "waiting sends room.seat.transfer");
    assert.equal(transferCommand.room, ROOM, "transfer names the room");
    assert.deepEqual(transferCommand.payload, { owner: "human" }, "transfer payload is only owner");
    assert.ok(!JSON.stringify(transferCommand).includes("expected_version"), "transfer must not echo the CAS version");

    await cdp.eval(`document.getElementById("online-room").scrollIntoView({ block: "start" }); true`);
    await sleep(120);
    const waitingShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `spectate-waiting-${HOST_TAG}.png`), Buffer.from(waitingShot.data, "base64"));

    // 本方玩家在 AI 在席房的入口是「加入游戏」：订阅同一席，不是观战，
    // 也不发 takeover/control。
    const joinView = await apply("join", `!!document.getElementById("online-agent-join-seat")`);
    assert.equal(joinView.joinText, "加入游戏", "join: the entry is 加入游戏, not 观战");
    const beforeJoin = (await (await fetch(`http://127.0.0.1:${port}/__commands`)).json()).length;
    await cdp.eval(`document.getElementById("online-agent-join-seat").click(); true`);
    await waitFor(cdp, "join command",
      `fetch("/__commands").then((r) => r.json()).then((c) => c.length > ${beforeJoin})`, 6000);
    const joinCommands = (await (await fetch(`http://127.0.0.1:${port}/__commands`)).json()).slice(beforeJoin);
    const joinCommand = joinCommands.find((c) => c.type === "room.subscribe");
    assert.ok(joinCommand, "join subscribes to the same room");
    assert.equal(joinCommand.room, ROOM, "join subscribes to the same room");
    assert.ok(!Object.prototype.hasOwnProperty.call(joinCommand, "payload"), "join is a read subscription");
    for (const forbidden of ["room.takeover", "room.control", "room.join"]) {
      assert.ok(!joinCommands.some((c) => c.type === forbidden), `join must not send ${forbidden}`);
    }

    const evidence = { hidden, shown, coerced, waiting, join: joinView, takeoverCommand, transferCommand, joinCommand };
    await writeFile(join(OUT, `spectate-takeover-${HOST_TAG}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
    return evidence;
  } finally {
    // Closing the browser would often drop the CDP response; close the socket
    // and stop the process instead so the fixture cannot hang in finally.
    try { cdp.ws.close(); } catch { /* ignore */ }
    chrome.kill();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

try {
  const evidence = await measure();
  console.log(JSON.stringify({ ok: true, tag: HOST_TAG, out: OUT, ...evidence }, null, 2));
} finally {
  server.close();
}

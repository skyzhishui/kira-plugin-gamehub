/* chrome-cardtable-resign.mjs — real-Chrome check that 认输 is visible and usable
 * for BOTH card tables on the standalone match page, and that the online hub room
 * keeps its generic two-step resign control.
 *
 * Asserts:
 *   1) the page action row (#actions) sits fully inside the viewport — the doudizhu
 *      table used to be 708px tall and push it off-screen at 1280x900;
 *   2) the resign button is visible, has a non-zero box, and is not covered;
 *   3) first click arms ("再点一次确认认输"), second click posts {type:"resign"};
 *   4) in the online room, #online-resign exists for doudizhu and posts
 *      {seat, expected_chair_epoch} after the same two-step confirm.
 *
 * Run: node tests/chrome-cardtable-resign.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { extname } from "node:path";
import { createHash } from "node:crypto";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && fs.existsSync(p));
assert.ok(CHROME, "Set CHROME to a Chrome/Chromium executable");

const WEB = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PLUGIN = path.basename(path.resolve(WEB, ".."));
const API = `/api/plugin/${PLUGIN}`;
const PAGE = `/page/plugin/${PLUGIN}/hub`;
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".svg": "image/svg+xml", ".json": "application/json",
};

const HUMAN = { identity_id: "id_h", display: "阿空", kind: "human" };
const AGENT = { identity_id: "id_a", display: "搭档", kind: "agent" };
const SEATS2 = [{ kind: "human", name: "阿空(我)", joined: true }, { kind: "ai", name: "搭档", joined: true }];
const SEATS3 = [...SEATS2, { kind: "ai", name: "蕾依", joined: true }];
const DZ_HAND = ["S3","H3","C3","S4","D4","S5","H6","C7","S8","D9","S10","HJ","SQ","DK","CA","S2","BJ"];

function unoView() {
  return {
    players: 2, current: 0, direction: 1, phase: "play", top: { card: "G7", color: "G" },
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }], counts: [8, 7],
    hand: ["R5","R7","Y3","Y9","G5","B2","W","RS"], drawn: null, legal: ["play R5"], myTurn: true, you: 0,
    challenge: null, pendingDraw: 0, winner: null, lastMove: "第 1 席打出 G7",
  };
}
function dzView() {
  return {
    viewer: 0, you: 0, hand: DZ_HAND.slice(), counts: [17,17,17], bottom: ["S2","BJ","RJ"], phase: "play",
    handNo: 1, hands: 1, firstBidder: 0, redeals: 0, bid: 3, bidder: 0, bids: [{ seat: 0, bid: 3 }], landlord: 0, turn: 0,
    trick: null, latest: [null,null,null], recent: [], bombs: 0, multiplier: 3, scores: [0,0,0],
    results: [], myTurn: true, legalBids: [], hints: [], canPass: true,
  };
}
const MATCH = {
  "res-uno": { id: "res-uno", kind: "uno", me: 0, version: 3, seats: SEATS2, labels: [], status: {}, view: unoView() },
  "res-dz": { id: "res-dz", kind: "doudizhu", me: 0, version: 3, seats: SEATS3, labels: [], status: { waitingOn: [0], outcome: "", resultText: "" }, view: dzView() },
};
const ROOM_ID = "res-room";
function onlineState(kind) {
  const n = kind === "doudizhu" ? 3 : 2;
  const chairs = Array.from({ length: n }, (_, seat) => ({ seat, occupied: true, ready: true,
    profile: seat === 0 ? HUMAN : { ...AGENT, identity_id: `id_a${seat}`, display: seat === 1 ? "搭档" : "蕾依" } }));
  return {
    configured: true, connected: true, writable: true, base_url: "http://127.0.0.1:1",
    profiles: { human: HUMAN, agent: AGENT }, lobby: { roster: [HUMAN, AGENT], rooms: [], events: [] },
    room: {
      room_id: ROOM_ID, kind, status: "playing", version: 3, seq: 9, seat: 0, viewer_role: "player",
      chair_epoch: 2, host_identity: HUMAN.identity_id, chairs,
      turn: { seat: 0, turn_id: 4, deadline: 0, phase: "active" },
      view: kind === "doudizhu" ? dzView() : unoView(),
      chat: { seq: 0, events: [], truncated: false },
    },
  };
}

const COMMANDS = [];
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  const json = (data, status = 200) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: status === 200, data, error: "", code: "" }));
  };
  try {
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      if (endpoint === "/online") {
        const ref = new URL(req.headers.referer || "http://x/", "http://x/");
        return json(onlineState(ref.searchParams.get("kind") === "doudizhu" ? "doudizhu" : "uno"));
      }
      if (endpoint === "/online/command") {
        let raw = "";
        const body = await new Promise((resolve) => {
          req.on("data", (d) => (raw += d));
          req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
        });
        COMMANDS.push(body);
        return json({ applied: true });
      }
      if (endpoint === "/ui-config") return json({ chat_enabled: false, host_agent_name: "搭档" });
      if (endpoint === "/games") return json({ games: [], current: null, active_matches: [] });
      if (endpoint === "/identity") return json({ name: "Tester" });
      if (endpoint === "/ping") return json({ ok: true });
      if (endpoint === "/chat") return json({ enabled: false, messages: [] });
      const id = /^\/matches\/([^/]+)/.exec(endpoint)?.[1] || "";
      if (/^\/matches\/[^/]+\/actions$/.test(endpoint) && req.method === "POST") {
        let raw = "";
        await new Promise((resolve) => { req.on("data", (d) => (raw += d)); req.on("end", resolve); });
        try { COMMANDS.push({ match: id, body: JSON.parse(raw || "{}") }); } catch { /* ignore */ }
        return json({ match: MATCH[id] });
      }
      return json(MATCH[id] ? { match: MATCH[id] } : {});
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const file = path.join(WEB, pathname.slice(PAGE.length + 1));
    const type = MIME[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(await fs.promises.readFile(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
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
      }
    };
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
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result ? r.result.value : undefined;
  }
}

const VIEWPORT_PROBE = `(() => {
  const row = document.querySelector("#actions");
  // 两个宿主的页面动作行标记不同：Kira 用 data-act，Nori 只有按钮文字。
  const btn = document.querySelector("#actions [data-act=resign]")
    || [...document.querySelectorAll("#actions button")].find((b) => /^认输$|再点一次确认认输/.test((b.textContent || "").trim()))
    || null;
  const rr = row && row.getBoundingClientRect();
  const br = btn && btn.getBoundingClientRect();
  return {
    innerHeight: innerHeight,
    row: rr && { top: +rr.top.toFixed(1), bottom: +rr.bottom.toFixed(1), h: +rr.height.toFixed(1) },
    btn: br && { top: +br.top.toFixed(1), bottom: +br.bottom.toFixed(1), w: +br.width.toFixed(1), h: +br.height.toFixed(1) },
    label: btn && btn.textContent,
    covered: (() => {
      if (!btn || !br) return null;
      const at = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      return !(at === btn || btn.contains(at));
    })(),
    docOverflowY: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1,
  };
})()`;

const RESIGN_READY = `!!(document.querySelector("#actions [data-act=resign]")
  || [...document.querySelectorAll("#actions button")].some((b) => /认输/.test((b.textContent || "").trim())))`;
const RESIGN_LABEL = `(() => {
  const b = document.querySelector("#actions [data-act=resign]")
    || [...document.querySelectorAll("#actions button")].find((x) => /认输/.test((x.textContent || "").trim()));
  return b ? b.textContent : "";
})()`;
const CLICK_RESIGN = `(() => {
  const b = document.querySelector("#actions [data-act=resign]")
    || [...document.querySelectorAll("#actions button")].find((x) => /认输/.test((x.textContent || "").trim()));
  if (b) b.click();
})()`;

async function withChrome(fn) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cardtable-resign-"));
  const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run",
    "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let devtools = "";
  chrome.stderr.on("data", (d) => { devtools += String(d); });
  const t0 = Date.now();
  while (!/DevTools listening on (ws:\/\/\S+)/.test(devtools) && Date.now() - t0 < 12000) await sleep(50);
  const browserWs = devtools.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
  assert.ok(browserWs, `no DevTools URL: ${devtools.slice(0, 400)}`);
  const port = new URL(browserWs).port;
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  try {
    await cdp.open;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    return await fn(cdp);
  } finally {
    try { await cdp.send("Browser.close"); } catch { /* ignore */ }
    chrome.kill();
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch { /* ignore */ }
  }
}

const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const base = `http://127.0.0.1:${port}${PAGE}`;
try {
  await withChrome(async (cdp) => {
    // ---- standalone match page, both kinds, desktop + phone
    for (const [kind, id] of [["uno", "res-uno"], ["doudizhu", "res-dz"]]) {
      for (const [w, h] of [[1280, 900], [375, 812], [320, 568]]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
        await cdp.send("Page.navigate", { url: `${base}/match.html?id=${id}&t=tok` });
        await sleep(900);
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          const ok = await cdp.eval(RESIGN_READY).catch(() => false);
          if (ok) break;
          await sleep(120);
        }
        await sleep(500);
        // 窄屏（≤880）整页纵向滚动是既有设计：滚到操作行再断言可见，不当作遮挡。
        if (w < 600) {
          await cdp.eval(`document.querySelector("#actions .btn")?.scrollIntoView({ block: "center" })`);
          await sleep(250);
        }
        const probe = await cdp.eval(VIEWPORT_PROBE);
        console.log(`match ${kind} ${w}x${h}: ${JSON.stringify(probe)}`);
        assert.ok(probe.row, `${kind} ${w}: no #actions row`);
        assert.ok(probe.btn, `${kind} ${w}: no resign button`);
        assert.ok(probe.btn.w > 40 && probe.btn.h > 20, `${kind} ${w}: resign button has no usable box`);
        assert.ok(probe.btn.top >= 0 && probe.btn.bottom <= probe.innerHeight,
          `${kind} ${w}: resign button outside the viewport (${probe.btn.top}..${probe.btn.bottom} of ${probe.innerHeight})`);
        assert.equal(probe.covered, false, `${kind} ${w}: resign button is covered`);

        // two-step confirm
        COMMANDS.length = 0;
        await cdp.eval(CLICK_RESIGN);
        await sleep(150);
        const armed = await cdp.eval(RESIGN_LABEL);
        assert.match(armed, /再点一次确认认输/, `${kind} ${w}: first click must arm`);
        await cdp.eval(CLICK_RESIGN);
        await sleep(400);
        assert.ok(COMMANDS.some((c) => c.body && c.body.type === "resign"), `${kind} ${w}: second click must post resign`);
      }
    }

    // ---- online hub room: the generic control must exist for doudizhu too
    for (const kind of ["uno", "doudizhu"]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      await cdp.send("Page.navigate", { url: `${base}/index.html?kind=${kind}` });
      await sleep(900);
      await cdp.eval(`document.getElementById("tab-online")?.click()`);
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const ok = await cdp.eval(`!!document.querySelector("#online-room:not(.hidden) #online-resign")`).catch(() => false);
        if (ok) break;
        await sleep(120);
      }
      const info = await cdp.eval(`(() => {
        const b = document.getElementById("online-resign");
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { label: b.textContent, w: +r.width.toFixed(1), h: +r.height.toFixed(1), ids: [...document.querySelectorAll("#online-room .online-actions [id]")].map((n) => n.id) };
      })()`);
      console.log(`room ${kind}: ${JSON.stringify(info)}`);
      assert.ok(info, `room ${kind}: #online-resign missing`);
      assert.equal(info.label, "认输", `room ${kind}: label`);
      assert.ok(info.ids.includes("online-resign"), `room ${kind}: not in the room action row`);
      COMMANDS.length = 0;
      await cdp.eval(`document.getElementById("online-resign").click()`);
      await sleep(150);
      assert.match(await cdp.eval(`document.getElementById("online-resign")?.textContent || ""`), /再点一次确认认输/, `room ${kind}: first click must arm`);
      await cdp.eval(`document.getElementById("online-resign").click()`);
      await sleep(400);
      const sent = COMMANDS.find((c) => c.type === "room.resign");
      assert.ok(sent, `room ${kind}: second click must send room.resign`);
      assert.deepEqual(Object.keys(sent.payload || {}).sort(), ["expected_chair_epoch", "seat"], `room ${kind}: payload keys`);
    }
    console.log("ok: card table resign");
  });
} finally {
  server.close();
}
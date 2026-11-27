/* chrome-cardtable-motion.mjs — real-Chrome probe for the card play animation.
 *
 * Mounts the real games/uno and games/doudizhu modules in a bare page (served from
 * the plugin web root so relative imports/assets resolve), then drives authoritative
 * state deltas and records Element.prototype.animate calls.
 *
 * Checks (per game):
 *   1) first authoritative frame never animates;
 *   2) same state rendered twice never animates twice;
 *   3) a new play animates exactly once, 120–220ms, onto the discard/trick node;
 *   4) hand cards are not clickable until the animation settles;
 *   5) with prefers-reduced-motion the play is instant (no animate at all) and
 *      cards are usable immediately.
 *
 * Run: node tests/chrome-cardtable-motion.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { extname } from "node:path";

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

const HARNESS = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="./app.css">
<link rel="stylesheet" href="./games/doudizhu/table.css">
<link rel="stylesheet" href="./games/uno/table.css">
<style>
  html, body { margin: 0; height: 100%; }
  #hosts { display: flex; gap: 16px; padding: 12px; height: 100%; box-sizing: border-box; }
  #hosts > div { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
</style>
</head><body>
<div id="hosts"><div id="uno-host"></div><div id="dz-host"></div></div>
<script type="module">
  // Record every WAAPI call the modules make (before they mount).
  const calls = [];
  const nativeAnimate = Element.prototype.animate;
  Element.prototype.animate = function (frames, opts) {
    calls.push({ cls: this.className || "", duration: opts && opts.duration, frames: frames && frames.length });
    return nativeAnimate.call(this, frames, opts);
  };
  window.__animCalls = calls;
  const { default: uno } = await import("./games/uno/index.js");
  const { default: dz } = await import("./games/doudizhu/index.js");
  const unoCtl = uno.mount(document.getElementById("uno-host"), {});
  const dzCtl = dz.mount(document.getElementById("dz-host"), {});
  window.__uno = unoCtl;
  window.__dz = dzCtl;
  window.__ready = true;
</script>
</body></html>`;

function commits(url) {
  const { pathname } = new URL(url, "http://localhost");
  const rel = pathname.startsWith(`${PAGE}/`) ? pathname.slice(PAGE.length + 1) : "";
  if (rel === "__motion.html") return Buffer.from(HARNESS);
  if (!rel) return null;
  try {
    return fs.readFileSync(path.join(WEB, rel));
  } catch {
    return null;
  }
}

const server = createServer((req, res) => {
  const body = commits(req.url);
  if (!body) { res.statusCode = 404; res.end(); return; }
  const type = MIME[extname(new URL(req.url, "http://localhost").pathname)];
  if (type) res.setHeader("content-type", type);
  res.end(body);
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

async function withChrome(reduced, fn) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cardtable-motion-"));
  const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--hide-scrollbars", "about:blank"];
  if (reduced) args.splice(1, 0, "--force-prefers-reduced-motion");
  const chrome = spawn(CHROME, args, { stdio: ["ignore", "ignore", "pipe"] });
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

const UNO_SEATS = [{ kind: "human", name: "我", joined: true }, { kind: "ai", name: "搭档", joined: true }];
const DZ_SEATS = [...UNO_SEATS, { kind: "ai", name: "蕾依", joined: true }];
const DZ_HAND = ["S3", "H3", "C3", "S4", "D4", "S5", "H6", "C7", "S8", "D9", "S10", "HJ", "SQ", "DK", "CA", "S2", "BJ"];

const pushUno = (view, opts = { canAct: true, busy: false, over: false, delegated: false }) => `
  (() => {
    const v = ${JSON.stringify(view)};
    window.__uno.update({ id: "u", kind: "uno", me: 0, version: ${JSON.stringify(view.version ?? 1)}, seats: ${JSON.stringify(UNO_SEATS)}, view: v }, ${JSON.stringify(opts)});
  })()`;
const pushDz = (view, opts = { canAct: true, busy: false, over: false, delegated: false }) => `
  (() => {
    const v = ${JSON.stringify(view)};
    window.__dz.update({ id: "d", kind: "doudizhu", me: 0, version: ${JSON.stringify(view.version ?? 1)}, seats: ${JSON.stringify(DZ_SEATS)}, labels: [], status: {}, view: v }, ${JSON.stringify(opts)});
  })()`;

function unoView(over = {}) {
  return {
    players: 2, current: 0, direction: 1, phase: "play",
    top: { card: "G7", color: "G" },
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }],
    counts: [8, 7], hand: ["R5", "R7", "Y3", "Y9", "G5", "B2", "W", "RS"],
    drawn: null, legal: ["play R5"], myTurn: true, you: 0,
    challenge: null, pendingDraw: 0, winner: null, lastMove: "第 1 席打出 G7",
    ...over,
  };
}

function dzView(over = {}) {
  return {
    viewer: 0, you: 0, hand: DZ_HAND.slice(), counts: [17, 17, 17], bottom: null, phase: "play",
    handNo: 1, hands: 1, firstBidder: 0, redeals: 0, bid: 3, bidder: 0, bids: [], landlord: 0, turn: 0,
    trick: null, latest: [null, null, null], recent: [], bombs: 0, multiplier: 2, scores: [0, 0, 0],
    results: [], myTurn: true, legalBids: [], hints: [], canPass: false,
    ...over,
  };
}

const readCalls = `window.__animCalls.map((c) => ({ cls: c.cls, duration: c.duration }))`;
const clearCalls = `window.__animCalls.length = 0`;

async function runCase(cdp, url, reduced) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url });
  await sleep(900);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await cdp.eval("!!window.__ready").catch(() => false)) break;
    await sleep(100);
  }
  assert.ok(await cdp.eval("!!window.__ready"), "harness not ready");
  const out = {};

  // ---- UNO
  await cdp.eval(clearCalls);
  await cdp.eval(pushUno(unoView({ version: 10 })));
  out.unoFirst = await cdp.eval(readCalls);
  await cdp.eval(clearCalls);
  await cdp.eval(pushUno(unoView({ version: 10 }))); // same state twice
  out.unoDup = await cdp.eval(readCalls);
  await cdp.eval(clearCalls);
  await cdp.eval(pushUno(unoView({
    version: 11, current: 1, top: { card: "Y9", color: "Y" }, counts: [7, 7],
    hand: ["R5", "R7", "Y3", "G5", "B2", "W", "RS"], discardTop: [
      { card: "R5", color: "R" }, { card: "G7", color: "G" }, { card: "Y9", color: "Y" },
    ], lastMove: "第 1 席打出 Y9",
  })));
  out.unoPlay = await cdp.eval(readCalls);
  out.unoSettling = await cdp.eval(`(() => ({
    root: document.querySelector("#uno-host .uno-table").dataset.settling,
    disabled: [...document.querySelectorAll("#uno-host .uno-hand-row .uno-card")].every((b) => b.disabled),
  }))()`);
  await sleep(600);
  out.unoAfter = await cdp.eval(`(() => ({
    root: document.querySelector("#uno-host .uno-table").dataset.settling,
    playable: [...document.querySelectorAll("#uno-host .uno-hand-row .uno-card.playable")].length,
    disabled: [...document.querySelectorAll("#uno-host .uno-hand-row .uno-card")].some((b) => b.disabled),
    drawDisabled: document.querySelector("#uno-host .uno-draw")?.disabled,
    topCard: document.querySelector("#uno-host .uno-discard-card.is-top")?.getAttribute("aria-label") || "",
  }))()`);

  // ---- doudizhu
  await cdp.eval(clearCalls);
  // 首帧就带着「桌面有一手」：重连/首次渲染不能把它当成刚出的牌补播。
  await cdp.eval(pushDz(dzView({
    version: 20, turn: 2, myTurn: false, counts: [15, 17, 15],
    trick: { seat: 2, cards: ["S9", "H9"], combo: { type: "pair" }, name: "对 9", n: 2 },
    latest: [null, null, { seat: 2, cards: ["S9", "H9"], name: "对 9" }],
    recent: [{ seat: 2, cards: ["S9", "H9"], name: "对 9" }], canPass: true, hints: [],
  })));
  out.dzFirst = await cdp.eval(readCalls);
  await cdp.eval(clearCalls);
  await cdp.eval(pushDz(dzView({
    version: 20, turn: 2, myTurn: false, counts: [15, 17, 15],
    trick: { seat: 2, cards: ["S9", "H9"], combo: { type: "pair" }, name: "对 9", n: 2 },
    latest: [null, null, { seat: 2, cards: ["S9", "H9"], name: "对 9" }],
    recent: [{ seat: 2, cards: ["S9", "H9"], name: "对 9" }], canPass: true, hints: [],
  })));
  out.dzDup = await cdp.eval(readCalls);
  await cdp.eval(clearCalls);
  await cdp.eval(pushDz(dzView({
    version: 21, turn: 1, myTurn: false, counts: [15, 17, 17], hand: DZ_HAND.slice(0, 15),
    trick: { seat: 1, cards: ["S5", "H6"], combo: { type: "pair" }, name: "对 5", n: 2 },
    latest: [null, { seat: 1, cards: ["S5", "H6"], name: "对 5" }, null],
    recent: [{ seat: 1, cards: ["S5", "H6"], name: "对 5" }], canPass: true, hints: [],
  })));
  out.dzPlay = await cdp.eval(readCalls);
  await sleep(600);
  out.dzAfter = await cdp.eval(`(() => ({
    root: document.querySelector("#dz-host .dz-table").dataset.settling,
    cards: document.querySelectorAll("#dz-host .dz-trick-cards .dz-card").length,
    disabled: [...document.querySelectorAll("#dz-host .dz-hand-row .dz-card")].some((b) => b.disabled),
    passDisabled: document.querySelector("#dz-host .dz-pass")?.disabled,
  }))()`);
  out.reduced = reduced;
  return out;
}

const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const url = `http://127.0.0.1:${port}${PAGE}/__motion.html`;
try {
  const normal = await withChrome(false, (cdp) => runCase(cdp, url, false));
  console.log("normal:", JSON.stringify(normal, null, 1));
  assert.equal(normal.unoFirst.length, 0, "UNO first frame must not animate");
  assert.equal(normal.unoDup.length, 0, "UNO duplicate state must not animate");
  assert.equal(normal.unoPlay.length, 1, "UNO plays exactly one animation");
  assert.ok(normal.unoPlay[0].duration >= 120 && normal.unoPlay[0].duration <= 220, `UNO duration ${normal.unoPlay[0].duration}`);
  assert.match(normal.unoPlay[0].cls, /uno-discard-card is-top/, "UNO animates the new discard top");
  assert.equal(normal.unoSettling.root, "1", "UNO locks the hand while settling");
  assert.ok(normal.unoSettling.disabled, "UNO hand is disabled while settling");
  assert.equal(normal.unoAfter.root, "", "UNO unlocks after settle");
  assert.equal(normal.unoAfter.drawDisabled, false, "UNO restores the draw button after settle");
  assert.match(normal.unoAfter.topCard, /黄/, "UNO top card updated");

  assert.equal(normal.dzFirst.length, 0, "doudizhu first frame must not animate");
  assert.equal(normal.dzDup.length, 0, "doudizhu duplicate state must not animate");
  assert.equal(normal.dzPlay.length, 1, "doudizhu plays exactly one animation");
  assert.ok(normal.dzPlay[0].duration >= 120 && normal.dzPlay[0].duration <= 220, `dz duration ${normal.dzPlay[0].duration}`);
  assert.match(normal.dzPlay[0].cls, /dz-trick-cards/, "doudizhu animates the trick group");
  assert.equal(normal.dzAfter.root, "", "doudizhu unlocks after settle");
  assert.equal(normal.dzAfter.passDisabled, false, "doudizhu restores the pass button after settle");
  assert.equal(normal.dzAfter.cards, 2, "doudizhu trick shows the played pair");

  const reduced = await withChrome(true, (cdp) => runCase(cdp, url, true));
  console.log("reduced:", JSON.stringify(reduced, null, 1));
  assert.equal(reduced.unoPlay.length, 0, "UNO reduced motion must be instant");
  assert.equal(reduced.dzPlay.length, 0, "doudizhu reduced motion must be instant");
  assert.notEqual(reduced.unoSettling.root, "1", "UNO reduced motion must not lock the hand");
  assert.match(reduced.unoAfter.topCard, /黄/, "UNO reduced motion still updates instantly");
  console.log("ok: card play animation");
} finally {
  server.close();
}

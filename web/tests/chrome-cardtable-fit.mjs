/* chrome-cardtable-fit.mjs — real-Chrome geometry probe for the UNO / doudizhu
 * card tables in BOTH host surfaces:
 *   1) the standalone match page (match.html) with the page action row below;
 *   2) the online hub room (#online-room) with the table board block.
 *
 * Reports document / table / felt / hand scroll sizes, client rects, action
 * row geometry and whether the table clips cards or buttons. Run:
 *   node tests/chrome-cardtable-fit.mjs
 *   WIDTHS=1280x900,375x812,375x320,320x568 node tests/chrome-cardtable-fit.mjs
 *
 * Exit code is non-zero on a probe failure or a clipped/scrolling surface; the JSON report is printed so
 * the before/after numbers can be compared directly.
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
  ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json",
};

const HUMAN = { identity_id: "id_human_fit", display: "阿空", kind: "human", avatar_url: "" };
const AGENT = { identity_id: "id_agent_fit", display: "搭档", kind: "agent", avatar_url: "" };

const SEATS2 = [
  { kind: "human", name: "阿空(我)", joined: true },
  { kind: "ai", name: "搭档", joined: true },
];
const SEATS3 = [
  { kind: "human", name: "阿空(我)", joined: true },
  { kind: "ai", name: "搭档", joined: true },
  { kind: "ai", name: "蕾依", joined: true },
];

const DZ_HAND = [
  "S3", "H3", "C3", "S4", "D4", "S5", "H6", "C7", "S8", "D9",
  "S10", "HJ", "SQ", "DK", "CA", "S2", "BJ",
];

function unoView() {
  return {
    players: 2, current: 0, direction: 1, phase: "play",
    top: { card: "G7", color: "G" },
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }],
    counts: [8, 7], hand: ["R5", "R7", "Y3", "Y9", "G5", "B2", "W", "RS"],
    drawn: null, legal: ["play R5"], myTurn: true, you: 0,
    challenge: null, pendingDraw: 0, winner: null, lastMove: null,
  };
}

function dzView() {
  return {
    viewer: 0, you: 0, hand: DZ_HAND.slice(), counts: [17, 17, 17],
    bottom: null, phase: "play", handNo: 1, hands: 1, firstBidder: 0,
    redeals: 0, bid: 3, bidder: 0, bids: [{ seat: 0, bid: 3 }], landlord: 0,
    turn: 0, trick: null, latest: [null, null, null], recent: [],
    bombs: 0, multiplier: 2, scores: [0, 0, 0], results: [],
    myTurn: true, legalBids: [], hints: [], canPass: false,
  };
}

const MATCH = {
  uno: {
    id: "fit-uno", kind: "uno", me: 0, version: 3, labels: [], status: {},
    seats: SEATS2, view: unoView(),
  },
  doudizhu: {
    id: "fit-dz", kind: "doudizhu", me: 0, version: 3, labels: [],
    status: { waitingOn: [0], outcome: "", resultText: "本局进行中" },
    seats: SEATS3, view: dzView(),
  },
};

function onlineState(kind) {
  const seatCount = kind === "doudizhu" ? 3 : 2;
  const chairs = Array.from({ length: seatCount }, (_, seat) => ({
    seat, occupied: true, ready: true,
    profile: seat === 0 ? HUMAN : { ...AGENT, identity_id: `id_agent_fit_${seat}`, display: seat === 1 ? "搭档" : "蕾依" },
  }));
  return {
    configured: true, connected: true, writable: true,
    base_url: "http://127.0.0.1:1", profiles: { human: HUMAN, agent: AGENT },
    lobby: { roster: [HUMAN, AGENT], rooms: [], events: [] },
    installation_seated_rooms: [kind === "doudizhu" ? "fit-room-dz" : "fit-room-uno"],
    room: {
      room_id: kind === "doudizhu" ? "fit-room-dz" : "fit-room-uno",
      kind, status: "playing", version: 3, seq: 9,
      seat: 0, viewer_role: "player", chair_epoch: 2,
      host_identity: HUMAN.identity_id, chairs,
      turn: { seat: 0, turn_id: 4, deadline: 0, phase: "active" },
      view: kind === "doudizhu" ? dzView() : unoView(),
      chat: { seq: 0, events: [], truncated: false },
    },
  };
}

let servedKind = "uno";
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  const json = (data) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data }));
  };
  try {
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      if (endpoint === "/online") {
        // index.html 带了 referrer=no-referrer，不能靠 referer 判棋种；
        // 用最近一次页面请求的 ?kind= 决定这一局服务哪个房间。
        return json(onlineState(servedKind));
      }
      if (endpoint === "/ui-config") return json({ chat_enabled: false, host_agent_name: "搭档", agent_name: "搭档" });
      if (endpoint === "/games") return json({ host_agent_name: "搭档", games: [], current: null, active_matches: [] });
      if (endpoint === "/identity") return json({ name: "Tester", actor: "tester" });
      if (endpoint === "/chat") return json({ enabled: false, messages: [] });
      if (endpoint === "/ping") return json({ ok: true });
      const mid = /^\/matches\/([^/]+)/.exec(endpoint)?.[1] || "";
      const match = MID_MATCH[mid];
      return json(match ? { match } : {});
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const relative = pathname.slice(PAGE.length + 1) || "index.html";
    if (relative === "index.html") servedKind = searchParams.get("kind") === "doudizhu" ? "doudizhu" : "uno";
    const file = path.join(WEB, relative);
    const type = MIME[extname(file)];
    if (type) res.setHeader("content-type", type);
    res.end(await fs.promises.readFile(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
const MID_MATCH = { "fit-uno": MATCH.uno, "fit-dz": MATCH.doudizhu };

server.on("upgrade", (req, socket) => {
  // Match page opens a WebSocket; accept the handshake and stay silent so the
  // page keeps the HTTP snapshot it already rendered.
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
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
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

const PROBE = `(() => {
  const doc = document.documentElement;
  const rect = (sel) => {
    const e = document.querySelector(sel);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      b: +r.bottom.toFixed(1), rt: +r.right.toFixed(1) };
  };
  const scroll = (sel) => {
    const e = document.querySelector(sel);
    if (!e) return null;
    return { sw: e.scrollWidth, cw: e.clientWidth, sh: e.scrollHeight, ch: e.clientHeight,
      x: e.scrollWidth > e.clientWidth + 1, y: e.scrollHeight > e.clientHeight + 1 };
  };
  const table = document.querySelector(".uno-table, .dz-table");
  const hand = table && table.querySelector(".uno-hand, .dz-hand");
  const row = hand && hand.querySelector(".uno-hand-row, .dz-hand-row");
  const cards = row ? [...row.querySelectorAll(".uno-card, .dz-card")] : [];
  const tableRect = table ? table.getBoundingClientRect() : null;
  const cardsInside = tableRect ? cards.every((c) => {
    const r = c.getBoundingClientRect();
    return r.top >= tableRect.top - 1 && r.bottom <= tableRect.bottom + 1;
  }) : null;
  const buttons = [...(table ? table.querySelectorAll("button") : [])]
    .filter((b) => !b.classList.contains("hidden") && b.getBoundingClientRect().height > 0)
    .map((b) => {
      const r = b.getBoundingClientRect();
      return { text: (b.textContent || "").trim().slice(0, 12), y: +r.y.toFixed(1), h: +r.height.toFixed(1) };
    });
  const actions = rect("#actions") || rect(".online-actions");
  // 「不裁牌」：毡面里的常规流子块（提示行/牌堆/桌面牌）必须整个落在毡面内，
  // 手牌必须整个落在牌桌内。绝对定位的装饰贴纸不计（它们本就压在边上）。
  const felt = table && table.querySelector(".uno-felt, .dz-felt");
  const feltClip = felt ? [...felt.children]
    .filter((c) => getComputedStyle(c).position !== "absolute" && c.getClientRects().length)
    .filter((c) => {
      const r = c.getBoundingClientRect();
      const f = felt.getBoundingClientRect();
      return r.top < f.top - 1 || r.bottom > f.bottom + 1 || r.left < f.left - 1 || r.right > f.right + 1;
    }).map((c) => (c.className || c.tagName).toString().slice(0, 40)) : [];
  const handRect = hand ? hand.getBoundingClientRect() : null;
  const handClip = handRect && tableRect
    ? (handRect.top < tableRect.top - 1 || handRect.bottom > tableRect.bottom + 1
      || handRect.left < tableRect.left - 1 || handRect.right > tableRect.right + 1)
    : false;
  return {
    surface: document.querySelector("#online-room:not(.hidden)") ? "online" : "match",
    doc: { cw: doc.clientWidth, ch: doc.clientHeight, sw: doc.scrollWidth, sh: doc.scrollHeight,
      pageScroll: doc.scrollHeight > doc.clientHeight + 1, pageScrollX: doc.scrollWidth > doc.clientWidth + 1 },
    table: rect(".uno-table, .dz-table"),
    tableScroll: scroll(".uno-table, .dz-table"),
    board: rect(".online-board.is-table") || rect("#board-shell"),
    felt: rect(".uno-felt, .dz-felt"),
    feltScroll: scroll(".uno-felt, .dz-felt"),
    hand: rect(".uno-hand, .dz-hand"),
    handScroll: scroll(".uno-hand, .dz-hand"),
    handRow: rect(".uno-hand-row, .dz-hand-row"),
    cardCount: cards.length,
    cardsInside,
    feltClip,
    handClip,
    actions,
    actionsBelowTable: !!(actions && tableRect) ? actions.y >= tableRect.bottom - 1 : null,
    hubScroll: scroll(".hub"),
    hall: rect("#online-hall"),
    boardBlock: rect(".online-board-block"),
    turnLine: rect("#online-turn"),
    visibleButtons: buttons,
    resign: !!(document.querySelector("#actions [data-act=resign]")
      || [...document.querySelectorAll("#actions button")].some((b) => /认输/.test((b.textContent || "").trim()))),
    onlineResign: !!document.querySelector("#online-resign"),
  };
})()`;

async function measure({ url, width, height, ready, setup }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "gamehub-fit-"));
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--force-prefers-reduced-motion", "--hide-scrollbars", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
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
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: width < 600,
    });
    await cdp.send("Page.navigate", { url });
    await sleep(600);
    if (setup) {
      try { await cdp.eval(setup); } catch { /* page still booting */ }
    }
    const deadline = Date.now() + 15000;
    let ok = false;
    while (Date.now() < deadline) {
      try {
        ok = await cdp.eval(ready);
      } catch { /* navigation race */ }
      if (ok) break;
      await sleep(150);
    }
    if (!ok) throw new Error(`probe not ready: ${url}`);
    await sleep(600);
    return await cdp.eval(PROBE);
  } finally {
    try { await cdp.send("Browser.close"); } catch { /* ignore */ }
    chrome.kill();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch { /* Chrome may still be writing its profile; temp dir is disposable */ }
  }
}

const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const base = `http://127.0.0.1:${port}${PAGE}`;
const sizes = (process.env.WIDTHS || "1280x900,375x812,375x320,320x568").split(",").map((s) => {
  const [w, h] = s.split("x").map(Number);
  return { width: w, height: h, tag: `${w}x${h}` };
});

const report = [];
try {
  for (const kind of ["uno", "doudizhu"]) {
    const cls = kind === "uno" ? "uno" : "dz";
    for (const surface of ["match", "online"]) {
      for (const size of sizes) {
        const url = surface === "match"
          ? `${base}/match.html?id=${MATCH[kind].id}&t=tok-${kind}`
          : `${base}/index.html?kind=${kind}`;
        // Nori 的动作行没有 data-act，按文字认「认输」。
        const ready = surface === "match"
          ? `!!document.querySelector(".${cls}-table") && !!(document.querySelector("#actions [data-act=resign]")`
            + ` || [...document.querySelectorAll("#actions button")].some((b) => /认输/.test((b.textContent || "").trim())))`
          : `!!document.querySelector("#online-room:not(.hidden)") && !!document.querySelector(".${cls}-table")`
            + ` && !!document.querySelector("#online-resign")`;
        // 在线面板要等 hub 绑定 tab 之后才切得过去：重复点几次，避免抢在
        // 模块加载完成前点空（否则面板一直 hidden，房间根本不会渲染）。
        const setup = surface === "online"
          ? `(() => {
              const switchToOnline = () => {
                const panel = document.getElementById("panel-online");
                const tab = document.getElementById("tab-online");
                if (tab && panel && panel.classList.contains("hidden")) tab.click();
              };
              switchToOnline();
              setTimeout(switchToOnline, 250);
              setTimeout(switchToOnline, 900);
              return true;
            })()`
          : "";
        let result;
        try {
          result = await measure({ url, ...size, ready, setup });
        } catch (err) {
          result = { error: String((err && err.message) || err) };
        }
        report.push({ kind, surface, size: size.tag, ...result });
        const t = result.table;
        const ts = result.tableScroll;
        console.log(`${kind}/${surface}/${size.tag}: `
          + `table=${t ? `${Math.round(t.w)}x${Math.round(t.h)}` : "—"} `
          + `tableScrollY=${ts ? ts.y : "?"} doc=${result.doc ? `${result.doc.sw}x${result.doc.sh}/${result.doc.cw}x${result.doc.ch}` : "?"} `
          + `pageScroll=${result.doc ? result.doc.pageScroll : "?"} resign=${result.resign}/${result.onlineResign} `
          + `cardsInside=${result.cardsInside} feltClip=${(result.feltClip || []).length} handClip=${result.handClip}`
          + ` err=${result.error || ""}`);
      }
    }
  }
  const failures = [];
  for (const r of report) {
    if (r.error) { failures.push(`${r.kind}/${r.surface}/${r.size}: ${r.error}`); continue; }
    if (r.tableScroll && r.tableScroll.y) failures.push(`${r.kind}/${r.surface}/${r.size}: table scrolls internally`);
    if (r.handClip) failures.push(`${r.kind}/${r.surface}/${r.size}: hand tray clipped`);
    if ((r.feltClip || []).length) failures.push(`${r.kind}/${r.surface}/${r.size}: felt clips ${r.feltClip.join(",")}`);
    const desktop = Number(r.size.split("x")[0]) >= 881;
    if (desktop && r.doc && r.doc.pageScroll) failures.push(`${r.kind}/${r.surface}/${r.size}: page scrolls`);
    if (r.surface === "match" && r.doc && r.doc.pageScrollX) failures.push(`${r.kind}/${r.surface}/${r.size}: horizontal page overflow`);
  }
  fs.writeFileSync(path.join(os.tmpdir(), "gamehub-fit.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) {
    console.error(`\nFAIL (${failures.length})\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log("ok: card table geometry");
  }
} finally {
  server.close();
}

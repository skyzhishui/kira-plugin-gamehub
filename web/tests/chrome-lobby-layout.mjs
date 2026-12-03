/* Focused Chrome lobby-layout probe (Kira): the online lobby slot must keep the
 * Nori hierarchy — exactly the three roster / rooms / chat blocks — while the
 * own-AI room controls live in the online drawer above. Runs the real page at
 * the production route with a controllable mock snapshot, measures desktop and
 * true 375 / 320 CSS widths via CDP, checks interactive controls are not
 * clipped, and writes screenshots + geometry under tests/out/.
 *
 * Run: cd web && node tests/chrome-lobby-layout.mjs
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
const state = {
  configured: true, connected: true, writable: true,
  profiles: { human: HUMAN, agent: AGENT },
  lobby: {
    roster: [HUMAN, AGENT],
    rooms: [{ room_id: "lobby-room-1", kind: "uno", status: "waiting", capacity: 2, count: 1, joinable: true }],
    events: [],
  },
  room: null,
  agent_room: { id: "agent-room-1", kind: "uno", status: "waiting", owned: true, ready: false, can_start: false },
  spectator_room: null,
  installation_seated_rooms: [],
};

const chatLines = Array.from({ length: 24 }, (_, i) => ({
  id: `m-${i + 1}`, msg_id: `m-${i + 1}`, role: i % 3 === 0 ? "agent" : "player",
  sender: i % 3 === 0 ? AGENT.display : HUMAN.display,
  uid: i % 3 === 0 ? AGENT.identity_id : HUMAN.identity_id,
  text: `大厅消息 ${i + 1}：用来撑出内部滚动`,
  ts: Date.now() - (24 - i) * 30_000, mine: i % 3 !== 0,
}));

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname === `${API}/online/chat/history`) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data: {
        lines: chatLines, cursor: { epoch: "layout", offset: chatLines.length },
        window: 50, scope: "lobby",
      } }));
      return;
    }
    if (pathname === `${API}/online/chat/ws`) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (pathname.startsWith(`${API}/`)) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data: state }));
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

async function measure(width, height) {
  const profile = mkdtempSync(`${tmpdir()}/gamehub-lobby-`);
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${PAGE}/index.html` });
    await loaded;
    // Wait for the module boot (state label leaves 未连接) before clicking the tab;
    // otherwise the static DOM exists but the tab handler is not bound yet.
    await waitFor(cdp, "online module boot",
      `(() => { const s = document.getElementById("online-state"); return !!s && !/未连接/.test(s.textContent); })()`);
    await cdp.eval(`document.getElementById("online").open = true; document.getElementById("tab-online").click(); true`);
    await waitFor(cdp, "online panel visible",
      `!document.getElementById("panel-online").classList.contains("hidden")`);
    await waitFor(cdp, "lobby blocks + own-AI drawer",
      `document.querySelectorAll("#online-lobby > .hall-block").length === 3
        && !!document.querySelector("#online-agent-room > *")`);
    // 等页面入场/视图切换的过渡结束再量宽度；否则会读到 1020→1440 的中间帧。
    await sleep(400);

    const snapExpr = `(() => {
      const q = (sel) => document.querySelector(sel);
      const rect = (node) => {
        const e = typeof node === "string" ? q(node) : node;
        if (!e) return null;
        const b = e.getBoundingClientRect();
        return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
      };
      const blocks = [...document.querySelectorAll("#online-lobby > .hall-block")];
      const controls = [...document.querySelectorAll("#panel-online button:not(.hidden), #panel-online [role=button]:not(.hidden), #online-body button:not(.hidden)")]
        .filter((e) => e.getClientRects().length);
      return {
        viewport: {
          iw: innerWidth, ih: innerHeight,
          cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight,
          sw: document.documentElement.scrollWidth,
        },
        blocks: blocks.map((e) => ({
          cls: e.className,
          title: (e.querySelector(".block-head h3")?.textContent || "").trim(),
          rect: rect(e),
          scrollable: !!e.querySelector(e.classList.contains("chat") ? ".online-chat, .block-body" : ".block-body"),
        })),
        direct: [...document.querySelectorAll("#online-lobby > *")].map((e) => e.className),
        lobbyRect: rect("#online-lobby"),
        hallRect: rect("#online-hall"),
        // 桌面吃满一屏的几何：main.hub 不滚、聊天列表自己滚、卡片和 lobby 同高。
        hub: (() => {
          const h = q("main.hub");
          return h ? { ch: h.clientHeight, sh: h.scrollHeight } : null;
        })(),
        chatScroll: (() => {
          const c = q("#lobby-chat");
          return c ? { ch: c.clientHeight, sh: c.scrollHeight, oy: getComputedStyle(c).overflowY } : null;
        })(),
        chatComposer: rect("#online-lobby .chat .online-compose"),
        blockBodies: [...document.querySelectorAll("#online-lobby .block-body")]
          .map((b) => ({ ch: b.clientHeight, sh: b.scrollHeight, oy: getComputedStyle(b).overflowY })),
        agentInLobby: !!q("#online-lobby #online-agent-room") || !!q("#online-lobby .agent-panel"),
        agentInDrawer: !!q("#online-body #online-agent-room"),
        agentVisible: (() => {
          const slot = q("#online-agent-room");
          return !!slot && !slot.classList.contains("hidden") && slot.getBoundingClientRect().height > 0;
        })(),
        agentRect: rect("#online-agent-room"),
        agentText: (q("#online-agent-room")?.innerText || "").trim().slice(0, 80),
        drawerOrder: ["online-profiles", "online-agent-room", "online-summary"]
          .filter((id) => document.getElementById(id))
          .sort((a, b) => (document.getElementById(a).compareDocumentPosition(document.getElementById(b))
            & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)),
        controls: controls.map((e) => ({
          id: e.id || "", tag: e.tagName, text: (e.textContent || "").trim().slice(0, 24),
          rect: rect(e), disabled: !!e.disabled,
        })),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    })()`;

    // 展开抽屉只为了检查 own-AI 控件；满屏几何必须在默认（抽屉收起）状态量，
    // 否则展开的 hero 抽屉把页面撑高，hall 永远落不进一屏。
    const snapshot = await cdp.eval(snapExpr);
    await cdp.eval(`document.getElementById("online").open = false; true`);
    await sleep(400);
    const closed = await cdp.eval(snapExpr);

    // Screenshot evidence: the three-block lobby, then the own-AI drawer.
    await cdp.eval(`document.getElementById("online-lobby").scrollIntoView({ block: "start" }); true`);
    await sleep(120);
    const lobbyShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `lobby-${HOST_TAG}-${width}.png`), Buffer.from(lobbyShot.data, "base64"));
    await cdp.eval(`document.getElementById("online").open = true; true`);
    await sleep(120);
    await cdp.eval(`document.getElementById("online").scrollIntoView({ block: "start" }); true`);
    await sleep(120);
    const drawerShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `lobby-agent-${HOST_TAG}-${width}.png`), Buffer.from(drawerShot.data, "base64"));

    await writeFile(join(OUT, `lobby-${HOST_TAG}-${width}.json`), `${JSON.stringify({ width, height, ...snapshot, closed }, null, 2)}\n`);
    return { ...snapshot, closed };
  } finally {
    // Closing the browser would often drop the CDP response; close the socket
    // and stop the process instead so the fixture cannot hang in finally.
    try { cdp.ws.close(); } catch { /* ignore */ }
    chrome.kill();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

try {
  const results = [];
  for (const [width, height] of [[1280, 900], [1440, 1000], [1920, 1200], [1024, 800], [390, 844], [375, 812], [320, 720]]) {
    const result = await measure(width, height);
    const label = `${HOST_TAG} ${width}px`;

    assert.equal(result.blocks.length, 3, `${label}: lobby must contain exactly 3 blocks: ${JSON.stringify(result)}`);
    assert.equal(result.direct.length, 3, `${label}: no extra direct child in lobby: ${JSON.stringify(result.direct)}`);
    const [roster, rooms, chat] = result.blocks;
    assert.match(roster.cls, /\broster-block\b/, `${label}: first block is roster`);
    assert.match(rooms.cls, /\brooms-block\b/, `${label}: second block is rooms`);
    assert.match(chat.cls, /\bchat\b/, `${label}: third block is chat`);
    assert.deepEqual(result.blocks.map((b) => b.title), ["在线成员", "房间", "大厅聊天"], `${label}: titles`);
    assert.ok(result.blocks.every((b) => b.scrollable), `${label}: each block keeps its own scroll body`);

    // Own-AI controls live in the online drawer, never inside the lobby grid.
    assert.equal(result.agentInLobby, false, `${label}: own-AI panel must not be in the lobby`);
    assert.equal(result.agentInDrawer, true, `${label}: own-AI panel must be inside #online-body`);
    assert.equal(result.agentVisible, true, `${label}: own-AI panel must be visible with content`);
    assert.ok(result.agentRect && result.agentRect.h > 0, `${label}: own-AI panel has height`);
    assert.match(result.agentText, /AI/, `${label}: own-AI panel names the AI`);
    assert.deepEqual(result.drawerOrder, ["online-profiles", "online-agent-room", "online-summary"],
      `${label}: drawer hierarchy is profiles -> own-AI panel -> summary`);

    // Desktop: one row with the chat column widest (Nori 1 / 1.2 / 1.9 ratio).
    // Narrow: a single stack in roster / rooms / chat order.
    const geo = result.closed;
    const [gRoster, gRooms, gChat] = geo.blocks;
    if (width >= 1041) {
      const tops = geo.blocks.map((b) => Math.round(b.rect.y));
      assert.equal(new Set(tops).size, 1, `${label}: three blocks share one row`);
      assert.ok(gChat.rect.w > gRooms.rect.w && gRooms.rect.w > gRoster.rect.w,
        `${label}: column ratios must be chat > rooms > roster`);
      // Nori reference: 1fr / 1.2fr / 1.9fr inside the three-column lobby.
      const total = gRoster.rect.w + gRooms.rect.w + gChat.rect.w;
      const ratios = [gRoster.rect.w, gRooms.rect.w, gChat.rect.w].map((w) => w / total);
      [0.2439, 0.2927, 0.4634].forEach((expected, i) => {
        assert.ok(Math.abs(ratios[i] - expected) < 0.012,
          `${label}: column ${i} ratio ${ratios[i].toFixed(4)} must match Nori ${expected}`);
      });
      // 桌面吃满一屏：大厅底部只留 .hub 的 24px 内边距，main.hub 不长滚动条；
      // 三列卡片拉伸到同一行高，聊天列表在卡片内部滚动、发送区仍在底部。
      const gap = geo.viewport.ih - (geo.hallRect.y + geo.hallRect.h);
      assert.ok(gap >= 16 && gap <= 30,
        `${label}: hall bottom should sit one page padding above the fold (gap ${gap.toFixed(1)}px)`);
      assert.ok(geo.hub && geo.hub.sh <= geo.hub.ch + 1,
        `${label}: lobby must fit one screen without a hub scrollbar (${JSON.stringify(geo.hub)})`);
      assert.ok(geo.lobbyRect.h >= 300, `${label}: lobby should stretch to the viewport`);
      for (const block of geo.blocks) {
        assert.ok(Math.abs(block.rect.h - geo.lobbyRect.h) <= 1.5,
          `${label}: ${block.title} should stretch with the grid row (${block.rect.h} vs ${geo.lobbyRect.h})`);
      }
      assert.ok(geo.chatScroll && geo.chatScroll.oy === "auto" && geo.chatScroll.ch > 150,
        `${label}: chat list must own the scroll box (${JSON.stringify(geo.chatScroll)})`);
      assert.ok(geo.chatScroll.sh > geo.chatScroll.ch,
        `${label}: seeded chat must overflow inside the card (${JSON.stringify(geo.chatScroll)})`);
      const chatCard = geo.blocks[2].rect;
      assert.ok(geo.chatComposer && geo.chatComposer.y > chatCard.y + chatCard.h / 2
        && geo.chatComposer.y + geo.chatComposer.h <= chatCard.y + chatCard.h + 1,
        `${label}: composer stays pinned at the bottom of the chat card (${JSON.stringify(geo.chatComposer)})`);
      assert.ok(geo.blockBodies.every((b) => b.ch > 40 && b.oy === "auto"),
        `${label}: roster/rooms bodies keep internal scrolling (${JSON.stringify(geo.blockBodies)})`);
    } else if (width > 720) {
      // 721–1040：两列，聊天整行落到名册/房间下面（维持原样，不做满屏拉伸）。
      assert.ok(Math.abs(gRoster.rect.y - gRooms.rect.y) <= 1 && gChat.rect.y > gRoster.rect.y,
        `${label}: the 2-column breakpoint keeps roster/rooms side by side with chat below`);
      assert.ok(geo.blocks.every((b) => b.rect.w <= geo.lobbyRect.w + 1),
        `${label}: blocks stay inside the lobby column`);
    } else {
      assert.ok(gRoster.rect.y < gRooms.rect.y && gRooms.rect.y < gChat.rect.y,
        `${label}: narrow lobby stacks roster / rooms / chat`);
      assert.ok(geo.blocks.every((b) => b.rect.w <= geo.lobbyRect.w + 1),
        `${label}: blocks stay inside the lobby column`);
    }

    // No hidden/clipped interactive controls, and no horizontal page overflow.
    assert.equal(result.overflow, false, `${label}: horizontal overflow (drawer open)`);
    assert.equal(geo.overflow, false, `${label}: horizontal overflow`);
    for (const control of [...result.controls, ...geo.controls]) {
      assert.ok(control.rect.h > 0 && control.rect.w > 0, `${label}: clipped control ${control.id || control.text}`);
      assert.ok(control.rect.x >= -0.6, `${label}: control off-screen left ${control.id || control.text}`);
      assert.ok(control.rect.x + control.rect.w <= result.viewport.cw + 0.6,
        `${label}: control clipped right ${control.id || control.text} (${JSON.stringify(control.rect)})`);
    }

    // Keep the core geometry for desktop/narrow comparison in the report.
    results.push({ width, height, ...result });
  }

  // Desktop vs narrow hierarchy: same block order, only the flow changes.
  const desktop = results.find((r) => r.width === 1280);
  const narrow = results.find((r) => r.width === 390);
  assert.ok(desktop && narrow, "expected the 1280 and 390 measurements");
  assert.deepEqual(narrow.closed.blocks.map((b) => b.title), desktop.closed.blocks.map((b) => b.title),
    "narrow view keeps the roster / rooms / chat order");
  assert.ok(narrow.closed.blocks[0].rect.y !== narrow.closed.blocks[1].rect.y, "narrow view stacks the blocks");

  console.log(JSON.stringify({
    ok: true,
    tag: HOST_TAG,
    out: OUT,
    viewports: results.map((r) => ({ width: r.width, viewport: r.viewport })),
    checks: results.map((r) => ({
      width: r.width,
      hall: r.closed.hallRect,
      lobby: r.closed.lobbyRect,
      gapBelow: +(r.closed.viewport.ih - (r.closed.hallRect.y + r.closed.hallRect.h)).toFixed(1),
      hub: r.closed.hub,
      chatScroll: r.closed.chatScroll,
      blocks: r.closed.blocks.map((b) => ({ cls: b.cls, title: b.title, rect: b.rect })),
      agentInDrawer: r.agentInDrawer,
      agentInLobby: r.agentInLobby,
      agentRect: r.agentRect,
      controls: r.controls.length,
      overflow: r.overflow,
    })),
  }, null, 2));
} finally {
  server.close();
}

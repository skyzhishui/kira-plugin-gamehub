// Online lobby smoke test. Run with: node tests/chrome-online.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const CHROME = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find((candidate) => candidate && existsSync(candidate));
const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub/";
const HOST_TOKEN = "mock-host-jwt";
const ONLINE_TOKEN = "mock-fixed-token-0000000000000000000000000000000000";
const ROOM = "gm3k5m7p4r2tqv6x";
const SIZE = 15;
const CENTER = 7 * SIZE + 7;
const HUMAN = {
  identity_id: "id_human_4f2a91c8", display: "阿空", kind: "human",
  avatar_url: "/v1/avatars/id_human_4f2a91c8/0123456789abcdef",
};
const AGENT = {
  identity_id: "id_agent_91c84f2a", display: "诺里", kind: "agent",
  avatar_url: "/v1/avatars/id_agent_91c84f2a/89abcdef01234567",
};
const OUTSIDER = { identity_id: "id_peer_7c1e2d3f", display: "访客", kind: "human" };
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGO4UdtzEgAGvQKrqd1pXgAAAABJRU5ErkJggg==",
  "base64"
);
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2",
};

async function readBody(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

async function createMock() {
  let connected = false;
  // Saved credentials exist only after enrollment; unlike the server origin.
  let enrolled = false;
  // `active` = the connection task has started (may still be reconnecting);
  // `connected` = the lobby is actually ready.
  let active = false;
  // Startup preference for saved credentials; default off (no implicit login).
  let autoLogin = false;
  // Read-only deployment simulation via /__mock/online?writable=0.
  let writable = true;
  // endpoint → { status, times }: one-shot action failures for UI tests.
  const failures = new Map();
  let room = null;
  const roster = [];
  const moves = [];
  const historyRequests = [];
  const moveRequests = [];
  const avatarPublishes = [];
  // 发布成功后权威给主 AI 一个版本化 PNG 地址（与真实实现同形状）。
  let agentAvatarUrl = AGENT.avatar_url;
  let personaAvailable = true;
  let lobbySeq = 3;
  // Authority msg_id shape is `m-` + 16 URL-safe chars (chat_reference validates it).
  const mid = (n) => `m-${String(n).padStart(16, "0")}`;
  const lobbyEvents = [
    { msg_id: mid(1), seq: 1, ts: 1764000000, sender: HUMAN, text: "有人来一盘吗" },
    {
      // AI 出站同时带 @ 与引用：任何发送者都要按权威字段渲染。
      msg_id: mid(2), seq: 2, ts: 1764000060, sender: AGENT, text: "我先摆好棋盘了 @阿空",
      mentions: [{ identity_id: HUMAN.identity_id, display: HUMAN.display }],
      quote: { seq: 1, msg_id: mid(1), excerpt: "有人来一盘吗" },
    },
    {
      msg_id: mid(3), seq: 3, ts: 1764000120, sender: OUTSIDER, text: "这手我记一下",
      quote: { seq: 1, msg_id: mid(1), excerpt: "有人来一盘吗" },
    },
    {
      // 引用目标已不在窗口：只展示权威摘录，不能因此塌布局或变成假跳转。
      msg_id: mid(4), seq: 4, ts: 1764000180, sender: AGENT,
      text: "刚才那手我记下了",
      quote: { seq: 99, msg_id: mid(99), excerpt: "更早的一条记录" },
    },
    // 再补几行，让消息区在桌面/窄屏都必然超出可视高度（滚动条与保位断言用）。
    ...["再来一盘？", "我先想想", "这手有点难", "别急，慢慢来", "那我先走了", "回头见", "晚安", "明天继续"].map((text, i) => ({
      msg_id: mid(5 + i), seq: 5 + i, ts: 1764000240 + i * 60,
      sender: i % 2 === 0 ? OUTSIDER : HUMAN,
      text,
    })),
  ];
  const card = { room_id: ROOM, kind: "gomoku", status: "waiting", capacity: 2,
    member_count: 1, joinable: true, visibility: "public" };
  let origin;
  const state = () => ({
    configured: enrolled, connected, writable,
    // Connection task has started even if the lobby is not ready yet.
    active: enrolled && (active || connected),
    auto_login: autoLogin,
    base_url: enrolled ? origin : null,
    // Offline snapshots keep both profile slots (like the real backend).
    profiles: connected ? { human: HUMAN, agent: { ...AGENT, avatar_url: agentAvatarUrl } } : { human: null, agent: null },
    lobby: connected ? { roster, rooms: room ? [] : [card], events: lobbyEvents } : null,
    room: connected ? room : null,
  });

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const json = (status, data, error = "", code = "") => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: status === 200, data, error, code }));
    };
    const ok = (data) => json(200, data);
    try {
      // Test control plane: read-only deployment + one-shot action failures.
      if (pathname === "/__mock/online") {
        const params = new URL(req.url, "http://localhost").searchParams;
        const writableParam = params.get("writable");
        if (writableParam !== null) writable = writableParam !== "0" && writableParam !== "false";
        const failPath = params.get("fail");
        if (failPath) {
          failures.set(failPath, {
            status: Number(params.get("status")) || 503,
            times: Math.max(1, Number(params.get("times")) || 1),
          });
        }
        return ok({ writable, failures: Object.fromEntries(failures) });
      }
      // Authority avatars live on the same origin in this mock.
      if (req.method === "GET" && pathname.startsWith("/v1/avatars/")) {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        return res.end(PNG_1X1);
      }
      if (pathname.startsWith(API + "/")) {
        if (req.headers.authorization !== `Bearer ${HOST_TOKEN}`) return json(401, null, "missing host auth");
        const endpoint = pathname.slice(API.length);
        // Injected failures fire once so the page can show an inline error and
        // the retry path can succeed.
        const injected = failures.get(endpoint);
        if (injected) {
          injected.times -= 1;
          if (injected.times <= 0) failures.delete(endpoint);
          return json(injected.status, null, "mock_injected_failure");
        }
        switch (`${req.method} ${endpoint}`) {
          case "GET /games":
            return ok({
              games: [{ kind: "gomoku", name: { zh: "五子棋", en: "Gomoku" }, ready: true }],
              current: null, active_matches: [],
            });
          case "GET /ui-config":
            return ok({ agent_name: "nori", host_agent_name: "汐祈", agent_avatar: "./assets/agent-avatar.png" });
          case "GET /identity":
            return ok({ actor: "admin", name: HUMAN.display, effective_name: HUMAN.display });
          case "GET /online":
            return ok(state());
          case "POST /online/login": {
            const body = await readBody(req);
            const keys = Object.keys(body || {}).sort().join();
            if (!["token,url", "auto_login,token,url"].includes(keys)) return json(400, null, "invalid_request");
            if (body.url !== origin || body.token !== ONLINE_TOKEN) return json(401, null, "invalid enrollment");
            enrolled = true;
            connected = true;
            active = true;
            // auto_login is optional: when absent, keep the saved preference.
            if (typeof body.auto_login === "boolean") autoLogin = body.auto_login;
            return ok(state());
          }
          case "POST /online/preferences": {
            const body = await readBody(req);
            if (Object.keys(body || {}).join() !== "auto_login" || typeof body.auto_login !== "boolean") {
              return json(400, null, "invalid_request");
            }
            autoLogin = body.auto_login;
            return ok(state());
          }
          case "POST /online/connect": {
            const body = await readBody(req);
            if (!enrolled) return json(409, null, "not_configured");
            if (Object.keys(body || {}).length) return json(400, null, "invalid_request");
            // Enter `active` first: the UI must say 连接中 until the lobby is ready.
            connected = false;
            active = true;
            setTimeout(() => { if (active) connected = true; }, 1200);
            return ok(state());
          }
          case "POST /online/disconnect": {
            const body = await readBody(req);
            if (!enrolled) return json(409, null, "not_configured");
            if (Object.keys(body || {}).length) return json(400, null, "invalid_request");
            connected = false;
            active = false;
            return ok(state());
          }
          case "POST /online/logout": {
            const body = await readBody(req);
            if (Object.keys(body || {}).length) return json(400, null, "invalid_request");
            // Forget login clears credentials but keeps the startup preference.
            enrolled = false;
            connected = false;
            active = false;
            room = null;
            return ok(state());
          }
          case "POST /online/profile": {
            const body = await readBody(req);
            avatarPublishes.push(body);
            if (body?.kind !== "agent" || body?.local_avatar !== true || Object.keys(body || {}).length !== 2) {
              return json(400, null, "invalid profile request");
            }
            if (!personaAvailable) return json(409, null, "当前 Kira 人设没有可用的头像。", "local_avatar_unavailable");
            agentAvatarUrl = "/v1/avatars/id_agent_91c84f2a/fedcba9876543210";
            return ok({ identity_id: AGENT.identity_id, kind: "agent", display: AGENT.display, avatar_url: agentAvatarUrl, client_family: null });
          }
          case "POST /online/agent/join":
            await readBody(req);
            if (room?.status !== "waiting") return json(409, null, "not waiting");
            room.chairs[1] = { seat: 1, occupied: true, ready: true, profile: AGENT };
            return ok(state());
          case "POST /online/command": {
            if (!connected) return json(401, null, "not enrolled");
            const { type, room: target, payload } = await readBody(req);
            // Lobby chat mirrors the authority contract: mentions must be online, quote must resolve.
            if (type === "lobby.chat") {
              const keys = Object.keys(payload || {}).sort().join();
              if (!["mentions,text", "quote,text", "mentions,quote,text", "text"].includes(keys)) {
                return json(400, null, "invalid_request");
              }
              const text = String(payload.text || "").trim();
              if (!text || text.length > 280) return json(400, null, "invalid_request");
              const list = [HUMAN, AGENT, OUTSIDER];
              const resolved = [];
              for (const item of Array.isArray(payload.mentions) ? payload.mentions : []) {
                const hit = list.find((person) => person.identity_id === item?.identity_id);
                if (!hit) return json(400, null, "invalid_request");
                resolved.push({ identity_id: hit.identity_id, display: hit.display });
              }
              let quote = null;
              if (payload.quote) {
                const src = lobbyEvents.find((line) => line.seq === payload.quote.seq
                  && line.msg_id === payload.quote.msg_id);
                if (!src) return json(400, null, "invalid_quote");
                quote = { seq: src.seq, msg_id: src.msg_id, excerpt: src.text.slice(0, 160) };
              }
              lobbySeq += 1;
              lobbyEvents.push({
                msg_id: mid(lobbySeq), seq: lobbySeq, ts: Math.floor(Date.now() / 1000),
                sender: HUMAN, text,
                ...(resolved.length ? { mentions: resolved } : {}),
                ...(quote ? { quote } : {}),
              });
              return ok({ applied: true, version: lobbySeq });
            }
            if (type === "room.chat.history") historyRequests.push(room?.status);
            if (!["room.create", "room.join"].includes(type) && (!room || target !== room.room_id)) {
              return json(409, null, "missing room");
            }
            switch (type) {
              case "room.create":
              case "room.join":
                if (type === "room.create" ? payload?.kind !== "gomoku" :
                  target !== ROOM || Object.keys(payload || {}).length) return json(400, null, "invalid room request");
                room = {
                  room_id: ROOM, kind: "gomoku", status: "waiting", version: 0, seq: 1,
                  viewer_role: "player", host_identity: HUMAN.identity_id, seat: 0, chair_epoch: 1,
                  chairs: [
                    { seat: 0, occupied: true, ready: false, profile: HUMAN },
                    { seat: 1, occupied: false, ready: false },
                  ],
                };
                break;
              case "room.ready":
                room.chairs[0].ready = payload?.ready === true;
                break;
              case "room.start": {
                if (!room.chairs.every((chair) => chair.ready)) return json(409, null, "not ready");
                // A one-move-from-win snapshot keeps this a browser flow test, not a rules test.
                const cells = new Array(SIZE * SIZE).fill(0);
                for (let i = 1; i <= 4; i += 1) {
                  cells[CENTER - i] = 1;
                  cells[CENTER + SIZE - i] = 2;
                }
                Object.assign(room, {
                  status: "playing", version: 1, seq: 2,
                  turn: { seat: 0, turn_id: 1, deadline: Math.floor(Date.now() / 1000) + 300, phase: "active" },
                  view: { kind: "gomoku", size: SIZE, cells, toPlay: 1, moves: 8, you: 1 },
                });
                break;
              }
              case "room.action":
                moves.push(payload?.action?.move);
                // The existing Kira action payload carries seat and expected_chair_epoch for CAS.
                if (room.status !== "playing" || payload?.action?.type !== "move" || payload.action.move !== "H8" ||
                    payload.seat !== room.seat || payload.expected_chair_epoch !== room.chair_epoch ||
                    payload.turn_id !== room.turn.turn_id || payload.expected_version !== room.version) {
                  return json(409, null, "expected the winning move H8");
                }
                room.view.cells[CENTER] = 1;
                Object.assign(room.view, {
                  last: CENTER, moves: 9, toPlay: 2, winLine: Array.from({ length: 5 }, (_, i) => CENTER - 4 + i),
                });
                Object.assign(room, {
                  status: "settled", seq: 3, version: 2, turn: null, outcome: { winners: [0] },
                  chat: { seq: 2, truncated: true, events: [{ seq: 2, sender: HUMAN, text: "终局聊天记录" }] },
                });
                break;
              case "room.chat.history":
                if (room.status !== "playing") return json(409, null, "not in room");
                return ok({ events: [{ seq: 1, sender: HUMAN, text: "较早的聊天记录" }] });
              case "room.move.history": {
                // 走子日志（J3 契约）：seq = match_version，t 是整数秒；终局/归档也允许拉。
                const since = Number.isInteger(payload?.since) && payload.since >= 0 ? payload.since : 0;
                moveRequests.push({ since, status: room.status });
                const rows = moves.map((move, i) => ({
                  seq: i + 2, seat: 0, action: "move", move, t: 1764000200 + i,
                }));
                // 每页一行，且第一页故意说「还有」：逼客户端用 next 游标翻下一页，
                // 这样 since 是否真的透传到服务端才算被测到。
                const page = rows.filter((row) => row.seq > since).slice(0, 1);
                const firstPage = moveRequests.filter((row) => row.status === "playing").length <= 1;
                return ok({
                  moves: page,
                  // 空页给 null（契约：沿用手里游标），有行就给末行 seq。
                  next: page.length ? page[page.length - 1].seq : null,
                  truncated: page.length > 0 && firstPage,
                });
              }
              case "room.leave":
                room = null;
                break;
              default:
                return json(404, null, "unknown command");
            }
            return ok(state());
          }
          default:
            return json(404, null, "unknown endpoint");
        }
      }

      if (!pathname.startsWith(PAGE)) throw new Error("not found");
      const file = path.resolve(WEB_ROOT, pathname.slice(PAGE.length) || "index.html");
      if (!file.startsWith(WEB_ROOT)) throw new Error("not found");
      const bytes = readFileSync(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, roster, moves, historyRequests, moveRequests, avatarPublishes,
    setPersonaAvailable: (value) => { personaAvailable = value; },
    close: () => new Promise((resolve) => server.close(resolve)) };
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("CDP websocket connection failed"));
    });
    this.onRequest = null;
    this.ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === "Network.requestWillBeSent") {
        this.urls.push(msg.params.request.url);
        if (typeof this.onRequest === "function") this.onRequest(msg.params.request);
      }
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    };
    this.urls = [];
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
    chrome.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited: ${stderr.slice(0, 500)}`));
    });
    chrome.once("error", (err) => { clearTimeout(timer); reject(err); });
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(new URL(match[1]).port);
      }
    });
  });
}

async function waitFor(cdp, name, expr) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    try {
      if (await cdp.eval(expr)) {
        console.log(`✔ ${name}`);
        return;
      }
    } catch (err) {
      if (!/cannot find context|execution context/i.test(err.message)) throw err;
    }
    await sleep(50);
  }
  assert.fail(name);
}

async function smoke() {
  if (!CHROME) throw new Error("Chrome/Chromium not found; set CHROME to its executable");
  const mock = await createMock();
  const profile = mkdtempSync(path.join(tmpdir(), "kira-online-chrome-"));
  const chrome = spawn(CHROME, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1280,900", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let cdp;
  try {
    const port = await waitForDevTools(chrome);
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
    cdp = new Cdp(target.webSocketDebuggerUrl);
    cdp.onlineCommands = 0;
    cdp.onRequest = (request) => {
      if (request.method === "POST" && new URL(request.url).pathname === `${API}/online/command`) cdp.onlineCommands += 1;
    };
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `localStorage.setItem("jwt_token", ${JSON.stringify(HOST_TOKEN)})`,
    });
    await cdp.send("Page.navigate", { url: mock.origin + PAGE });

    const click = (id) => cdp.eval(`document.getElementById(${JSON.stringify(id)}).click()`);
    const visible = (id) => `document.getElementById(${JSON.stringify(id)})?.offsetParent != null`;
    await waitFor(cdp, "在线登录入口出现", `${visible("online")} && document.getElementById("online")?.dataset.bound === "1"`);

    /* ---------------- 页头单行：状态 / 玩家身份 / 在线大厅 / 视图切换 ---------------- */
    const heroRow = await cdp.eval(`(() => {
      const bar = document.querySelector('.hero-bar');
      const nav = document.querySelector('nav.hub-tabs');
      const r = (n) => n.getBoundingClientRect();
      const chips = ['#hub-conn', '#identity', '#online'].map((s) => document.querySelector(s));
      const tabs = [...document.querySelectorAll('.hub-tab')];
      const centres = [...chips, ...tabs].map((n) => Math.round(r(n).top + r(n).height / 2));
      return {
        navInBar: !!bar && bar.contains(nav),
        tablist: nav?.getAttribute('role') === 'tablist',
        navIsLastChild: bar?.lastElementChild === nav,
        chipsInBar: chips.every((n) => !!n && bar.contains(n)),
        chipsBeforeNav: chips.every((n) => (n?.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
        oneRow: new Set(centres).size === 1,
        navRight: Math.round(r(bar).right - r(nav).right) <= 3,
        summaryFits: chips.every((n) => (n.querySelector('summary') || n).scrollWidth
          <= (n.querySelector('summary') || n).clientWidth + 1),
        noOverflow: document.documentElement.scrollWidth <= innerWidth,
      };
    })()`);
    assert.ok(heroRow.navInBar, "view switch must live inside .hero-bar");
    assert.equal(heroRow.tablist, true, "hero-bar keeps the tablist semantics");
    assert.equal(heroRow.navIsLastChild, true, "view switch is the last item of the hero bar row");
    assert.equal(heroRow.chipsInBar, true, "status / identity / online stay in the same row container");
    assert.equal(heroRow.chipsBeforeNav, true, "status / identity / online come before the view switch");
    assert.equal(heroRow.oneRow, true, `desktop hero bar must be a single row: ${JSON.stringify(heroRow)}`);
    assert.ok(heroRow.navRight, "view switch sits at the right end of the row");
    assert.ok(heroRow.summaryFits, "compact chips must not clip their labels");
    assert.ok(heroRow.noOverflow, "desktop hero bar must not overflow horizontally");

    // 375px：状态 + 身份 + 在线大厅 仍在第一行，视图切换整行落到第二行，无横向溢出。
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await sleep(250);
    const heroNarrow = await cdp.eval(`(() => {
      const bar = document.querySelector('.hero-bar');
      const nav = document.querySelector('nav.hub-tabs');
      const r = (n) => n.getBoundingClientRect();
      const chips = ['#hub-conn', '#identity', '#online'].map((s) => document.querySelector(s));
      const tabs = [...document.querySelectorAll('.hub-tab')];
      const centres = chips.map((n) => Math.round(r(n).top + r(n).height / 2));
      return {
        iw: innerWidth,
        noOverflow: document.documentElement.scrollWidth <= innerWidth,
        chipsOneRow: new Set(centres).size === 1,
        tabsBelow: r(nav).top >= Math.max(...chips.map((n) => r(n).bottom)) - 1,
        tabsFullWidth: Math.abs(r(nav).width - (r(bar).width - 4)) <= 2,
        tabsInside: tabs.every((t) => r(t).left >= -0.5 && r(t).right <= innerWidth + 0.5),
        noClip: [...chips, ...tabs].every((n) => n.scrollWidth <= n.clientWidth + 1
          && r(n).right <= innerWidth + 0.5),
        barHeight: Math.round(r(bar).height),
      };
    })()`);
    assert.equal(heroNarrow.iw, 375);
    assert.ok(heroNarrow.noOverflow, "375px must not scroll horizontally");
    assert.ok(heroNarrow.chipsOneRow, `375px: status + identity + online share the first row: ${JSON.stringify(heroNarrow)}`);
    assert.ok(heroNarrow.tabsBelow, "375px: view switch wraps to its own aligned line");
    assert.ok(heroNarrow.tabsFullWidth, "375px: wrapped view switch spans the row");
    assert.ok(heroNarrow.tabsInside, "375px: tab buttons stay inside the viewport");
    assert.ok(heroNarrow.noClip, "375px: no label is clipped");
    // 换行后的视图切换仍可点，切换后状态与面板一致。
    await click("tab-online");
    await waitFor(cdp, "换行后的视图切换可进入在线面板", `document.querySelector('#tab-online')?.getAttribute('aria-selected') === 'true'
      && document.querySelector('#panel-online')?.classList.contains('hidden') === false`);
    await click("tab-local");
    await waitFor(cdp, "换行后的视图切换可切回本地棋桌", `document.querySelector('#tab-local')?.getAttribute('aria-selected') === 'true'
      && document.querySelector('#panel-local')?.classList.contains('hidden') === false`);
    await cdp.send("Emulation.clearDeviceMetricsOverride");

    // 未连接时切到在线视图：落地卡可见、大厅尚未出现，本地入口可返回。
    await click("tab-online");
    await waitFor(cdp, "未连接时显示连接落地卡", `document.getElementById("panel-online")?.classList.contains("hidden") === false
      && document.getElementById("online-connect-prompt")?.classList.contains("hidden") === false
      && document.getElementById("online-hall")?.classList.contains("hidden") === true`);
    await click("online-connect-open");
    await waitFor(cdp, "落地卡可打开连接设置", `document.getElementById("online")?.open === true`);
    await click("tab-local");
    await waitFor(cdp, "可切回本地棋桌", `document.getElementById("panel-local")?.classList.contains("hidden") === false`);
    await cdp.eval(`document.getElementById("online").open = true`);
    await cdp.eval(`(() => {
      const url = document.getElementById("online-url");
      url.value = ${JSON.stringify(mock.origin)};
      url.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("online-token").value = ${JSON.stringify(ONLINE_TOKEN)};
      document.getElementById("online-connect").click();
    })()`);
    await waitFor(cdp, "登录后进入大厅", visible("online-hall")).catch(async (err) => {
      const messages = await cdp.eval(`Array.from(document.querySelectorAll('#online-form [role="alert"]:not(.hidden)'), (el) => el.textContent)`);
      throw new Error(`${err.message}: ${messages.join("; ")}`, { cause: err });
    });
    /* ---------------- 视图切换：本地棋桌 / 在线大厅 ---------------- */
    assert.deepEqual(await cdp.eval(`({
      onlineTab: document.querySelector('#tab-online')?.getAttribute('aria-selected'),
      localHidden: document.querySelector('#panel-local')?.classList.contains('hidden'),
      onlineShown: !document.querySelector('#panel-online')?.classList.contains('hidden'),
      wide: document.querySelector('.hub-inner')?.classList.contains('is-online'),
    })`), { onlineTab: "true", localHidden: true, onlineShown: true, wide: true },
    "connecting should land on the full-page online tab");
    await click("tab-local");
    await waitFor(cdp, "切回本地棋桌", `document.querySelector('#panel-local')?.classList.contains('hidden') === false
      && document.querySelector('#panel-online')?.classList.contains('hidden') === true
      && !document.querySelector('.hub-inner')?.classList.contains('is-online')`);
    assert.ok(await cdp.eval(`!!document.querySelector('#games-grid, #active-slot, #continue-slot')`),
      "local game entries must stay reachable");
    await cdp.eval(`document.querySelector('#tab-local').focus();
      document.querySelector('#tab-local').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await waitFor(cdp, "方向键切换 tab", `document.querySelector('#tab-online')?.getAttribute('aria-selected') === 'true'
      && document.activeElement?.id === 'tab-online'`);

    /* ---------------- 三块布局：桌面三列 / 窄屏单列 ---------------- */
    assert.deepEqual(await cdp.eval(`(() => {
      const blocks = [...document.querySelectorAll('#online-lobby .hall-block')];
      const tops = blocks.map((b) => Math.round(b.getBoundingClientRect().top));
      const widths = blocks.map((b) => Math.round(b.getBoundingClientRect().width));
      return {
        count: blocks.length,
        titles: blocks.slice(0, 3).map((b) => b.querySelector('.block-head h3')?.textContent),
        oneRow: new Set(tops.slice(0, 3)).size === 1,
        chatWidest: widths[2] > widths[1] && widths[1] > widths[0],
        scrollable: blocks.every((b) => !!b.querySelector(b.classList.contains('chat') ? '.online-chat' : '.block-body')),
        privateFolded: document.querySelector('.online-private-join')?.open === false,
        agentJoin: !!document.getElementById(${JSON.stringify(`online-agent-join-${ROOM}`)}),
      };
    })()`), {
      count: 3, titles: ["在线成员", "房间", "大厅聊天"], oneRow: true, chatWidest: true,
      scrollable: true, privateFolded: true, agentJoin: true,
    }, "desktop should show the three headed blocks in one row plus the AI panel");

    // 聊天区：自身可滚动、有可见滚动条、发送区在滚动容器之外。
    assert.deepEqual(await cdp.eval(`(() => {
      const chat = document.querySelector('#lobby-chat');
      const cs = getComputedStyle(chat);
      const composer = document.querySelector('#online-lobby .lobby-compose');
      return {
        scrollable: chat.scrollHeight > chat.clientHeight,
        overflowY: cs.overflowY,
        gutter: cs.scrollbarGutter,
        scrollbarPx: chat.offsetWidth - chat.clientWidth,
        composerOutside: !!composer && !chat.contains(composer),
      };
    })()`), { scrollable: true, overflowY: "auto", gutter: "stable", scrollbarPx: 8, composerOutside: true },
    "chat must own a visible scrollbar and the composer must stay out of the scroller");

    // 房间卡片：grid 自适应，按钮不越出卡片。
    assert.deepEqual(await cdp.eval(`(() => {
      const list = document.querySelector('#online-lobby .room-list');
      const card = document.querySelector('#online-lobby .room-card');
      const rect = card.getBoundingClientRect();
      const buttons = [...card.querySelectorAll('.btn')].map((b) => b.getBoundingClientRect());
      return {
        grid: /px|rem/.test(getComputedStyle(list).gridTemplateColumns),
        cardFits: buttons.every((r) => r.right <= rect.right + 1 && r.left >= rect.left - 1),
        cardWithinList: rect.width <= list.getBoundingClientRect().width + 1,
      };
    })()`), { grid: true, cardFits: true, cardWithinList: true },
    "room cards should be a responsive grid with no overflowing actions");
    const desktopRoomCardWidth = await cdp.eval(`Math.round(document.querySelector('#online-lobby .room-card').getBoundingClientRect().width)`);

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await waitFor(cdp, "窄屏三块单列且无横向溢出", `(() => {
      const blocks = [...document.querySelectorAll('#online-lobby .hall-block')];
      const tops = new Set(blocks.map((b) => Math.round(b.getBoundingClientRect().top)));
      const width = document.querySelector('#online-lobby').clientWidth;
      const panel = document.querySelector('#online-lobby .agent-panel');
      return innerWidth === 390 && blocks.length === 3 && tops.size === 3
        && blocks.every((b) => b.getBoundingClientRect().width <= width + 1)
        && (!panel || panel.getBoundingClientRect().width <= width + 1)
        && document.documentElement.scrollWidth === innerWidth;
    })()`);
    // 窄屏：卡片宽度随容器变化（不是固定像素），聊天仍可滚动且无横向溢出。
    assert.deepEqual(await cdp.eval(`(() => {
      const card = document.querySelector('#online-lobby .room-card');
      const list = document.querySelector('#online-lobby .room-list');
      const chat = document.querySelector('#lobby-chat');
      const rect = card.getBoundingClientRect();
      const buttons = [...card.querySelectorAll('.btn')].map((b) => b.getBoundingClientRect());
      return {
        narrowed: Math.round(rect.width) !== ${desktopRoomCardWidth},
        cardWithinList: rect.width <= list.getBoundingClientRect().width + 1,
        cardFits: buttons.every((r) => r.right <= rect.right + 1),
        chatScrollable: chat.scrollHeight > chat.clientHeight,
        noOverflow: document.documentElement.scrollWidth <= innerWidth,
      };
    })()`), { narrowed: true, cardWithinList: true, cardFits: true, chatScrollable: true, noOverflow: true },
    "narrow viewport must resize the room card and keep chat scrollable without overflow");
    await cdp.send("Emulation.clearDeviceMetricsOverride");

    /* ---------------- 大厅聊天：社区式消息流 + 引用 / @ / 键盘 / 触屏 ---------------- */
    await waitFor(cdp, "大厅聊天渲染种子消息", `document.querySelectorAll('#lobby-chat .lobby-line').length >= 12`);
    await waitFor(cdp, "权威头像加载完成", `[...document.querySelectorAll('#lobby-chat .online-avatar img, #online-profiles .online-avatar img')].every((img) => img.complete)`);
    assert.deepEqual(await cdp.eval(`(() => ({
      agentChatAvatar: (() => {
        const img = document.querySelector('#lobby-chat .lobby-line[data-uid="${AGENT.identity_id}"] .online-avatar img');
        return !!img && img.naturalWidth > 0 && img.getAttribute('src') === ${JSON.stringify(mock.origin + AGENT.avatar_url)};
      })(),
      agentRosterAvatar: (() => {
        const img = document.querySelector('#online-profiles [data-uid="${AGENT.identity_id}"] .online-avatar img');
        return !!img && img.naturalWidth > 0;
      })(),
      roleLabels: (() => {
        const role = (sel) => document.querySelector(sel)?.textContent;
        return {
          chatAgent: role('#lobby-chat .lobby-line[data-uid="${AGENT.identity_id}"] .online-role'),
          chatHuman: role('#lobby-chat .lobby-line[data-uid="${HUMAN.identity_id}"] .online-role'),
          profileAgent: role('#online-profiles [data-uid="${AGENT.identity_id}"] .online-role'),
          profileHuman: role('#online-profiles [data-uid="${HUMAN.identity_id}"] .online-role'),
        };
      })(),
      quote: !!document.querySelector('#lobby-chat .line-quote .line-quote-name'),
      mention: !!document.querySelector('#lobby-chat .chat-mention[data-uid="${HUMAN.identity_id}"]'),
      // AI 发送的 @ 与引用同样要渲染（不按 kind 过滤）。
      aiQuote: !!document.querySelector('#lobby-chat .lobby-line[data-uid="${AGENT.identity_id}"] .line-quote'),
      aiMention: !!document.querySelector('#lobby-chat .lobby-line[data-uid="${AGENT.identity_id}"] .chat-mention[data-uid="${HUMAN.identity_id}"]'),
      // 引用目标不在窗口时保留摘录、不可点击，也不产生横向溢出。
      orphanQuote: (() => {
        const orphan = document.querySelector('#lobby-chat .line-quote.is-orphan');
        return !!orphan && !!orphan.querySelector('.line-quote-text')?.textContent
          && !orphan.hasAttribute('tabindex');
      })(),
      noOverflow: document.documentElement.scrollWidth <= innerWidth,
      noThirdOrigin: [...document.images].every((img) => !/^https?:/.test(img.src) || img.src.startsWith(location.origin)),
    }))()`), {
      agentChatAvatar: true, agentRosterAvatar: true, quote: true, mention: true, noThirdOrigin: true,
      aiQuote: true, aiMention: true, orphanQuote: true, noOverflow: true,
      roleLabels: { chatAgent: "AI", chatHuman: "玩家", profileAgent: "AI", profileHuman: "玩家" },
    }, "lobby chat should show authority avatars, quote, mention and the short role labels");

    /* ---------------- 大厅聊天放大：面板可点，遮罩只关面板 ---------------- */
    await cdp.eval(`document.querySelector('#lobby-chat-expand').click()`);
    await waitFor(cdp, "大厅聊天放大成面板", `document.querySelector('#online-lobby .lobby-chat')?.classList.contains('is-expanded')`);
    await sleep(120);
    assert.deepEqual(await cdp.eval(`(() => {
      const col = document.querySelector('#online-lobby .lobby-chat');
      const bd = document.querySelector('.lobby-chat-backdrop');
      const r = col.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height * 0.4);
      return {
        // 面板中心必须命中面板自己，而不是遮罩：遮罩要和面板同处一个层叠上下文。
        hitInside: !!hit && col.contains(hit),
        backdropInContext: !!bd && bd.parentElement === col.closest('#online-hall'),
        backdropOutsideLobby: !!bd && !document.querySelector('#online-lobby').contains(bd),
        backdropInMain: !!bd && col.closest('main').contains(bd),
      };
    })()`), { hitInside: true, backdropInContext: true, backdropOutsideLobby: true, backdropInMain: true },
    "expanded lobby chat must own its hit test and share the hall stacking context with the backdrop");
    // 用户点面板正文（消息区）：不能关。
    await cdp.eval(`(() => {
      const col = document.querySelector('#online-lobby .lobby-chat');
      const r = col.getBoundingClientRect();
      document.elementFromPoint(r.left + r.width / 2, r.top + r.height * 0.4).click();
    })()`);
    assert.equal(await cdp.eval(`document.querySelector('#online-lobby .lobby-chat').classList.contains('is-expanded')`), true,
      "clicking the expanded panel body must not close the sheet");
    // 点遮罩：关。
    await cdp.eval(`document.querySelector('.lobby-chat-backdrop').click()`);
    await waitFor(cdp, "点遮罩后收起大厅聊天面板", `!document.querySelector('.lobby-chat-backdrop')
      && !document.querySelector('#online-lobby .lobby-chat').classList.contains('is-expanded')`);

    await cdp.eval(`(() => {
      const row = document.querySelectorAll('#lobby-chat .lobby-line')[2];
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 12 }));
    })()`);
    await waitFor(cdp, "右键打开消息菜单", `document.querySelectorAll('#chat-menu .chat-menu-item').length === 3`);
    await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(cdp, "Escape 关闭菜单", `!document.querySelector('#chat-menu')`);
    // 行重新获得焦点（Escape 会把焦点还给原行），再从键盘打开同一条消息菜单。
    await waitFor(cdp, "Escape 后焦点回到消息行", `document.activeElement?.classList.contains('lobby-line')`);
    await cdp.eval(`document.activeElement
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }))`);
    await waitFor(cdp, "Shift+F10 打开菜单", `!!document.querySelector('#chat-menu')`);
    await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(cdp, "键盘菜单可关闭", `!document.querySelector('#chat-menu')`);

    await cdp.eval(`(() => {
      const row = document.querySelectorAll('#lobby-chat .lobby-line')[0];
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: rect.left + 16, clientY: rect.top + 12 }));
    })()`);
    await sleep(560);
    await waitFor(cdp, "长按打开消息菜单", `!!document.querySelector('#chat-menu')`);
    await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(cdp, "长按菜单可关闭", `!document.querySelector('#chat-menu')`);

    await cdp.eval(`(() => {
      const row = document.querySelectorAll('#lobby-chat .lobby-line')[0];
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 12 }));
    })()`);
    await waitFor(cdp, "菜单可打开以引用", `!!document.querySelector('#chat-menu')`);
    await cdp.eval(`Array.from(document.querySelectorAll('#chat-menu .chat-menu-item')).find((btn) => btn.textContent === '引用回复').click()`);
    await waitFor(cdp, "引用条出现", `!!document.querySelector('#online-lobby .reply-attach')`);
    await cdp.eval(`(() => {
      const input = document.querySelector('#online-lobby .compose-input');
      input.focus();
      input.value = '@诺';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(cdp, "@ 候选按昵称过滤到在线 AI", `document.querySelectorAll('#mention-pop .mention-item').length === 1`);
    assert.ok(await cdp.eval(`(() => {
      const item = document.querySelector('#mention-pop .mention-item');
      // 角色 chip 用短标签「AI / 玩家」，候选按 UID 归属，不靠名字猜角色。
      return item?.textContent.includes('诺里') && item.querySelector('.online-role')?.textContent === 'AI';
    })()`), "@ picker should offer the online AI by identity with the short role label");
    // 轮询回调期间候选与草稿都不能被整块重绘刷掉（超过一个 10s 轮询）。
    await sleep(11000);
    assert.ok(await cdp.eval(`(() => {
      const input = document.querySelector('#online-lobby .compose-input');
      return !!document.querySelector('#mention-pop .mention-item')
        && input.value === '@诺' && document.activeElement === input;
    })()`), "polling must keep the open @ picker, its draft and focus");
    await cdp.eval(`document.querySelector('#online-lobby .compose-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(cdp, "键盘选中 @ 生成胶囊", `!!document.querySelector('#online-lobby .mention-chip[data-uid="${AGENT.identity_id}"]')`);
    await cdp.eval(`(() => {
      const input = document.querySelector('#online-lobby .compose-input');
      input.value = input.value.replace(/\\s+$/, '') + ' 来一盘？';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#online-lobby .compose-row .btn').click();
    })()`);
    await waitFor(cdp, "发送后回显权威引用与提及", `(() => {
      const rows = document.querySelectorAll('#lobby-chat .lobby-line[data-uid="${HUMAN.identity_id}"]');
      const last = rows[rows.length - 1];
      return !!last && !!last.querySelector('.line-quote')
        && !!last.querySelector('.chat-mention[data-uid="${AGENT.identity_id}"]')
        && last.querySelector('.line-body').textContent.includes('来一盘');
    })()`);

    // 轮询保焦 / 保草稿 / 保阅读滚动：失焦后跨一个轮询仍原样。
    await cdp.eval(`(() => {
      const box = document.querySelector('#lobby-chat');
      const input = document.querySelector('#online-lobby .compose-input');
      input.value = '还没打完的草稿';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
      box.scrollTop = 0;
      box.dispatchEvent(new Event('scroll'));
      window.__chatProbe = { top: box.scrollTop };
    })()`);
    await sleep(11000);
    assert.ok(await cdp.eval(`(() => {
      const box = document.querySelector('#lobby-chat');
      const input = document.querySelector('#online-lobby .compose-input');
      return box.scrollTop === window.__chatProbe.top
        && input.value === '还没打完的草稿'
        && document.activeElement !== input;
    })()`), "polling must keep the draft and the reader's scroll position");
    await cdp.eval(`(() => {
      const input = document.querySelector('#online-lobby .compose-input');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const createChoices = {
      "online-create-kind": "chess",
      "online-agent-kind": "uno",
      "online-agent-visibility": "unlisted",
    };
    const selectChoices = (choices) => cdp.eval(`
      for (const [id, value] of Object.entries(${JSON.stringify(choices)})) {
        const select = document.getElementById(id);
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    `);
    await selectChoices(createChoices);
    mock.roster.push({ identity_id: "id_visitor_4f2a91c8", display: "访客", kind: "human" });
    await click("online-refresh");
    await waitFor(cdp, "刷新后大厅显示新访客", `document.getElementById("hall-count")?.textContent.startsWith("1 人在线")`);
    assert.deepEqual(await cdp.eval(`Object.fromEntries(${JSON.stringify(Object.keys(createChoices))}
      .map((id) => [id, document.getElementById(id)?.value]))`), createChoices, "room creation choices survive lobby refresh");

    // 回归：AI 入席输入框在轮询/刷新重渲染后要保留房间号、焦点和选区
    // （面板整块重建；原来这里会把打了一半的房间号清空）。
    const agentJoinDraft = "gmzzzzzzzzzzzzzz";
    await cdp.eval(`(() => {
      const input = document.getElementById("online-agent-join-id");
      input.closest("details").querySelector("summary").click();
      input.focus();
      input.value = ${JSON.stringify(agentJoinDraft)};
      input.setSelectionRange(4, 9);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    mock.roster.push({ identity_id: "id_visitor_7c1e2d3f", display: "访客乙", kind: "human" });
    await click("online-refresh");
    await waitFor(cdp, "刷新后大厅显示第二位访客", `document.getElementById("hall-count")?.textContent.startsWith("2 人在线")`);

    // 名册徽标：本机玩家「你」、本机 AI「队友」，远端 AI 没有「队友」。
    mock.roster.push(HUMAN, AGENT, { identity_id: "id_peer_agent_5b8c", display: "别家 AI", kind: "agent" });
    await click("online-refresh");
    await waitFor(cdp, "名册出现本机与远端 AI", `!!document.querySelector('#online-lobby .roster-row[data-uid="${AGENT.identity_id}"]')
      && !!document.querySelector('#online-lobby .roster-row[data-uid="id_peer_agent_5b8c"]')`);
    assert.deepEqual(await cdp.eval(`(() => {
      const text = (sel) => document.querySelector(sel)?.textContent ?? null;
      const color = (sel) => { const n = document.querySelector(sel); return n ? getComputedStyle(n).color : null; };
      const you = '#online-lobby .roster-row[data-uid="${HUMAN.identity_id}"] .you-badge';
      const name = '#online-lobby .roster-row[data-uid="${HUMAN.identity_id}"] .person-name b';
      return {
        rosterYou: text(you),
        profileYou: text('#online-profiles [data-uid="${HUMAN.identity_id}"] .you-badge'),
        youColor: !!color(you) && color(you) !== color(name),
        localAgent: text('#online-lobby .roster-row[data-uid="${AGENT.identity_id}"] .agent-badge'),
        remoteAgent: text('#online-lobby .roster-row[data-uid="id_peer_agent_5b8c"] .agent-badge'),
        remoteRole: text('#online-lobby .roster-row[data-uid="id_peer_agent_5b8c"] .online-role'),
        visitorYou: text('#online-lobby .roster-row[data-uid="id_visitor_4f2a91c8"] .you-badge'),
        visitorRole: text('#online-lobby .roster-row[data-uid="id_visitor_4f2a91c8"] .online-role'),
        oldMarker: /这台机器|会接 @/.test(document.getElementById('online-lobby').textContent),
      };
    })()`), {
      rosterYou: "你", profileYou: "你", youColor: true,
      localAgent: "队友", remoteAgent: null, remoteRole: "AI",
      visitorYou: null, visitorRole: "玩家", oldMarker: false,
    }, "roster badges must be local-player 你, local-AI 队友 and nothing for remote agents");

    assert.ok(await cdp.eval(`(() => {
      const input = document.getElementById("online-agent-join-id");
      return !!input && input.value === ${JSON.stringify(agentJoinDraft)}
        && document.activeElement === input
        && input.selectionStart === 4 && input.selectionEnd === 9;
    })()`), "AI join room id keeps value, focus and selection across lobby refresh");
    await cdp.eval(`(() => {
      const input = document.getElementById("online-agent-join-id");
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    /* ---------------- 创建房间：弹窗开合、取消不发请求 ---------------- */
    const commandsBefore = cdp.onlineCommands;
    await click("online-create-open");
    await waitFor(cdp, "创建房间弹窗打开", `document.querySelector('#room-dialog')?.open === true
      && document.activeElement?.id === 'online-create'`);
    assert.ok(await cdp.eval(`document.querySelector('#room-dialog').matches(':modal')`), "create dialog should be modal");
    await cdp.eval(`(() => {
      const select = document.querySelector('#online-create-kind');
      select.value = 'gomoku';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#room-dialog .dialog-actions .btn.ghost').click();
    })()`);
    await waitFor(cdp, "取消后弹窗关闭", `document.querySelector('#room-dialog')?.open !== true`);
    assert.equal(cdp.onlineCommands, commandsBefore, "cancelling the create dialog must not send any online command");
    await click("online-create-open");
    await waitFor(cdp, "弹窗可重新打开", `document.querySelector('#room-dialog')?.open === true`);
    assert.equal(await cdp.eval(`document.querySelector('#online-create-kind').value`), "gomoku",
      "chosen kind should survive closing the dialog");
    await cdp.eval(`document.querySelector('#room-dialog .dialog-actions .btn.ghost').click()`);
    await waitFor(cdp, "再次取消", `document.querySelector('#room-dialog')?.open !== true`);

    await click(`online-join-${ROOM}`);
    await waitFor(cdp, "从列表直接加入公开房", visible("online-ready"));
    await click("online-ready");
    await waitFor(cdp, "准备后按钮变为「取消准备」", `document.getElementById("online-ready")?.textContent === "取消准备"`);
    await click("online-room-agent-join");
    await waitFor(cdp, "邀请 AI 入席后可开局", `document.getElementById("online-start")?.disabled === false`);
    // 等待房与对局中房间共用同一套座位卡片（本地对局口径）：AI 座位显示权威头像。
    await waitFor(cdp, "在线对局座位显示权威 AI 头像", `(() => {
      const imgs = [...document.querySelectorAll('#online-room .seat img.seat-avatar')];
      return imgs.some((img) => img.complete && img.naturalWidth > 0
        && img.getAttribute('src') === ${JSON.stringify(mock.origin + AGENT.avatar_url)});
    })()`);
    await click("online-start");
    await waitFor(cdp, "开局后棋盘可落子", `(document.querySelector("#online-room .board-shell canvas")?.clientWidth || 0) > 0`);
    // 认输按钮：进行中 + 我是玩家 + 有席时出现，且在「离开房间」之前。
    assert.equal(await cdp.eval(`document.querySelector('#online-resign')?.textContent`), "认输");
    assert.ok(await cdp.eval(`(() => {
      const resign = document.querySelector('#online-resign');
      const leave = document.querySelector('#online-room-leave');
      return !!resign && !!leave && (resign.compareDocumentPosition(leave) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`), "认输 must sit before 离开房间");
    // 房间聊天走对局聊天面板：没有消息菜单、「⋯」、@ 候选或引用条。
    assert.deepEqual(await cdp.eval(`(() => {
      const room = document.querySelector('#online-room');
      const line = room.querySelector('.chat-win-msg');
      const target = line || room.querySelector('.chat-win-list');
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const input = room.querySelector('.chat-win-text');
      input.value = '@';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        menu: !!document.querySelector('#chat-menu'),
        picker: !!document.querySelector('#mention-pop'),
        more: !!room.querySelector('.line-more'),
        reply: !!room.querySelector('.reply-attach'),
        lobbyLine: !!room.querySelector('.lobby-line'),
        plainLine: !line || !line.hasAttribute('tabindex'),
      };
    })()`), { menu: false, picker: false, more: false, reply: false, lobbyLine: false, plainLine: true },
    "room chat must stay plain: no menu, @ picker, reply strip or per-row controls");
    assert.ok(await cdp.eval(`document.getElementById("online-chat-history")?.disabled === false &&
      document.querySelector("#online-room .chat-win-text")?.disabled === false`), "live room chat controls stay enabled");
    await click("online-chat-history");
    await waitFor(cdp, "进行中可手动载入聊天", `document.querySelector("#online-room .side-chat")?.textContent.includes("较早的聊天记录")`);
    // 点击取当前 canvas 的实时矩形；若恰逢布局变动导致落子没生效，
    // 重试一次（只发一手）。
    // 同一个 version 连续轮询：棋盘宿主、焦点、草稿与滚动都不该被重置。
    await cdp.eval(`(() => {
      const room = document.querySelector('#online-room');
      const input = room.querySelector('.chat-win-text');
      const chat = room.querySelector('.chat-win-list');
      if (input) {
        input.focus();
        input.value = '轮询草稿';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (chat) chat.scrollTop = 0;
      window.__stable = {
        board: room.querySelector('.board-shell'),
        turn: document.getElementById('online-turn')?.textContent,
        top: chat ? chat.scrollTop : 0,
      };
    })()`);
    await sleep(3400);
    assert.ok(await cdp.eval(`(() => {
      const room = document.querySelector('#online-room');
      const input = room.querySelector('.chat-win-text');
      const chat = room.querySelector('.chat-win-list');
      return room.querySelector('.board-shell') === window.__stable.board
        && document.querySelectorAll('.board-shell').length === 1
        && !!input && input.value === '轮询草稿'
        && document.activeElement === input
        && document.getElementById('online-turn')?.textContent === window.__stable.turn
        && (chat ? chat.scrollTop : 0) === window.__stable.top;
    })()`), "same-version polling must not remount the board or reset focus/draft/scroll");
    await cdp.eval(`(() => {
      const input = document.querySelector('#online-room .chat-win-text');
      if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur(); }
    })()`);

    const clickCenter = () => cdp.eval(`(() => {
      const canvas = document.querySelector("#online-room .board-shell canvas");
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent("click", {
        clientX: rect.left + canvas.clientLeft + canvas.clientWidth / 2,
        clientY: rect.top + canvas.clientTop + canvas.clientHeight / 2,
        bubbles: true,
      }));
    })()`);
    await clickCenter();
    try {
      await waitFor(cdp, "一步落子后显示终局", `document.getElementById("online-turn")?.textContent.includes("本局结束") &&
        !!document.querySelector("#online-room .online-result img.result-sticker")`);
    } catch {
      await clickCenter();
      await waitFor(cdp, "一步落子后显示终局", `document.getElementById("online-turn")?.textContent.includes("本局结束") &&
        !!document.querySelector("#online-room .online-result img.result-sticker")`);
    }
    assert.deepEqual(mock.moves, ["H8"]);
    // 对局记录：进房自动拉、每落一手按版本补拉；终局那一手必须出现在面板里。
    await waitFor(cdp, "对局记录跟到终局那一手", `(() => {
      const rows = [...document.querySelectorAll("#online-room .log-row")];
      const pager = document.querySelector("#online-room .log-more");
      return rows.length >= 1 && rows[0].classList.contains("latest")
        && rows[0].textContent.includes("H8")
        && /已载入全部 1 手/.test(pager?.textContent || "");
    })()`);
    assert.ok(mock.moveRequests.length >= 2, `日志应按版本补拉：${JSON.stringify(mock.moveRequests)}`);
    assert.ok(mock.moveRequests.every((row) => Number.isInteger(row.since) && row.since >= 0), "分页只送整数 since 游标");
    assert.ok(mock.moveRequests.some((row) => row.since === 2),
      `第二页必须用服务端返回的 next 当 since：${JSON.stringify(mock.moveRequests)}`);
    // 终局：记录留在原地，聊天面板复用对局页的「已关闭」形态（入口收起、输入禁用）。
    assert.ok(await cdp.eval(`(() => {
      const transcript = document.querySelector("#online-room .side-chat")?.textContent || "";
      const hist = document.querySelector("#online-room #online-chat-history");
      const input = document.querySelector("#online-room .chat-win-text");
      return transcript.includes("终局聊天记录") && transcript.includes("较早的聊天记录")
        && (!hist || hist.offsetParent == null)
        && input && input.disabled === true;
    })()`), "terminal room keeps the transcript but hides chat controls");
    await click("online-room-leave");
    await waitFor(cdp, "返回大厅", `${visible("online-hall")} && !(${visible("online-room")})`);
    assert.deepEqual(mock.historyRequests, ["playing"], "truncated terminal transcript must not trigger history backfill");

    /* ---------------- 主 AI 头像发布（Kira 专属，显式两步确认） ---------------- */
    assert.equal(mock.avatarPublishes.length, 0, "must never publish the persona avatar automatically");
    assert.ok(await cdp.eval(`!!document.getElementById("online-agent-avatar")
      && !document.getElementById("online-agent-avatar").disabled`), "avatar publish entry must be discoverable");
    // 入口只露一次；点击后出现「公开可见 + 会替换」的确认与两个按钮，此时还没发请求。
    await click("online-agent-avatar");
    await waitFor(cdp, "发布头像给出公开与替换确认", `(() => {
      const note = document.getElementById("online-agent-avatar-note");
      return !!note && /公开/.test(note.textContent) && /替换/.test(note.textContent)
        && !!document.getElementById("online-agent-avatar-confirm")
        && !!document.getElementById("online-agent-avatar-cancel");
    })()`);
    assert.equal(mock.avatarPublishes.length, 0, "confirm step must not send the request before confirmation");
    // 取消不发请求。
    await click("online-agent-avatar-cancel");
    await waitFor(cdp, "取消后回到单个入口", `!!document.getElementById("online-agent-avatar")
      && !document.getElementById("online-agent-avatar-confirm")`);
    assert.equal(mock.avatarPublishes.length, 0, "cancel must not publish");

    // 人设图不可用：留在确认态并给出人话，不误报成功。
    mock.setPersonaAvailable(false);
    await click("online-agent-avatar");
    await waitFor(cdp, "再次打开确认", `!!document.getElementById("online-agent-avatar-confirm")`);
    await click("online-agent-avatar-confirm");
    await waitFor(cdp, "人设图不可用时的提示", `(() => {
      const err = document.querySelector("#online-profiles .avatar-publish-err");
      return !!err && /没有可用的头像/.test(err.textContent);
    })()`);
    assert.deepEqual(mock.avatarPublishes, [{ kind: "agent", local_avatar: true }], "publish payload must be exactly the local persona flag");

    // 成功：确认收起、档案头像换成权威回传的新地址。
    mock.setPersonaAvailable(true);
    await click("online-agent-avatar-confirm");
    await waitFor(cdp, "发布成功后档案头像更新", `(() => {
      const img = document.querySelector('#online-profiles [data-uid="${AGENT.identity_id}"] .online-avatar img');
      return !!img && img.complete && img.naturalWidth > 0
        && img.getAttribute('src') === ${JSON.stringify(mock.origin)} + "/v1/avatars/id_agent_91c84f2a/fedcba9876543210"
        && !document.getElementById("online-agent-avatar-confirm");
    })()`);
    assert.equal(mock.avatarPublishes.length, 2, "only explicit confirmed publishes reach the host");
    console.log("✔ 主 AI 头像发布：可发现入口、公开/替换确认、取消不发、失败留原头像、成功后回显权威地址");

    const { url, stores } = await cdp.eval(`({
      url: location.href, stores: [localStorage, sessionStorage].map((store) => JSON.stringify(store)),
    })`);
    assert.ok(cdp.urls.some((requestUrl) => new URL(requestUrl).pathname === `${API}/online/login`));
    assert.ok(![url, ...cdp.urls].some((value) => value.includes(ONLINE_TOKEN)), "online token leaked into a URL");
    assert.ok(!stores.some((value) => value.includes(ONLINE_TOKEN)), "online token leaked into browser storage");
    console.log("✔ 在线令牌未写入浏览器存储或 URL");
  } finally {
    cdp?.ws.close();
    if (chrome.exitCode === null && chrome.signalCode === null && chrome.pid) {
      const exited = once(chrome, "exit");
      chrome.kill("SIGKILL");
      await exited;
    }
    await mock.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

await smoke();

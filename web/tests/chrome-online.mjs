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
const HUMAN = { identity_id: "id_human_4f2a91c8", display: "阿空", kind: "human" };
const AGENT = { identity_id: "id_agent_91c84f2a", display: "诺里", kind: "agent" };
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
  let room = null;
  const roster = [];
  const moves = [];
  const historyRequests = [];
  let origin;
  const state = () => ({
    configured: connected, connected, writable: true, base_url: connected ? origin : null,
    profiles: connected ? { human: HUMAN, agent: AGENT } : {},
    lobby: connected ? { roster, rooms: [], events: [] } : null, room,
  });

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const json = (status, data, error = "") => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: status === 200, data, error }));
    };
    const ok = (data) => json(200, data);
    try {
      if (pathname.startsWith(API + "/")) {
        if (req.headers.authorization !== `Bearer ${HOST_TOKEN}`) return json(401, null, "missing host auth");
        switch (`${req.method} ${pathname.slice(API.length)}`) {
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
            const { url, token } = await readBody(req);
            if (url !== origin || token !== ONLINE_TOKEN) return json(401, null, "invalid enrollment");
            connected = true;
            return ok(state());
          }
          case "POST /online/agent/join":
            await readBody(req);
            if (room?.status !== "waiting") return json(409, null, "not waiting");
            room.chairs[1] = { seat: 1, occupied: true, ready: true, profile: AGENT };
            return ok(state());
          case "POST /online/command": {
            if (!connected) return json(401, null, "not enrolled");
            const { type, room: target, payload } = await readBody(req);
            if (type === "room.chat.history") historyRequests.push(room?.status);
            if (type !== "room.create" && (!room || target !== room.room_id)) {
              return json(409, null, "missing room");
            }
            switch (type) {
              case "room.create":
                if (payload?.kind !== "gomoku") return json(400, null, "expected gomoku");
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
  return { origin, roster, moves, historyRequests, close: () => new Promise((resolve) => server.close(resolve)) };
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
    this.ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === "Network.requestWillBeSent") this.urls.push(msg.params.request.url);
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
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `localStorage.setItem("jwt_token", ${JSON.stringify(HOST_TOKEN)})`,
    });
    await cdp.send("Page.navigate", { url: mock.origin + PAGE });

    const click = (id) => cdp.eval(`document.getElementById(${JSON.stringify(id)}).click()`);
    const visible = (id) => `document.getElementById(${JSON.stringify(id)})?.offsetParent != null`;
    await waitFor(cdp, "在线登录入口出现", `${visible("online")} && document.getElementById("online")?.dataset.bound === "1"`);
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
      input.focus();
      input.value = ${JSON.stringify(agentJoinDraft)};
      input.setSelectionRange(4, 9);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    mock.roster.push({ identity_id: "id_visitor_7c1e2d3f", display: "访客乙", kind: "human" });
    await click("online-refresh");
    await waitFor(cdp, "刷新后大厅显示第二位访客", `document.getElementById("hall-count")?.textContent.startsWith("2 人在线")`);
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

    await selectChoices({ "online-create-kind": "gomoku" });
    await click("online-create");
    await waitFor(cdp, "建房后进入等待房间", visible("online-ready"));
    await click("online-ready");
    await waitFor(cdp, "准备后按钮变为「取消准备」", `document.getElementById("online-ready")?.textContent === "取消准备"`);
    await click("online-agent-join");
    await waitFor(cdp, "邀请 AI 入席后可开局", `!!document.querySelector("#online-room .seat-card.is-agent") &&
      document.getElementById("online-start")?.disabled === false`);
    await click("online-start");
    await waitFor(cdp, "开局后棋盘可落子", `(document.querySelector("#online-room .online-board canvas")?.clientWidth || 0) > 0`);
    assert.ok(await cdp.eval(`document.getElementById("online-chat-history")?.disabled === false &&
      document.querySelector("#online-room .online-compose input")?.disabled === false`), "live room chat controls stay enabled");
    await click("online-chat-history");
    await waitFor(cdp, "进行中可手动载入聊天", `document.querySelector("#online-room .chat")?.textContent.includes("较早的聊天记录")`);
    await cdp.eval(`(() => {
      const canvas = document.querySelector("#online-room .online-board canvas");
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent("click", {
        clientX: rect.left + canvas.clientLeft + canvas.clientWidth / 2,
        clientY: rect.top + canvas.clientTop + canvas.clientHeight / 2,
        bubbles: true,
      }));
    })()`);
    await waitFor(cdp, "一步落子后显示终局", `document.getElementById("online-turn")?.textContent.includes("本局结束") &&
      !!document.querySelector("#online-room .online-result img.result-sticker")`);
    assert.deepEqual(mock.moves, ["H8"]);
    assert.ok(await cdp.eval(`(() => {
      const transcript = document.querySelector("#online-room .chat")?.textContent || "";
      return transcript.includes("终局聊天记录") && transcript.includes("较早的聊天记录");
    })() &&
      !document.querySelector("#online-room #online-chat-history, #online-room .online-compose")`),
      "terminal room keeps the transcript but hides chat controls");
    await click("online-room-leave");
    await waitFor(cdp, "返回大厅", `${visible("online-hall")} && !(${visible("online-room")})`);
    assert.deepEqual(mock.historyRequests, ["playing"], "truncated terminal transcript must not trigger history backfill");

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

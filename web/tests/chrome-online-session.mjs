#!/usr/bin/env node
/* Focused browser regression for online startup preferences and manual link control.
 *
 * User-visible contract covered here:
 * - unconfigured: login form + checkbox (default off); roster/rooms/chat hidden;
 * - auto_login survives a reload (server-side preference, not browser storage);
 * - login carries auto_login only when the box is checked;
 * - temporary disconnect hides the lobby but keeps saved credentials, the
 *   startup preference and the configuration drawer reachable;
 * - manual 上线 with the preference off reconnects for this session only;
 * - a pending connection says 「连接中」 and never toasts success early;
 * - action failures (preference / disconnect / connect 5xx) keep a visible
 *   inline error after the busy state clears (not cleared by re-render);
 * - a read-only + connected deployment keeps the 「只读」 label/explanation and
 *   disables the preference;
 * - forget login keeps the startup checkbox (the backend keeps auto_login).
 *
 * Run: cd web && node tests/chrome-online-session.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const CHROME = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
].find((candidate) => candidate && existsSync(candidate));
assert.ok(CHROME, "Chrome/Chromium not found; set CHROME");

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub/";
const HOST_TOKEN = "mock-host-jwt";
const ONLINE_TOKEN = "mock-fixed-token-0000000000000000000000000000000000";
const HUMAN = { identity_id: "id_human_4f2a91c8", display: "阿空", kind: "human", avatar_url: "" };
const AGENT = { identity_id: "id_agent_91c84f2a", display: "诺里", kind: "agent", avatar_url: "" };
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
  return JSON.parse(text || "{}");
}

async function createMock() {
  let enrolled = false;
  let connected = false;
  // active = connection task started (maybe still reconnecting); connected = ready.
  let active = false;
  let autoLogin = false;
  let writable = true;
  // endpoint → { status, times }: one-shot failures so retry paths can succeed.
  const failures = new Map();
  let origin = "";

  const state = () => ({
    configured: enrolled, connected, writable,
    active: enrolled && (active || connected),
    auto_login: autoLogin,
    base_url: enrolled ? origin : null,
    // Offline snapshots keep both profile slots like the real backend.
    profiles: connected ? { human: HUMAN, agent: AGENT } : { human: null, agent: null },
    lobby: connected ? { roster: [HUMAN, AGENT], rooms: [], events: [] } : null,
    room: null,
  });

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const json = (status, data, error = "", code = "") => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: status === 200, data, error, code }));
    };
    const ok = (data) => json(200, data);
    try {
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
      if (req.method === "GET" && pathname.startsWith("/v1/avatars/")) {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        return res.end(PNG_1X1);
      }
      if (pathname.startsWith(API + "/")) {
        if (req.headers.authorization !== `Bearer ${HOST_TOKEN}`) return json(401, null, "missing host auth");
        const endpoint = pathname.slice(API.length);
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
            // Enter active first so the UI can show 连接中 before the lobby is ready.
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
  return { origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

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
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const call = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? call.reject(new Error(`${call.method}: ${msg.error.message}`)) : call.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    };
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }
  once(method) {
    return new Promise((resolve) => {
      const off = (params) => {
        this.listeners.get(method)?.delete(off);
        resolve(params);
      };
      this.on(method, off);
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
    const reply = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (reply.exceptionDetails) throw new Error(JSON.stringify(reply.exceptionDetails).slice(0, 400));
    return reply.result ? reply.result.value : undefined;
  }
}

const shot = async (cdp, name) => {
  const png = await cdp.send("Page.captureScreenshot", { format: "png" });
  await writeFile(new URL(`./out/${name}`, import.meta.url), Buffer.from(png.data, "base64"));
};

async function waitFor(cdp, label, expression, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await cdp.eval(expression)) return;
    await sleep(100);
  }
  const face = await cdp.eval(`({
    state: document.querySelector("#online-state")?.textContent,
    error: document.querySelector("#online-link-err")?.textContent,
    formHidden: document.querySelector("#online-form")?.classList.contains("hidden"),
    bodyHidden: document.querySelector("#online-body")?.classList.contains("hidden"),
    hallHidden: document.querySelector("#online-hall")?.classList.contains("hidden"),
    prefDisabled: document.querySelector("#online-auto-login")?.disabled,
    prefChecked: document.querySelector("#online-auto-login")?.checked,
  })`);
  throw new Error(`timeout: ${label}: ${JSON.stringify(face)}`);
}

const visible = (id) => `(() => {
  const node = document.getElementById(${JSON.stringify(id)});
  return !!node && node.getClientRects().length > 0 && !node.classList.contains("hidden");
})()`;

async function main() {
  mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
  const mock = await createMock();
  const base = mock.origin;
  const control = async (query) => {
    const reply = await (await fetch(`${base}/__mock/online?${query}`)).json();
    assert.equal(reply.ok, true, `mock control failed: ${query}`);
    return reply.data;
  };
  const profile = mkdtempSync(path.join(tmpdir(), "kira-gamehub-online-session-"));
  const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run",
    "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--window-size=1280,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let devtools = "";
  chrome.stderr.on("data", (chunk) => { devtools += String(chunk); });
  const deadline = Date.now() + 15000;
  while (!/DevTools listening on (ws:\/\/\S+)/.test(devtools) && Date.now() < deadline) await sleep(50);
  const browserWs = /DevTools listening on (ws:\/\/\S+)/.exec(devtools)?.[1];
  assert.ok(browserWs, `no DevTools URL: ${devtools.slice(0, 400)}`);
  const target = await (await fetch(`http://127.0.0.1:${new URL(browserWs).port}/json/new?about:blank`,
    { method: "PUT" })).json();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  const requests = [];
  const pageErrors = [];
  cdp.on("Network.requestWillBeSent", ({ request }) => requests.push({
    method: request.method, url: request.url, postData: request.postData || "",
  }));
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => pageErrors.push(exceptionDetails.text));
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `localStorage.setItem("jwt_token", ${JSON.stringify(HOST_TOKEN)})`,
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    const open = async () => {
      const loaded = cdp.once("Page.loadEventFired");
      await cdp.send("Page.navigate", { url: `${base}${PAGE}` });
      await loaded;
      await waitFor(cdp, "module boot", `!document.getElementById("online-auto-login")?.disabled`);
    };
    const openDrawerAndOnlineTab = async () => {
      await cdp.eval(`document.getElementById("online").open = true;
        document.getElementById("tab-online").click();
        document.getElementById("online").scrollIntoView({ block: "start" }); true`);
      await sleep(250);
    };
    const postAt = (endpoint) => requests.filter((r) => r.method === "POST"
      && r.url === `${base}${API}${endpoint}`);
    const bodyOf = (row) => { try { return JSON.parse(row.postData || "{}"); } catch { return {}; } };

    await open();
    await openDrawerAndOnlineTab();

    /* Unconfigured: form visible, preference default off and enabled, lobby hidden. */
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), false,
      "auto login must default to off");
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").disabled`), false,
      "preference should be usable once the status is known");
    assert.ok(await cdp.eval(visible("online-form")), "unconfigured users still get the URL/token form");
    assert.equal(await cdp.eval(visible("online-body")), false, "saved-login body stays hidden before login");
    assert.equal(await cdp.eval(visible("online-hall")), false, "roster/rooms/chat stay hidden while unconfigured");
    assert.ok(await cdp.eval(visible("online-connect-prompt")), "connect prompt replaces the lobby");
    await shot(cdp, "online-session-unconfigured.png");

    /* Toggle + reload: the preference is server-side and survives startup. */
    await cdp.eval(`document.getElementById("online-auto-login").click(); true`);
    await waitFor(cdp, "preferences saved", `document.getElementById("online-auto-login").checked === true
      && document.getElementById("online-link-err").classList.contains("hidden")`);
    await sleep(200);
    const prefPosts = postAt("/online/preferences");
    assert.equal(prefPosts.length, 1, "one preference write per toggle");
    assert.deepEqual(bodyOf(prefPosts[0]), { auto_login: true });

    await open();
    await openDrawerAndOnlineTab();
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), true,
      "auto_login must survive a reload");

    /* Enroll: the checked preference rides along once; the lobby appears. */
    await cdp.eval(`document.getElementById("online-url").value = ${JSON.stringify(base)};
      document.getElementById("online-token").value = ${JSON.stringify(ONLINE_TOKEN)};
      document.getElementById("online-connect").click(); true`);
    await waitFor(cdp, "logged in", `${visible("online-hall")} && ${visible("online-body")}`);
    const login = postAt("/online/login").at(-1);
    assert.deepEqual(bodyOf(login), { url: base, token: ONLINE_TOKEN, auto_login: true });
    assert.equal(await cdp.eval(visible("online-form")), false, "saved credentials hide the login form");
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), true);
    assert.ok(await cdp.eval(visible("online-disconnect")), "connected state offers 离线");
    assert.equal(await cdp.eval(visible("online-connect-now")), false, "connected state hides 上线");
    assert.equal(await cdp.eval(visible("online-connect-prompt")), false, "connect prompt yields to the lobby");
    await shot(cdp, "online-session-connected.png");

    /* Refresh must not trigger connect: reload the page (preference on) and
       assert on the request log once the state has actually rendered. The
       counter is snapshotted so earlier manual connect attempts don't count. */
    const connectPosts = () => postAt("/online/connect").length;
    const connectsBeforeReload = connectPosts();
    await open();
    await openDrawerAndOnlineTab();
    await waitFor(cdp, "reload shows connected lobby", `${visible("online-hall")}`);
    assert.equal(connectPosts(), connectsBeforeReload,
      "reload with a ready connection must never POST /online/connect");

    /* Read-only + connected: keep the 「只读」 label and the explanation,
       and do not let the preference change. */
    await control("writable=0");
    await cdp.eval(`document.getElementById("online-refresh").click(); true`);
    await waitFor(cdp, "readonly connected", `/只读/.test(document.getElementById("online-state").textContent)`);
    assert.equal(await cdp.eval(visible("online-readonly-note")), true,
      "read-only explanation must not hide with the login form");
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").disabled`), true,
      "read-only deployment cannot change the startup preference");
    await control("writable=1");
    await cdp.eval(`document.getElementById("online-refresh").click(); true`);
    await waitFor(cdp, "writable again", `/已连接/.test(document.getElementById("online-state").textContent)`);

    /* Preference save failure: after prefBusy clears the inline error must
       remain visible (not just at catch time) and the box rolls back. */
    await control("fail=/online/preferences&status=503");
    await cdp.eval(`document.getElementById("online-auto-login").click(); true`);
    await waitFor(cdp, "preference error", `${visible("online-link-err")}
      && document.getElementById("online-auto-login").disabled === false`);
    assert.match(await cdp.eval(`document.getElementById("online-link-err").textContent`), /\S/);
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), true,
      "failed save rolls the checkbox back to the server value");

    /* Disconnect failure: request settles, session stays connected. */
    await control("fail=/online/disconnect&status=503");
    await cdp.eval(`document.getElementById("online-disconnect").click(); true`);
    await waitFor(cdp, "disconnect error", `${visible("online-link-err")}
      && ${visible("online-disconnect")}
      && document.getElementById("online-disconnect").disabled === false
      && document.getElementById("online-disconnect").textContent.trim() === "离线"
      && ${visible("online-hall")}`);
    assert.match(await cdp.eval(`document.getElementById("online-link-err").textContent`), /\S/);
    assert.match(await cdp.eval(`document.getElementById("online-state").textContent`), /已连接/,
      "a failed disconnect leaves the session connected");

    /* Temporary offline: lobby hidden, config stays, preference untouched. */
    await cdp.eval(`document.getElementById("online-disconnect").click(); true`);
    await waitFor(cdp, "offline", `/已离线/.test(document.getElementById("online-state").textContent)
      && !${visible("online-hall")}`);
    assert.equal(await cdp.eval(visible("online-form")), false, "offline keeps saved credentials (no re-enrollment)");
    assert.ok(await cdp.eval(visible("online-body")), "offline drawer shows the saved login");
    assert.equal(await cdp.eval(visible("online-offline-note")), true);
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), true,
      "temporary offline must not clear the startup preference");
    assert.ok(await cdp.eval(visible("online-connect-now")));
    assert.equal(await cdp.eval(visible("online-disconnect")), false);
    assert.equal(await cdp.eval(visible("online-hall")), false, "roster/rooms/chat stay hidden while offline");
    assert.ok(await cdp.eval(visible("online")), "the online config entry remains reachable");
    assert.equal(await cdp.eval(`document.getElementById("online-connect-title").textContent`),
      "在线大厅暂时离线");
    assert.equal(await cdp.eval(`document.getElementById("online-meta").textContent.includes("登录已经保存")`),
      false, "the saved-login sentence should appear once, in the landing note");
    assert.deepEqual(bodyOf(postAt("/online/disconnect").at(-1)), {});
    await shot(cdp, "online-session-offline.png");

    /* Turning startup auto-login off must not reconnect by itself. */
    await cdp.eval(`document.getElementById("online-auto-login").click(); true`);
    await waitFor(cdp, "auto off", `document.getElementById("online-auto-login").checked === false`);
    await sleep(200);
    assert.deepEqual(bodyOf(postAt("/online/preferences").at(-1)), { auto_login: false });
    assert.equal(await cdp.eval(visible("online-hall")), false, "changing the preference does not connect");

    /* Manual 上线 failure: inline error survives after the button re-enables. */
    await control("fail=/online/connect&status=503");
    await cdp.eval(`document.getElementById("online-connect-now").click(); true`);
    await waitFor(cdp, "connect error", `${visible("online-link-err")}
      && ${visible("online-connect-now")}
      && document.getElementById("online-connect-now").disabled === false
      && document.getElementById("online-connect-now").textContent.trim() === "上线"`);
    assert.match(await cdp.eval(`document.getElementById("online-link-err").textContent`), /\S/);
    assert.match(await cdp.eval(`document.getElementById("online-state").textContent`), /已离线/,
      "a failed connect request keeps the saved login offline");

    /* Manual 上线 works with the preference off and leaves it off. While the
       connection task is active but not ready, the UI must say 连接中. */
    await cdp.eval(`document.getElementById("online-connect-now").click(); true`);
    await waitFor(cdp, "connecting", `/连接中/.test(document.getElementById("online-state").textContent)
      && ${visible("online-disconnect")} && !${visible("online-connect-now")}
      && !${visible("online-hall")}`);
    await waitFor(cdp, "connecting toast", `[...document.querySelectorAll(".toast-root .toast")]
      .some((t) => /正在连接在线大厅/.test(t.textContent))`);
    assert.equal(await cdp.eval(`[...document.querySelectorAll(".toast-root .toast")]
      .some((t) => /已上线在线大厅/.test(t.textContent))`), false,
      "a pending connection must not toast success");
    assert.equal(await cdp.eval(`document.getElementById("online-connect-title").textContent`),
      "正在连接在线大厅");
    assert.equal(await cdp.eval(`document.getElementById("online-connect-open").disabled`), true,
      "the prompt cannot start a second connection while active");
    await shot(cdp, "online-session-connecting.png");
    await waitFor(cdp, "manual connect", `${visible("online-hall")}`);
    assert.deepEqual(bodyOf(postAt("/online/connect").at(-1)), {});
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), false,
      "manual connect must not flip the startup preference on");

    /* Offline + reload: startup stays offline because the preference is off. */
    await cdp.eval(`document.getElementById("online-disconnect").click(); true`);
    await waitFor(cdp, "offline again", `/已离线/.test(document.getElementById("online-state").textContent)`);
    await open();
    await openDrawerAndOnlineTab();
    await waitFor(cdp, "offline after reload", `/已离线/.test(document.getElementById("online-state").textContent)
      && document.getElementById("online-auto-login").checked === false`);
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), false);
    assert.equal(await cdp.eval(visible("online-hall")), false, "no implicit startup login when the box is off");
    assert.equal(await cdp.eval(visible("online-form")), false, "credentials are still saved");
    assert.ok(await cdp.eval(visible("online-connect-now")));
    const connectsBeforeOfflineReload = connectPosts();
    await open();
    await openDrawerAndOnlineTab();
    await waitFor(cdp, "offline after reload", `/已离线/.test(document.getElementById("online-state").textContent)
      && document.getElementById("online-auto-login").checked === false`);
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), false);
    assert.equal(await cdp.eval(visible("online-hall")), false, "no implicit startup login when the box is off");
    assert.equal(await cdp.eval(visible("online-form")), false, "credentials are still saved");
    assert.ok(await cdp.eval(visible("online-connect-now")));
    assert.equal(connectPosts(), connectsBeforeOfflineReload,
      "reload with the preference off must not auto-connect");

    /* Forget login keeps the startup checkbox (the backend keeps auto_login). */
    await cdp.eval(`document.getElementById("online-auto-login").click(); true`);
    await waitFor(cdp, "pref on before logout", `document.getElementById("online-auto-login").checked === true
      && document.getElementById("online-link-err").classList.contains("hidden")`);
    assert.deepEqual(bodyOf(postAt("/online/preferences").at(-1)), { auto_login: true });
    await cdp.eval(`window.confirm = () => true; document.getElementById("online-forget").click(); true`);
    await waitFor(cdp, "logged out", `${visible("online-form")} && !${visible("online-body")}`);
    assert.equal(await cdp.eval(`document.getElementById("online-auto-login").checked`), true,
      "forget login keeps the startup preference");
    assert.equal(await cdp.eval(visible("online-readonly-note")), false);
    const afterLogout = await (await fetch(`${base}${API}/online`, {
      headers: { Authorization: `Bearer ${HOST_TOKEN}` },
    })).json();
    assert.equal(afterLogout.data.auto_login, true);
    assert.deepEqual(afterLogout.data.profiles, { human: null, agent: null },
      "offline snapshot keeps both profile slots like the real backend");

    /* No token or preference state is parked in browser storage or URLs. */
    const privacy = await cdp.eval(`({
      local: {...localStorage}, session: {...sessionStorage}, url: location.href,
    })`);
    assert.ok(!JSON.stringify(privacy.local).includes(ONLINE_TOKEN), "token leaked into localStorage");
    assert.ok(!JSON.stringify(privacy.session).includes(ONLINE_TOKEN), "token leaked into sessionStorage");
    assert.ok(!privacy.url.includes(ONLINE_TOKEN), "token leaked into the page URL");
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(", ")}`);

    console.log("online session browser check: ok");
    console.log("screenshots: web/tests/out/online-session-{unconfigured,connected,connecting,offline}.png");
  } finally {
    try { cdp.ws.close(); } catch { /* already closed */ }
    if (chrome.exitCode === null) {
      chrome.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => chrome.once("exit", resolve)), sleep(3000)]);
      if (chrome.exitCode === null) chrome.kill("SIGKILL");
    }
    await mock.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
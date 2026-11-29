/* chrome-lobby-media.mjs — 真实 Chrome 里跑实际大厅页面，验证公开附件（Kira）。
 *
 * 范围（只读/loopback，无令牌）：
 * - 实际网页 index.html + hub.js，mock 宿主 /online 返回带图片和语音的大厅事件；
 * - 图片必须真实解码（naturalWidth > 0）；
 * - 语音在点击前不发请求，点击后从公开地址取 WAV 并进入播放/结束状态；
 * - 图片与语音请求都不带 Authorization；index.html 的 no-referrer 让两者都不带 Referer；
 * - media-only 行有可读占位/附件；引用 media-only 行时引用块回退成「图片」；
 * - 轮询重建后已载入图片不会掉回骨架，语音芯片还在。
 *
 * 运行：cd web && node tests/chrome-lobby-media.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const IMAGE_ID = "0123456789abcdef".repeat(4);
const VOICE_ID = "fedcba9876543210".repeat(4);
const IMAGE = readFileSync(new URL("./fixtures/lobby-image.png", import.meta.url));
const VOICE = readFileSync(new URL("./fixtures/lobby-voice.wav", import.meta.url));

const human = { identity_id: "human-media", display: "阿空", kind: "human", avatar_url: "" };
const agent = { identity_id: "agent-media", display: "诺里", kind: "agent", avatar_url: "" };
const mediaRequests = [];
let baseUrl = "";

const state = {
  configured: true,
  connected: true,
  writable: true,
  base_url: "",
  profiles: { human, agent },
  lobby: {
    roster: [human, agent],
    rooms: [],
    events: [
      {
        msg_id: "m-media-image", seq: 1, sender: agent, text: "",
        media: { kind: "image", media_id: IMAGE_ID },
      },
      {
        msg_id: "m-media-voice", seq: 2, sender: agent, text: "听听这个",
        media: { kind: "voice", media_id: VOICE_ID },
      },
      { msg_id: "m-text", seq: 3, sender: human, text: "普通文字照旧" },
      {
        msg_id: "m-quote", seq: 4, sender: human, text: "这张图有意思",
        quote: { seq: 1, msg_id: "m-media-image", excerpt: "" },
      },
    ],
  },
  room: null,
  spectator_room: null,
  installation_seated_rooms: [],
};

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname === `/v1/lobby/media/image/${IMAGE_ID}`) {
      mediaRequests.push({ kind: "image", referer: req.headers.referer || "",
        authorization: req.headers.authorization || "", cookie: req.headers.cookie || "" });
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      return res.end(IMAGE);
    }
    if (pathname === `/v1/lobby/media/voice/${VOICE_ID}`) {
      mediaRequests.push({ kind: "voice", referer: req.headers.referer || "",
        authorization: req.headers.authorization || "", cookie: req.headers.cookie || "" });
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
      return res.end(VOICE);
    }
    if (pathname.startsWith(`${API}/`)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ ok: true, data: state }));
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
baseUrl = `http://127.0.0.1:${port}`;
state.base_url = baseUrl;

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
  async eval(expression, { userGesture = false } = {}) {
    const r = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result ? r.result.value : undefined;
  }
}

async function waitFor(cdp, label, expression, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await cdp.eval(expression)) return;
    } catch { /* page still navigating */ }
    await sleep(50);
  }
  throw new Error(`timeout: ${label}`);
}

async function waitUntil(label, predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error(`timeout: ${label}`);
}

const profile = mkdtempSync(join(tmpdir(), "gamehub-lobby-media-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--force-prefers-reduced-motion",
  "--mute-audio", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let devtools = "";
chrome.stderr.on("data", (chunk) => { devtools += String(chunk); });
const started = Date.now();
while (!/DevTools listening on (ws:\/\/\S+)/.test(devtools) && Date.now() - started < 15000) await sleep(50);
const browserWs = /DevTools listening on (ws:\/\/\S+)/.exec(devtools)?.[1];
assert.ok(browserWs, `no DevTools URL: ${devtools.slice(0, 300)}`);
const target = await (await fetch(`http://127.0.0.1:${new URL(browserWs).port}/json/new?about:blank`,
  { method: "PUT" })).json();
const cdp = new Cdp(target.webSocketDebuggerUrl);
const imageRow = `#lobby-chat .lobby-line[data-msg-id="m-media-image"]`;
const voiceRow = `#lobby-chat .lobby-line[data-msg-id="m-media-voice"]`;
const quoteRow = `#lobby-chat .lobby-line[data-msg-id="m-quote"]`;
const chip = `${voiceRow} .lobby-voice-chip`;

try {
  await cdp.open;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${baseUrl}${PAGE}/index.html` });
  await loaded;
  await waitFor(cdp, "online module boot",
    `(() => { const s = document.getElementById("online-state"); return !!s && !/未连接/.test(s.textContent); })()`);
  await cdp.eval(`document.getElementById("online").open = true; document.getElementById("tab-online").click(); true`);
  await waitFor(cdp, "lobby visible",
    `!document.getElementById("panel-online").classList.contains("hidden")
      && document.querySelectorAll("#online-lobby > .hall-block").length === 3`);

  // 图片必须真实解码，而不是只挂了一个 img 元素。
  await waitFor(cdp, "image media loaded",
    `(() => { const img = document.querySelector(${JSON.stringify(`${imageRow} .lobby-media-image img.is-ready`)});
      return !!img && img.complete && img.naturalWidth > 1; })()`);

  const before = {
    image: await cdp.eval(`(() => { const img = document.querySelector(${JSON.stringify(`${imageRow} .lobby-media-image img.is-ready`)});
      return { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight, src: img.currentSrc || img.src }; })()`),
    imageRowLabel: await cdp.eval(`document.querySelector(${JSON.stringify(imageRow)}).getAttribute("aria-label")`),
    voiceCaption: await cdp.eval(`document.querySelector(${JSON.stringify(`${voiceRow} .line-text`)}).textContent`),
    quoteText: await cdp.eval(`document.querySelector(${JSON.stringify(`${quoteRow} .line-quote-text`)}).textContent`),
    voiceRequests: mediaRequests.filter((r) => r.kind === "voice").length,
    chips: await cdp.eval(`document.querySelectorAll(${JSON.stringify(chip)}).length`),
    voicePlaying: await cdp.eval(`document.querySelector(${JSON.stringify(chip)}).classList.contains("playing")`),
  };
  assert.equal(before.image.complete, true);
  assert.ok(before.image.width > 1 && before.image.height > 1, `image must decode: ${JSON.stringify(before.image)}`);
  assert.equal(before.voiceRequests, 0, "语音在点击前不能发请求");
  assert.equal(before.chips, 1, "大厅里应有一个语音芯片");
  assert.equal(before.voicePlaying, false, "语音在点击前不能处于播放中");
  // media-only 行不能只剩头像/昵称：应带图片节点，且读屏文本要能说明是图片。
  assert.match(before.imageRowLabel, /图片/, "media-only 行的读屏文本要能说明是图片");
  assert.equal(before.voiceCaption, "听听这个", "附件带有 caption 时必须照常显示");
  assert.equal(before.quoteText, "图片", "引用 media-only 行且没有摘录时回退成「图片」");

  // 轮询重建：同一条消息的图片节点被复用，仍保持已载入状态。
  await cdp.eval(`document.getElementById("online-hall-refresh").click(); true`);
  await sleep(600);
  const afterRefresh = await cdp.eval(`(() => {
    const row = document.querySelector(${JSON.stringify(imageRow)});
    const img = row && row.querySelector(".lobby-media-image img.is-ready");
    return { ready: !!img && img.complete && img.naturalWidth > 1,
      skeletons: row ? row.querySelectorAll(".msg-media-loading:not(:empty)").length : -1,
      chips: document.querySelectorAll(${JSON.stringify(chip)}).length };
  })()`);
  assert.equal(afterRefresh.ready, true, "轮询重建后图片不能掉回骨架");
  assert.equal(afterRefresh.skeletons, 0, "已载入图片不该再显示骨架");
  assert.equal(afterRefresh.chips, 1, "轮询重建后语音芯片仍在");

  // 监听芯片文字变化，记录「播放中」到结束；真实鼠标点击提供用户手势。
  await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(chip)});
    window.__voiceStates = [];
    const push = () => { const text = el.textContent; if (window.__voiceStates.at(-1) !== text) window.__voiceStates.push(text); };
    push();
    new MutationObserver(push).observe(el, { childList: true, characterData: true, subtree: true });
    return true;
  })()`);
  await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(chip)});
    el.scrollIntoView({ block: "center", inline: "center" });
    return true;
  })()`);
  await sleep(150);
  const rect = await cdp.eval(`(() => { const r = document.querySelector(${JSON.stringify(chip)}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });

  await waitUntil("voice request starts", () => mediaRequests.filter((r) => r.kind === "voice").length === 1, 5000);
  await waitFor(cdp, "voice playing recorded", `window.__voiceStates.some((text) => /播放中/.test(text))`, 5000);
  await waitFor(cdp, "voice ended", `!document.querySelector(${JSON.stringify(chip)}).classList.contains("playing")`, 5000);
  await sleep(120);
  const after = {
    voiceRequests: mediaRequests.filter((r) => r.kind === "voice").length,
    states: await cdp.eval(`window.__voiceStates`),
    finalText: await cdp.eval(`document.querySelector(${JSON.stringify(chip)}).textContent`),
    requests: mediaRequests,
  };
  assert.equal(after.voiceRequests, 1, "一次点击只取一次语音");
  assert.ok(after.states.some((text) => /播放中/.test(text)), `未看到播放中状态: ${JSON.stringify(after.states)}`);
  assert.ok(!/播放中/.test(after.finalText), `语音应自然结束而不是卡在播放中: ${after.finalText}`);

  for (const request of after.requests) {
    assert.equal(request.authorization, "", `${request.kind}: 不能带 Authorization`);
    assert.equal(request.referer, "", `${request.kind}: index.html 的 no-referrer 必须生效`);
    assert.equal(request.cookie, "", `${request.kind}: 本次 loopback 没有 cookie`);
  }
  assert.deepEqual(new Set(after.requests.map((r) => r.kind)), new Set(["image", "voice"]));

  // 视觉与窄屏证据：附件在 375 / 1280 下不撑破大厅列，读屏文案与语音芯片同在。
  const shots = [];
  for (const [width, height] of [[375, 812], [1280, 900]]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: width < 600,
    });
    await sleep(220);
    const layout = await cdp.eval(`(() => ({
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      image: (() => { const img = document.querySelector(${JSON.stringify(`${imageRow} .lobby-media-image img.is-ready`)});
        if (!img) return null; const r = img.getBoundingClientRect(); return { w: r.width, h: r.height }; })(),
      chip: (() => { const el = document.querySelector(${JSON.stringify(chip)});
        if (!el) return null; const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; })(),
      column: (() => { const r = document.getElementById("online-lobby").getBoundingClientRect(); return { w: r.width }; })(),
    }))()`);
    assert.equal(layout.overflow, false, `${width}px: 大厅附件不能造成横向溢出`);
    assert.ok(layout.image && layout.image.w > 1 && layout.image.h > 1, `${width}px: 图片必须占位可见`);
    assert.ok(layout.image.w <= layout.column.w + 1, `${width}px: 图片不能超出大厅列`);
    assert.ok(layout.chip && layout.chip.w > 1, `${width}px: 语音芯片必须可见`);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(OUT, `lobby-media-kira-${width}.png`), Buffer.from(shot.data, "base64"));
    shots.push({ width, ...layout });
  }

  console.log(JSON.stringify({
    ok: true, image: before.image, imageRowLabel: before.imageRowLabel,
    voiceCaption: before.voiceCaption, quoteText: before.quoteText,
    voiceStates: after.states, finalText: after.finalText, requests: after.requests,
    layout: shots, out: OUT,
  }, null, 2));
} finally {
  try { cdp.ws.close(); } catch { /* ignore */ }
  chrome.kill();
  server.close();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
}
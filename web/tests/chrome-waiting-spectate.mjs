/* Focused browser check for the waiting-room spectator path: authoritative
 * occupants are rendered, the transfer button is present, and the browser sends
 * only {owner} to room.seat.transfer. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
assert.ok(CHROME, "Set CHROME to a Chrome/Chromium executable");
const WEB = fileURLToPath(new URL("../", import.meta.url));
const API = "/api/plugin/kira-plugin-gamehub";
const PAGE = "/page/plugin/kira-plugin-gamehub/hub";
const roomId = "waiting-room-1";
const spectatorState = {
  configured: true, connected: true, writable: true,
  profiles: {
    human: { identity_id: "human-1", display: "Me", kind: "human", avatar_url: "" },
    agent: { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "" },
  },
  lobby: { roster: [], rooms: [], events: [] },
  room: null,
  agent_room: { id: roomId, kind: "uno", status: "waiting", owned: true, ready: false, can_start: false },
  spectator_room: {
    room_id: roomId, kind: "uno", status: "waiting", viewer_role: "spectator",
    seq: 4, room_version: 7, chairs: [], view: null,
    occupants: [
      { identity_id: "agent-1", seat: null, ready: false,
        profile: { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "" } },
    ],
    seat_transfer: { owner: "human", expected_version: 7 },
  },
  installation_seated_rooms: [roomId],
};
const memberState = {
  configured: true, connected: true, writable: true,
  profiles: {
    human: { identity_id: "human-1", display: "Me", kind: "human", avatar_url: "" },
    agent: { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "" },
  },
  lobby: { roster: [], rooms: [], events: [] },
  room: { room_id: roomId, kind: "uno", status: "waiting", viewer_role: "player",
    seq: 5, room_version: 8, seats: [], chairs: [], view: null, chat: { seq: 0, events: [] },
    occupants: [{ identity_id: "human-1", seat: 0, ready: true,
      profile: { identity_id: "human-1", display: "Me", kind: "human", avatar_url: "" } }],
    seat_transfer: { owner: "agent", expected_version: 8 } },
  agent_room: null, spectator_room: null, installation_seated_rooms: [roomId],
};
let scenario = "observer";
let command = null;
const probe = `<script>
(() => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async () => {
    for (let i = 0; i < 100; i += 1) {
      if (document.getElementById("tab-online") && document.getElementById("online")?.dataset.bound === "1") break;
      await wait(100);
    }
    document.getElementById("tab-online")?.click();
    for (let i = 0; i < 100; i += 1) {
      if (document.getElementById("online-seat-transfer")) break;
      await wait(100);
    }
    // 等待房与对局中房间同一套座位卡：名单就是座位卡上的名字。
    const roster = [...document.querySelectorAll("#online-room .seat")].map((e) => e.textContent.trim());
    const transfer = document.getElementById("online-seat-transfer");
    transfer?.click();
    await wait(700);
    const payload = await fetch("/__command").then((r) => r.json()).catch(() => null);
    document.body.dataset.waitingProbe = JSON.stringify({
      roster, transfer: transfer?.textContent.trim() || "",
      note: document.querySelector("#online-room .online-note")?.textContent.trim() || "",
      command: payload,
    });
  };
  run().catch((e) => { document.body.dataset.waitingProbe = JSON.stringify({ error: String(e) }); });
})();
</script>`;
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  try {
    if (pathname === "/__command") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(command));
      return;
    }
    if (pathname.startsWith(`${API}/`)) {
      const endpoint = pathname.slice(API.length);
      if (endpoint === "/online" || endpoint === "/online/login") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, data: scenario === "member" ? memberState : spectatorState }));
        return;
      }
      if (endpoint === "/online/command") {
        let body = "";
        for await (const chunk of req) body += chunk;
        command = JSON.parse(body);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, data: {} }));
        return;
      }
      if (endpoint === "/ping") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, data: {} })); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data: {} }));
      return;
    }
    if (!pathname.startsWith(`${PAGE}/`)) throw new Error("not found");
    const relative = pathname.slice(PAGE.length + 1) || "index.html";
    const file = join(WEB, relative);
    let body = await readFile(file);
    if (relative === "index.html") {
      scenario = searchParams.get("scenario") === "member" ? "member" : "observer";
      body = Buffer.from(String(body).replace("</body>", `${probe}</body>`));
    }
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
try {
  const { stdout } = await promisify(execFile)(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--window-size=${process.env.WAIT_WIDTH || "390"},${process.env.WAIT_HEIGHT || "844"}`, "--force-prefers-reduced-motion", "--virtual-time-budget=12000", "--dump-dom",
    `http://127.0.0.1:${port}${PAGE}/index.html?scenario=${process.env.WAITING_SCENARIO || "observer"}`,
  ], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
  const raw = /data-waiting-probe="([^"]*)"/.exec(stdout)?.[1];
  assert.ok(raw, `no waiting probe result: ${stdout.slice(-800)}`);
  const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  assert.ok(!result.error, result.error);
  assert.equal(result.roster.length, 1, JSON.stringify(result));
  assert.ok(!/空位|等一位玩家/.test(result.roster.join(" ")), "phantom empty seats rendered");
  const expectedOwner = process.env.WAITING_SCENARIO === "member" ? "agent" : "human";
  assert.equal(result.transfer, expectedOwner === "agent" ? "交给 AI 入座" : "换我入座");
  assert.equal(result.command.type, "room.seat.transfer");
  assert.deepEqual(result.command.payload, { owner: expectedOwner });
  assert.equal(result.command.room, roomId);
  assert.ok(!JSON.stringify(result.command).includes("expected_version"), "expected_version leaked into command");
  console.log(JSON.stringify({ ok: true, scenario: expectedOwner, roster: result.roster, transfer: result.transfer, command: result.command }, null, 2));
} finally {
  server.close();
}

/* online-auto-login.test.js — startup auto-login normalization and page contract (no network).
 *
 * Covers:
 * 1) `GET /online` auto_login survives Kira normalization; absent means false
 *    (no implicit startup login);
 * 2) auto_login is a saved-credential startup preference, separate from connected;
 * 3) `active` (connection task started) can express reconnecting independently;
 * 4) page: unchecked by default, preference/config live outside the form, and
 *    offline only hides the lobby area;
 * 5) online-hub.js: preference goes through preferences; connect/disconnect use
 *    empty bodies; login carries auto_login only when checked.
 *
 * Behavioral coverage (connecting / failure copy / read-only) runs in a real
 * browser via chrome-online-session.mjs.
 *
 * Run: cd web && node --test tests/online-auto-login.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { normalizeOnlineState } from "../shared/online-core.js";
import { normalizeOnlineStateKira } from "../shared/online.js";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("auto_login 归一：true/false 都保留，字段缺席按 false", () => {
  for (const normalize of [normalizeOnlineState, normalizeOnlineStateKira]) {
    assert.equal(normalize({ configured: true, connected: false, auto_login: true }).autoLogin, true);
    assert.equal(normalize({ configured: true, connected: true, auto_login: false }).autoLogin, false);
    assert.equal(normalize({ configured: true, connected: true }).autoLogin, false);
    assert.equal(normalize(null).autoLogin, false);
  }
});

test("auto_login 不受 connected 影响：临时离线时偏好仍在", () => {
  const offline = normalizeOnlineState({
    configured: true, connected: false, auto_login: true, base_url: "https://lobby.example.com",
  });
  assert.equal(offline.connected, false);
  assert.equal(offline.configured, true);
  assert.equal(offline.autoLogin, true);
  assert.equal(offline.lobby, null);
  assert.equal(offline.base_url, "https://lobby.example.com");

  const online = normalizeOnlineState({ configured: true, connected: true, auto_login: true });
  assert.equal(online.connected, true);
  assert.equal(online.autoLogin, true);
});

test("active 是连接任务已启动：可独立于 connected 表达正在重连", () => {
  for (const normalize of [normalizeOnlineState, normalizeOnlineStateKira]) {
    const connecting = normalize({ configured: true, active: true, connected: false, auto_login: true });
    assert.equal(connecting.active, true);
    assert.equal(connecting.connected, false);
    assert.equal(connecting.configured, true);
    assert.equal(normalize({ configured: true, connected: true }).active, false);
    assert.equal(normalize({ configured: true }).active, false);
  }
});

test("页面默认不勾选启动自动登录，且偏好与配置入口独立于大厅区域", () => {
  const html = read("index.html");
  assert.match(html, /<input\b[^>]*\bid="online-auto-login"[^>]*\btype="checkbox"/);
  assert.doesNotMatch(html, /id="online-auto-login"[^>]*\bchecked\b/);
  assert.match(html, /启动时自动登录/);
  assert.match(html, /下次启动游戏中心服务时/);
  // The preference and the read-only note live outside #online-form / #online-body,
  // so they are visible both before login and while credentials are saved.
  assert.match(html, /<div class="online-pref">[\s\S]*?<\/div>[\s\S]*?<form id="online-form"/);
  assert.match(html, /id="online-link-err"/);
  assert.match(html, /<details id="online"[\s\S]*?<form id="online-form"/);
  assert.match(html, /<section id="online-hall"[^>]*class="[^"]*hidden/);
  assert.match(html, /<button id="online-connect-now"[^>]*class="[^"]*hidden/);
  assert.match(html, /<button id="online-disconnect"[^>]*class="[^"]*hidden/);
  assert.match(html, /忘记登录/);
});

test("偏好/上线/离线的请求控制拆在独立模块，页面只注入状态与渲染", () => {
  const hub = read("online-hub.js");
  const link = read("online-link-control.js");
  // The request lifecycle lives in the module; the page injects its single state.
  assert.match(hub, /createOnlineLinkControl\(\{/);
  assert.doesNotMatch(link, /\bONLINE\b/, "module must not keep a second page-state copy");
  assert.match(link, /api\("\/online\/preferences",\s*\{\s*method:\s*"POST",\s*body:\s*\{\s*auto_login:\s*wanted\s*\},?\s*\}\)/);
  assert.match(link, /api\("\/online\/connect",\s*\{\s*method:\s*"POST",\s*body:\s*\{\s*\}\s*\}\)/);
  assert.match(link, /api\("\/online\/disconnect",\s*\{\s*method:\s*"POST",\s*body:\s*\{\s*\}\s*\}\)/);
  // Unchecked keeps the historical body shape; only a checked box adds auto_login.
  assert.match(hub, /body:\s*autoLogin\s*\?\s*\{\s*url,\s*token,\s*auto_login:\s*true\s*\}\s*:\s*\{\s*url,\s*token\s*\}/);
  // `active` drives the 「连接中」 and 「离线」 entries; `connected` alone is not enough.
  assert.match(hub, /data\?\.active/);
  assert.match(hub, /const linkActive = active \|\| connected/);
  // A failed action is stored on state and re-applied after re-render.
  assert.match(hub, /ONLINE\.linkError/);
  assert.match(hub, /showOnlineError\("online-link-err", ONLINE\.linkError\)/);
  // Fixed full-state contract: no old-backend fallbacks that force a local value.
  assert.doesNotMatch(link, /hasOwnProperty\.call\(reply/);
  assert.doesNotMatch(hub, /replyHadAutoLogin|keepAutoLogin/);
  // Commands may still return non-state payloads: keep the original shape check.
  assert.match(hub, /const looksLikeState = data && typeof data === "object"/);
});
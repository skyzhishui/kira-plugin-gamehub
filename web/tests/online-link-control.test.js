/* online-link-control.test.js — the plain-HTTP switch request lifecycle and the
 * two-step confirmation used inside the host's sandboxed plugin iframe.
 *
 * The control is dependency-injected and DOM-free, so these tests drive the
 * real module with stubs: the write must adopt the server's full state reply,
 * a locked reply must stay checked, and a failed write must roll back only the
 * snapshot it optimistically mutated while surfacing the failure.
 *
 * Run: cd web && node --test tests/online-link-control.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createArmConfirm, createOnlineLinkControl } from "../online-link-control.js";
import { normalizeOnlineStateKira } from "../shared/online.js";

function setup({ api: apiOverride, reply, disarmForget } = {}) {
  const calls = [];
  // Mirrors what renderOnline does with the live snapshot, without a DOM.
  const box = { checked: false, disabled: false };
  const state = {
    data: { writable: true, configured: false, autoLogin: false, allowHttp: false, allowHttpLocked: false },
    state: "ok",
    busy: false,
    linkAction: "",
    prefBusy: false,
    linkError: "",
  };
  let revalidations = 0;
  const deps = {
    state,
    api: apiOverride || (async (path, opts) => {
      calls.push({ path, opts });
      return reply;
    }),
    acceptState: (next) => {
      // Mirrors the page: the shared normalizer is the two-plugin gate, so the
      // Kira-only lock flag is mapped next to it in adoptOnline.
      const adopted = normalizeOnlineStateKira(next);
      adopted.allowHttpLocked = next?.allow_http_locked === true;
      state.data = adopted;
      return adopted;
    },
    render: () => {
      box.checked = state.data ? state.data.allowHttp === true : false;
      box.disabled = state.busy || !!state.linkAction || state.prefBusy;
    },
    schedulePoll: () => calls.push({ path: "poll" }),
    toast: (message, kind) => calls.push({ path: "toast", message, kind }),
    errorText: (err) => String((err && err.message) || "没连上本机插件，稍后再试"),
    setLinkError: (message) => { state.linkError = message || ""; },
    showOnlineTab: () => {},
    revalidateUrl: () => { revalidations += 1; },
    disarmForget,
  };
  const control = createOnlineLinkControl(deps);
  const writes = () => calls.filter((call) => call.path === "/online/preferences");
  const toasts = () => calls.filter((call) => call.path === "toast");
  return { control, state, box, calls, writes, toasts, revalidations: () => revalidations };
}

test("allow http: a successful write adopts the full server state", async () => {
  const { control, state, box, calls, writes, toasts, revalidations } = setup({
    reply: { configured: true, allow_http: true, allow_http_locked: false, auto_login: true },
  });

  await control.saveAllowHttp(true);

  assert.deepEqual(writes().map((call) => call.opts), [
    { method: "POST", body: { allow_http: true } },
  ]);
  // The whole reply is adopted, not just the key we sent.
  assert.equal(state.data.allowHttp, true);
  assert.equal(state.data.configured, true);
  assert.equal(state.data.autoLogin, true);
  assert.equal(box.checked, true);
  assert.equal(box.disabled, false);
  assert.equal(state.prefBusy, false);
  assert.equal(state.linkError, "");
  assert.equal(revalidations(), 1, "the address field is re-judged once the mode settles");
  assert.equal(calls.at(-1).path, "poll");
  assert.deepEqual(toasts().map((call) => [call.message, call.kind]), [["已允许明文 HTTP 连接", "ok"]]);
});

test("allow http: turning it off adopts the closed state and keeps the box unchecked", async () => {
  const { control, state, box, toasts } = setup({ reply: { configured: true, allow_http: false } });
  state.data.allowHttp = true;
  box.checked = true;

  await control.saveAllowHttp(false);

  assert.equal(state.data.allowHttp, false);
  assert.equal(box.checked, false);
  assert.deepEqual(toasts().map((call) => call.message), ["已关闭明文 HTTP 连接"]);
});

test("allow http: a locked reply keeps the box checked and refuses another write", async () => {
  const { control, state, box, writes } = setup({
    reply: { configured: true, allow_http: true, allow_http_locked: true },
  });

  await control.saveAllowHttp(true);

  assert.equal(state.data.allowHttp, true);
  assert.equal(state.data.allowHttpLocked, true);
  assert.equal(box.checked, true, "the host config forces it on: the box must stay checked");

  // The effective value cannot be turned off from the page.
  await control.saveAllowHttp(false);

  assert.equal(writes().length, 1);
  assert.equal(state.data.allowHttp, true);
  assert.equal(box.checked, true);
});

test("allow http: a failed write rolls back the live snapshot and sets the link error", async () => {
  const failure = Object.assign(new Error("没连上本机插件，稍后再试"), { code: "network" });
  const { control, state, box, revalidations } = setup({
    api: async () => { throw failure; },
  });

  await control.saveAllowHttp(true);

  assert.equal(state.data.allowHttp, false, "the optimistic value is restored");
  assert.equal(box.checked, false);
  assert.equal(box.disabled, false);
  assert.equal(state.prefBusy, false);
  assert.equal(state.linkError, "没连上本机插件，稍后再试");
  assert.equal(revalidations(), 1, "the address field follows the rolled-back mode");
});

test("allow http: an out-of-order poll snapshot is not rolled back", async () => {
  const failure = Object.assign(new Error("写入失败"), { code: "network" });
  const { control, state } = setup({
    api: async () => {
      // A poll adopted newer server state while the write was in flight.
      state.data = { writable: true, allowHttp: true, allowHttpLocked: false };
      throw failure;
    },
  });

  await control.saveAllowHttp(true);

  assert.equal(state.data.allowHttp, true, "newer state keeps the server-known value");
  assert.equal(state.linkError, "写入失败");
});

/* ---------------- createArmConfirm: two-step confirm inside the sandboxed iframe ---------------- */

function armSetup({ timeout = 4000 } = {}) {
  const state = { forgetArmed: false };
  const changes = [];
  let confirms = 0;
  const timers = new Map();
  let seq = 0;
  const control = createArmConfirm({
    state,
    key: "forgetArmed",
    timeout,
    onChange: (armed) => changes.push(armed),
    onConfirm: () => { confirms += 1; },
    setTimer: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  const fire = () => {
    const jobs = [...timers.values()];
    timers.clear();
    for (const { fn } of jobs) fn();
  };
  return { control, state, changes, timers, fire, confirms: () => confirms };
}

test("arm confirm: the first click arms without running the action", () => {
  const { control, state, changes, timers, confirms } = armSetup();

  assert.equal(control.click(), false);

  assert.equal(state.forgetArmed, true, "the armed flag lives on the shared state object");
  assert.deepEqual(changes, [true]);
  assert.equal(confirms(), 0);
  assert.equal(timers.size, 1, "one auto-disarm timer is pending");
  assert.equal([...timers.values()][0].ms, 4000);
});

test("arm confirm: a second click inside the window runs the action once", () => {
  const { control, state, changes, timers, confirms } = armSetup();

  control.click();
  assert.equal(control.click(), true);

  assert.equal(confirms(), 1);
  assert.equal(state.forgetArmed, false);
  assert.deepEqual(changes, [true, false]);
  assert.equal(timers.size, 0, "the pending auto-disarm timer is cleared");

  // A third click starts a new confirmation instead of firing again.
  assert.equal(control.click(), false);
  assert.equal(confirms(), 1);
  assert.equal(state.forgetArmed, true);
});

test("arm confirm: the timeout disarms without running the action", () => {
  const { control, state, changes, fire, confirms } = armSetup();

  control.click();
  fire();

  assert.equal(state.forgetArmed, false);
  assert.deepEqual(changes, [true, false]);
  assert.equal(confirms(), 0);

  // Clicking after the window has expired arms again rather than confirming.
  assert.equal(control.click(), false);
  assert.equal(state.forgetArmed, true);
  assert.equal(confirms(), 0);
});

test("arm confirm: an external disarm cancels the pending confirmation", () => {
  const { control, state, changes, timers, fire, confirms } = armSetup();

  control.click();
  control.disarm();

  assert.equal(state.forgetArmed, false);
  assert.deepEqual(changes, [true, false]);
  assert.equal(timers.size, 0);
  fire();
  assert.deepEqual(changes, [true, false], "the cancelled timer never repaints again");
  assert.equal(confirms(), 0);

  // The next click arms again; it is not treated as the confirming click.
  assert.equal(control.click(), false);
  assert.equal(state.forgetArmed, true);
  assert.equal(confirms(), 0);

  // Disarming an already idle control is a no-op (no duplicate repaint).
  control.disarm();
  changes.length = 0;
  control.disarm();
  assert.deepEqual(changes, []);
});

test("any other link or preference action cancels a pending forget confirmation", async () => {
  let disarmed = 0;
  const { control, state } = setup({
    reply: { configured: true, writable: true },
    disarmForget: () => { disarmed += 1; },
  });

  await control.saveAutoLogin(true);
  await control.saveAllowHttp(true);

  state.data = { writable: true, configured: true, active: false, connected: false };
  await control.connect();
  state.data = { writable: true, configured: true, active: true, connected: true };
  await control.disconnect();

  assert.equal(disarmed, 4, "each credential action drops the armed state first");
});
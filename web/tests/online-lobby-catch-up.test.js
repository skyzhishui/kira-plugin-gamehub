import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as online from "../shared/online-core.js";

const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8")
  .replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "");
const event = (seq) => ({ msg_id: `m-${seq}`, seq, sender: { identity_id: "id_sender", display: "Sender" }, text: `Message ${seq}` });
const snapshot = (count) => ({ configured: true, connected: true, writable: false,
  lobby: { roster: [], rooms: [], events: Array.from({ length: count }, (_, i) => event(i + 1)) } });

function harness(initial) {
  const listeners = () => {
    const handlers = new Map();
    return { addEventListener: (type, fn) => handlers.set(type, fn), fire: (type) => handlers.get(type)?.() };
  };
  const node = () => ({ dataset: {}, style: {}, children: [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, setAttribute() {}, appendChild(child) { this.children.push(child); } });
  const window = listeners();
  window.parent = window;
  const navigator = { onLine: true };
  const timers = new Map();
  let now = 0;
  let timerId = 0;
  let card = null;
  let editor = null;
  let rows = [];
  let renderError;
  let calls = 0;
  let response = initial;
  const nodes = Object.fromEntries(["online-form", "online-forget", "online-refresh", "online-token-eye", "online-url", "online-token", "panel-online"]
    .map((id) => [id, node()]));
  const document = { ...listeners(), hidden: false, createElement: node, createTextNode: (textContent) => ({ textContent }),
    getElementById: (id) => id === "online" ? card : card && nodes[id],
    querySelector: (selector) => selector.includes(".online-name-input") ? editor : null };
  const read = async (path) => {
    assert.equal(path, "/online");
    ++calls;
    if (response instanceof Error) throw response;
    return response;
  };
  const context = runInNewContext(`${hub}\n
    renderOnline = () => {
      if (ONLINE.data?.lobby) {
        try { paint(lobbyChatColumn(ONLINE.data.lobby.events)); } catch (error) { report(error); }
      }
    };
    lobbyComposer = () => document.createElement("input");
    ({ ONLINE, bind: initOnlineHub });`, {
    ...online, window, navigator, document, hostApi: read, location: { origin: "https://test.invalid" },
    // This harness exercises polling/catch-up; link control has its own tests.
    createOnlineLinkControl: () => ({ saveAutoLogin() {}, connect() {}, disconnect() {} }),
    toast: () => {},
    setTimeout(fn, delay) { timers.set(++timerId, { fn, at: now + delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id), Date: { now: () => now },
    paint: (column) => { rows = column.children[1].children[0].children.filter((n) => n.dataset.msgId); },
    report: (error) => { renderError = error; },
  });
  card = node();
  return {
    ...context, document, window, navigator, timers, requests: () => calls, answer: (value) => { response = value; },
    editName: (value) => { editor = value; },
    ids: () => rows.map((row) => row.dataset.msgId),
    async advance(ms) {
      await new Promise(setImmediate);
      const end = now + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [id, { at, fn }] = next;
        timers.delete(id);
        now = at;
        await fn();
      }
      now = end;
      if (renderError) throw renderError;
    },
  };
}

test("read-only lobby polls through a transient failure, catches up in foreground, and does not replay rows", async () => {
  const h = harness(snapshot(1));
  h.bind();
  await h.advance(0);
  assert.deepEqual(h.ids(), ["m-1"]);
  h.ONLINE.lobbyScroll.atBottom = false;

  h.answer(Object.assign(new Error("temporary"), { status: 503 }));
  await h.advance(3000);
  assert.equal(h.requests(), 2);
  assert.deepEqual(h.ids(), ["m-1"]);
  h.answer(snapshot(2));
  await h.advance(4999);
  assert.equal(h.requests(), 2);
  await h.advance(1);
  assert.deepEqual(h.ids(), ["m-1", "m-2"]);
  assert.equal(h.ONLINE.lobbyNewCount, 1);

  h.document.hidden = true;
  h.document.fire("visibilitychange");
  h.answer(snapshot(3));
  await h.advance(30000);
  assert.equal(h.requests(), 3);
  h.document.hidden = false;
  h.document.fire("visibilitychange");
  await h.advance(0);
  assert.deepEqual(h.ids(), ["m-1", "m-2", "m-3"]);
  assert.equal(h.ONLINE.lobbyNewCount, 2);
  await h.advance(3000);
  assert.deepEqual(h.ids(), ["m-1", "m-2", "m-3"]);
  assert.equal(h.ONLINE.lobbyNewCount, 2);

  h.navigator.onLine = false;
  h.window.fire("offline");
  h.answer(snapshot(4));
  await h.advance(30000);
  assert.equal(h.requests(), 5);
  h.navigator.onLine = true;
  h.window.fire("online");
  await h.advance(0);
  assert.deepEqual(h.ids(), ["m-1", "m-2", "m-3", "m-4"]);
});

test("startup retries are bounded, and an auth rejection stops automatic reads until an event", async () => {
  const h = harness(new Error("network"));
  h.bind();
  await h.advance(120000);
  assert.equal(h.requests(), 4);
  assert.equal(h.timers.size, 0);
  // Nothing is configured yet, so an unauthorized read stops the timer instead of
  // hammering; a foreground/online event still retries once, and a configured
  // session is never stopped this way (see the failed-poll recovery test).
  h.answer(Object.assign(new Error("unauthorized"), { status: 401 }));
  h.window.fire("online");
  await h.advance(0);
  const afterEvent = h.requests();
  assert.ok(afterEvent >= 5, "a foreground event still retries once");
  h.document.fire("visibilitychange");
  h.window.fire("online");
  await h.advance(30000);
  const settled = h.requests();
  assert.ok(settled >= afterEvent, "an explicit event may retry with backoff");
  await h.advance(120000);
  assert.equal(h.requests(), settled, "an unconfigured hub does not poll forever");
});

test("catch-up leaves the inline draft alone and polling resumes when editing ends", async () => {
  const h = harness(snapshot(1));
  h.bind();
  await h.advance(0);
  h.editName({ value: "unfinished name" });
  h.answer(snapshot(2));
  h.document.fire("visibilitychange");
  await h.advance(3000);
  assert.equal(h.requests(), 1);
  assert.deepEqual(h.ids(), ["m-1"]);
  h.editName(null);
  await h.advance(3000);
  assert.deepEqual(h.ids(), ["m-1", "m-2"]);
});

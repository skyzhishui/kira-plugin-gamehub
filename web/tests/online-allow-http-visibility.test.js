/* online-allow-http-visibility.test.js — the plain-HTTP preference must stay
 * reachable after the login form is hidden.
 *
 * Regression: `#online-allow-http` used to live inside `#online-form`, which
 * renderOnline hides as soon as credentials are saved. A connected or offline
 * user could therefore never revoke plain HTTP without forgetting the login.
 *
 * This test builds the online card from the real index.html markup (so the
 * ancestor chain is the shipped one), then drives the shipped `loadOnline` /
 * `renderOnline` against configured, connected and offline snapshots. It fails
 * if the checkbox has any hidden ancestor, and it checks the toggle's saved /
 * revoked visual state after a preference write.
 *
 * Run: cd web && node --test tests/online-allow-http-visibility.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createOnlineLinkControl } from "../online-link-control.js";

const hubUrl = new URL("../online-hub.js", import.meta.url);
const source = readFileSync(hubUrl, "utf8").replace(/from "(\.\/[^"\n]+)"/g,
  (_, path) => `from "${new URL(path, hubUrl)}"`);

/* ---------------- Minimal DOM built from the real online card ---------------- */

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  set value(v) {
    this.set = new Set(String(v == null ? "" : v).split(/\s+/).filter(Boolean));
  }
  get value() {
    return [...this.set].join(" ");
  }
  add(...names) {
    for (const name of names) if (name) this.set.add(String(name));
  }
  remove(...names) {
    for (const name of names) this.set.delete(String(name));
  }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = "";
    this.classList = new FakeClassList();
    this.children = [];
    this.parent = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.disabled = false;
    this.readOnly = false;
    this.checked = false;
    this.value = "";
    this.type = "";
    this.title = "";
    this._text = "";
    this.listeners = new Map();
  }
  set className(value) {
    this.classList.value = value;
  }
  get className() {
    return this.classList.value;
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent || "").join("");
  }
  set textContent(value) {
    this._text = String(value == null ? "" : value);
    this.children = [];
  }
  appendChild(node) {
    if (!node) return node;
    node.parent = this;
    this.children.push(node);
    return node;
  }
  prepend(node) {
    if (!node) return node;
    node.parent = this;
    this.children.unshift(node);
    return node;
  }
  insertBefore(node, ref) {
    if (!node) return node;
    node.parent = this;
    const at = Math.max(0, this.children.indexOf(ref));
    this.children.splice(at, 0, node);
    return node;
  }
  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }
  setAttribute(name, value) {
    const text = String(value);
    this.attributes[name] = text;
    if (name === "class") this.className = text;
    if (name === "id") this.id = text;
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  hasAttribute(name) {
    return this.attributes[name] != null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn({ currentTarget: this, target: this, ...event });
  }
  focus() {
    if (globalThis.document) globalThis.document.activeElement = this;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);
const TAG_RE = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTR_RE = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Parse the online card out of index.html so the test asserts the real chain. */
function parseOnlineCard() {
  const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const start = page.indexOf('<details id="online"');
  assert.ok(start >= 0, "index.html still needs the #online card");
  // Walk <details> nesting instead of taking the first closing tag, so adding a
  // nested details block later cannot silently truncate the parsed card.
  let end = -1;
  let depth = 0;
  for (const tag of page.slice(start).matchAll(/<\/?details\b[^>]*>/gi)) {
    if (tag[0][1] === "/") depth -= 1;
    else depth += 1;
    if (depth === 0) {
      end = start + tag.index + tag[0].length;
      break;
    }
  }
  assert.ok(end > start, "the #online card needs a closing </details>");
  const html = page.slice(start, end);

  const body = new FakeElement("body");
  const stack = [body];
  const clean = html.replace(/<!--[\s\S]*?-->/g, "");
  let match;
  while ((match = TAG_RE.exec(clean))) {
    const [, close, tag, rawAttrs, selfClose] = match;
    if (close) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = new FakeElement(tag);
    for (const attr of rawAttrs.matchAll(ATTR_RE)) {
      const [, name, doubleQuoted, singleQuoted, bare] = attr;
      if (!name || name === "/") continue;
      const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
      node.setAttribute(name, value);
    }
    stack.at(-1).appendChild(node);
    if (!selfClose && !VOID_TAGS.has(node.tagName.toLowerCase())) stack.push(node);
  }
  return body;
}

function byId(root) {
  const nodes = new Map();
  const walk = (node) => {
    if (node.id) nodes.set(node.id, node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return nodes;
}

/** Ancestors (including the node) that would make it invisible via `.hidden`. */
function hiddenChain(node) {
  const hidden = [];
  for (let at = node; at; at = at.parent) {
    if (at.classList?.contains("hidden")) hidden.push(at.id || at.tagName);
  }
  return hidden;
}

async function setup(t, name, { payload } = {}) {
  const body = parseOnlineCard();
  const nodes = byId(body);
  assert.ok(nodes.get("online"), "the parsed card needs its root");
  assert.ok(nodes.get("online-allow-http"), "the parsed card needs the plain-HTTP checkbox");
  assert.ok(nodes.get("online-allow-http-pref"), "the parsed card needs the preference wrapper");

  // Keep renderOnline on its cheap hidden-panel path: this test only cares about
  // the landing card, not the lobby / room shell below it.
  const panel = new FakeElement("div");
  panel.id = "panel-online";
  panel.classList.add("hidden");
  nodes.set("panel-online", panel);

  const document = {
    body,
    hidden: false,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => {
      const node = new FakeElement("#text");
      node._text = String(text);
      return node;
    },
    getElementById: (id) => nodes.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.document = document;
  globalThis.window = { confirm: () => true, matchMedia: () => ({ matches: false }) };
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: "https://test.invalid", host: "test.invalid", protocol: "https:" },
  });

  const timers = new Map();
  let timerId = 0;
  t.mock.method(globalThis, "setTimeout", (fn) => {
    timers.set(++timerId, fn);
    return timerId;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => timers.delete(id));
  let replyPayload = payload;
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({ ok: true, data: replyPayload }),
  }));

  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete globalThis.localStorage;
    if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
    else delete globalThis.location;
  });

  const code = `${source}\nexport { ONLINE, loadOnline, renderOnline, adoptOnline };\n// ${name}`;
  const hub = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return {
    ...hub,
    body,
    $: (id) => nodes.get(id) || null,
    setReply(next) {
      replyPayload = next;
    },
    timers,
  };
}

const configuredOnline = {
  configured: true,
  connected: true,
  writable: true,
  auto_login: false,
  allow_http: true,
  profiles: { human: { identity_id: "human-a" }, agent: { identity_id: "agent-a" } },
  lobby: { roster: [], rooms: [] },
};

const scenarios = [
  {
    name: "unconfigured",
    payload: { configured: false, connected: false, writable: true, allow_http: false },
    formHidden: false,
    bodyHidden: true,
  },
  {
    name: "configured connected",
    payload: configuredOnline,
    formHidden: true,
    bodyHidden: false,
  },
  {
    name: "configured offline",
    payload: { configured: true, connected: false, writable: true, auto_login: false, allow_http: true },
    formHidden: true,
    bodyHidden: false,
  },
  {
    name: "host-locked connected",
    payload: { ...configuredOnline, allow_http_locked: true },
    formHidden: true,
    bodyHidden: false,
    locked: true,
  },
];

for (const scenario of scenarios) {
  test(`plain-HTTP preference has no hidden ancestor in the ${scenario.name} state`, async (t) => {
    const { ONLINE, loadOnline, renderOnline, $, setReply } = await setup(t, scenario.name, {
      payload: scenario.payload,
    });
    setReply(scenario.payload);
    await loadOnline();

    const box = $("online-allow-http");
    const pref = $("online-allow-http-pref");
    // The bug: the checkbox sat inside #online-form, which is hidden whenever
    // credentials are saved. Both wrappers must stay reachable in every state.
    assert.deepEqual(hiddenChain(box), [], `${scenario.name}: the checkbox must not have a hidden ancestor`);
    assert.deepEqual(hiddenChain(pref), [], `${scenario.name}: the preference wrapper must stay visible`);
    assert.equal($("online-form").classList.contains("hidden"), scenario.formHidden);
    assert.equal($("online-body").classList.contains("hidden"), scenario.bodyHidden);
    assert.equal(box.checked, scenario.payload.allow_http === true);
    assert.equal(box.disabled, scenario.locked === true);
    assert.equal(
      $("online-allow-http-locked").classList.contains("hidden"),
      scenario.locked !== true,
      `${scenario.name}: the forced-on note follows the lock flag`,
    );

    if (scenario.name === "configured connected") {
      // Busy is a transient disabled state, not a reason to hide the preference.
      ONLINE.busy = true;
      renderOnline();
      assert.equal(box.disabled, true, "a busy preference stays visible but disabled");
      assert.deepEqual(hiddenChain(box), []);
      ONLINE.busy = false;
      renderOnline();
      assert.equal(box.disabled, false);
    }
  });
}

test("revoking plain HTTP after login keeps the preference reachable and reflects the saved state", async (t) => {
  const { ONLINE, loadOnline, renderOnline, adoptOnline, $, setReply } = await setup(t, "revoke", {
    payload: configuredOnline,
  });
  setReply(configuredOnline);
  await loadOnline();

  const box = $("online-allow-http");
  assert.equal(box.checked, true);
  assert.deepEqual(hiddenChain(box), []);

  // Drive the real preference controller against the shipped markup. Turning
  // the switch off adopts a full state reply where the HTTP connection is gone
  // but the saved login remains: the checkbox must stay reachable and unchecked.
  const writes = [];
  const control = createOnlineLinkControl({
    state: ONLINE,
    api: async (path, opts) => {
      writes.push({ path, opts });
      return { configured: true, connected: false, writable: true, auto_login: false, allow_http: false };
    },
    acceptState: (reply) => adoptOnline(reply),
    render: renderOnline,
    schedulePoll: () => {},
    toast: () => {},
    errorText: (err) => String((err && err.message) || "error"),
    setLinkError: () => {},
    showOnlineTab: () => {},
  });

  await control.saveAllowHttp(false);

  assert.deepEqual(writes, [{
    path: "/online/preferences",
    opts: { method: "POST", body: { allow_http: false } },
  }]);
  assert.equal(box.checked, false, "revocation is reflected on the checkbox");
  assert.deepEqual(hiddenChain(box), [], "the checkbox stays reachable while offline");
  assert.equal($("online-allow-http-pref").classList.contains("hidden"), false);
  assert.equal($("online-allow-http-locked").classList.contains("hidden"), true);
  assert.equal($("online-form").classList.contains("hidden"), true);
  assert.equal($("online-body").classList.contains("hidden"), false);
  assert.equal($("online-offline-note").classList.contains("hidden"), false);
  assert.equal($("online-http-note").classList.contains("hidden"), true);
  assert.equal(ONLINE.data.allowHttp, false);
});
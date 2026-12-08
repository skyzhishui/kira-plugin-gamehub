import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chatClock } from "../chat-panel.js";
import { playerName } from "../games/aeroplane/logic.js";
import { normalizeRoom } from "../shared/online.js";

const hubUrl = new URL("../online-hub.js", import.meta.url);
const source = readFileSync(hubUrl, "utf8").replace(/from "(\.\/[^"\n]+)"/g,
  (_, path) => `from "${new URL(path, hubUrl)}"`);
const room = "abcdefghijklmnop";
const otherRoom = "ponmlkjihgfedcba";
const snapshot = (version, seq, rooms = [room]) => ({
  configured: true, connected: true, room: { room_id: room, kind: "gomoku", version, seq },
  installation_seated_rooms: rooms,
});
const reply = (data) => ({ ok: true, json: async () => ({ ok: true, data }) });

async function setup(t, { roomChat = false, roomChatStoreOnly = false } = {}) {
  const card = { dataset: {}, classList: { remove() {}, toggle() {} } };
  const panel = { classList: { contains: () => true, toggle() {} } };
  const element = (tag) => {
    const listeners = new Map();
    const classes = new Set();
    const node = { tagName: tag?.toUpperCase(), children: [], dataset: {}, style: {}, attributes: {}, _text: "",
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      hasAttribute(name) { return this.attributes[name] != null; },
      removeAttribute(name) { delete this.attributes[name]; },
      focus() { globalThis.document.activeElement = this; },
      select() {},
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c), toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)) },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      querySelector(selector) {
        // 只认房间重绘用到的两个选择器，其余交给用例自挂
        if (selector === ".online-chat") return this.children.find((n) => n.className === "online-chat") ?? null;
        if (selector === ".online-compose input") return this.children.find((n) => n.className === "online-compose")?.querySelector("input") ?? null;
        return this.ownerQuery?.(selector) ?? this.querySelectorAll(selector)[0] ?? null;
      },
      querySelectorAll(selector) {
        if (!/^(\.[\w-]+)+$/.test(selector)) return [];
        const required = selector.slice(1).split(".");
        return this.children.flatMap((child) => [
          ...(required.every((cls) => child.className?.split(/\s+/).includes(cls)) ? [child] : []),
          ...(child.querySelectorAll?.(selector) ?? []),
        ]);
      },
      contains(child) { return this === child || this.children.some((node) => node.contains?.(child)); },
      get isConnected() { return this.parent === globalThis.document?.body; },
      get parentNode() { return this.parent ?? null; },
      get childNodes() { return this.children; },
      get firstElementChild() { return this.children[0]; },
      get firstChild() { return this.children[0] ?? null; },
      remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; },
      removeChild(n) { n.remove(); },
      replaceWith(n) { this.parent?.insertBefore(n, this); this.remove(); },
      appendChild(n) { n.remove?.(); n.parent = this; this.children.push(n); },
      prepend(n) { n.parent = this; this.children.unshift(n); },
      insertBefore(n, ref) { n.parent = this; this.children.splice(Math.max(0, this.children.indexOf(ref)), 0, n); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      fire(type, event) { return listeners.get(type)?.(event); } };
    // 浏览器语义：textContent = "" 清空子节点（重建引用/@ 条依赖这一点）。
    Object.defineProperty(node, "textContent", {
      configurable: true,
      get: () => node._text + node.children.map((child) => child.textContent || "").join(""),
      set: (value) => {
        node._text = String(value == null ? "" : value);
        for (const child of node.children) child.parent = null;
        node.children = [];
      },
    });
    if (tag === "input" || tag === "textarea") node.value = "";
    return node;
  };
  const nodes = { online: card, "panel-online": panel };
  const document = {
    body: element(), createElement: element,
    createTextNode: (textContent) => ({ textContent }),
    getElementById: (id) => nodes[id] ?? null,
    querySelector(selector) {
      if (["#online-lobby .compose-input", "#online-lobby .online-compose input"].includes(selector)) {
        return nodes.composer ?? null;
      }
      if (selector.split(/,\s*/).includes(".chat-win-text:focus") && this.activeElement?.className === "chat-win-text") {
        return this.activeElement;
      }
      return null;
    },
  };
  globalThis.document = document;
  globalThis.window = { confirm: () => true };
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: "https://test.invalid", host: "test.invalid", protocol: "https:" },
  });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
    else delete globalThis.location;
  });
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete globalThis.localStorage;
  });
  const timers = new Map();
  let timerId = 0;
  t.mock.method(globalThis, "setTimeout", (fn) => { timers.set(++timerId, fn); return timerId; });
  t.mock.method(globalThis, "clearTimeout", (id) => timers.delete(id));
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected fetch"); });
  // Exercise the real controller without exposing its internals in the browser module.
  const roomLink = roomChat ? "" : roomChatStoreOnly
    ? "startRoomChatLink = (_shell, room) => roomChatEntry(room.id);"
    : "startRoomChatLink = () => {};";
  const code = `${source}\nstartLobbyChatLink = () => {}; ${roomLink}\nexport { ONLINE, loadOnline, agentControl, onlineCommand, forgetOnline, pickMention, closeChatMenu,
    joinPairedRoom, roomChatEnabled, agentSeated, ensureLobbyChatView,
    mentionFromRoster, openChatMenu, publishAgentAvatar, resignButton, renderRoom, roomSeatAvatar, stopRoomChatLink,
    loadMoveHistory, ensureMoveLog, resetMoveLog, resultGlass, resetOnlineSession, lobbyBlocksKey, avatarNode, roomLogKey,
    lobbyLine };\n// ${t.name}`;
  const hub = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  const toasts = () => document.body.children.find((node) => node.className === "toast-root")?.children ?? [];
  return { ...hub, fetch, nodes, timers, toasts };
}

test("older room versions and chat sequences cannot replace state or installation seats", async (t) => {
  const { ONLINE, loadOnline, fetch } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 9)));
  const accepted = await loadOnline();
  const seats = ONLINE.installationSeated;
  // version 回退但 seq 前进 = 权威服务重启后换了历史：接受；两者都旧才算迟到帧
  for (const stale of [snapshot(3, 8, [otherRoom]), snapshot(4, 8, [])]) {
    fetch.mock.mockImplementationOnce(async () => reply(stale));
    assert.equal(await loadOnline(), accepted);
    assert.equal(ONLINE.data, accepted);
    assert.equal(ONLINE.installationSeated, seats);
    assert.deepEqual([...seats], [room]);
  }
  const { installation_seated_rooms: _, ...partial } = snapshot(4, 10);
  fetch.mock.mockImplementationOnce(async () => reply(partial));
  await loadOnline();
  assert.equal(ONLINE.data.room.seq, 10);
  assert.equal(ONLINE.installationSeated, seats);
  assert.deepEqual(ONLINE.data.installationSeatedRooms, [room]);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 11, [])));
  await loadOnline();
  assert.deepEqual([...ONLINE.installationSeated], []);
});

test("agent ACKs update only the advisory seats; missing means unchanged, empty means cleared", async (t) => {
  const { ONLINE, loadOnline, agentControl, fetch } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 9)));
  const accepted = await loadOnline();
  for (const [op, ack, expected] of [
    ["join", { room_id: otherRoom, installation_seated_rooms: [room, otherRoom] }, [room, otherRoom]],
    ["ready", { room_id: otherRoom, agent_room: null }, [room, otherRoom]],
    ["leave", { room_id: otherRoom, installation_seated_rooms: [] }, []],
  ]) {
    fetch.mock.mockImplementationOnce(async () => reply(ack));
    assert.equal(await agentControl(op, { room: otherRoom, payload: { ready: true } }), true);
    assert.equal(ONLINE.data, accepted);
    assert.equal(ONLINE.data.room.version, 4);
    assert.deepEqual([...ONLINE.installationSeated], expected);
  }
});

test("an agent ACK fences an older poll, but cannot overwrite a newer command or a logged-out session", async (t) => {
  const { ONLINE, loadOnline, agentControl, onlineCommand, forgetOnline, fetch, timers, toasts } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 9)));
  await loadOnline();
  let finish;
  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const poll = loadOnline();
  fetch.mock.mockImplementationOnce(async () => reply({ room_id: otherRoom, installation_seated_rooms: [otherRoom] }));
  await agentControl("join", { room: otherRoom });
  finish(reply(snapshot(4, 9)));
  await poll;
  assert.deepEqual([...ONLINE.installationSeated], [otherRoom]);

  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const slowControl = agentControl("leave", { room: otherRoom });
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 10)));
  assert.equal((await onlineCommand("room.ready", { room, payload: { ready: true } })).ok, true);
  const toastCount = toasts().length;
  const timerCount = ONLINE.timers.length;
  finish(reply({ room_id: otherRoom, installation_seated_rooms: [] }));
  assert.equal(await slowControl, true);
  assert.deepEqual([...ONLINE.installationSeated], [room]);
  assert.equal(toasts().length, toastCount);
  assert.equal(ONLINE.timers.length, timerCount + 3);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 11, [])));
  await timers.get(ONLINE.timers.at(-1))();
  assert.deepEqual([...ONLINE.installationSeated], []);

  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const staleFailure = agentControl("leave", { room: otherRoom });
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 11)));
  assert.equal((await onlineCommand("room.ready", { room, payload: { ready: true } })).ok, true);
  finish(declined());
  assert.equal(await staleFailure, null);
  assert.equal(ONLINE.roomError, "");
  assert.equal(toasts().length, toastCount);
  assert.equal(ONLINE.timers.length, timerCount + 3);

  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const priorSession = agentControl("join", { room: otherRoom });
  const finishControl = finish;
  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const priorPoll = loadOnline();
  ONLINE.lobbyDraft = "only for the prior session";
  ONLINE.lobbyReply = { seq: 7 };
  ONLINE.lobbySeenSeq = 7;
  const loggedOut = { configured: false, connected: false, installation_seated_rooms: [] };
  fetch.mock.mockImplementationOnce(async () => reply(loggedOut));
  await forgetOnline();
  finish(reply(snapshot(4, 11)));
  finishControl(reply({ room_id: otherRoom, installation_seated_rooms: [otherRoom] }));
  await priorPoll;
  assert.equal(await priorSession, false);
  assert.equal(ONLINE.data.configured, false);
  assert.deepEqual([...ONLINE.installationSeated], []);
  assert.equal(ONLINE.lobbyDraft, "");
  assert.equal(ONLINE.lobbyReply, null);
  assert.equal(ONLINE.lobbySeenSeq, 0);
});

test("logout clears avatar confirmation and errors and cancels the resignation timer", async (t) => {
  const { ONLINE, loadOnline, forgetOnline, resignButton, fetch, timers } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 9)));
  await loadOnline();
  resignButton(ONLINE.data.room).fire("click");
  const resignTimer = ONLINE.resignTimer;
  assert.equal(ONLINE.resignArmed, room);
  assert.equal(timers.has(resignTimer), true);
  ONLINE.avatarPublish = { confirm: true, busy: false, error: "previous avatar error" };
  const offline = { configured: false, connected: false };
  fetch.mock.mockImplementationOnce(async () => reply(offline));
  fetch.mock.mockImplementationOnce(async () => reply(offline));
  await forgetOnline();
  assert.deepEqual(ONLINE.avatarPublish, { confirm: false, busy: false, error: "" });
  assert.equal(ONLINE.resignArmed, "");
  assert.equal(ONLINE.resignTimer, 0);
  assert.equal(timers.has(resignTimer), false);
});

for (const oldSucceeded of [true, false]) {
  test(`an old avatar ${oldSucceeded ? "success" : "failure"} cannot change a new session's publish UI`, async (t) => {
    const { ONLINE, loadOnline, forgetOnline, publishAgentAvatar, fetch, toasts } = await setup(t);
    const profile = (id, avatar) => ({ identity_id: id, display: "Agent", kind: "agent", avatar_url: avatar });
    const active = (id, avatar) => ({ configured: true, connected: true, profiles: { agent: profile(id, avatar) } });
    const original = active("id_old", "/v1/avatars/id_old/1");
    const current = active("id_new", "/v1/avatars/id_new/1");
    fetch.mock.mockImplementationOnce(async () => reply(original));
    await loadOnline();
    let finishOld;
    fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const old = publishAgentAvatar();
    assert.equal(ONLINE.avatarPublish.busy, true);
    const offline = { configured: false, connected: false };
    fetch.mock.mockImplementationOnce(async () => reply(offline));
    fetch.mock.mockImplementationOnce(async () => reply(offline));
    await forgetOnline();
    assert.deepEqual(ONLINE.avatarPublish, { confirm: false, busy: false, error: "" });
    fetch.mock.mockImplementationOnce(async () => reply(current));
    await loadOnline();
    let finishCurrent;
    fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finishCurrent = resolve; }));
    const pending = publishAgentAvatar();
    const requestCount = fetch.mock.callCount();
    const toastCount = toasts().length;
    finishOld(oldSucceeded ? reply(profile("id_old", "/v1/avatars/id_old/2")) : declined());
    await old;
    assert.deepEqual(ONLINE.avatarPublish, { confirm: true, busy: true, error: "" });
    assert.equal(ONLINE.data.profiles.agent.avatar_url, current.profiles.agent.avatar_url);
    assert.equal(toasts().length, toastCount);
    assert.equal(fetch.mock.callCount(), requestCount);

    const updated = active("id_new", "/v1/avatars/id_new/2");
    fetch.mock.mockImplementationOnce(async () => reply(updated));
    finishCurrent(reply(updated.profiles.agent));
    await pending;
    assert.deepEqual(ONLINE.avatarPublish, { confirm: false, busy: false, error: "" });
    assert.equal(ONLINE.data.profiles.agent.avatar_url, updated.profiles.agent.avatar_url);
    assert.match(toasts().at(-1).textContent, /已发布/);
  });
}

test("mention insertion preserves dollar sequences, the draft suffix, and the caret", async (t) => {
  const { ONLINE, pickMention } = await setup(t);
  const input = {
    value: "hi @querythere", selectionStart: "hi @query".length,
    focus() {}, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  };
  const person = { identity_id: "id_1", display: "$$$&$1$`$'", kind: "human" };
  pickMention(person, input);
  const prefix = `hi @${person.display} `;
  assert.equal(input.value, `${prefix}there`);
  assert.equal(ONLINE.lobbyDraft, input.value);
  assert.deepEqual(ONLINE.lobbyMentions, [person]);
  assert.equal(input.selectionStart, prefix.length);
  assert.equal(input.selectionEnd, prefix.length);
});

const sameName = ["id_first_AAAA", "id_second_BBBB"].map((identity_id) => ({
  identity_id, display: "Same Name", kind: "human",
}));
const chatLobby = { configured: true, connected: true, lobby: { roster: sameName } };
const declined = () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: "invalid_quote" }) });
const quoted = (seq) => ({ msgId: `m-${String(seq).padStart(16, "0")}`, seq, text: `line ${seq}`, display: "Author" });

async function chatSetup(t) {
  const hub = await setup(t);
  hub.fetch.mock.mockImplementationOnce(async () => reply(chatLobby));
  await hub.loadOnline();
  const mountComposer = () => {
    // 聊天列常驻：同一个输入区在多次「重建」之间复用（这正是目标行为）。
    const view = hub.ensureLobbyChatView();
    const input = view.input;
    const send = view.send;
    hub.nodes.composer = input;
    return { wrapper: view.col, replyBar: view.replyBar, mentionBar: view.mentionBar, input,
      send: () => send.fire("click"), type(value) { input.value = value; input.fire("input"); } };
  };
  const chooseQuote = (line) => {
    const menus = globalThis.document.body.children;
    globalThis.document.addEventListener = globalThis.document.removeEventListener = () => {};
    globalThis.window.addEventListener = globalThis.window.removeEventListener = () => {};
    hub.openChatMenu({}, line, 0, 0);
    menus.at(-1).children[0].fire("click");
  };
  const deferSend = (composer) => {
    let finish;
    hub.fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = composer.send();
    return { pending, finish };
  };
  return { ...hub, mountComposer, chooseQuote, deferSend };
}

test("a failed send restores an untouched draft and attachments into the rebuilt composer", async (t) => {
  const { ONLINE, mountComposer, chooseQuote, deferSend, mentionFromRoster, nodes } = await chatSetup(t);
  const original = mountComposer();
  original.type("first");
  chooseQuote(quoted(1));
  mentionFromRoster(sameName[0]);
  const { pending, finish } = deferSend(original);
  const current = mountComposer();
  assert.equal(current.input.value, "");
  globalThis.document.activeElement = current.input;
  current.input.closest = () => ({ closest: (selector) => selector !== "#online-room" });
  // Let the actual focus/draft restoration run against the active, rebuilt input.
  nodes["panel-online"].classList.contains = () => false;
  nodes.online.dataset.state = "not rendered";
  finish(declined());
  await pending;
  // 面板常驻：original 与 current 是同一个输入框；失败只回填到空输入框。
  assert.equal(original.input, current.input);
  assert.equal(ONLINE.lobbyReply.msgId, quoted(1).msgId);
  assert.deepEqual(ONLINE.lobbyMentions, [sameName[0]]);
  assert.equal(current.input.value, "first @Same Name");
  assert.equal(mountComposer().input.value, "first @Same Name");
  assert.equal(nodes.online.dataset.state, "ok");
});

test("a failed send preserves newer text, quote, and mentions after the composer is replaced", async (t) => {
  const { ONLINE, mountComposer, chooseQuote, deferSend, mentionFromRoster } = await chatSetup(t);
  const original = mountComposer();
  original.type("old message");
  chooseQuote(quoted(1));
  mentionFromRoster(sameName[0]);
  const { pending, finish } = deferSend(original);
  const current = mountComposer();
  current.type("new message");
  chooseQuote(quoted(2));
  mentionFromRoster(sameName[1]);
  finish(declined());
  await pending;
  assert.equal(current.input.value, "new message @Same Name ");
  assert.equal(mountComposer().input.value, current.input.value);
  assert.equal(ONLINE.lobbyReply.msgId, quoted(2).msgId);
  assert.deepEqual(ONLINE.lobbyMentions, [sameName[1]]);
});

test("older failures cannot restore a draft over a newer send or into an untouched new session", async (t) => {
  const { ONLINE, mountComposer, deferSend, fetch, forgetOnline, loadOnline } = await chatSetup(t);
  const first = mountComposer();
  first.type("first");
  const old = deferSend(first);
  const second = mountComposer();
  second.type("second");
  const newer = deferSend(second);
  old.finish(declined());
  await old.pending;
  assert.equal(ONLINE.lobbyDraft, "");

  const offline = { configured: false, connected: false };
  fetch.mock.mockImplementationOnce(async () => reply(offline));
  fetch.mock.mockImplementationOnce(async () => reply(offline));
  await forgetOnline();
  fetch.mock.mockImplementationOnce(async () => reply(chatLobby));
  await loadOnline();
  newer.finish(declined());
  await newer.pending;
  assert.equal(mountComposer().input.value, "");
});

test("same-name roster mentions put raw names in the body and keep distinct chips and identity in the request", async (t) => {
  const { fetch, mountComposer, mentionFromRoster } = await chatSetup(t);
  const composer = mountComposer();
  composer.type("hello");
  for (const person of sameName) mentionFromRoster(person);
  const rebuilt = mountComposer();
  assert.equal(rebuilt.input.value, "hello @Same Name @Same Name ");
  const chips = rebuilt.mentionBar.children;
  assert.deepEqual(chips.map((chip) => [chip._text, chip.dataset.uid]), [
    ["@Same Name · AAAA", sameName[0].identity_id], ["@Same Name · BBBB", sameName[1].identity_id],
  ]);
  fetch.mock.mockImplementationOnce(async () => declined());
  await rebuilt.send();
  const { payload } = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.deepEqual(payload, { text: "hello @Same Name @Same Name", mentions: sameName.map(({ identity_id }) => ({ identity_id })) });
});

test("polling keeps the lobby menu for ordinary updates and renders them when it is dismissed", async (t) => {
  const { ONLINE, loadOnline, fetch, nodes, timers, closeChatMenu } = await setup(t);
  const roster = (count) => ({ configured: true, connected: true, lobby: { roster:
    Array.from({ length: count }, (_, i) => ({ identity_id: `id_${i}`, display: `Name ${i}`, kind: "human" })),
  } });
  nodes["tab-online-count"] = { classList: { toggle() {} } };
  fetch.mock.mockImplementationOnce(async () => reply(roster(1)));
  await loadOnline();
  const menu = ONLINE.lobbyMenu = { cleanup: t.mock.fn() };
  fetch.mock.mockImplementationOnce(async () => reply(roster(2)));
  await timers.get(ONLINE.poll)();
  assert.equal(ONLINE.data.lobby.roster.length, 2);
  assert.equal(ONLINE.lobbyMenu, menu);
  assert.equal(nodes["tab-online-count"].textContent, "1");
  closeChatMenu();
  await Promise.resolve();
  assert.equal(menu.cleanup.mock.callCount(), 1);
  assert.equal(nodes["tab-online-count"].textContent, "2");
});

test("lobby overlays cannot hide polled disconnection, room transitions, or account replacement", async (t) => {
  const { ONLINE, loadOnline, fetch, nodes, timers } = await setup(t);
  const lobby = { configured: true, connected: true, lobby: { roster: [] } };
  for (const [next, state] of [
    [{ ...lobby, connected: false, lobby: null }, "idle"],
    [{ ...lobby, room: snapshot(4, 9).room }, "ok"],
    [{ ...lobby, spectator_room: snapshot(4, 9).room }, "ok"],
    [{ ...lobby, profiles: { human: { identity_id: "id_other", display: "Another user", kind: "human" } } }, "ok"],
  ]) {
    fetch.mock.mockImplementationOnce(async () => reply(lobby));
    await loadOnline();
    const menu = ONLINE.lobbyMenu = { cleanup: t.mock.fn() };
    ONLINE.lobbyMention = { query: "abc" };
    nodes.online.dataset.state = "not rendered";
    fetch.mock.mockImplementationOnce(async () => reply(next));
    await timers.get(ONLINE.poll)();
    assert.equal(ONLINE.lobbyMenu, null);
    assert.equal(ONLINE.lobbyMention, null);
    assert.equal(menu.cleanup.mock.callCount(), 1);
    assert.equal(nodes.online.dataset.state, state);
  }
});

const roomState = (status, version, seq) => ({
  configured: true, connected: true, writable: true,
  room: { room_id: room, kind: "gomoku", status, version, seq, chat: [], seat: null, host_identity: "id_host" },
});

function mountOnlineSlots(nodes, ...ids) {
  nodes["panel-online"] = document.createElement("div");
  for (const id of ids) {
    nodes[id] = document.createElement("div");
    document.body.appendChild(nodes[id]);
  }
}

const hallSlots = ["online-hall", "online-lobby", "online-room", "hall-title", "hall-count"];
const activeProfile = (display) => ({
  configured: true, connected: true,
  profiles: { human: { identity_id: `id_${display}`, kind: "human", display } },
});

test("nickname save closes its own editor, but not one opened during its refresh in a new session", async (t) => {
  const { nodes, fetch, loadOnline, forgetOnline } = await setup(t);
  mountOnlineSlots(nodes, "online-profiles");
  const slot = nodes["online-profiles"];
  const load = async (data) => {
    fetch.mock.mockImplementationOnce(async () => reply(data));
    await loadOnline();
  };
  const edit = () => {
    slot.firstChild.children.at(-1).fire("click");
    return slot.querySelector(".online-name-input");
  };
  const save = () => slot.querySelector(".online-name-actions").firstChild.fire("click");
  const nextFetch = (fn, offset = 0) => fetch.mock.mockImplementationOnce(fn, fetch.mock.callCount() + offset);
  const original = activeProfile("Original");
  await load(original);
  edit();
  nextFetch(async () => reply({}));
  nextFetch(async () => reply(original), 1);
  await save();
  assert.equal(slot.querySelector(".online-name-input"), null, "a same-session no-op save still closes");

  edit().value = "Edited";
  let finishRefresh;
  nextFetch(async () => reply({}));
  const refreshing = new Promise((resolve) => nextFetch((url) => new Promise((finish) => {
    assert.match(String(url), /\/online$/);
    finishRefresh = finish;
    resolve();
  }), 1));
  const saving = save();
  await refreshing;
  const offline = { configured: false, connected: false };
  nextFetch(async () => reply(offline));
  nextFetch(async () => reply(offline), 1);
  await forgetOnline();
  await load(activeProfile("New"));
  const input = edit();
  input.value = "New session draft";
  finishRefresh(reply(original));
  await saving;
  assert.equal(slot.querySelector(".online-name-input") === input, true);
  assert.equal(input.value, "New session draft");
});

for (const [id, selector] of [["online-profiles", ".online-person"], ["online-agent-room", ".agent-panel"]]) {
  test(`${id} preserves nodes on the first unchanged poll and restores an empty slot`, async (t) => {
    const { nodes, fetch, loadOnline } = await setup(t);
    mountOnlineSlots(nodes, id);
    const slot = nodes[id];
    const state = activeProfile("Player");
    state.profiles.agent = { identity_id: "id_agent", kind: "agent", display: "Teammate" };
    const poll = () => {
      fetch.mock.mockImplementationOnce(async () => reply(state));
      return loadOnline();
    };
    await poll();
    const original = slot.querySelector(selector);
    assert.ok(original);
    const button = id === "online-profiles" ? original.children.at(-1) : original.querySelector(".online-create").firstChild;
    button.focus();
    await poll();
    assert.equal(slot.querySelector(selector) === original, true, "an identical first poll must not remove the focused button");
    assert.equal(slot.contains(button), true);
    slot.textContent = "";
    await poll();
    assert.ok(slot.querySelector(selector));
    assert.notEqual(slot.querySelector(selector), original);
  });
}

test("expired avatar failures retry within unchanged profiles and roster without remounting other nodes", async (t) => {
  const { nodes, fetch, loadOnline, ONLINE } = await setup(t);
  mountOnlineSlots(nodes, "online-profiles", ...hallSlots);
  let now = 1764000000000;
  t.mock.method(Date, "now", () => now);
  const state = activeProfile("Player");
  const broken = { ...state.profiles.human, avatar_url: "https://test.invalid/broken.png" };
  const good = { identity_id: "id_agent", kind: "agent", display: "AI", avatar_url: "https://test.invalid/good.png" };
  state.profiles = { human: broken, agent: good };
  state.lobby = { roster: [broken, good] };
  const poll = () => {
    fetch.mock.mockImplementationOnce(async () => reply(state));
    return loadOnline();
  };
  await poll();
  await poll();
  const profiles = nodes["online-profiles"];
  const roster = nodes["online-lobby"].querySelector(".roster-block");
  const chat = ONLINE.lobbyChat.col;
  const box = (root, cls) => root.querySelector(`.online-avatar.${cls}`);
  const rows = [profiles, roster].map((root) => ({
    broken: box(root, "is-human"), good: box(root, "is-agent"),
  }));
  for (const row of rows) {
    row.goodImage = row.good.children.find((n) => n.tagName === "IMG");
    row.goodImage.fire("load");
    row.broken.children.find((n) => n.tagName === "IMG").fire("error");
  }
  now += 5 * 60 * 1000 - 1;
  await poll();
  for (const row of rows) assert.equal(row.broken.children.some((n) => n.tagName === "IMG"), false);
  now += 1;
  await poll();
  for (const row of rows) {
    assert.ok(row.broken.children.find((n) => n.tagName === "IMG"), "retry only the failed image after TTL");
    assert.equal(row.good.firstChild, row.goodImage);
  }
  assert.equal(nodes["online-lobby"].querySelector(".roster-block"), roster);
  assert.equal(chat.parentNode, nodes["online-lobby"]);
  assert.equal(ONLINE.lobbyChat.col, chat);
});

test("aeroplane board gets the renamed seat even when the game view is identical", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const slot = document.createElement("div");
  const initial = normalizeRoom({
    ...roomState("playing", 3, 5).room, kind: "aeroplane", viewer_role: "player", seat: 0,
    chairs: [
      { seat: 0, occupied: true, profile: { identity_id: "id_me", kind: "human", display: "Me" } },
      { seat: 1, occupied: true, profile: { identity_id: "id_opponent", kind: "human", display: "Opponent" } },
    ],
  });
  ONLINE.data = { room: initial, writable: true, profiles: {} };
  renderRoom(slot, initial);
  const shell = ONLINE.roomShell;
  const names = [];
  t.mock.method(shell.renderer, "board", (match) => names.push(playerName(match, 1)));
  const board = { ...initial, view: { you: 0 } };
  renderRoom(slot, board);
  const [mine, opponent] = board.seats;
  const renamed = { ...board, seats: [mine, { ...opponent, person: { ...opponent.person, display: "New Name" } }] };
  renderRoom(slot, renamed);
  assert.equal(ONLINE.roomShell, shell);
  assert.deepEqual(names, ["Opponent", "New Name"]);
});

for (const [kind, nameClass, chipClass, view] of [
  ["uno", ".uno-me-name", ".uno-player", { you: 0, current: 1, phase: "play", players: 2, hand: [] }],
  ["doudizhu", ".dz-me-name", ".dz-role-chip", { you: 0, turn: 1, landlord: 0, phase: "play", hand: [] }],
]) {
  test(`${kind} table shows a rename from a room poll and keeps its nodes on an unchanged poll`, async (t) => {
    const { ONLINE, loadOnline, fetch, nodes } = await setup(t);
    mountOnlineSlots(nodes, ...hallSlots);
    const state = roomState("playing", 3, 5);
    const person = { identity_id: "id_me", kind: "human", display: "Original" };
    Object.assign(state.room, { kind, viewer_role: "player", seat: 0,
      chairs: [{ seat: 0, occupied: true, profile: person }] });
    const poll = async () => {
      fetch.mock.mockImplementationOnce(async () => reply(state));
      await loadOnline();
    };
    await poll();
    const { renderer, boardShell } = ONLINE.roomShell;
    const board = renderer.board;
    let update;
    const renderBoard = t.mock.method(renderer, "board", (match) => (update = board(match)));
    state.room.view = view;
    await poll();
    await update;
    const name = boardShell.querySelector(nameClass);
    assert.equal(name?.textContent, "Original", "the real table controller mounted");
    assert.ok(boardShell.querySelector(chipClass));

    person.display = "Renamed";
    await poll();
    await update;
    assert.equal(boardShell.querySelector(nameClass), name);
    assert.equal(name.textContent, "Renamed");
    const chip = boardShell.querySelector(chipClass);
    assert.match(chip.textContent, /Renamed/);
    const calls = renderBoard.mock.callCount();
    await poll();
    assert.equal(renderBoard.mock.callCount(), calls);
    assert.equal(boardShell.querySelector(chipClass), chip);
    assert.equal(ONLINE.roomShell.boardShell, boardShell);
  });
}

test("automatic room polls update turns while the chat composer stays focused, including after Enter", async (t) => {
  const { ONLINE, loadOnline, fetch, nodes, timers } = await setup(t);
  nodes["panel-online"] = document.createElement("div");
  for (const id of ["online-hall", "online-lobby", "online-room", "hall-title", "hall-count"]) {
    nodes[id] = document.createElement("div");
    document.body.appendChild(nodes[id]);
  }
  const frame = (version, seat) => {
    const state = roomState("playing", version, version + 10);
    Object.assign(state.room, { viewer_role: "player", seat: 0, turn: { seat, turn_id: version } });
    return state;
  };
  fetch.mock.mockImplementationOnce(async () => reply(frame(1, 1)));
  await loadOnline();
  const shell = ONLINE.roomShell;
  const findComposer = (node) => node.className === "chat-win-text" ? node
    : node.children?.map(findComposer).find(Boolean);
  const composer = findComposer(shell.chat.root);
  assert.equal(composer.disabled, false);
  composer.focus();

  const poll = async (version, seat, draft) => {
    const before = fetch.mock.callCount();
    fetch.mock.mockImplementationOnce(async () => reply(frame(version, seat)));
    await timers.get(ONLINE.poll)();
    assert.equal(fetch.mock.callCount(), before + 1, "focus must not suppress the scheduled GET");
    assert.equal(ONLINE.data.room.version, version);
    assert.equal(shell.room.turn.seat, seat, "the new turn reaches the rendered room");
    assert.equal(ONLINE.roomShell, shell);
    assert.equal(findComposer(nodes["online-room"]), composer);
    assert.equal(document.activeElement, composer);
    assert.equal(composer.value, draft);
  };

  await poll(2, 0, "");
  composer.value = "good move";
  composer.fire("input");
  await poll(3, 1, "good move");

  fetch.mock.mockImplementationOnce(async () => reply({ applied: true, msg_id: "m-1764000000000-00000001-abcd" }));
  const preventDefault = t.mock.fn();
  composer.fire("keydown", { key: "Enter", preventDefault });
  assert.equal(preventDefault.mock.callCount(), 1);
  const [, send] = fetch.mock.calls.at(-1).arguments;
  assert.equal(send.method, "POST");
  assert.deepEqual(JSON.parse(send.body).payload, { text: "good move" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(composer.value, "");
  await poll(4, 0, "");
});

test("room spectator chat stays writable while the room is live, and closes with the room", async (t) => {
  const { ONLINE, roomChatEnabled } = await setup(t);
  ONLINE.data = { connected: true, writable: true, room: null, spectatorRoom: { id: room }, profiles: {} };
  const watchingRoom = { id: room, status: "playing", viewerRole: "spectator", seat: null };
  assert.equal(roomChatEnabled(watchingRoom), true, "已准入观战者可以发言");
  assert.equal(roomChatEnabled(watchingRoom, { watch: true }), true, "渲染层的观战标记不再禁言");
  assert.equal(roomChatEnabled({ ...watchingRoom, status: "settled" }), false, "终局后只读");
  assert.equal(roomChatEnabled({ ...watchingRoom, status: "archived" }), false);
  ONLINE.data.writable = false;
  assert.equal(roomChatEnabled(watchingRoom), false, "只读部署不能发言");
});

test("room spectator render actually enables the composer", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const spectatorRoom = {
    id: room, kind: "gomoku", status: "playing", version: 1, seq: 1,
    viewerRole: "spectator", seat: null, chairEpoch: null, host: "id_host",
    seats: [
      { seat: 0, occupied: true, ready: true, person: { display: "A", kind: "human", identity_id: "id_a" } },
      { seat: 1, occupied: true, ready: true, person: { display: "B", kind: "human", identity_id: "id_b" } },
    ],
    occupants: [], participants: [], chat: [], chatSeq: 0, chatTruncated: false,
    agentDriving: false, turn: null, outcome: null, notice: null, view: null,
  };
  ONLINE.data = {
    configured: true, connected: true, writable: true,
    profiles: { human: null, agent: null }, lobby: null,
    room: null, spectatorRoom, agentRoom: null, installationSeatedRooms: [],
  };
  const slot = globalThis.document.createElement("div");
  renderRoom(slot, spectatorRoom);
  const shell = ONLINE.roomShell;
  const find = (node, cls) => (node.className === cls ? node
    : node.children?.map((child) => find(child, cls)).find(Boolean));
  assert.equal(shell.chat.isEnabled(), true, "观战房聊天面板应处于可输入状态");
  assert.equal(find(shell.chat.root, "chat-win-text").disabled, false, "观战 composer 不应被禁用");
});

test("room seat avatars pass an allowed URL to the shared renderer and fall back for disallowed URLs", async (t) => {
  const { ONLINE, roomSeatAvatar } = await setup(t);
  ONLINE.data = { base_url: "https://lobby.example" };
  const avatar = (url) => roomSeatAvatar({ seat: { person: { kind: "agent", avatar_url: url } } });
  const src = "https://lobby.example/v1/lobby/avatar/agent";
  assert.deepEqual(avatar(src), { src, agent: true });
  assert.deepEqual(avatar("https://untrusted.example/avatar.png"), { fallback: true, agent: true });
});

test("polling refreshes local control and pause without a board version change", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const slot = globalThis.document.createElement("div");
  const initial = {
    id: room, kind: "uno", status: "playing", version: 3, seq: 5, seat: 0,
    viewerRole: "player", participants: [], chat: [], agentDriving: false,
    turn: { seat: 1, turnId: 1, phase: "active" },
    seats: [
      { seat: 0, occupied: true, person: { kind: "human", display: "Me" } },
      { seat: 1, occupied: true, person: { kind: "human", display: "Opponent" } },
    ],
  };
  ONLINE.data = { room: initial, writable: true, profiles: { agent: null } };
  ONLINE.moveRoom = room;
  renderRoom(slot, initial);
  const shell = ONLINE.roomShell;
const delegateLabel = () => shell.actionRow.children.filter((node) => node.id === "online-delegate").at(-1).textContent;
  assert.equal(delegateLabel(), "让AI 队友代出");

  renderRoom(slot, { ...initial, seq: 6, turn: { ...initial.turn, phase: "grace" } });
  assert.equal(shell.room, initial, "non-visible changes do not repaint the room");

const next = { ...initial, seq: 7, agentDriving: true, turn: { ...initial.turn, phase: "paused" } };
  const delegated = { ...next, turn: initial.turn };
  renderRoom(slot, delegated);
  assert.equal(ONLINE.roomShell, shell);
  assert.equal(shell.seatsHost.children.at(-1).dataset.identity, "human");
  assert.equal(delegateLabel(), "停止AI 队友代出");

  renderRoom(slot, next);
  assert.equal(shell.statusLine.textContent, "回合已暂停，等房主处理");
});

test("房间壳跨轮询复用：聊天面板与输入框不被重绘，新消息只追加", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const roomView = { id: room, kind: "gomoku", status: "waiting", version: 3, seq: 5,
    seats: [], occupants: [], participants: [], chat: [], chatSeq: 0, chatTruncated: false, seat: null,
    viewerRole: "spectator", host: "id_host", agentDriving: false, chairEpoch: null, turn: null, outcome: null, notice: null };
  const lobby = { roster: [], rooms: [{ id: room, kind: "gomoku", status: "waiting", title: "" }], events: [] };
  ONLINE.data = { configured: true, connected: true, writable: true, profiles: { human: null, agent: null },
    lobby, room: roomView, spectatorRoom: null, agentRoom: null, installationSeatedRooms: [] };
  const slot = globalThis.document.createElement("div");
  renderRoom(slot, roomView);
  const shell = ONLINE.roomShell;
  assert.ok(shell && shell.chat, "房间壳建出舞台与聊天面板");
  const panel = shell.chat;
  const chatRoot = panel.root;

  // 实时行由 WS 链接喂进同一个面板；下一帧壳与面板都不该换新的。
  panel.replaceAll([]);
  panel.sync([{ id: "msg:1", ts: 1, role: "player", sender: "A", text: "hi", mine: false }]);
  const next = { ...roomView, version: 4, seq: 6 };
  renderRoom(slot, next);
  assert.equal(ONLINE.roomShell, shell, "同一间房复用同一个壳");
  assert.equal(shell.chat, panel, "聊天面板不被重建");
  assert.equal(shell.chat.root, chatRoot);
  assert.equal(panel.state().list.length, 1, "新消息进到同一个面板里");
  assert.equal(panel.state().list[0].text, "hi");
  // 再追加一条：仍复用同一个 root（不整块重绘）。
  panel.sync([{ id: "msg:2", ts: 2, role: "player", sender: "B", text: "yo", mine: false }]);
  assert.equal(panel.root, chatRoot);
  assert.deepEqual(panel.state().list.map((m) => m.text), ["hi", "yo"]);
});

test("GAME ROOM merges local history with a bounded live tail without appending stale replays", async (t) => {
  const { ONLINE, renderRoom, fetch, timers, stopRoomChatLink } = await setup(t, { roomChat: true });
  const sockets = [];
  const savedSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: class {
    constructor(url) { this.url = new URL(url); sockets.push(this); }
    frame(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    close() { this.onclose?.(); }
  } });
  t.after(() => {
    stopRoomChatLink();
    if (savedSocket) Object.defineProperty(globalThis, "WebSocket", savedSocket);
    else delete globalThis.WebSocket;
  });
  const row = (n, text = `${n}`) => ({
    msg_id: `m-1764000000000-${String(n).padStart(8, "0")}-abcd`, text, ts: 1764000000000,
  });
  const page = (lines, offset) => reply({ lines, scope: "room", window: 50, cursor: { epoch: "test", offset } });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const roomView = { id: room, kind: "gomoku", status: "waiting", seats: [], occupants: [], participants: [],
    viewerRole: "spectator", turn: null, outcome: null, notice: null };
  ONLINE.data = { connected: true, room: roomView, profiles: {}, lobby: null };
  const slot = document.createElement("div");
  fetch.mock.mockImplementationOnce(async () => page([], 0));
  renderRoom(slot, roomView);
  await flush();
  const messages = () => ONLINE.roomShell.chat.state().list.map((msg) => msg.text);
  assert.deepEqual(messages(), []);
  sockets[0].frame({ type: "hello", lines: [row(7), row(1)], gap: false });
  assert.deepEqual(messages(), ["1", "7"], "empty archive has no floor; live rows sort by ID");

  fetch.mock.mockImplementationOnce(async () => page([row(3, "local 3"), row(4, "local 4"),
    { id: "legacy", text: "local legacy", ts: 1763999999999 }], 5));
  sockets[0].close();
  const retry = [...timers.values()].at(-1);
  retry();
  await flush();
  assert.equal(sockets[1].url.searchParams.get("offset"), "5");
  const afterHistory = messages();
  sockets[1].frame({ type: "hello", lines: [row(2), row(4, "relay 4"), row(6)], gap: false });
  sockets[1].frame({ type: "chat", line: row(1) });
  sockets[1].frame({ type: "chat", line: row(5) });
  assert.deepEqual(messages(), ["local 3", "local 4", "local legacy", "5", "6", "7"]);
  assert.deepEqual(afterHistory, ["local 3", "local 4", "local legacy", "7"],
    "new history prunes stale buffered rows, preserves archive order, and retains the unarchived race row");

  const panel = ONLINE.roomShell.chat;
  const find = (node, className) => node.className === className ? node
    : node.children?.map((child) => find(child, className)).find(Boolean);
  ONLINE.data.writable = true;
  panel.setEnabled(true);
  await flush();
  let finishSend;
  let sentRid = "";
  fetch.mock.mockImplementationOnce((url, opts) => new Promise((resolve) => {
    try { sentRid = JSON.parse(opts.body).rid || ""; } catch { sentRid = ""; }
    finishSend = resolve;
  }));
  find(panel.root, "chat-win-text").value = "draft 8";
  find(panel.root, "chat-win-input").fire("submit", { preventDefault() {} });
  assert.equal(messages().at(-1), "draft 8");
  sockets[1].frame({ type: "chat", line: row(8, "echo 8") });
  const fetchesBeforeAck = fetch.mock.calls.length;
  // 真实后端的聊天 ACK 只带 `{applied, msg_id, chat_seq}`，不带 rid；它仍然是
  // 一次完整结果，不能再触发一次 GET /online。
  finishSend(reply({ applied: true, msg_id: row(8).msg_id }));
  await flush();
  assert.deepEqual(messages().slice(-2), ["7", "echo 8"], "late ACK removes optimistic row without overriding the echo");
  assert.equal(fetch.mock.calls.length, fetchesBeforeAck, "ACK（无 rid）已带完整结果，不再额外 GET /online");
});

for (const existing of [false, true]) {
  test(`room polling ${existing ? "corrects the same-ID ACK row" : "restores a missing message with its sender"}`, async (t) => {
    const { ONLINE, loadOnline, fetch, nodes } = await setup(t, { roomChatStoreOnly: true });
    mountOnlineSlots(nodes, ...hallSlots);
    const ackTime = 1764000900000;
    const authorityTime = 1764000000100;
    t.mock.method(Date, "now", () => ackTime);
    const state = { ...roomState("waiting", 3, 5), ...activeProfile("Player") };
    state.room.viewer_role = "player";
    const msgId = "m-1764000000000-00000001-abcd";
    const poll = () => {
      fetch.mock.mockImplementationOnce(async () => reply(state));
      return loadOnline();
    };
    await poll();
    const panel = ONLINE.roomShell.chat;
    const field = (cls) => panel.root.querySelector(`.chat-win-${cls}`)?.textContent;
    await new Promise((resolve) => setImmediate(resolve));
    if (existing) {
      fetch.mock.mockImplementationOnce(async () => reply({ applied: true, msg_id: msgId }));
      panel.root.querySelector(".chat-win-text").value = "Hello";
      panel.root.querySelector(".chat-win-input").fire("submit", { preventDefault() {} });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(panel.state().list[0].sender, "Player");
      assert.equal(field("who"), "Player");
      assert.equal(field("time"), chatClock(ackTime));
    }
    state.room.chat = [{ msg_id: msgId, text: "Hello", ts: authorityTime,
      role: "player", sender: { identity_id: existing ? "id_Player" : "id_other", display: "Authority Name" } }];
    await poll();
    assert.equal(ONLINE.roomShell.chat, panel);
    assert.deepEqual(panel.state().list.map(({ id, sender, ts }) => [id, sender, ts]), [
      [`msg:${msgId}`, "Authority Name", authorityTime],
    ]);
    assert.equal(field("who"), "Authority Name");
    assert.equal(field("time"), chatClock(authorityTime));
    await poll();
    assert.equal(panel.state().list.length, 1, "the next identical snapshot does not duplicate the row");
  });
}

test("a restart that rewinds the room version is accepted when the durable seq moves forward", async (t) => {
  const { ONLINE, loadOnline, fetch } = await setup(t);
  const poll = async (version, seq) => {
    fetch.mock.mockImplementationOnce(async () => reply(roomState("playing", version, seq)));
    await loadOnline({ quiet: true });
  };
  await poll(10, 40);
  assert.equal(ONLINE.data.room.version, 10);
  // 迟到的旧帧：version 与 seq 都更旧 → 丢弃
  await poll(9, 39);
  assert.equal(ONLINE.data.room.version, 10);
  // 权威重启：version 回落到 3，但持久化 seq 前进到 41 → 接受新权威
  await poll(3, 41);
  assert.equal(ONLINE.data.room.version, 3);
  assert.equal(ONLINE.data.room.seq, 41);
  assert.deepEqual(ONLINE.lastApplied, { roomId: room, version: 3, seq: 41 });
});

test("终局帧不重建房间壳；换房才换壳且不串上一间的消息", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const slot = globalThis.document.createElement("div");
  ONLINE.data = { configured: true, connected: true, writable: true,
    profiles: { human: null, agent: null }, lobby: null, spectatorRoom: null, agentRoom: null,
    room: { id: room, kind: "gomoku", status: "playing", version: 4, seq: 30,
      seats: [], occupants: [], participants: [], chat: [], seat: 0, viewerRole: "player",
      chatSeq: 0, chatTruncated: false, turn: null, outcome: null, notice: null } };
  renderRoom(slot, ONLINE.data.room);
  const shell = ONLINE.roomShell;
  assert.ok(shell, "playing 帧建出房间壳");

  // 终局那一帧：同一间房、同一种视角 → 壳不重建（阅读位置/输入框都在原来的面板里）。
  ONLINE.data.room = { ...ONLINE.data.room, status: "settled", version: 5, seq: 31, outcome: { winners: [0] } };
  renderRoom(slot, ONLINE.data.room);
  assert.equal(ONLINE.roomShell, shell, "终局帧复用同一个壳");
  assert.equal(shell.chat.state().list.length, 0, "没有新消息就不重绘列表");

  // 同槽位切到另一间房：壳必须换新，上一间的面板与消息不能跟过来。
  const nextRoom = "c".repeat(16);
  ONLINE.data.room = { id: nextRoom, kind: "gomoku", status: "waiting", version: 1, seq: 1,
    seats: [], occupants: [], participants: [], chat: [], seat: null, viewerRole: "spectator",
    chatSeq: 0, chatTruncated: false, turn: null, outcome: null, notice: null };
  renderRoom(slot, ONLINE.data.room);
  assert.notEqual(ONLINE.roomShell, shell, "换房必须换壳");
  assert.equal(shell.chat.state().list.length, 0, "旧壳的面板不再收新消息");
  assert.equal(ONLINE.roomShell.chat.state().list.length, 0);
});

test("加入游戏＝订阅本安装同一席，不发接管/执子命令，AI 归属与执子状态不变", async (t) => {
  const { ONLINE, joinPairedRoom, fetch } = await setup(t);
  const agentFields = { id: room, kind: "gomoku", status: "playing", owned: true, ready: true,
    can_start: false, agent_driving: true, seated: true };
  const view = {
    configured: true, connected: true, writable: true,
    profiles: { human: null, agent: { identity_id: "id_agent", display: "AI" } },
    agent_room: agentFields, room: null, spectator_room: null,
    installation_seated_rooms: [room], lobby: { roster: [], rooms: [] },
  };
  ONLINE.data = { ...view, agentRoom: { id: room, kind: "gomoku", status: "playing", owned: true,
    ready: true, canStart: false, agentDriving: true, seated: true }, room: null, spectatorRoom: null };
  fetch.mock.mockImplementationOnce(async () => reply(view));
  await joinPairedRoom(room);
  assert.equal(fetch.mock.callCount(), 1);
  const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.equal(body.type, "room.subscribe");
  assert.equal(body.room, room);
  assert.equal(body.payload, undefined, "加入只订阅，不送座位/代次/执子开关");
  // 加入不是接管：AI 仍在席、仍在执子，本地控制状态没有被命令改写。
  assert.equal(ONLINE.data.agentRoom.seated, true);
  assert.equal(ONLINE.data.agentRoom.agentDriving, true);
});

test("加入 AI 在席房后：房间操作区给接管入口，视角仍是玩家而不是观战", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const slot = globalThis.document.createElement("div");
  const view = {
    id: room, kind: "gomoku", status: "playing", version: 3, seq: 5, seat: 0, chairEpoch: 7,
    viewerRole: "player", participants: [], chat: [], chatSeq: 0, chatTruncated: false, agentDriving: true,
    takeover: { seat: 0, expectedChairEpoch: 7 },
    turn: { seat: 1, turnId: 1, phase: "active" },
    seats: [
      { seat: 0, occupied: true, person: { identity_id: "id_agent", kind: "agent", display: "AI" } },
      { seat: 1, occupied: true, person: { identity_id: "id_other", kind: "human", display: "Opponent" } },
    ],
  };
  ONLINE.data = { writable: true, room: view, spectatorRoom: null,
    profiles: { human: { identity_id: "id_human" }, agent: { identity_id: "id_agent", display: "AI" } },
    agentRoom: { id: room, kind: "gomoku", status: "playing", owned: true, ready: true,
      canStart: false, agentDriving: true, seated: true } };
  renderRoom(slot, view);
  const shell = ONLINE.roomShell;
  const ids = shell.actionRow.children.map((node) => node.id).filter(Boolean);
  assert.equal(shell.watch, false, "加入不是观战");
  assert.ok(ids.includes("online-takeover"), "同一席可以显式接管");
  assert.ok(!ids.includes("online-delegate"), "AI 仍在席时不给执子开关：加入 ≠ 接管，接管后才出现");
  assert.equal(ONLINE.roomFrame.includes("drive"), true, "执子状态参与重绘签名");
});

test("座位卡显示谁在执子：代下时画 AI 且不标「你」，AI 在席时也不标「你」", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const walk = (node, fn) => { fn(node); for (const child of node.children || []) walk(child, fn); };
  const textOf = (node) => { let out = ""; walk(node, (n) => { out += ` ${n.textContent ?? ""}`; }); return out; };
  const classOf = (node) => { let out = ""; walk(node, (n) => { out += ` ${n.className ?? ""}`; }); return out; };
  const human = { identity_id: "id_human", kind: "human", display: "阿空", avatar_url: "" };
  const opponent = { identity_id: "id_other", kind: "human", display: "对手", avatar_url: "" };
  const agent = { identity_id: "id_agent", kind: "agent", display: "AI 队友", avatar_url: "" };
  const view = (over = {}) => ({
    id: room, kind: "gomoku", status: "playing", version: 3, seq: 5, seat: 0, chairEpoch: 7,
    viewerRole: "player", participants: [human, opponent], chat: [], chatSeq: 0, chatTruncated: false,
    agentDriving: false, occupants: [], outcome: null, notice: null,
    turn: { seat: 0, turnId: 1, phase: "active" },
    // 不挂棋盘（view=null）：座位卡的断言不需要画布，也免得棋种模块在测试收尾后再跑。
    view: null,
    seats: [
      { seat: 0, occupied: true, person: human },
      { seat: 1, occupied: true, person: opponent },
    ],
    ...over,
  });
  const profiles = { human, agent };
  // 每次换一个槽位：壳随之重建（桩 DOM 里 textContent="" 不清 children，不能跨帧比对）。
  const render = (roomView, profileOverrides = profiles) => {
    const slot = globalThis.document.createElement("div");
    ONLINE.data = { writable: true, room: roomView, spectatorRoom: null, profiles: profileOverrides,
      agentRoom: { id: room, kind: "gomoku", status: "playing", owned: true, ready: true,
        canStart: false, agentDriving: roomView.agentDriving, seated: false } };
    renderRoom(slot, roomView);
    return ONLINE.roomShell.seatsHost;
  };

  // 1) 人类持席、没有代下：自己的卡照常是本人 +「你」，没有代下片。
  const humanSeat = render(view());
  assert.ok(textOf(humanSeat).includes("阿空"));
  assert.ok(classOf(humanSeat).includes("pill you"), "真人坐着的本席标「你」");
  assert.equal(textOf(humanSeat).includes("代下"), false, "没有代下就不挂代下片");

  // 2) 人类持席、本机 AI 代下：这一席显示 AI 的昵称与头像，且不再是「你」。
  const driving = render(view({ agentDriving: true }));
  assert.ok(textOf(driving).includes("AI 队友"), "代下时座位卡写 AI 的昵称");
  assert.ok(classOf(driving).includes("agent-avatar"), "代下时座位卡挂 AI 的头像/首字占位");
  assert.equal(classOf(driving).includes("pill you"), false, "代下的那一席不是「你」");
  // 卡面写着 AI 的昵称：同一张卡上补一枚棋种措辞的代下片（共享渲染核心的 extraChipsOf）。
  assert.ok(textOf(driving).includes("代下"), "代下的那一席挂代下片");
  assert.ok(classOf(driving).includes("pill accent"), "代下片与本地对局同一套样式");
  assert.equal(classOf(driving).split("pill accent").length - 1, 1, "只有代下的那一席挂，对手席不挂");

  // 3) 本机 AI 自己占着椅子：画 AI，人称折成 -1，同样不标「你」。
  const seated = render(view({
    agentDriving: true,
    participants: [agent, opponent],
    seats: [{ seat: 0, occupied: true, person: agent }, { seat: 1, occupied: true, person: opponent }],
  }));
  assert.ok(textOf(seated).includes("AI 队友"));
  assert.equal(classOf(seated).includes("pill you"), false, "AI 的座位不标「你」");
  assert.equal(textOf(seated).includes("代下"), false, "AI 自己坐着椅子不算代下，不挂代下片");

  // 4) 对局帧没带 participants，但椅子本身就是本机 AI：照样不算「你」。
  const chairOnly = render(view({
    seats: [{ seat: 0, occupied: true, person: agent }, { seat: 1, occupied: true, person: opponent }],
  }));
  assert.ok(textOf(chairOnly).includes("AI 队友"));
  assert.equal(classOf(chairOnly).includes("pill you"), false, "椅子是本机 AI 时也不标「你」");

  // 5) 本机拿不到 agent 身份，房里却有别人的 AI：不能把别人 AI 当成本机在席，
  //    玩家自己的座位仍是他本人 +「你」，不折成观战。
  const otherAgent = { identity_id: "id_other_agent", kind: "agent", display: "别人的 AI", avatar_url: "" };
  const noLocalAgent = render(
    view({ participants: [human, otherAgent] }),
    { human, agent: { kind: "agent", display: "AI 队友" } },
  );
  assert.ok(textOf(noLocalAgent).includes("阿空"), "无本机 agent 身份时本席仍画玩家");
  assert.ok(classOf(noLocalAgent).includes("pill you"), "本席仍标「你」");
  assert.equal(textOf(noLocalAgent).includes("别人的 AI"), false, "不把别人的 AI 画成本席");
});

test("人称折成 -1 只认权威椅主：AI 只是在房名单里不等于持席", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  const walk = (node, fn) => { fn(node); for (const child of node.children || []) walk(child, fn); };
  const textOf = (node) => { let out = ""; walk(node, (n) => { out += ` ${n.textContent ?? ""}`; }); return out; };
  const classOf = (node) => { let out = ""; walk(node, (n) => { out += ` ${n.className ?? ""}`; }); return out; };
  const human = { identity_id: "id_human", kind: "human", display: "阿空", avatar_url: "" };
  const agent = { identity_id: "id_agent", kind: "agent", display: "AI 队友", avatar_url: "" };
  const opponent = { identity_id: "id_other", kind: "human", display: "对手", avatar_url: "" };
  const profiles = { human, agent };
  // 服务端 room.state → normalizeRoom → 渲染：断言走线上真实的数据契约。
  const render = (raw, profileOverrides = profiles) => {
    const view = normalizeRoom(raw);
    assert.ok(view, "夹具必须是可归一的权威房间帧");
    const slot = globalThis.document.createElement("div");
    ONLINE.data = { writable: true, room: view, spectatorRoom: null, profiles: profileOverrides,
      agentRoom: { id: room, kind: view.kind, status: view.status, owned: true, ready: true,
        canStart: false, agentDriving: view.agentDriving, seated: false } };
    renderRoom(slot, view);
    return view;
  };
  const seatsOf = () => ONLINE.roomShell.seatsHost;
  const waiting = {
    room_id: room, kind: "uno", status: "waiting", viewer_role: "player", seat: 0, room_version: 5,
  };
  const chair = (person) => [{ seat: 0, occupied: true, ready: true, profile: person }];
  const occupant = (person, seat) => ({
    identity_id: person.identity_id, seat, ready: seat !== null, profile: person,
  });

  // 1) 本机 AI 只是等待房成员（还没绑椅子），人类已持席：玩家自己的椅子仍是「你」。
  render({ ...waiting,
    seat_transfer: { owner: "agent", expected_version: 5 },
    chairs: chair(human),
    occupants: [occupant(human, 0), occupant(agent, null)] });
  assert.ok(textOf(seatsOf()).includes("阿空"), "人类这一席照画玩家");
  assert.ok(classOf(seatsOf()).includes("pill you"), "AI 仅在房名单里时不能把玩家的座位折成观战");
  assert.ok(textOf(seatsOf()).includes("AI 队友"), "还没入座的 AI 仍按成员列表显示（准备后入座）");

  // 2) 本机 AI 确实持席（等待房权威 occupants 绑在同一席，可换我入座）：不标「你」。
  render({ ...waiting,
    seat_transfer: { owner: "human", expected_version: 5 },
    chairs: chair(agent),
    occupants: [occupant(agent, 0)] });
  assert.ok(textOf(seatsOf()).includes("AI 队友"));
  assert.equal(classOf(seatsOf()).includes("pill you"), false, "AI 坐着的这一席不标「你」");

  // 3) 等待房还没带椅子资料：只认权威 occupants 里绑在我这一席的本机 AI。
  render({ ...waiting, chairs: [], occupants: [occupant(agent, 0)] });
  assert.equal(classOf(seatsOf()).includes("pill you"), false,
    "occupants 座号与本席一致时，AI 同样算持席");

  // 4) 本机拿不到 agent 身份：房里的 AI 身份不能反推成本机在席。
  render({ ...waiting,
    chairs: chair(human),
    occupants: [occupant(human, 0), occupant(agent, null)] },
  { human, agent: { kind: "agent", display: "AI 队友" } });
  assert.ok(classOf(seatsOf()).includes("pill you"), "未知本机 agent 身份时仍标「你」");

  // 5) 人类持席、本机 AI 代下，且 AI 另坐一席（legacy 双席）：代下仍按本席椅主显示。
  const delegated = render({
    room_id: room, kind: "gomoku", status: "playing", version: 3, viewer_role: "player",
    seat: 0, chair_epoch: 2, agent_driving: true,
    chairs: [
      { seat: 0, occupied: true, ready: true, profile: human },
      { seat: 1, occupied: true, ready: true, profile: agent },
    ],
    turn: { seat: 0, turn_id: 4, deadline: 9999999999 },
    view: null,
  });
  assert.equal(delegated.agentDriving, true, "夹具确实是本机代下");
  assert.ok(textOf(seatsOf()).includes("AI 队友"), "代下那一席改画 AI 的昵称");
  assert.equal(classOf(seatsOf()).includes("pill you"), false, "代下那一席不是「你」");
  assert.equal(classOf(seatsOf()).split("pill accent").length - 1, 1, "代下片仍挂在这一席，不被别处的 AI 椅子压掉");

  // 6) 等待房换席给人类之后：权威名单只剩人类，本席照常是「你」，AI 不算在席。
  render({ ...waiting,
    chairs: chair(human),
    occupants: [occupant(human, 0)],
    seat_transfer: { owner: "agent", expected_version: 5 } });
  assert.ok(classOf(seatsOf()).includes("pill you"));
  assert.equal(textOf(seatsOf()).includes("AI 队友"), false, "AI 已换出这一席，不再画成在房");

  // 7) 本席已有权威椅主（人类），旧/冲突的 occupants 还写着本机 AI 同席：椅主优先。
  render({ ...waiting,
    chairs: chair(human),
    occupants: [occupant(human, 0), occupant(agent, 0)] });
  assert.ok(classOf(seatsOf()).includes("pill you"), "human 持席的椅子不会被同席的旧成员名单覆盖");
  assert.equal(textOf(seatsOf()).includes("AI 队友"), false, "冲突名单不让 AI 顶替本席");

  // 8) 对局中没有本席椅主资料：成员名单不能代替椅主，occupants 一律不补证。
  render({
    room_id: room, kind: "gomoku", status: "playing", version: 3, viewer_role: "player",
    seat: 0, chair_epoch: 2,
    chairs: [{ seat: 0, occupied: true, ready: true }],
    occupants: [occupant(agent, 0)],
    turn: { seat: 0, turn_id: 4, deadline: 9999999999 },
    view: null,
  });
  assert.ok(classOf(seatsOf()).includes("pill you"), "playing 缺椅主资料时仍按本人座位算，不折人称");
});

test("等待房：follower 没有 occupancy 时不摆准备/发言死入口，AI 占用按 occupants 识别", async (t) => {
  const { ONLINE, roomChatEnabled, agentSeated } = await setup(t);
  const agent = { identity_id: "id_agent", display: "AI", kind: "agent" };
  const follower = { id: room, kind: "uno", status: "waiting", viewerRole: "spectator", seat: null,
    host: "id_agent", occupants: [{ identity_id: "id_agent", seat: null, ready: false, profile: agent }],
    participants: [], seats: [], chat: [], seatTransfer: { owner: "human", expectedVersion: 4 } };
  ONLINE.data = { writable: true, room: follower, spectatorRoom: null,
    agentRoom: { id: room, kind: "uno", status: "waiting", owned: true, ready: false, canStart: false,
      agentDriving: false, seated: true },
    profiles: { human: { identity_id: "id_human" }, agent } };
  ONLINE.admittedRooms = new Set([room]); // 旧会话残留不能把 follower 当成成员
  assert.equal(agentSeated(follower), true, "等待房以 occupants 识别 AI 占用");
  assert.equal(roomChatEnabled(follower), true, "已订阅的配对 follower 可发言（服务端按配对 follower 放行）");

  const member = { ...follower, host: "id_human",
    occupants: [{ identity_id: "id_human", seat: null, ready: false, profile: { identity_id: "id_human", kind: "human", display: "Me" } }] };
  assert.equal(roomChatEnabled(member), true, "真实 occupancy 可发言");

  ONLINE.data.room = null;
  ONLINE.data.spectatorRoom = { ...follower, id: follower.id };
  assert.equal(roomChatEnabled(follower), true, "观战订阅在活跃等待房可发言");
  ONLINE.data.spectatorRoom = null;

  const playingDriver = { ...follower, status: "playing", viewerRole: "player", seat: 0, chairEpoch: 3, occupants: [] };
  ONLINE.data.room = playingDriver;
  assert.equal(roomChatEnabled(playingDriver), true, "持席 driver 可发言");
});

const moveView = (id, version) => ({ id, version, view: {} });

test("stale move-history pages cannot poison the target after A->B->A", async (t) => {
  const { ONLINE, loadMoveHistory, ensureMoveLog, resetMoveLog, fetch } = await setup(t);
  const roomA = "a".repeat(16);
  const roomB = "b".repeat(16);
  ONLINE.data = { writable: true, room: moveView(roomA, 10), profiles: {} };
  ONLINE.moveRoom = roomA;
  resetMoveLog(roomA);

  let finish;
  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = loadMoveHistory(ONLINE.data.room, { auto: true, version: 10 });

  ONLINE.data.room = moveView(roomB, 4);
  resetMoveLog(roomB);
  ONLINE.data.room = moveView(roomA, 11);
  resetMoveLog(roomA);

  finish(reply({
    moves: [{ seq: 2, seat: 0, action: "move", move: "H8", t: 1 }],
    next: 2,
    truncated: false,
  }));
  await pending;

  assert.equal(ONLINE.moveRows.length, 0, "the old room's page must not enter the new log");
  assert.equal(ONLINE.moveVersion, -1, "the old target must not fence the new room's first fetch");
  assert.equal(ONLINE.logBusy, false);

  const calls = fetch.mock.callCount();
  fetch.mock.mockImplementationOnce(async () => reply({ moves: [], next: null, truncated: false }));
  ensureMoveLog(ONLINE.data.room);
  assert.equal(fetch.mock.callCount(), calls + 1, "the new room can still fetch its own first page");
  await new Promise((resolve) => setImmediate(resolve));
});

test("a stale move-history failure cannot overwrite the new room's error state", async (t) => {
  const { ONLINE, loadMoveHistory, resetMoveLog, fetch } = await setup(t);
  const roomA = "a".repeat(16);
  const roomB = "b".repeat(16);
  ONLINE.data = { writable: true, room: moveView(roomA, 10), profiles: {} };
  ONLINE.moveRoom = roomA;
  resetMoveLog(roomA);
  ONLINE.roomError = "";

  let finish;
  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = loadMoveHistory(ONLINE.data.room, { auto: true, version: 10 });

  ONLINE.data.room = moveView(roomB, 3);
  resetMoveLog(roomB);
  finish(declined());
  await pending;

  assert.equal(ONLINE.moveVersion, -1);
  assert.equal(ONLINE.moveRetryAt, 0);
  assert.equal(ONLINE.moveDenied, "");
  assert.equal(ONLINE.logBusy, false);
  assert.equal(ONLINE.roomError, "");
});

test("a session reset fences an in-flight move-history page", async (t) => {
  const { ONLINE, loadMoveHistory, resetMoveLog, resetOnlineSession, fetch } = await setup(t);
  const roomA = "a".repeat(16);
  ONLINE.data = { writable: true, room: moveView(roomA, 10), profiles: {} };
  ONLINE.moveRoom = roomA;
  resetMoveLog(roomA);

  let finish;
  fetch.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = loadMoveHistory(ONLINE.data.room, { auto: true, version: 10 });
  resetOnlineSession();
  finish(reply({
    moves: [{ seq: 2, seat: 0, action: "move", move: "H8", t: 1 }],
    next: 2,
    truncated: false,
  }));
  await pending;

  assert.equal(ONLINE.moveRows.length, 0);
  assert.equal(ONLINE.moveVersion, -1);
  assert.equal(ONLINE.logBusy, false);
});

test("online result glass renders no lose sticker for a draw", async (t) => {
  const { resultGlass } = await setup(t);
  const draw = resultGlass({
    status: "settled",
    seat: 0,
    outcome: { winners: [], reason: "draw" },
    seats: [],
  });
  assert.equal(draw, null, "a draw has no winner and therefore no win/loss sticker");

  const win = resultGlass({
    status: "settled",
    seat: 0,
    outcome: { winners: [0] },
    seats: [],
  });
  assert.equal(win?.children[0]?.className, "result-sticker win");
});

test("lobbyBlocksKey：每个可见字段变化都会产生新 key，聊天不参与", async (t) => {
  const { ONLINE, lobbyBlocksKey } = await setup(t);
  const roster = [{
    identity_id: "u1", kind: "human", display: "阿空", avatar_url: "/a.png", client_family: "web",
  }];
  const rooms = [{
    id: room, title: "", kind: "gomoku", status: "waiting", visibility: "public",
    count: 1, capacity: 2, host: "u1", joinable: true,
  }];
  const base = lobbyBlocksKey(roster, rooms);
  assert.equal(lobbyBlocksKey([{ ...roster[0] }], [{ ...rooms[0] }]), base, "相同内容命中同一 key");
  assert.notEqual(lobbyBlocksKey([{ ...roster[0], display: "改名" }], rooms), base);
  assert.notEqual(lobbyBlocksKey([{ ...roster[0], avatar_url: "/b.png" }], rooms), base);
  assert.notEqual(lobbyBlocksKey(roster, [{ ...rooms[0], status: "playing" }]), base);
  assert.notEqual(lobbyBlocksKey(roster, [{ ...rooms[0], count: 2 }]), base);
  ONLINE.selectedRoom = room;
  assert.notEqual(lobbyBlocksKey(roster, rooms), base, "选中态变化也要重画");
});

test("avatarNode：load 后保留 img、移除首字兜底；error 后移除 img 并恢复兜底", async (t) => {
  const { avatarNode } = await setup(t);
  const person = {
    identity_id: "avatar-user", display: "阿空", kind: "human",
    avatar_url: "https://test.invalid/avatar-a.png",
  };
  const box = avatarNode(person);
  const img = box.children.find((node) => "src" in node);
  const fallback = box.children.find((node) => node.className === "online-avatar-fallback");
  assert.ok(img, "有头像地址时挂 img");
  assert.ok(fallback, "加载前先画首字兜底");
  img.fire("load");
  assert.ok(box.children.includes(img), "load 不能把 img 自己删掉");
  assert.equal(box.children.includes(fallback), false, "load 后只移除首字兜底");

  const broken = avatarNode({ ...person, avatar_url: "https://test.invalid/avatar-broken.png" });
  const brokenImg = broken.children.find((node) => "src" in node);
  brokenImg.fire("error");
  assert.equal(broken.children.includes(brokenImg), false, "error 后移除破图");
  const restored = broken.children.find((node) => node.className === "online-avatar-fallback");
  assert.ok(restored, "error 后恢复首字兜底");
  assert.equal(restored.textContent, "阿");
});

test("系统播报行：无头像/昵称/角色章/菜单，正文原样", async (t) => {
  const { lobbyLine } = await setup(t);
  const text = "对局结束 · 五子棋：小林 胜（黑连五）";
  const row = lobbyLine(
    { role: "system", msgId: "m-0000000000001-00000001-abcd", text, ts: 1, uid: "", sender: "对局播报" },
    { people: [], interactive: true, isNew: false, store: null },
  );
  assert.equal(row.dataset.kind, "system");
  assert.match(row.className, /(^|\s)is-system(\s|$)/);
  const classes = [row.className, ...row.children.map((node) => node.className || "")].join(" ");
  for (const banned of ["online-avatar", "line-name", "online-role", "line-you", "line-more", "line-head", "line-quote"]) {
    assert.equal(classes.includes(banned), false, `系统行不应出现 ${banned}`);
  }
  const body = row.children.find((node) => node.className === "line-system-text");
  assert.ok(body);
  assert.equal(body.textContent, text);
  assert.equal(row.children.length, 1, "系统行只有一个正文节点");
});

test("roomLogKey：相同走子但座位改名也会产生新 key", async (t) => {
  const { roomLogKey } = await setup(t);
  const move = [{ seat: 0, move: "H8", t: 1 }];
  const base = { kind: "gomoku", labels: [], seats: [{ name: "阿空" }], log: move };
  const renamed = { ...base, seats: [{ name: "阿岚" }] };
  assert.equal(roomLogKey(base, { status: "playing", id: room }), roomLogKey({ ...base }, { status: "playing", id: room }));
  assert.notEqual(roomLogKey(renamed, { status: "playing", id: room }), roomLogKey(base, { status: "playing", id: room }),
    "logModels 读 seat.name，改名必须触发记录重画");
});

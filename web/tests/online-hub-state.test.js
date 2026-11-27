import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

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

async function setup(t) {
  const card = { dataset: {}, classList: { remove() {}, toggle() {} } };
  const panel = { classList: { contains: () => true, toggle() {} } };
  const element = () => {
    const listeners = new Map();
    const classes = new Set();
    return { children: [], dataset: {}, style: {}, setAttribute() {}, focus() {},
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c), toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)) },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      querySelector(selector) {
        // 只认房间重绘用到的两个选择器，其余交给用例自挂
        if (selector === ".online-chat") return this.children.find((n) => n.className === "online-chat") ?? null;
        if (selector === ".online-compose input") return this.children.find((n) => n.className === "online-compose")?.querySelector("input") ?? null;
        return this.ownerQuery?.(selector) ?? null;
      },
      get isConnected() { return this.parent === globalThis.document?.body; },
      get firstElementChild() { return this.children[0]; },
      get firstChild() { return this.children[0] ?? null; },
      remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; },
      appendChild(n) { n.parent = this; this.children.push(n); },
      prepend(n) { n.parent = this; this.children.unshift(n); },
      insertBefore(n, ref) { n.parent = this; this.children.splice(Math.max(0, this.children.indexOf(ref)), 0, n); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      fire(type) { return listeners.get(type)?.(); } };
  };
  const nodes = { online: card, "panel-online": panel };
  const document = {
    body: element(), createElement: element,
    getElementById: (id) => nodes[id] ?? null,
    querySelector: (selector) => ["#online-lobby .compose-input", "#online-lobby .online-compose input"].includes(selector)
      ? nodes.composer ?? null : null,
  };
  globalThis.document = document;
  globalThis.window = { confirm: () => true };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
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
  const code = `${source}\nexport { ONLINE, loadOnline, agentControl, onlineCommand, forgetOnline, pickMention, closeChatMenu,
    lobbyComposer, mentionFromRoster, openChatMenu, publishAgentAvatar, resignButton, sendChat, renderRoom };\n// ${t.name}`;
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
    const wrapper = hub.lobbyComposer();
    const [input, send] = wrapper.children.at(-1).children;
    hub.nodes.composer = input;
    return { wrapper, input, send: () => send.fire("click"), type(value) { input.value = value; input.fire("input"); } };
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
  assert.equal(original.input.value, ""); // The old node is never used for recovery.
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
  const chips = rebuilt.wrapper.children[0].children;
  assert.deepEqual(chips.map((chip) => [chip.textContent, chip.dataset.uid]), [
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

test("a failed room chat keeps a newer draft and never rereads the rebuilt input", async (t) => {
  const { ONLINE, loadOnline, sendChat, fetch } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(roomState("waiting", 3, 5)));
  await loadOnline();
  ONLINE.data.writable = true; // 房间命令的入口闸门；回执本身仍走 mock fetch
  ONLINE.historyTried.add(room); // 跳过首帧的自动回填，让 mock fetch 只服务聊天回执
  const deferred = () => {
    const gate = Promise.withResolvers();
    fetch.mock.mockImplementationOnce(() => gate.promise);
    return gate.resolve;
  };
  const settle = deferred();
  const pending = sendChat({ value: "", trim: () => "" }, "room.chat", room);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ONLINE.roomDraft, "");
  ONLINE.roomDraft = "newer text"; // 请求在途时用户在新输入框里继续打字
  settle(declined());
  assert.equal(await pending, undefined);
  assert.equal(ONLINE.roomDraft, "newer text", "失败回执不覆盖更新的草稿");

  const untouched = deferred();
  const retry = sendChat({ value: "lost words", trim: () => "lost words" }, "room.chat", room);
  await new Promise((resolve) => setImmediate(resolve));
  untouched(declined());
  await retry;
  assert.equal(ONLINE.roomDraft, "lost words", "失败后把没发出去的话放回会话草稿");
});

test("waiting-room chat redraws keep the draft and scroll of the live room body", async (t) => {
  const { ONLINE, renderRoom } = await setup(t);
  ONLINE.historyTried.add(room); // 跳过首帧自动回填（否则会去拉聊天历史）
  const roomView = { id: room, kind: "gomoku", status: "waiting", version: 3, seq: 5,
    seats: [], participants: [], chat: [], chatSeq: 0, chatTruncated: false, seat: null,
    viewerRole: "spectator", host: "id_host", delegated: false, chairEpoch: null, turn: null, outcome: null, notice: null };
  const lobby = { roster: [], rooms: [{ id: room, kind: "gomoku", status: "waiting", title: "" }], events: [] };
  ONLINE.data = { configured: true, connected: true, writable: true, profiles: { human: null, agent: null },
    lobby, room: roomView, spectatorRoom: null, agentRoom: null, installationSeatedRooms: [] };
  ONLINE.chatRoomId = room; // 已在这间房：不要按「换房」清掉草稿
  const slot = globalThis.document.createElement("div");
  const body = globalThis.document.createElement("div");
  body.className = "online-room-body";
  slot.appendChild(body);
  const compose = globalThis.document.createElement("div");
  compose.className = "online-compose";
  const input = globalThis.document.createElement("input");
  input.value = "half typed";
  compose.appendChild(input);
  compose.querySelector = (selector) => (selector === "input" ? input : null);
  const chat = globalThis.document.createElement("div");
  chat.className = "online-chat";
  chat.scrollTop = 40; chat.scrollHeight = 400; chat.clientHeight = 300;
  body.appendChild(compose);
  body.appendChild(chat);
  // 首帧：槽里已有的旧 body 被替换，替换前先量草稿/滚动
  renderRoom(slot, roomView);
  assert.equal(ONLINE.roomDraft, "half typed", "首帧重绘前先量旧 body 的草稿");
  assert.deepEqual(ONLINE.roomScroll.get(room), { top: 40, atBottom: false });

  // 等待房又收到一条聊天：帧签名变化触发重绘，草稿/滚动来自上一帧的 DOM
  const next = { ...roomView, chatSeq: 1, chat: [{ seq: 1, kind: "human", display: "A", text: "hi" }] };
  renderRoom(slot, next);
  assert.equal(ONLINE.roomDraft, "half typed", "后续重绘也不丢草稿");
});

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

test("settled keeps the reading anchor measured while the playing body was still mounted", async (t) => {
  const { ONLINE, renderRoom, setRoomShellForTest } = await setup(t);
  const slot = globalThis.document.createElement("div");
  const shellBody = globalThis.document.createElement("div");
  shellBody.className = "online-room-body";
  slot.appendChild(shellBody);
  const compose = globalThis.document.createElement("div");
  compose.className = "online-compose";
  const input = globalThis.document.createElement("input");
  input.value = "half typed";
  compose.appendChild(input);
  compose.querySelector = (selector) => (selector === "input" ? input : null);
  const chat = globalThis.document.createElement("div");
  chat.className = "online-chat";
  chat.scrollTop = 120; chat.scrollHeight = 600; chat.clientHeight = 300; // 正在翻历史
  shellBody.appendChild(compose);
  shellBody.appendChild(chat);
  setRoomShellForTest({ key: `${room}:gomoku:play`, slot, body: shellBody });
  ONLINE.data = { configured: true, connected: true, writable: true,
    profiles: { human: null, agent: null }, lobby: null, spectatorRoom: null, agentRoom: null,
    room: { id: room, kind: "gomoku", status: "settled", version: 4, seq: 30,
      seats: [], participants: [], chat: [], seat: null, viewerRole: "spectator" } };
  renderRoom(slot, ONLINE.data.room);
  assert.deepEqual(ONLINE.roomScroll.get(room), { top: 120, atBottom: false },
    "终局那一帧不能把「正在翻历史」误判成贴底");
  assert.equal(ONLINE.roomDraft, "half typed");

  // 同槽位切到另一间房时，不能把上一间房壳里的草稿/滚动串到新房间名下
  const nextRoom = "c".repeat(16);
  setRoomShellForTest({ key: `${room}:gomoku:play`, slot, body: shellBody });
  ONLINE.data.room = { id: nextRoom, kind: "gomoku", status: "waiting", version: 1, seq: 1,
    seats: [], participants: [], chat: [], seat: null, viewerRole: "spectator" };
  renderRoom(slot, ONLINE.data.room);
  assert.equal(ONLINE.roomDraft, "");
  assert.equal(ONLINE.roomScroll.has(nextRoom), false);
});

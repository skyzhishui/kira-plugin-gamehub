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
  const card = { dataset: {}, classList: { remove() {} } };
  const panel = { classList: { contains: () => true } };
  const element = () => ({ children: [], setAttribute() {}, appendChild(n) { this.children.push(n); } });
  const nodes = { online: card, "panel-online": panel };
  const document = {
    body: element(), createElement: element,
    getElementById: (id) => nodes[id] ?? null,
    querySelector: () => null,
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
  const code = `${source}\nexport { ONLINE, loadOnline, agentControl, onlineCommand, forgetOnline, pickMention, closeChatMenu };\n// ${t.name}`;
  const hub = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { ...hub, fetch, nodes, timers };
}

test("older room versions and chat sequences cannot replace state or installation seats", async (t) => {
  const { ONLINE, loadOnline, fetch } = await setup(t);
  fetch.mock.mockImplementationOnce(async () => reply(snapshot(4, 9)));
  const accepted = await loadOnline();
  const seats = ONLINE.installationSeated;
  for (const stale of [snapshot(3, 10, [otherRoom]), snapshot(4, 8, [])]) {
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
  const { ONLINE, loadOnline, agentControl, onlineCommand, forgetOnline, fetch } = await setup(t);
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
  finish(reply({ room_id: otherRoom, installation_seated_rooms: [] }));
  assert.equal(await slowControl, true);
  assert.deepEqual([...ONLINE.installationSeated], [room]);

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

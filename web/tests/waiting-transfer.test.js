/* Waiting-room authority contract: occupants, roomVersion, seatTransfer. */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  normalizeRoom,
  normalizeSpectatorRoom,
  roomFrameKey,
  waitingReadinessKira,
  waitingReadinessNori,
} from "../shared/online.js";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const controllerFile = existsSync(new URL("../online-hub.js", import.meta.url)) ? "online-hub.js" : "hub.js";
const controller = read(controllerFile);
const roomView = read("online-room.js");
const css = read("app.css");

const waitingRaw = {
  room_id: "room-1",
  kind: "uno",
  status: "waiting",
  viewer_role: "player",
  seq: 4,
  room_version: 7,
  occupants: [
    { identity_id: "agent-1", seat: null, ready: false,
      profile: { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "" } },
    { identity_id: "human-1", seat: null, ready: false, profile: null },
  ],
  seat_transfer: { owner: "human", expected_version: 7 },
  chairs: [],
  chat: { seq: 3, events: [] },
};

test("normalizes waiting occupants, roomVersion, and validated seatTransfer", () => {
  const room = normalizeRoom(waitingRaw);
  assert.equal(room.roomVersion, 7);
  assert.equal(room.occupants.length, 2);
  assert.deepEqual(room.occupants[0], {
    identity_id: "agent-1", seat: null, ready: false,
    profile: { identity_id: "agent-1", display: "AI", kind: "agent", avatar_url: "", client_family: "" },
  });
  assert.equal(room.occupants[1].profile, null);
  assert.deepEqual(room.seatTransfer, { owner: "human", expectedVersion: 7 });

  const stale = normalizeRoom({ ...waitingRaw, seat_transfer: { owner: "human", expected_version: 6 } });
  assert.equal(stale.seatTransfer, null);
  const badOwner = normalizeRoom({ ...waitingRaw, seat_transfer: { owner: "other", expected_version: 7 } });
  assert.equal(badOwner.seatTransfer, null);
});

test("spectator waiting clears private/chat fields but keeps public occupants and transfer", () => {
  const room = normalizeSpectatorRoom({ ...waitingRaw, viewer_role: "spectator", seat: null, chair_epoch: null });
  assert.equal(room.viewerRole, "spectator");
  assert.equal(room.seat, null);
  assert.equal(room.chairEpoch, null);
  assert.equal(room.host, "");
  assert.deepEqual(room.chat, []);
  assert.equal(room.chatSeq, 0);
  assert.equal(room.occupants.length, 2);
  assert.deepEqual(room.seatTransfer, { owner: "human", expectedVersion: 7 });
});

test("occupants prove waiting membership before a chair is allocated", () => {
  const room = normalizeRoom(waitingRaw);
  const kira = waitingReadinessKira(room, { myId: "human-1" });
  assert.equal(kira.member, true);
  assert.equal(kira.seated, false);
  assert.equal(kira.ready, false);
  const nori = waitingReadinessNori(room, { myId: "agent-1" });
  assert.equal(nori.member, true);
  assert.equal(nori.seated, false);
});

test("room frame key changes when waiting occupants/transfer/version change", () => {
  const room = normalizeRoom(waitingRaw);
  assert.notEqual(roomFrameKey(room), roomFrameKey({ ...room, roomVersion: 8 }));
  assert.notEqual(roomFrameKey(room), roomFrameKey({ ...room, seatTransfer: { owner: "agent", expectedVersion: 7 } }));
  const more = normalizeRoom({ ...waitingRaw, occupants: [...waitingRaw.occupants, { identity_id: "x" }] });
  assert.notEqual(roomFrameKey(room), roomFrameKey(more));
});

test("playing-spectator takeover uses the positive takeover_available hint only", () => {
  const room = normalizeSpectatorRoom({ ...waitingRaw, viewer_role: "spectator", seat: null,
    chair_epoch: null, takeover_available: true });
  assert.equal(room.takeoverAvailable, true);
  assert.match(controller, /takeoverAvailable === true/);
  assert.match(controller, /online-spectate-takeover/);
  assert.match(controller, /onlineCommand\(ONLINE_COMMAND\.roomTakeover,\s*\{\s*(?:room:\s*room\.id|room:\s*id)\s*\}\)/);
  assert.doesNotMatch(controller, /roomTakeover[\s\S]{0,120}payload:/);
  assert.doesNotMatch(controller, /payload:[^\n]*takeover/);
  assert.doesNotMatch(controller, /spectatorTakeover[^\n]*takeover\./);
});

test("controller sends only owner and renders authoritative occupants", () => {
  assert.match(controller, /roomSeatTransfer:\s*"room\.seat\.transfer"/);
  assert.match(controller, /payload:\s*\{\s*owner:\s*transfer\.owner\s*\}/);
  assert.doesNotMatch(controller, /payload:\s*\{[^}]*expectedVersion/);
  // 等待房不再另画一份名册：座位卡由在线房间适配层按权威成员铺开，
  // 与本地对局页共用同一套座位渲染（名单不会因为还没绑椅子就消失）。
  assert.match(roomView, /room\.occupants/);
  assert.match(roomView, /准备后入座|pending/);
  assert.match(controller, /waitingPeople\(/);
});

test("own-agent starts default takeover on; human start stays opt-in", () => {
  assert.match(controller, /agentAllowTakeover:\s*true|agentStart:\s*\{[^}]*allow_takeover:\s*true/s);
  if (controller.includes("agentAllowTakeover")) assert.match(controller, /allowTakeover:\s*false/);
  assert.match(controller, /noteTakeoverPermission/);
});

test("fixed action geometry reserves button bands", () => {
  assert.match(css, /#actions\s*\{[^}]*height:\s*var\(--room-action-h\)/s);
  assert.match(css, /#actions\s*\{[^}]*grid-auto-rows:\s*var\(--room-action-btn-h\)/s);
  // 房间操作区（与本地对局页同一行）预留底带：按钮增减不顶动棋盘。
  assert.match(css, /\.online-room \.room-stage > \.action-row \{[\s\S]{0,200}min-height/);
  assert.match(read("games/doudizhu/table.css"), /\.dz-actions\s*\{\s*min-height:\s*38px/);
  assert.match(read("games/uno/table.css"), /\.uno-actions\s*\{\s*min-height:\s*54px/);
});

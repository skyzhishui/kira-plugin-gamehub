import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { commandFrame, normalizeSpectatorRoom } from "../shared/online.js";
import { normalizeOnlineState } from "../shared/online-core.js";

const ROOM = "gm3k5m7p4r2tqv6x";

test("命令帧：只有 type、room、payload、rid，不透传座位字段和令牌", () => {
  assert.deepEqual(commandFrame({
    type: "room.start", room: ROOM, payload: { mode: "casual" }, rid: "c-1",
    seat: 0, chair_epoch: 2, token: "private-token",
  }), { type: "room.start", room: ROOM, payload: { mode: "casual" }, rid: "c-1" });
});

test("房间投影：AI 房只暴露六个安全标量，观战去掉私有状态", () => {
  const { agentRoom } = normalizeOnlineState({
    connected: true,
    agent_room: {
      id: ROOM, kind: "uno", status: "playing", owned: true, ready: true, can_start: false,
      seat: 0, chair_epoch: 2, chairs: [{ seat: 0 }], token: "private-token",
    },
  });
  const spectatorRoom = normalizeSpectatorRoom({
    room_id: ROOM, kind: "uno", status: "playing", viewer_role: "player", seat: 0, chair_epoch: 2,
    view: { discard: "R1", hand: ["G5"], legal: ["play G5"], you: 0 },
  });
  assert.deepEqual(agentRoom, {
    id: ROOM, kind: "uno", status: "playing", owned: true, ready: true, canStart: false,
  });
  assert.equal(spectatorRoom.viewerRole, "spectator");
  assert.equal(spectatorRoom.seat, null);
  assert.equal(spectatorRoom.chairEpoch, null);
  assert.deepEqual(spectatorRoom.view, { discard: "R1" });
});

test("接手：room.takeover 不提交座位或代次", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  assert.match(hub, /roomTakeover:\s*"room\.takeover"/);
  assert.match(hub, /onlineCommand\(ONLINE_COMMAND\.roomTakeover,\s*\{\s*room:\s*room\.id\s*\}\)/);
});

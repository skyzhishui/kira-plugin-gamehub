import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { commandFrame, normalizeSpectatorRoom, rendererMatch } from "../shared/online.js";
import { normalizeOnlineState } from "../shared/online-core.js";

const ROOM = "gm3k5m7p4r2tqv6x";

test("命令帧：只有 type、room、payload、rid，不透传座位字段和令牌", () => {
  assert.deepEqual(commandFrame({
    type: "room.start", room: ROOM, payload: { mode: "casual" }, rid: "c-1",
    seat: 0, chair_epoch: 2, token: "private-token",
  }), { type: "room.start", room: ROOM, payload: { mode: "casual" }, rid: "c-1" });
});

test("房间投影：AI 房只暴露安全标量，观战去掉私有状态", () => {
  const { agentRoom } = normalizeOnlineState({
    connected: true,
    agent_room: {
      id: ROOM, kind: "uno", status: "playing", owned: true, ready: true, can_start: false,
      agent_driving: true,
      seat: 0, chair_epoch: 2, chairs: [{ seat: 0 }], token: "private-token",
    },
  });
  const spectatorRoom = normalizeSpectatorRoom({
    room_id: ROOM, kind: "uno", status: "playing", viewer_role: "player", seat: 0, chair_epoch: 2,
    view: { discard: "R1", hand: ["G5"], legal: ["play G5"], you: 0 },
  });
  assert.deepEqual(agentRoom, {
    id: ROOM, kind: "uno", status: "playing", owned: true, ready: true, canStart: false, agentDriving: true, seated: false,
  });
  assert.equal(spectatorRoom.viewerRole, "spectator");
  assert.equal(spectatorRoom.seat, null);
  assert.equal(spectatorRoom.chairEpoch, null);
  assert.deepEqual(spectatorRoom.view, { discard: "R1" });
});

test("观战（生产归一）：spectator_room 的私有字段被剥掉，公开盘面照常交给棋盘", () => {
  const privateView = {
    kind: "uno", top: "R5", counts: [2, 3],
    hand: ["R7"], drawn: "W", legal: ["play R7"], myTurn: true, you: 0,
  };
  const { room, spectatorRoom } = normalizeOnlineState({
    connected: true,
    spectator_room: {
      room_id: ROOM, kind: "uno", status: "playing", seq: 9, version: 4,
      viewer_role: "player", seat: 0, chair_epoch: 3,
      member: true, agent_driving: true, notice: { code: "turn_final", deadline: 4102444800 },
      chairs: [{ seat: 0, occupied: true, ready: true, profile: { identity_id: "u1", kind: "human", display: "A" } }],
      turn: { seat: 0, turn_id: 5, deadline: 100 },
      view: privateView,
      chat: { seq: 1, events: [{ seq: 1, text: "你好", role: "spectator",
        sender: { identity_id: "guest", kind: "human", display: "旁观者" } }] },
    },
  });

  assert.equal(room, null, "观战投影不能混进自己的 room");
  // 降权：座位/代次/成员/代打/提醒都不属于观战者。
  assert.equal(spectatorRoom.viewerRole, "spectator");
  assert.equal(spectatorRoom.spectator, true);
  assert.equal(spectatorRoom.seat, null);
  assert.equal(spectatorRoom.chairEpoch, null);
  assert.equal(spectatorRoom.member, false);
  assert.equal(spectatorRoom.agentDriving, false);
  assert.equal(spectatorRoom.notice, null);
  assert.equal(spectatorRoom.chat[0].role, "spectator");
  assert.equal(spectatorRoom.chatSeq, 1);
  // 私有盘面字段绝不外泄。
  assert.deepEqual(spectatorRoom.view, { kind: "uno", top: "R5", counts: [2, 3] });
  // 公开状态保留：棋盘照常渲染（本人 = -1），座位名/回合/版本都还在。
  assert.equal(spectatorRoom.id, ROOM);
  assert.equal(spectatorRoom.kind, "uno");
  assert.equal(spectatorRoom.status, "playing");
  assert.equal(spectatorRoom.version, 4);
  assert.equal(spectatorRoom.seats[0].person.display, "A");
  const board = rendererMatch(spectatorRoom);
  assert.equal(board.me, -1);
  assert.deepEqual(board.view, { kind: "uno", top: "R5", counts: [2, 3] });
  assert.equal(board.turn.turnId, 5);
  assert.equal(board.seats[0].name, "A");
});

test("接手：room.takeover 不提交座位或代次", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  assert.match(hub, /roomTakeover:\s*"room\.takeover"/);
  assert.match(hub, /onlineCommand\(ONLINE_COMMAND\.roomTakeover,\s*\{\s*room:\s*room\.id\s*\}\)/);
});

test("AI 入席房号：轮询重渲染从内存回填，并记住焦点/选区（不写浏览器存储）", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  assert.match(hub, /agentJoinId:\s*""/, "ONLINE 状态里要有房号草稿");
  assert.match(hub, /joinId\.value\s*=\s*ONLINE\.agentJoinId/, "重建输入框时从内存回填");
  assert.match(hub, /ONLINE\.agentJoinId\s*=\s*joinId\.value/, "输入时同步回内存");
  assert.match(hub, /active\.id\s*===\s*"online-agent-join-id"/, "重渲染前捕获该输入的焦点");
  assert.match(hub, /input\.setSelectionRange\(draft\.start/, "重渲染后恢复选区");
  assert.doesNotMatch(hub, /\b(?:localStorage|sessionStorage)\s*\.\s*setItem\b/, "草稿只进内存");
});

test("AI 在席房的状态行提示与 humanTurn 同口径", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  const start = hub.indexOf("hint = humanTurn(room)");
  assert.ok(start > 0, "提示要先看本机能不能出手");
  const hint = hub.slice(start, hub.indexOf("// 未坐下", start));
  assert.match(hint, /轮到你\$\{verb\}/, "能出手时直接写轮到你");
  assert.doesNotMatch(hint, /hint = aiSeat\s*\?/, "不再让 AI 在席掩盖已可出手");
});

/* online-room.test.js — 在线房间 → 本地同构渲染层的适配契约。
 *
 * 覆盖四件事（对应契约里的「在线房间挂载/卡片/聊天双词表媒体/日志分页降级」）：
 * 1) roomMatch：房间投影 → 本地渲染层认的 matchLike（座位、镜像顺序、观战人称、
 *    终局文案、走子日志透传）；等待房按权威成员铺座位卡，未绑椅子也不丢人；
 *    本机 AI 代下/AI 在席时座位卡显示谁在执子，且不把 AI 的座位标成「你」。
 * 2) roomStatusOverride / roomEmptyLog：房间生命周期与日志「没有就是没有」的说明。
 * 3) roomSeatChips：等待房的「已准备 / 未准备 / 准备后入座」。
 * 4) 走子日志分页：mergeMoveRows 累积去重、movesLog 换算、movePageOf 只认真页面，
 *    以及在线页面「旧服务端 → markUnsupported 降级」的接线（源码契约）。
 *
 * Run: cd web && node --test tests/online-room.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  chatLineMessage,
  chatMessages,
  mergeMoveRows,
  movePageOf,
  movesLog,
  normalizeMoves,
  roomChatRows,
  roomEmptyLog,
  roomMatch,
  roomSeatChips,
  roomStatusOverride,
  seatOrderFromViewer,
  settledText,
} from "../online-room.js";
import { mergeMessages } from "../chat-panel.js";
import { normalizeChatLine } from "../chat-live.js";
import { humanTurn, normalizeEvents, normalizeRoom, roomFrameKey, seatCardRow } from "../shared/online.js";
import { statusInfo } from "../shared/match-render.js";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const hub = read("online-hub.js");

const person = (over = {}) => ({
  identity_id: "id_a", display: "阿空", kind: "human", avatar_url: "https://lobby.example/v1/avatars/a", ...over,
});

const playingRoom = (over = {}) => ({
  id: "room-1", kind: "gomoku", status: "playing", version: 7, seq: 12,
  viewerRole: "player", seat: 0, chairEpoch: 2, host: "id_a",
  seats: [
    { seat: 0, occupied: true, ready: true, person: person() },
    { seat: 1, occupied: true, ready: true, person: person({ identity_id: "id_b", display: "搭档", kind: "agent", avatar_url: "" }) },
  ],
  view: { size: 15, toPlay: 1, cells: [] },
  turn: { seat: 0, turnId: 3, phase: "active" },
  chat: [], chatSeq: 0, chatTruncated: false,
  outcome: null, agentDriving: false, notice: null,
  ...over,
});

/* ---------------- roomMatch ---------------- */

test("roomMatch：座位带上座位号与权威 person，观战人称折成 -1", () => {
  const match = roomMatch(playingRoom());
  assert.equal(match.kind, "gomoku");
  assert.equal(match.me, 0);
  assert.equal(match.seats.length, 2);
  assert.deepEqual(match.seats.map((seat) => seat.seat), [0, 1]);
  assert.equal(match.seats[0].person.display, "阿空", "座位卡只认权威 person");
  assert.equal(match.seats[1].kind, "ai", "agent 座位按 kind 归类");
  assert.equal(match.spectator, false);

  const watching = roomMatch(playingRoom({ viewerRole: "spectator", seat: null }));
  assert.equal(watching.me, -1, "观战用 -1（本地渲染层的人称口径）");
  assert.equal(watching.spectator, true);
});

test("roomMatch：在线 AI 座位带自己的公开称呼", () => {
  const match = roomMatch(playingRoom());
  assert.equal(match.seats[0].kind, "human");
  assert.equal(match.seats[1].kind, "ai", "远端/本机 AI 都按座位在线昵称显示");
  assert.equal(match.seats[1].name, "搭档");
});

test("roomMatch：在线 AI 状态行使用远端昵称，驱动覆盖也算 agent", () => {
  const remote = roomMatch(playingRoom({ turn: { seat: 1, turnId: 3, phase: "active" } }));
  assert.equal(remote.seats[1].identity, "agent");
  assert.equal(statusInfo(remote, { delegateName: () => "本机AI" }).text, "搭档 思考中…");

  const driver = person({ identity_id: "id_driver", display: "远端AI", kind: "agent", avatar_url: "" });
  const covered = roomMatch(playingRoom({
    turn: { seat: 1, turnId: 3, phase: "active" },
    seats: [
      { seat: 0, occupied: true, ready: true, person: person() },
      { seat: 1, occupied: true, ready: true, person: person({ identity_id: "id_b", display: "搭档" }), driver },
    ],
  }));
  assert.equal(covered.seats[1].identity, "agent");
  assert.equal(statusInfo(covered, { delegateName: () => "本机AI" }).text, "远端AI 思考中…");
});

test("settledText：胜者按实际出手的 AI 称呼（对手席认权威 driver）", () => {
  const room = playingRoom({ status: "settled", outcome: { winners: [1] } });
  room.seats[1] = {
    ...room.seats[1],
    person: person({ identity_id: "id_b", display: "skyzhishui" }),
    driver: person({ identity_id: "id_d", display: "诺里", kind: "agent" }),
  };
  assert.equal(settledText(room), "本局结束：诺里 胜");

  // 本方席沿用座位卡口径：椅主本人，不被自己的代下提示改写。
  const own = playingRoom({ status: "settled", outcome: { winners: [0] } });
  own.seats[0].driver = person({ identity_id: "id_d", display: "诺里", kind: "agent" });
  assert.equal(settledText(own), "本局结束：阿空 胜");

  // 本地执子开关打开时，本方席也按实际出手的 AI 称呼（人椅主 + AI 代下）。
  const delegated = playingRoom({ status: "settled", outcome: { winners: [0] }, agentDriving: true });
  delegated.seats[0].driver = person({ identity_id: "id_d", display: "诺里", kind: "agent" });
  assert.equal(settledText(delegated), "本局结束：诺里 胜");
});

test("roomMatch：座位顺序从本人座位起环绕，换座只是镜像", () => {
  const mine = playingRoom({ seat: 1 });
  assert.deepEqual(roomMatch(mine).order, [1, 0]);
  assert.deepEqual(roomMatch(playingRoom({ seat: 0 })).order, [0, 1]);
  assert.deepEqual(roomMatch(playingRoom({ seat: null })).order, [0, 1], "观战保持服务端顺序");
  assert.deepEqual(seatOrderFromViewer({ seat: 2 }, 4), [2, 3, 0, 1]);
  assert.deepEqual(seatOrderFromViewer({ seat: 9 }, 2), [0, 1], "越界座位不猜");
});

test("roomMatch：终局文案进 matchLike", () => {
  const settled = roomMatch(playingRoom({ status: "settled", outcome: { winners: [1] }, seat: 0 }));
  assert.equal(settled.status.resultText, "本局结束：搭档 胜");
  assert.equal(settledText(playingRoom({ status: "settled", outcome: { winners: [0] } })), "本局结束：阿空 胜");
  assert.equal(settledText(playingRoom({ status: "settled", outcome: { reason: "forfeit" } })), "本局结束：对手认输");
  assert.equal(settledText(playingRoom({ status: "settled" })), "本局结束");
  assert.equal(settledText(playingRoom()), "", "未终局不编造结果");
});

test("roomMatch：走子日志原样透传（行模型由 movesToLog 归一）", () => {
  const log = [{ seat: 0, move: "H8", t: 1764000000000 }];
  const match = roomMatch(playingRoom(), { log, logNext: 9, logTruncated: true });
  assert.deepEqual(match.log, log);
  assert.equal(match.logNext, 9);
  assert.equal(match.logTruncated, true);
});

test("roomMatch：调用方写回房间的 log/logNext/logTruncated 也直接生效", () => {
  // 契约 ②：hub 把累积结果写回 room.log/logNext/logTruncated，这里兜住
  // 「没显式传参也不丢记录」这条路径。
  const room = playingRoom();
  room.log = [{ seat: 1, move: "G7", t: 1764000060000 }];
  room.logNext = 4;
  room.logTruncated = true;
  const match = roomMatch(room);
  assert.deepEqual(match.log, room.log);
  assert.equal(match.logNext, 4);
  assert.equal(match.logTruncated, true);
  // 显式传参优先于房间上的字段。
  const explicit = roomMatch(room, { log: [], logNext: 0, logTruncated: false });
  assert.deepEqual(explicit.log, []);
  assert.equal(explicit.logNext, 0);
  assert.equal(explicit.logTruncated, false);
  // 两者都没有就是空日志（不借用上一次房间的残留）。
  const fresh = roomMatch(playingRoom());
  assert.deepEqual(fresh.log, []);
  assert.equal(fresh.logNext, 0);
  assert.equal(fresh.logTruncated, false);
});

test("roomMatch：等待房按权威成员铺座位卡，没绑椅子的人不消失", () => {
  const waiting = roomMatch({
    id: "room-2", kind: "uno", status: "waiting", version: 1, seq: 3,
    viewerRole: "player", seat: null, chairEpoch: null, host: "id_a",
    seats: [], occupants: [
      { identity_id: "id_a", seat: null, ready: false, profile: person() },
      { identity_id: "id_b", seat: null, ready: true, profile: person({ identity_id: "id_b", display: "搭档", kind: "agent" }) },
    ],
    view: null, chat: [], chatSeq: 0, chatTruncated: false, outcome: null,
    agentDriving: false,
  });
  assert.equal(waiting.seats.length, 2, "两个成员各一张卡");
  assert.deepEqual(waiting.seats.map((seat) => seat.joined), [true, true]);
  assert.equal(waiting.seats[0].person.display, "阿空");
  assert.equal(waiting.seats[1].kind, "ai");

  // 有椅子（服务端给了几何）时空椅子照画，但不额外补位。
  const withChairs = roomMatch({
    ...playingRoom({ status: "waiting", view: null, seat: null, viewerRole: "spectator" }),
    seats: [
      { seat: 0, occupied: true, ready: true, person: person() },
      { seat: 1, occupied: false, ready: false, person: null },
    ],
    occupants: [{ identity_id: "id_a", seat: 0, ready: true, profile: person() }],
  });
  assert.equal(withChairs.seats.length, 2);
  assert.equal(withChairs.seats[1].joined, false);
});

test("waiting rooms mark a chair occupied even without a profile", () => {
  const match = roomMatch(playingRoom({ status: "waiting", seats: [
    { seat: 0, occupied: true, ready: true, person: null },
    { seat: 1, occupied: false, ready: false, person: null },
  ] }));
  assert.deepEqual(match.seats.map(({ joined }) => joined), [true, false]);
  assert.equal(match.seats[0].name, "座位 1");
});

/* ---------------- 谁在打这一席：代下 / AI 在席 ---------------- */

const agentPerson = (over = {}) => ({
  identity_id: "id_ai", display: "AI 队友", kind: "agent", avatar_url: "https://lobby.example/v1/avatars/ai", ...over,
});

test("roomMatch：人类持席但本机 AI 代下时，这一席显示 AI 的公开资料且不标「你」", () => {
  const agent = agentPerson();
  const room = playingRoom({ agentDriving: true });
  const match = roomMatch(room, { driverSeat: 0, driverPerson: agent, aiSeated: false });
  const mine = match.seats.find((seat) => seat.seat === 0);
  assert.equal(mine.person, agent, "座位卡用 AI 的公开资料（头像/昵称来源）");
  assert.equal(mine.person.kind, "agent");
  assert.equal(mine.name, "AI 队友", "名字换成代下的 AI");
  assert.equal(mine.kind, "ai", "座位卡按 AI 归类，思考/身份片才对得上");
  assert.equal(mine.actingAi, true, "代下的那一席不是「你」");
  // 对手席照旧。
  assert.equal(match.seats.find((seat) => seat.seat === 1).name, "搭档");
  assert.equal(match.me, 0, "人称仍是本人座位：棋盘交互/回合判断不受影响");
  // 「你」小片只认「真人坐着的本席」：代下时这张卡不挂。
  assert.match(read("shared/match-render.js"), /if \(isMine && !seat\.actingAi\)/);
});

test("roomMatch：没有代下 / 只是拿到 AI 资料时，人类席保持人类资料", () => {
  const match = roomMatch(playingRoom({ agentDriving: false }), {
    driverSeat: null, driverPerson: agentPerson(), aiSeated: false,
  });
  const mine = match.seats.find((seat) => seat.seat === 0);
  assert.equal(mine.name, "阿空");
  assert.equal(mine.kind, "human");
  assert.equal(mine.actingAi, undefined);
  assert.equal(match.me, 0);
});

test("roomMatch：权威 driver 公开到对手席，卡面换成 AI 的昵称与头像", () => {
  const room = playingRoom({
    seats: [
      { seat: 0, occupied: true, ready: true, person: person() },
      { seat: 1, occupied: true, ready: true, person: person({ identity_id: "id_b", display: "搭档", kind: "human" }),
        driver: person({ identity_id: "id_c", display: "诺里", kind: "agent", avatar_url: "" }) },
    ],
  });
  const match = roomMatch(room, { driverSeat: null, driverPerson: null, aiSeated: false });
  const rival = match.seats.find((seat) => seat.seat === 1);
  assert.equal(rival.person.identity_id, "id_c");
  assert.equal(rival.name, "诺里");
  assert.equal(rival.kind, "ai");
  assert.equal(rival.actingAi, true, "对手代下席不挂「你」");
  assert.equal(match.me, 0, "我们自己的座位不受影响");
});

test("roomMatch：本机停掉代下后自己这一席忽略尚未清掉的权威 driver", () => {
  const driver = person({ identity_id: "id_c", display: "诺里", kind: "agent", avatar_url: "" });
  const room = playingRoom({
    seats: [
      { seat: 0, occupied: true, ready: true, person: person(), driver },
      { seat: 1, occupied: true, ready: true, person: person({ identity_id: "id_b", display: "搭档", kind: "human" }) },
    ],
  });
  const mine = roomMatch(room, { driverSeat: null, driverPerson: null, aiSeated: false })
    .seats.find((seat) => seat.seat === 0);
  assert.equal(mine.person.identity_id, "id_a", "本地已可出手：回到椅主");
  assert.equal(mine.kind, "human");
  assert.equal(mine.actingAi, undefined);
  const rival = roomMatch({ ...room, seat: 1 }, { driverSeat: null, driverPerson: null, aiSeated: false })
    .seats.find((seat) => seat.seat === 0);
  assert.equal(rival.person.identity_id, "id_c", "对手席仍按权威 driver 画 AI");
});

test("共享 seatCardRow：本席 localDriving=false 时忽略残留权威 driver", () => {
  // 三方要求 web/shared/online.js 逐字节一致；Kira 自身没有 seatCardRow 渲染
  // 调用方（对应路径是 roomMatch），这里直接锁定该共享分支的行为。
  const driver = person({ identity_id: "id_c", display: "诺里", kind: "agent", avatar_url: "" });
  const room = normalizeRoom({
    room_id: "gm3k5m7p2r4t5v6x", kind: "gomoku", status: "playing",
    viewer_role: "player", seat: 0, chair_epoch: 2, version: 1,
    turn: { seat: 0, turn_id: 1 },
    chairs: [{ seat: 0, occupied: true, ready: true, profile: person(), driver }],
  });
  const mine = seatCardRow(room.seats[0], { seat: 0, localDriving: false });
  assert.equal(mine.person.identity_id, "id_a", "本地已可出手：回到椅主");
  assert.equal(mine.actingAi, false);
  const rival = seatCardRow({ ...room.seats[0], seat: 1 }, { seat: 0, localDriving: false });
  assert.equal(rival.person.identity_id, "id_c", "对手席仍按权威 driver 画 AI");
});

test("humanTurn：代下/代打期间人类不出手，停掉后恢复", () => {
  const driving = normalizeRoom({
    room_id: "room-1", kind: "gomoku", status: "playing", viewer_role: "player",
    seat: 0, chair_epoch: 2, turn: { seat: 0, turn_id: 1 }, agent_driving: true,
  });
  assert.equal(humanTurn(driving), false);
  assert.equal(humanTurn({ ...driving, agentDriving: false }), true);
});

test("roomMatch：本机 AI 在席时人称折成 -1，座位顺序仍从本人座位起算", () => {
  const room = playingRoom({
    seat: 1,
    seats: [
      { seat: 0, occupied: true, ready: true, person: person({ identity_id: "id_b", display: "搭档", kind: "human" }) },
      { seat: 1, occupied: true, ready: true, person: agentPerson() },
    ],
  });
  const match = roomMatch(room, { driverSeat: null, driverPerson: agentPerson(), aiSeated: true });
  assert.equal(match.me, -1, "AI 的座位不能被标成「你」（与观战同一套人称口径）");
  assert.deepEqual(match.order, [1, 0], "座位顺序仍按持席人的座位起环绕");
  assert.deepEqual(match.seats.map((seat) => seat.seat), [0, 1], "座位表顺序保持服务端几何");
  assert.equal(match.seats[1].name, "AI 队友", "AI 席位画的是它自己的公开资料");
  assert.equal(match.spectator, false, "人称折 -1 不改「我在这间房里」这件事");
});

test("roomSeatChips：等待房三态，非等待房不插手", () => {
  const chips = roomSeatChips({ status: "waiting" });
  assert.deepEqual(chips({ seat: { joined: true, ready: true, pending: false } }), [{ cls: "pill is-ready", text: "已准备" }]);
  assert.deepEqual(chips({ seat: { joined: true, ready: false, pending: false } }), [{ cls: "pill", text: "未准备" }]);
  assert.deepEqual(chips({ seat: { joined: true, pending: true } }), [{ cls: "pill", text: "准备后入座" }]);
  assert.deepEqual(chips({ seat: { joined: false } }), []);
  const playing = roomSeatChips({ status: "playing" });
  assert.deepEqual(playing({ seat: { joined: true, ready: true } }), []);
});

test("roomSeatChips：代下那一席挂一枚棋种措辞的代下片，其余席位不动", () => {
  // 卡面写着 AI 的昵称，这枚片说明「为什么不是本人」：措辞跟本地对局一致。
  const chips = roomSeatChips(playingRoom({ agentDriving: true }));
  assert.deepEqual(chips({ seat: { joined: true, actingAi: true } }), [{ cls: "pill accent", text: "代下" }]);
  assert.equal(roomSeatChips({ status: "playing", kind: "doudizhu" })({ seat: { actingAi: true } })[0].text, "代打");
  assert.equal(roomSeatChips({ status: "playing", kind: "uno" })({ seat: { actingAi: true } })[0].text, "代出");
  // 对手席 / 本人席没有 actingAi 就不挂；等待房也不受影响。
  assert.deepEqual(chips({ seat: { joined: true, actingAi: false } }), []);
  assert.deepEqual(chips({ seat: { joined: true } }), []);
  assert.deepEqual(roomSeatChips({ status: "waiting" })({ seat: { joined: true, ready: true, actingAi: true } }),
    [{ cls: "pill is-ready", text: "已准备" }], "等待房只讲准备态：还没开局，不挂代下片");
  // 措辞只有一份：从共享渲染核心取，不在页面里按棋种重写。
  assert.match(read("online-room.js"),
    /import \{[^}]*delegateWord[^}]*\} from "\.\/shared\/match-render\.js\?v=k\d+"/);
});

/* ---------------- 状态行 / 日志说明 ---------------- */

test("roomStatusOverride：归档/解散/暂停/未发下一手/终局各说各的", () => {
  assert.deepEqual(roomStatusOverride(playingRoom({ status: "archived" })), { kind: "wait", text: "这间房已归档" });
  assert.deepEqual(roomStatusOverride(playingRoom({ status: "abandoned" })), { kind: "wait", text: "这间房已经解散" });
  assert.deepEqual(
    roomStatusOverride(playingRoom({ turn: { seat: 0, turnId: 1, phase: "paused" } })),
    { kind: "wait", text: "回合已暂停，等房主处理" }
  );
  assert.deepEqual(roomStatusOverride(playingRoom({ turn: null })), { kind: "wait", text: "等待服务端发下一手…" });
  assert.deepEqual(roomStatusOverride(playingRoom({ status: "settled", outcome: { winners: [0] } })), {
    kind: "over", text: "本局结束：阿空 胜",
  });
  // 正常进行中的房间交给本地状态逻辑（轮到你/思考中/观战中）。
  assert.equal(roomStatusOverride(playingRoom()), null);
  assert.equal(roomStatusOverride(playingRoom({ status: "waiting" })), null);
});

test("roomEmptyLog：旧服务端如实说明，等待/归档各有说法，其余回落棋种文案", () => {
  assert.equal(roomEmptyLog(playingRoom(), { supported: false }), "这间服务器还没有对局记录接口。");
  assert.equal(roomEmptyLog(playingRoom({ status: "waiting" })), "开局后这里会显示每一手。");
  assert.equal(roomEmptyLog(playingRoom({ status: "archived" })), "这间房已经归档，没有留存的记录。");
  assert.equal(roomEmptyLog(playingRoom(), { supported: true, match: { kind: "gomoku" } }), "还没有落子，棋盘等第一手。");
  assert.equal(roomEmptyLog(playingRoom(), { supported: true, match: { kind: "uno" } }), "还没有出牌，牌桌等第一手。");
});

/* ---------------- 聊天（双词表已在 online-room-chat-media 里覆盖） ---------------- */

test("chatMessages：观战者发言保持 spectator 角色，不冒充玩家", () => {
  const [row] = chatMessages([{ seq: 3, uid: "id_guest", display: "观众甲", text: "好棋", role: "spectator" }]);
  assert.equal(row.role, "spectator");
  assert.equal(row.sender, "观众甲");
  assert.equal(row.mine, false);
});

test("chatMessages：房间聊天行 → 面板消息（纯附件行也是消息）", () => {
  const rows = normalizeEvents([
    { msg_id: "m-1", seq: 1, ts: 1764000000, sender: person(), text: "来一盘？" },
    {
      msg_id: "m-2", seq: 2, ts: 1764000060,
      sender: person({ identity_id: "id_b", display: "搭档", kind: "agent" }),
      text: "", media: { kind: "image", media_id: "a".repeat(64) },
    },
  ]);
  const messages = chatMessages(rows, { myId: "id_a" });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].mine, true);
  assert.equal(messages[0].role, "player");
  assert.equal(messages[1].role, "agent");
  assert.equal(messages[1].text, "");
  assert.equal(messages[1].media[0].source, "lobby");
  assert.equal(messages[0].ts, 1764000000, "秒级时间戳原样交给面板折算");
  assert.deepEqual(roomChatRows({ chat: rows.slice(1) }, { history: rows }).map((row) => row.seq), [1, 2]);
});

for (const [description, secondSender] of [["different agents", "id_b"], ["the same agent", "id_a"]]) {
  test(`room chat history preserves identical text from ${description} with distinct IDs`, () => {
    const agent = (identity_id) => person({ identity_id, display: identity_id, kind: "agent" });
    const history = normalizeEvents([
      { msg_id: "m-1", seq: 1, ts: 1764000000, sender: agent("id_a"), text: "Hello!" },
    ]);
    const live = normalizeEvents([
      { msg_id: "m-2", seq: 2, ts: 1764000001, sender: agent(secondSender), text: "Hello!" },
    ]);
    const rows = roomChatRows({ chat: live }, { history });
    const first = mergeMessages([], chatMessages(rows));
    assert.deepEqual(first.list.map(({ id, sender }) => [id, sender]), [
      ["room:m-1", "id_a"], ["room:m-2", secondSender],
    ]);

    const replay = mergeMessages(first.list, chatMessages(roomChatRows({ chat: live })));
    assert.deepEqual(replay.list, first.list);
    assert.deepEqual(replay.added, []);
  });
}

test("online chat lines retain distinct IDs across history and live, and update by ID on replay", () => {
  const line = (msg_id, ts, text = "Hello!") => chatLineMessage(normalizeChatLine({
    msg_id, ts, text, role: "agent", uid: "id_a", sender: "A",
  }, { scope: "room" }));
  const history = mergeMessages([], line("m-1", 1764000000000));
  const live = mergeMessages(history.list, line("m-2", 1764000001000));
  assert.deepEqual(live.list.map((m) => m.id), ["msg:m-1", "msg:m-2"]);
  assert.deepEqual(live.added.map((m) => m.id), ["msg:m-2"]);

  const replay = mergeMessages(live.list, line("m-2", 1764000001000, "Hello again!"));
  assert.deepEqual(replay.list.map(({ id, text }) => [id, text]), [
    ["msg:m-1", "Hello!"], ["msg:m-2", "Hello again!"],
  ]);
  assert.deepEqual(replay.added, []);
});

/* ---------------- 走子日志分页 ---------------- */

test("chatLineMessage：纯媒体目标给「图片/语音」摘要，窗口外才回落本地摘录或未知", () => {
  const media = (kind) => ({ kind, mediaId: "a".repeat(64) });
  const line = (target, quote = {}) => ({
    key: "msg:m-2", msgId: "m-2", role: "player", sender: "阿空", uid: "id_a",
    text: "回复", ts: 1764000000000, quote: { msg_id: "m-1", ...quote },
  });
  const indexOf = (target) => ({ get: (id) => (id === "m-1" ? target : null) });

  assert.equal(chatLineMessage(line(null), indexOf({
    key: "msg:m-1", msgId: "m-1", text: "", sender: "图", media: media("image"),
  })).quote.text, "图片");
  assert.equal(chatLineMessage(line(null), indexOf({
    key: "msg:m-1", msgId: "m-1", text: "", sender: "语音", media: media("voice"),
  })).quote.text, "语音");
  assert.equal(chatLineMessage(line(null), indexOf({
    key: "msg:m-1", msgId: "m-1", text: "正文优先", sender: "文", media: media("image"),
  })).quote.text, "正文优先");
  const outside = chatLineMessage(line(null, { text: "窗口外的本地摘录" }), indexOf(null));
  assert.equal(outside.quote.text, "窗口外的本地摘录");
  assert.equal(outside.quote.missing, undefined);
  const unknown = chatLineMessage(line(null), indexOf(null));
  assert.equal(unknown.quote.missing, true);
});

test("movePageOf：只认真正的走子页，外层包一层也能剥开", () => {
  assert.equal(movePageOf(null), null);
  assert.equal(movePageOf([]), null, "裸数组不是页面");
  assert.equal(movePageOf({ events: [] }), null);
  assert.deepEqual(movePageOf({ moves: [], next: 2, truncated: false }), { moves: [], next: 2, truncated: false });
  assert.deepEqual(movePageOf({ data: { moves: [{ seq: 2 }] } }).moves.length, 1);
});

test("mergeMoveRows + movesLog：分页累积按 seq 去重升序，秒换毫秒给记录面板", () => {
  const page1 = normalizeMoves({ moves: [
    { seq: 2, seat: 0, action: "move", move: "H8", t: 100 },
    { seq: 3, seat: 1, action: "move", move: "G7", t: 106 },
  ], next: 3, truncated: true });
  let rows = mergeMoveRows([], page1);
  assert.deepEqual(rows.map((row) => row.seq), [2, 3]);
  assert.equal(page1.next, 3);

  // 第二页带回重叠的一行：后到者为准，不重复。
  const page2 = normalizeMoves({ moves: [
    { seq: 3, seat: 1, action: "move", move: "G7", t: 106 },
    { seq: 4, seat: 0, action: "resign", move: null, t: 120 },
  ], next: 4, truncated: false });
  rows = mergeMoveRows(rows, page2);
  assert.deepEqual(rows.map((row) => row.seq), [2, 3, 4]);

  const log = movesLog(rows);
  assert.deepEqual(log[0], { seat: 0, move: "H8", t: 100000 }, "t 秒 ×1000");
  assert.deepEqual(log[2], { seat: 0, move: "resign", t: 120000 }, "认输行按规范形式交给 renderLog");
  assert.deepEqual(movesLog(normalizeMoves({ moves: [{ seq: 2, seat: 0, action: "move", move: " ", t: 1 }] }).moves), [],
    "没有内容的行不产生记录");
});

/* ---------------- 共享层契约（J3 交接） ---------------- */

test("共享层契约：normalizeMoves/movesToLog/publicCommandPayload/能力位/房间匹配视图", async () => {
  const shared = await import("../shared/online.js");

  // 逐行严格校验 + seq 升序 + 非法行整行丢弃。
  const page = shared.normalizeMoves({
    moves: [
      { seq: 3, seat: 0, action: "move", move: "H8", t: 10 },
      { seq: 2, seat: 1, action: "move", move: "G7", t: 5, cards: ["S3"] },
      { seq: 4, seat: -1, action: "move", move: "X", t: 11 },
      { seq: 5, seat: 0, action: "kick", move: "X", t: 12 },
      { seq: 6, seat: 0, action: "move", move: 7, t: 13 },
    ],
    truncated: true,
  });
  assert.deepEqual(page.moves.map((row) => row.seq), [2, 3]);
  assert.equal(page.truncated, true);
  assert.equal(page.next, 3, "next 缺失 → 末行 seq");
  assert.equal(shared.normalizeMoves({ moves: [] }).next, null, "空页 next=null：调用方沿用手里游标");
  assert.deepEqual(shared.normalizeMoves("nope"), { moves: [], truncated: false, next: null });

  // 秒 → 毫秒；认输行 move 就是规范的 "resign"（中文由 renderLog 翻）。
  assert.deepEqual(shared.movesToLog([{ seq: 2, seat: 0, action: "resign", move: null, t: 3 }]), [
    { seat: 0, move: "resign", t: 3000 },
  ]);

  // 公开命令载荷只认 since（坏值 → 0，其它键丢弃）。
  assert.deepEqual(shared.publicCommandPayload("room.move.history", { since: 7, seat: 1 }), { since: 7 });
  assert.deepEqual(shared.publicCommandPayload("room.move.history", { since: "7" }), { since: 0 });

  // 能力位三态：true / false / null（未知 → 先试一次，失败再 markUnsupported）。
  assert.equal(shared.normalizeCapabilities({ moves: false }).moves, false);
  assert.equal(shared.normalizeCapabilities({ moves: true }).moves, true);
  assert.equal(shared.normalizeCapabilities({}).moves, null);

  // roomToMatchView 透传归一后的 chat（含 wire media）/log/游标。
  const room = shared.normalizeRoom({
    room_id: "r".repeat(16), kind: "gomoku", status: "playing", version: 3, seq: 4,
    viewer_role: "player", seat: 0, chair_epoch: 1,
    chat: {
      seq: 2, truncated: true,
      events: [{ seq: 1, sender: person(), text: "hi", media: { kind: "image", media_id: "a".repeat(64) } }],
    },
  });
  const match = shared.roomToMatchView({
    ...room,
    log: [{ seat: 0, move: "H8", t: 1 }],
    logNext: 5,
    logTruncated: true,
  });
  assert.equal(match.chat.length, 1);
  assert.deepEqual(match.chat[0].media, { kind: "image", mediaId: "a".repeat(64) }, "wire 词表：{kind, mediaId}");
  assert.equal(match.chatTruncated, true);
  assert.equal(match.chatSeq, 2);
  assert.deepEqual(match.log, [{ seat: 0, move: "H8", t: 1 }]);
  assert.equal(match.logNext, 5);
  assert.equal(match.logTruncated, true);
  // 房间聊天行没有数字 seat：座位气泡增量器据此忽略它们（不会把聊天当座位发言）。
  assert.equal(Number.isInteger(match.chat[0].seat), false);
  // 这两行经面板词表换算后正好落成一条消息（media-only 也保留）。
  assert.equal(chatMessages(match.chat, { myId: "id_a" }).length, 1);
});

test("在线房间：座位卡显示谁在执子——两个 roomMatch 入口都带上本机状态", () => {
  const calls = hub.match(/roomMatch\(room, \{\s*\.\.\.roomSeatIdentity\(room\)/g) || [];
  const entries = hub.match(/roomMatch\(room, \{/g) || [];
  assert.equal(entries.length, 2, "updateRoomShell 与 syncBoard 各有一处");
  assert.equal(calls.length, entries.length, "每个 roomMatch 入口都传执子者，避免一处漏改");
  assert.match(hub, /function roomSeatIdentity\(room\) \{/);
  assert.match(hub, /const driving = room\.agentDriving === true && !aiSeated;/);
  assert.match(hub, /driverSeat: driving && Number\.isInteger\(room\.seat\) \? room\.seat : null/);
  assert.match(hub, /driverPerson: agent,/);
  assert.match(hub, /ONLINE\.data\.profiles\.agent/, "AI 的公开资料只从服务端下发的 profiles 取");
  // 人称只按权威椅主归属折：本机 AI 只是参与/在房（等待房名单还没绑椅子）不算持席。
  assert.match(hub, /const aiSeated = agentHoldsSeat\(room\);/, "aiSeated 只认本席椅主");
  assert.match(hub, /function agentHoldsSeat\(room\) \{[\s\S]*?const seat = mySeat\(room\);/);
  assert.match(hub, /if \(owner\) return owner\.identity_id === agentId;/, "本席有椅主时以椅主为准");
  assert.match(hub, /if \(room\.status !== "waiting"\) return false;/, "occupants 只在等待房补证");
  assert.doesNotMatch(hub, /const aiSeated = [^\n]*agentSeated\(/, "参与名单不能代替持席判断");
  // 只改座位卡显示：棋盘能否落子/回合判断仍按人类持席算。
  assert.match(hub, /canAct: !shell\.watch && humanTurn\(current\)/);
});

/* ---------------- 页面接线（降级语义） ---------------- */

test("在线房间：日志面板接 room.move.history，旧服务端优雅降级", () => {
  assert.match(hub, /roomMoveHistory:\s*"room\.move\.history"/);
  // 公开命令的载荷只由 shared/online.js 的 publicCommandPayload 生成（坏 since → 0）。
  assert.match(hub, /publicCommandPayload\(ONLINE_COMMAND\.roomMoveHistory, \{ since: ONLINE\.moveNext \}\)/);
  assert.match(read("shared/online.js"), /type === "room\.chat\.history" \|\| type === "room\.move\.history"/);
  assert.match(hub, /normalizeMoves\(pageObject\)/);
  assert.match(hub, /ONLINE\.moveRows = merged;/);
  assert.match(hub, /ONLINE\.moveLog = movesLog\(merged\)/);
  // 空页/非法 next 不写坏游标（沿用手里那个）。
  assert.match(hub, /if \(Number\.isInteger\(norm\.next\) && norm\.next >= 0\) ONLINE\.moveNext = norm\.next;/);
  assert.match(hub, /if \(!pageObject\) break;/, "回包没有 moves 页就不当成功");
  assert.match(hub, /markUnsupported\("moves"\)/, "旧服务端 → 收起入口并给说明");
  assert.match(hub, /\[404, 405, 501\]\.includes\(status\)/);
  assert.match(hub, /capability\("moves"\)/);
  // 观战与玩家同一条读权：不再按 watch 提前返回。
  assert.doesNotMatch(hub, /if \(ctx\.watch\) return;/);
  assert.match(hub, /观战与玩家同一条读权/);
  // 分页在面板底部，与本地面板同一行高节奏。
  assert.match(read("app.css"), /\.online-room \.log-more \{[^}]*min-height/);
});

test("在线房间：仅在本房被拒或无接口时隐藏日志分页入口", () => {
  assert.match(hub, /denied: ONLINE\.moveDenied === shell\.room\.id/);
  assert.match(hub, /more\.classList\.toggle\("hidden", !supported \|\| denied\)/);
  // 观战席与玩家使用同一条自动补拉路径（服务端允许 admitted spectator 读取）。
  // 403/409 只影响本房：不走会话级 markUnsupported。
  const deniedBranch = hub.slice(hub.indexOf('} else if (status === 403 || status === 409) {'),
    hub.indexOf('    } else {', hub.indexOf('} else if (status === 403 || status === 409) {')));
  assert.doesNotMatch(deniedBranch, /markUnsupported/, "403/409 不得封全局能力");
  assert.match(deniedBranch, /ONLINE\.moveDenied = room\.id/);
});

test("AI 在席的房：本方入口是「加入游戏」，加入 / 接管 / 代下三种动作分离", () => {
  assert.match(hub, /function pairedAgentRoom\(roomId\)/);
  assert.match(hub, /const paired = pairedAgentRoom\(card\.id\)/);
  assert.match(hub, /roomSubscribe: "room\.subscribe"/);
  assert.match(hub, /async function joinPairedRoom\(roomId\)/);
  // 椅主仍是本机 AI 时先接管，不能直接显示「让 AI 代下」。
  assert.match(hub, /room\.seat !== null && !ownsAiSeat\(room\)/);
});

test("在线房间：舞台/侧栏由共享渲染核心与聊天面板拼出，不另写一套外壳", () => {
  assert.match(hub, /createMatchRender\(\{/);
  assert.match(hub, /createChatPanel\(\{/);
  assert.match(hub, /class.*"stage room-stage"|"stage room-stage"/);
  assert.match(hub, /"side-col room-side"/);
  assert.match(hub, /ghostSeats: false/, "在线房间的座位完全由服务端下发");
  assert.match(hub, /statusLine\.id = "online-turn"/);
  assert.match(hub, /shell\.renderer\.seats\(match\)[\s\S]{0,300}shell\.renderer\.status\(match\)[\s\S]{0,400}shell\.renderer\.log\(match, roomLogKey\(match, room\)\)/);
  // 旧外壳不能留下第二份实现。
  assert.doesNotMatch(hub, /function seatGrid\(/);
  assert.doesNotMatch(hub, /function chatList\(/);
  assert.doesNotMatch(hub, /function composeRow\(/);
  assert.doesNotMatch(hub, /function renderBoardBlock\(/);
  assert.doesNotMatch(hub, /function roomStatusLine\(/);
  assert.doesNotMatch(hub, /function ensureBoard\(/);
  assert.doesNotMatch(hub, /function updateBoard\(/);
});

test("roomFrameKey：聊天增量不参与帧签名，真实房间字段仍然参与", () => {
  const room = {
    id: "r1", kind: "gomoku", status: "playing", version: 3, viewerRole: "player",
    seat: 0, chairEpoch: 1, host: "", agentDriving: false,
    turn: { seat: 0, turnId: 4, phase: "" }, chatSeq: 1, chat: [], outcome: null,
    seats: [{ seat: 0, occupied: true, ready: true, person: null }],
  };
  assert.equal(roomFrameKey(room), roomFrameKey({ ...room, chatSeq: 9, chat: [{ msg_id: "m1" }] }),
    "聊天序号 / 条数不能迫使房间壳重建");
  assert.notEqual(roomFrameKey(room), roomFrameKey({ ...room, version: 4 }), "对局版本仍参与签名");
  assert.notEqual(roomFrameKey(room), roomFrameKey({ ...room, turn: { seat: 1, turnId: 5 } }));
});

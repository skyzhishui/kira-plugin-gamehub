/* online-room-layout.test.js — 在线房间玩法 UI 的结构契约（阶段 1）。
 *
 * 只锁结构与文案：座位镜像/回合高亮/弃牌记录/房间聊天滚动/认输载荷。
 * 真实排版与 DOM 稳定性由 chrome-online.mjs 量。
 *
 * Run: cd web && node --test tests/online-room-layout.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const hub = read("online-hub.js");
const roomView = read("online-room.js");
const render = read("shared/match-render.js");
const uno = read("games/uno/table.js");
const unoCss = read("games/uno/table.css");
const dz = read("games/doudizhu/table.js");
const dzCss = read("games/doudizhu/table.css");
const css = read("app.css");

test("座位顺序从本人座位起环绕：两端结构对称，只有座号镜像", async () => {
  const { seatsFromViewer, seatLayout } = await import("../shared/online.js");
  const room = {
    kind: "uno", seat: 1,
    seats: [
      { seat: 0, occupied: true, ready: true, person: { identity_id: "a", display: "甲" } },
      { seat: 1, occupied: true, ready: true, person: { identity_id: "b", display: "乙" } },
    ],
  };
  assert.deepEqual(seatsFromViewer(room).map((s) => s.seat), [1, 0]);
  assert.deepEqual(seatsFromViewer({ ...room, seat: 0 }).map((s) => s.seat), [0, 1]);
  // 观战/无座位保持服务端顺序
  assert.deepEqual(seatsFromViewer({ ...room, seat: null }).map((s) => s.seat), [0, 1]);
  assert.equal(seatLayout(room).length, 2);
  // 在线房间用同一套座位卡片：顺序由适配层给出，渲染器只按座位号铺，
  // 回合高亮由共享渲染核心（.seat.active）承担。
  assert.match(roomView, /seatOrderFromViewer\(/);
  assert.match(render, /tile\.classList\.add\("active"\)/);
});

test("当前回合：房间座位 + 牌桌都有明确指示，不只靠颜色", () => {
  // 房间：与本地对局同一套座位卡（active + 状态片），状态行写「轮到你/思考中」。
  assert.match(render, /tile\.classList\.add\("active"\)/);
  assert.match(render, /轮到你\$\{turnVerb\(match\)\}/);
  assert.match(render, /cardThinkingVerb\(match\)/);
  // UNO：顶部回合胶囊 + 座位芯片 active
  assert.match(uno, /uno-turn/);
  assert.match(uno, /is-mine/);
  assert.match(uno, /uno-player-turn/);
  assert.match(unoCss, /\.uno-player\.active/);
  // 斗地主：同样有回合胶囊与座位高亮
  assert.match(dz, /dz-turn/);
  assert.match(dz, /dz-role-turn/);
  assert.match(dzCss, /\.dz-role-chip\.is-turn/);
});

test("可见的弃牌/出牌记录随版本更新，不只在日志里", () => {
  assert.match(uno, /uno-recent/);
  assert.match(uno, /discardFan\(view, 6\)/);
  assert.match(uno, /renderRecent\(view\)/);
  assert.match(unoCss, /\.uno-recent-card/);
  // 斗地主同样保留最近几手（服务端 recent），不只两手
  assert.match(dz, /recentActions\(view, 3\)/);
  assert.match(dzCss, /\.dz-recent/);
});

test("等待房：开局前不摆对局记录、聊天占满右栏（CSS 派生）", () => {
  // 状态判定：waiting / starting 都算「还没有一手可记」。
  assert.match(hub, /function syncPreGameLayout\(shell, room\)/);
  assert.match(hub, /room\.status === "waiting" \|\| room\.status === "starting"/);
  assert.match(hub, /shell\.root\.classList\.toggle\("is-pre-game", preGame\)/);
  assert.match(hub, /shell\.side\.classList\.toggle\("is-pre-game", preGame\)/);
  // 记录面板整块收起；聊天回填挪进面板自身（playing 时仍回栏底）。
  assert.match(hub, /shell\.logPanel\.classList\.toggle\("hidden", preGame\)/);
  assert.match(hub, /preGame \? shell\.chat\.root : shell\.chatHost/);
  // CSS：右栏拉伸到舞台同高、记录隐藏、聊天吃满、消息区有下限、输入区在面板底部。
  assert.match(css, /\.online-room \.room-shell\.is-pre-game\s*\{[^}]*align-items:\s*stretch/);
  assert.match(css, /\.online-room \.room-side\.is-pre-game \.log-panel\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.online-room \.room-side\.is-pre-game \.chat-win-list\s*\{[^}]*min-height:\s*240px/);
  assert.match(css, /\.online-room \.room-side\.is-pre-game \.chat-win > \.chat-foot\s*\{[^}]*border-top:\s*1px solid var\(--line\)/,
    "「载入更早的聊天」收进面板底栏");
  // 移动端单列也要一个可用高度（约半屏），不是 140px。
  assert.match(css, /@media \(max-width: 980px\)[\s\S]{0,600}is-pre-game \.side-chat \.chat-win\s*\{[^}]*min-height:\s*52vh/);
});

test("等待观战复用房间壳：与入座等待房同一条 action-row / 侧栏（源码派生）", () => {
  // 观战也走 buildRoomShell + renderRoomActions，不另拼等待布局。
  const from = hub.indexOf("if (watch) {");
  const watch = hub.slice(from, hub.indexOf("let hint = \"\";", from));
  assert.ok(watch.length > 0, "切片必须命中 renderRoomActions 的 watch 分支");
  assert.match(watch, /row\.appendChild\(transfer\)/);
  assert.match(watch, /id: "online-spectate-exit"/);
  // 房间壳只建一条 .action-row，入座/观战都往同一个节点里画。
  assert.match(hub, /renderRoomActions\(shell\.actionRow, room, ctx\)/);
  assert.equal((hub.match(/id: "online-spectate-exit"/g) || []).length, 1,
    "退出观战只能有一个来源");
  // 开局前的侧栏规则对观战同样生效：记录收起、聊天撑到与舞台同高。
  assert.match(hub, /function syncPreGameLayout\(shell, room\)/);
  assert.match(css, /\.online-room \.room-shell\.is-pre-game\s*\{[^}]*align-items:\s*stretch/);
  assert.match(css, /\.online-room \.room-side\.is-pre-game \.chat-win-list\s*\{[^}]*min-height:\s*240px/);
});

test("房间聊天：复用对局聊天面板（自身滚动 + 发送区在滚动容器外）", () => {
  // 房间聊天不再自己拼一套列表：直接用 chat-panel.js（与本地对局同一实现）。
  assert.match(hub, /createChatPanel\(\{/);
  assert.match(hub, /title: "房间聊天"/);
  assert.match(hub, /shell\.chat\.sync\(\[message\]\)/);
  // 历史 + 实时尾分开交给面板：旧尾行不能直接拼到历史末尾（会浮到底部）。
  assert.match(hub, /shell\.chat\.replaceAll\(messages\(history\), \{ liveTail: messages\(tail\) \}\)/);
  assert.match(read("chat-panel.js"), /scroller\.setAttribute\("role", "log"\)/);
  assert.match(css, /\.chat-win-list-wrap/);
  assert.match(css, /scrollbar-gutter:\s*stable/);
  // 滚动容器只包消息列表：发送表单在 .chat-win-list-wrap 之外。
  const panel = read("chat-panel.js");
  assert.match(panel, /listWrap\.appendChild\(scroller\)/);
  assert.match(panel, /body\.appendChild\(listWrap\);[\s\S]{0,900}body\.appendChild\(form\)/);
});

test("认输：playing + 玩家有席才出现，载荷只有 seat/expected_chair_epoch", () => {
  const fn = hub.slice(hub.indexOf("function resignPayload("), hub.indexOf("function resignButton("));
  assert.match(fn, /status !== "playing"/);
  assert.match(fn, /viewerRole !== "player"/);
  assert.match(fn, /Number\.isInteger\(room\.seat\)/);
  assert.match(fn, /Number\.isInteger\(room\.chairEpoch\)/);
  assert.match(fn, /seat: room\.seat, expected_chair_epoch: room\.chairEpoch/);
  assert.match(hub, /roomResign: "room\.resign"/);
  assert.match(hub, /ONLINE\.resignArmed/);
  assert.match(hub, /再点一次确认认输/);
  // 与代打/接管同一操作行、离开之前
  const resignAt = hub.indexOf("row.appendChild(resignButton(room))");
  const roomLeaveAt = hub.indexOf('id: "online-room-leave"');
  assert.ok(resignAt > 0 && roomLeaveAt > resignAt, "认输按钮要在「离开房间」之前");
  // 只有真正的「服务端没这个命令」才收入口：载荷/瞬时错误不能把按钮藏一整个会话
  const resignRoomFn = hub.slice(hub.indexOf("async function resignRoom("),
    hub.indexOf("/** 这把椅子是不是本机 AI 坐着"));
  assert.match(resignRoomFn, /unsupported_command/);
  assert.match(resignRoomFn, /\[404, 405, 501\]/);
  assert.doesNotMatch(resignRoomFn, /invalid_request|not_found/);
});

test("轮询稳定：房间帧签名 + 单调守卫 + 未变化不重画", async () => {
  const shared = await import("../shared/online.js");
  const room = {
    id: "r1", kind: "uno", status: "playing", version: 3, seq: 9,
    viewerRole: "player", seat: 0, chairEpoch: 1, host: "", agentDriving: false,
    turn: { seat: 0, turnId: 4, phase: "" }, chatSeq: 4, chat: [], outcome: null,
    seats: [{ seat: 0, occupied: true, ready: true, person: null }],
  };
  assert.equal(shared.roomFrameKey(room), shared.roomFrameKey({ ...room }));
  assert.notEqual(shared.roomFrameKey(room), shared.roomFrameKey({ ...room, version: 4 }));
  const withDriver = { ...room, seats: [{ ...room.seats[0],
    driver: { identity_id: "id_ai", display: "诺里", kind: "agent", avatar_url: "/a.png" } }] };
  assert.equal(shared.roomFrameKey(withDriver), shared.roomFrameKey(withDriver));
  assert.notEqual(shared.roomFrameKey(withDriver), shared.roomFrameKey({ ...withDriver,
    seats: [{ ...withDriver.seats[0], driver: { ...withDriver.seats[0].driver, avatar_url: "/b.png" } }] }));
  assert.equal(shared.staleRoomFrame({ roomId: "r1", version: 4, seq: 9 }, { roomId: "r1", version: 3, seq: 9 }), true);
  assert.equal(shared.staleRoomFrame({ roomId: "r1", version: 4, seq: 9 }, { roomId: "r1", version: 4, seq: 8 }), true);
  assert.equal(shared.staleRoomFrame({ roomId: "r1", version: 4, seq: 9 }, { roomId: "r1", version: 4, seq: 10 }), false);
  assert.equal(shared.staleRoomFrame({ roomId: "r1", version: 4, seq: 9 }, { roomId: "r2", version: 1, seq: 1 }), false);
  // normalizeRoom 保留 frame seq
  const norm = shared.normalizeRoom({ room_id: "r1", kind: "uno", status: "playing", version: 2, seq: 7 });
  assert.equal(norm.seq, 7);
  // hub 里有未变化短路与命令后忽略旧 GET
  assert.match(hub, /roomFrameKey\(room\)/);
  assert.match(hub, /if \(shell && ONLINE\.roomFrame === uiKey && slot\.firstChild\)/);
  assert.match(hub, /reqSeq < onlineLastCmdSeq/);
  assert.match(hub, /onlineLastCmdSeq = \+\+onlineReqSeq/);
});

test("installation_seated_rooms 进入归一结果；错误码有文案", async () => {
  const shared = await import("../shared/online.js");
  const state = shared.normalizeOnlineStateKira({
    configured: true, connected: true, writable: true,
    installation_seated_rooms: ["r1", "r2"],
  });
  assert.deepEqual(state.installationSeatedRooms, ["r1", "r2"]);
  assert.match(shared.errorCopyKira("installation_seated", ""), /一个席位/);
  assert.match(shared.errorCopyKira("invalid_quote", ""), /引用/);
  assert.match(shared.errorCopyKira("installation_seated", ""), /一个席位/);
});

test("单席：本安装已占席时收起另一身份的加入入口", () => {
  assert.match(hub, /ONLINE\.installationSeated = new Set/);
  assert.match(hub, /function seatedConflict\(roomId\)/);
  assert.match(hub, /installationSeated\.has\(roomId\)/);
  assert.match(hub, /conflict !== "agent" && conflict !== "installation"/, "AI 占席时收起人类的「加入」");
  assert.match(hub, /conflict !== "human" && conflict !== "installation"/, "人类占席时收起「让 AI 加入」");
  assert.match(hub, /errorCopy\("installation_seated"\)/, "提示沿用后端错误文案");
  assert.match(hub, /换席/);
  assert.doesNotMatch(hub, /收回\$\{agentName\(\)\}这一席/);
});

test("评审修复：tab/弹窗/头部/Enter/断点/同名/隐藏挂载", () => {
  // W-M1：切到本地 tab 时不重画大厅，隐藏时也不把滚动锚点写成 0
  assert.match(hub, /panel\.classList\.contains\("hidden"\)/);
  assert.match(hub, /!box\.clientHeight\) return ONLINE\.lobbyScroll/);
  // W-M2：弹窗内错误行 + 提交中禁用
  assert.match(hub, /showOnlineError\("room-dialog-err", ONLINE\.lastCommandError/);
  assert.match(hub, /showOnlineError\("agent-dialog-err", ONLINE\.lastCommandError/);
  assert.match(hub, /createBtn\.disabled = true/);
  // W-M3：头部动作按房间/只读/能力显隐
  assert.match(hub, /function syncHallActions\(/);
  assert.match(hub, /const inRoom = !!\(data && \(data\.room \|\| data\.spectatorRoom\)\)/);
  // W-M4：引用块/「⋯」不触发两遍
  assert.match(hub, /if \(e\.target !== row\) return;/);
  assert.match(hub, /block\.addEventListener\("keydown"[\s\S]{0,120}e\.stopPropagation\(\)/);
  // W-M6：861–1040 不再和 1041 三列冲突
  assert.match(css, /@media \(min-width: 1041px\)/);
  assert.doesNotMatch(css, /@media \(min-width: 861px\)/);
  // W-M7：胶囊用同一套消歧标签
  assert.match(hub, /const label = personLabel\(\{ display: m\.display, identity_id: m\.identity_id \}, collisionNames\)/);
  // W-M8：隐藏宿主（宽度 0）不挂棋盘，等到可见再挂
  // W-M8：隐藏宿主（宽度 0）不挂棋盘，等它可见再挂（下一帧重试）。
  assert.match(hub, /if \(shell\.boardShell\.clientWidth \|\| shell\.boardTries > 0 \|\| typeof requestAnimationFrame !== "function"\)/);
  assert.match(hub, /requestAnimationFrame\(\(\) => \{/);
});

test("AI 在席房：本方玩家入口是「加入游戏」，不是观战", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  assert.match(hub, /function pairedAgentRoom\(roomId\)/);
  assert.match(hub, /function joinPairedRoom\(roomId\)/);
  assert.match(hub, /ONLINE_COMMAND\.roomSubscribe, \{ room: id \}/);
  assert.match(hub, /id: "online-agent-join-seat"/);
  // 游玩中的 AI 房不再给本方玩家「观战」入口（第三方仍从大厅观战）。
  assert.doesNotMatch(hub, /watch\.addEventListener\("click", \(\) => spectateRoom\(info\.id\)\)/);
  // 加入是订阅，不是接管：牌面上不出现 takeover/control 写命令。
  const join = hub.slice(hub.indexOf("async function joinPairedRoom"), hub.indexOf("/** 退出观战"));
  assert.doesNotMatch(join, /roomTakeover|roomControl|room\.takeover|room\.control/);
});

test("AI 在等待房占席：本方入口是加入游戏，成员动作按真实 occupancy", () => {
  const hub = readFileSync(new URL("../online-hub.js", import.meta.url), "utf8");
  // 等待/开局/对局中的 AI 房都只给「加入游戏」，本方不再出现观战。
  assert.match(hub, /const pairedLive = paired && \["waiting", "starting", "playing"\]\.includes\(card\.status\)/);
  assert.match(hub, /playable && pairedLive && !ONLINE\.data\.room && !ONLINE\.data\.spectatorRoom/);
  assert.match(hub, /!pairedLive && capability\("spectate"\)/);
  // 等待房的 AI 占用按权威 occupants 识别（此时还没有 chairs）。
  assert.match(hub, /\.\.\.\(room\.occupants \|\| \[\]\)\.map\(\(row\) => row && row\.profile\)/);
  // 准备按钮只给真实成员；follower 只拿换席说明。
  assert.match(hub, /if \(waitingMember\) \{/);
  assert.match(hub, /if \(!waitingMember && transfer\) hint =/);
  // agent 面板等待分支同样给「加入游戏」，不再给本方观战。
  const waitingPanel = hub.slice(hub.indexOf('if (info.status === "waiting"'), hub.indexOf('if (info.status === "playing"'));
  assert.match(waitingPanel, /online-agent-join-seat/);
  assert.doesNotMatch(waitingPanel, /spectateRoom\(/);
  // 等待中的 AI 房卡片（不在大厅列表时）也走加入游戏。
  assert.match(hub, /online-agentcard-join-\$\{info\.id\}/);
});

/* online-hub.js — 首页「在线大厅」（Kira 侧控制器：DOM + 宿主 REST）。
 *
 * 边界（改这里前先读）：
 * - 登录固定令牌只走表单 → POST /online/login 请求体，读出来立刻清空输入框；
 *   不写 localStorage/sessionStorage、不进 URL、不进提示文案与日志。
 * - 与在线服务器的一切交互都经 Kira 插件 REST（宿主 JWT 鉴权），浏览器不直连
 *   在线服务器、不开 WS；页面只轮询 GET /online 和发 POST /online/command。
 * - 读不到在线接口（旧后端 404 / 宿主未登录 401 / 非 WebUI 环境）时整张卡隐藏：
 *   本机棋桌与对局完全不受影响。
 * - 头像只认同源或同一在线服务器基址的路径；其余（含加载失败）走按 UID 固定的
 *   兜底，不给外部主机留下请求痕迹。
 * - 大厅/房间数据先经 shared/online-core.js 归一，再一律 textContent 渲染。
 * - 棋盘只复用 games/registry.js 的模块契约（mount/update/destroy）：六个棋种
 *   （五子棋/黑白棋/国际象棋/UNO/斗地主/飞行棋）共用同一条挂载路径，
 *   本页不写任何棋规分支，也不按棋种复制渲染代码。
 * - 观战使用独立 spectator_room 的公开局面和同一房间聊天；本机 AI 的房间走
 *   POST /online/agent/control，浏览器永远拿不到 agent 的会话凭据。
 */

import { API_BASE, WS_BASE, api, hostApi, localToken } from "./shared/api.js?v=k19";
import { toast } from "./shared/toast.js";
import { GAME_NAMES } from "./shared/matches.js?v=k18";
import { confettiBurst } from "./shared/confetti.js";
// 在线房间与本地对局页共用同一套渲染核心与聊天面板。
import { createMatchRender, delegateWord, turnVerb } from "./shared/match-render.js?v=k24";
import { createChatPanel } from "./chat-panel.js?v=k27";
import { focusKeyOf, restoreFocus } from "./shared/focus-keep.js";
import {
  chatLineMessage,
  createRoomChatMedia,
  mountCachedMedia,
  revokeCachedOnlineMedia,
  mergeMoveRows,
  movePageOf,
  movesLog,
  normalizeMoves,
  roomEmptyLog,
  roomMatch,
  roomSeatChips,
  roomStatusOverride,
  settledText,
} from "./online-room.js?v=k20";
import {
  BOARD_KINDS,
  MAX_CHAT_MENTIONS,
  agentControlBody,
  avatarFallback,
  boardSupport,
  canStart,
  chatPayload,
  commandFrame,
  disposeLobbyMedia,
  errorCopy,
  humanTurn,
  lobbyMediaKindLabel,
  looksLikeRoomId,
  mountLobbyMedia,
  mySeat,
  myTurn,
  newRid,
  normalizeOnlineState,
  normalizeServerUrl,
  noticeText,
  profileLabel,
  profilesShareName,
  publicCommandPayload,
  resolveState,
  resolveTypedMentions,
  roomActionPayload,
  roomFrameKey,
  safeAvatarUrl,
  staleRoomFrame,
  seatBounds,
  sharedDisplayNames,
  shortUid,
  stateLabel,
  waitingReadiness,
} from "./shared/online-core.js?v=k47";
import { createArmConfirm, createOnlineLinkControl } from "./online-link-control.js?v=k10";
// 页面私有的大厅扩展：名册观战入口 + 排行榜（服务端形状只在各自模块里归一）。
import { rosterActivityButton, withRosterActivity } from "./online-roster-activity.js?v=k1";
import { createLeaderboard } from "./online-leaderboard.js?v=k1";
import {
  ackMsgId,
  chatSocketUrl,
  createChatLink,
  createChatStore,
} from "./chat-live.js?v=k6";

const $ = (id) => document.getElementById(id);

/* 轮询/命令的请求序号：模块级，先于 ONLINE 初始化（启动即可能拉一次）。 */
let onlineReqSeq = 0;
let onlineLastCmdSeq = 0;
let onlineSession = 0;
let lobbyComposeRevision = 0; // 任何编辑或新发送都会使旧发送的失败回填失效。
let renderedOnlineContext = "";
let onlineRenderDeferred = false;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text); // 一律 textContent，杜绝 HTML 注入
  return n;
}

/* 命令类型沿用服务端 WS 命令名；后端换名时只改这张表，不动渲染。 */
const ONLINE_COMMAND = {
  lobbyChat: "lobby.chat",
  roomChat: "room.chat",
  // 走子日志分页（J3 落地）：客户端只送 since 游标，鉴权/截断由服务端裁决。
  roomMoveHistory: "room.move.history",
  roomCreate: "room.create",
  roomJoin: "room.join",
  // 本机 AI 在席时的「加入游戏」：只订阅本安装 driver 席位，不换椅主、不改执子。
  roomSubscribe: "room.subscribe",
  roomLeave: "room.leave",
  roomReady: "room.ready",
  roomStart: "room.start",
  roomAction: "room.action",
  // 认输：载荷只含权威视图里的 seat / expected_chair_epoch（宿主后端再复核）。
  roomResign: "room.resign",
  roomTakeover: "room.takeover",
  roomControl: "room.control",
  roomSeatTransfer: "room.seat.transfer",
  spectate: "spectate.subscribe",
  unspectate: "spectate.unsubscribe",
};

// 只有服务端没给 code 时才用状态码兜底（正常路径总是带 code）。
const ONLINE_BY_STATUS = {
  0: "remote_unavailable",
  401: "unauthorized",
  403: "online_read_only",
  429: "auth_rate_limited",
  502: "remote_protocol",
  503: "remote_unavailable",
  504: "remote_unavailable",
};

const ROOM_STATUS = {
  waiting: "等待对手", starting: "准备中", playing: "对局中", settled: "已结束",
  archived: "已归档", abandoned: "已解散",
};

const ONLINE = {
  data: null,        // normalizeOnlineState 结果
  state: "idle",     // 顶部状态片
  busy: false,       // first-time enrollment request in flight
  // Saved-credential link action in flight: "" | "connect" | "disconnect" | "forget".
  // One flag keeps manual connect / temporary offline / forget-login mutually
  // exclusive with each other and with the first-time login, so their
  // full-state replies can never adopt out of order.
  linkAction: "",
  // Startup preference save in flight.
  prefBusy: false,
  // Two-step 忘记登录 confirmation: the first click arms the button, the second
  // runs the logout. window.confirm is blocked in the sandboxed plugin iframe.
  forgetArmed: false,
  // Failure copy for saved-credential actions (preference / connect / disconnect).
  // Stored on state so a re-render does not treat it as a stale error and clear it.
  linkError: "",
  error: "",         // 登录/连接错误
  poll: 0,
  agentBusy: false,  // 「邀请 AI 入席」请求在途
  agentInvited: "",  // 已发出邀请、还在等座位出现的 room id
  agentControlBusy: "", // 本机 AI 控制端点正在执行的 op（create/join/ready/start/leave）
  takeoverBusy: false,
  seatTransferBusy: false,
  takeoverPermission: new Map(),
  takeoverDenied: new Set(),
  delegateBusy: false,
  // 在线聊天：本地历史（首载）+ 实时尾（WS）+ 乐观行；页面只做增量节点。
  lobbyChat: null,       // { col, scroller, store, nodes, last, status… }
  lobbyChatLink: null,   // createChatLink 实例
  lobbyChatGap: null,
  roomChat: null,        // { id, panel, store, link… }
  roomError: "",     // 房间级错误（入席/开局/落子被拒等），随重渲染保留
  timers: [],        // 短轮询定时器
  noticeTimer: 0,    // 回合提醒倒计时
  createdRooms: new Set(), // 本会话亲手建过的房（房主判断的兜底，不靠昵称）
  admittedRooms: new Set(), // 本会话 create/join 已被服务端受理的房（等待房准备前的成员凭证）
  roomShell: null,   // { key, slot, root, renderer, chat }：房间舞台+侧栏只建一次，轮询只更新内容
  roomFrame: "",     // 上次渲染的房间 UI 签名
  // Poll-stable lobby content signatures: identical polls keep the roster/rooms
  // DOM, avatar nodes and chat column exactly where they are (no remount/focus loss).
  lobbyBlocksKey: "",
  profilesKey: "",
  agentRoomKey: "",
  hallView: "",      // 当前渲染的视图种类："lobby" / "room:<id>" / "watch:<id>"（只在切换时清缓存）
  hubScroll: 0,      // 放大群聊锁页面时 .hub 的 scrollTop（还原后接回原位）
  moveRoom: "",      // 走子记录属于哪间房
  moveRows: [],      // normalizeMoves 累积（分页按 seq 去重升序）
  moveLog: [],       // movesToLog 结果（本地 renderLog 直接吃）
  moveNext: 0,       // 下一次 room.move.history 的 since 游标
  moveTruncated: false,
  moveBusy: false,   // 落子/认输等写命令在途：只锁棋盘与操作按钮
  logBusy: false,    // 走子记录拉取在途：只锁日志面板，不锁棋盘
  moveVersion: -1,   // 已经尝试过哪个房间版本（无论成败，每版最多一次自动尝试）
  moveGeneration: 0, // bumped when the move-log target changes; fences stale async pages
  moveRetryAt: 0,    // 瞬时失败后的退避截止时间（到期用同一游标续拉，不丢行）
  moveDenied: "",    // 本房明确拒绝记录（403/409）的 room id：只影响这一间房
  lastCommandError: "",
  lastCommandErrorCode: "", // 最近一次命令失败的服务端错误码（判「后端还没这个能力」）
  lastCommandErrorStatus: 0, // 最近一次失败的 HTTP 状态（404/405/501 同样视为没这个能力）
  unsupported: {},   // 本次会话确认不支持的能力（404/405/501）：轮询不会把它重置
  lastApplied: null, // { roomId, version, seq } 已应用的权威房间帧
  resignArmed: "",   // 已点一次「认输」的 room id（二次确认）
  resignTimer: 0,
  installationSeated: new Set(), // 本安装已占席的房间 ID（只用于收起另一身份的入口）
  pendingKind: "",
  createKind: BOARD_KINDS[0],
  agentCreateKind: BOARD_KINDS[0],
  agentCreateVisibility: "public",
  agentJoinId: "",   // 「AI 加入这桌」房间号输入框的草稿（只在内存，重渲染时回填）
  pairedJoinRoom: "", // 「加入游戏」在途的房间（订阅本安装同一席，不占第二席）
  privateJoinOpen: false,
  readyBusy: false,
  startBusy: false,
  spectatorBusy: false, // 观战进入/退出在途：按钮自锁，避免重复订阅
  resultKey: "",     // 终局贴纸/彩纸去重（room id + version）
  agentStart: { mode: "casual", timeout_policy: "bot", turn_seconds: 60, allow_takeover: true },
  // 大厅聊天的会话态：只放在内存里（页面禁止写 storage），轮询重建时原样接回。
  lobbyReply: null,        // { msgId, seq, excerpt, display } 当前引用
  lobbyMentions: [],       // [{ identity_id, display, kind }] 当前 @ 目标
  lobbyMenu: null,         // { msgId, row, cleanup } 打开中的消息菜单
  lobbyMention: null,      // { anchor, query, index } @ 候选
  lobbyScroll: { top: 0, atBottom: true },
  lobbyDraft: "",           // 草稿按状态保存：失焦后轮询也不丢
  lobbySeenSeq: 0,         // 已经展示过的最大 seq（只给真正的新行做入场动画）
  lobbyNewCount: 0,
  chatExpanded: false,     // 大厅群聊是否铺成窄屏整屏面板（只在本页内存里）
  // 发布主 AI 头像到权威：只在用户点确认后发一次，绝不自动上传。
  avatarPublish: { confirm: false, busy: false, error: "" },
};

/* Saved-credential link actions (startup preference / manual connect / offline)
 * live in their own request-control module. initOnlineHub injects this page's
 * single ONLINE state object plus its REST, state-adoption, render and poll
 * hooks, so there is no top-level side effect during module evaluation. */
let linkControl = null;

/* Two-step 忘记登录 confirmation. The armed flag lives on ONLINE so every
 * renderOnline() repaint can rebuild the armed label; the helper only owns the
 * timer and the transition. */
let forgetConfirm = null;

/* 排行榜对话框：只读服务端表格。控制器在 initOnlineHub 里建一次（模块求值阶段
 * 不碰 DOM），轮询只把「是否已连接」转给它。 */
let leaderboard = null;

/* ---------------- 状态与文案 ---------------- */

function onlineCard() {
  return $("online");
}

function onlineErrorText(err) {
  const code = String((err && err.code) || "");
  const status = Number(err && err.status) || 0;
  const raw = String((err && err.message) || "");
  // Local secure-storage failures carry a stable reason code; the copy stays
  // front-end owned and is never echoed from the response.
  const reason = String((err && err.reason) || "");
  // 这是「浏览器 ↔ 本机插件」没通，不是在线服务器的问题，文案别指错方向
  if (code === "network" || code === "timeout" || status === 0) {
    return "没连上本机插件，稍后再试；本机棋桌不受影响。";
  }
  return errorCopy(code || ONLINE_BY_STATUS[status] || "", raw, "", reason);
}

function showOnlineError(id, message) {
  const p = $(id);
  if (!p) return;
  p.textContent = message || "";
  p.classList.toggle("hidden", !message);
}

/** Saved-credential action failures live on state; a re-render re-applies them
 *  to #online-link-err, and the next action starts by clearing them. */
function setOnlineLinkError(message) {
  ONLINE.linkError = message || "";
  showOnlineError("online-link-err", ONLINE.linkError);
}

/** 换服/登出时把会话态清干净：引用、@、草稿、阅读锚点都不能跨账号留下。 */
function resetOnlineChatState() {
  ONLINE.lobbyReply = null;
  ONLINE.lobbyMentions = [];
  ONLINE.lobbyDraft = "";
  ONLINE.lobbySeenSeq = 0;
  ONLINE.lobbyNewCount = 0;
  ONLINE.chatExpanded = false;
  // 只清状态不落 DOM 会留下 .is-expanded / role="dialog" 和「还原」文案：
  // 换服或登出后点「还原」反而会展开一个没有遮罩的浮层。统一在状态归零后落一遍。
  applyLobbyChatSheet();
  ONLINE.roomError = "";
  ONLINE.resignArmed = "";
  clearTimeout(ONLINE.resignTimer);
  ONLINE.resignTimer = 0;
  ONLINE.avatarPublish = { confirm: false, busy: false, error: "" };
  stopLobbyChatLink();
  if (typeof revokeCachedOnlineMedia === "function") revokeCachedOnlineMedia();
  // The resident chat column must leave with its session; otherwise the next
  // render appends a fresh column next to the stale one.
  const oldLobbyChat = ONLINE.lobbyChat;
  if (oldLobbyChat && oldLobbyChat.col && oldLobbyChat.col.parentNode) oldLobbyChat.col.remove();
  ONLINE.lobbyChat = null;
  ONLINE.lobbyChatGap = null;
  ONLINE.lobbyBlocksKey = "";
  ONLINE.profilesKey = "";
  ONLINE.agentRoomKey = "";
  teardownRoomChat();
  // 房间壳里挂着聊天面板：不拆壳会让下一次进房复用一份已经脱离 DOM 的面板。
  removeRoomShell();
  resetMoveLog("");
  ONLINE.selectedUid = "";
  ONLINE.selectedRoom = "";
  closeChatMenu();
  closeMentionPop();
  if (ONLINE.noticeTimer) { clearInterval(ONLINE.noticeTimer); ONLINE.noticeTimer = 0; }
}

function clearOnlineErrors() {
  ONLINE.linkError = "";
  showOnlineError("online-url-err", "");
  showOnlineError("online-token-err", "");
  showOnlineError("online-login-err", "");
  showOnlineError("online-link-err", "");
}

function roomTitle(room) {
  return room.title || GAME_NAMES[room.kind] || room.kind || "房间";
}

function roomStatusText(status) {
  return ROOM_STATUS[status] || "";
}

/* ---------------- 加载 / 轮询 ---------------- */

let onlineReadSeq = 0;
let onlineFailures = 0;
let onlineRetryAt = 0;

function resetOnlineRetry() {
  onlineFailures = 0;
  onlineRetryAt = 0;
}

function onlineDraftBlocksPoll() {
  // Same-room updates reuse the chat composer, so its focus need not block polling.
  return document.querySelector(".online-name-input, .online-compose .is-composing");
}

function onlinePageAvailable() {
  return !document.hidden && globalThis.navigator?.onLine !== false;
}

function canAutoRefreshOnline() {
  return onlinePageAvailable()
    && Date.now() >= onlineRetryAt && !ONLINE.busy && !onlineReadSeq && !onlineDraftBlocksPoll();
}

function refreshOnlineIfReady() {
  if (canAutoRefreshOnline()) return loadOnline({ quiet: true, automatic: true });
}

function syncInstallationSeats(rooms) {
  ONLINE.installationSeated = new Set(rooms);
  if (ONLINE.data) ONLINE.data.installationSeatedRooms = rooms;
}

/**
 * 权威服务重启或故障隔离后，同一房间的投影 version 可能回落（例如恢复失败转入
 * abandoned 时 match 置空、version 投影为 0），但 rooms.seq 是持久化的单调序号，
 * 同一事务里必定前进。所以「同房、version 回退、seq 前进」是新权威帧而非迟到旧帧。
 */
function authorityRestarted(prev, next) {
  if (!prev || !next || !prev.roomId || prev.roomId !== next.roomId) return false;
  if (!(next.version < prev.version)) return false;
  return Number.isInteger(next.seq) && Number.isInteger(prev.seq) && next.seq > prev.seq;
}

/** KiraAI-side `/online` normalization: the shared contract first (it drops
 *  unknown profile keys), then re-attach the page-private roster activity. */
function normalizeOnline(raw) {
  return withRosterActivity(normalizeOnlineState(raw), raw);
}

/** 只在接受快照之后更新占席状态；旧后端未返回字段，不代表没有占席。 */
function adoptOnline(raw, next = normalizeOnline(raw)) {
  const prev = ONLINE.data;
  const oldUid = prev?.profiles?.human?.identity_id;
  const newUid = next.profiles?.human?.identity_id;
  const oldAgentUid = prev?.profiles?.agent?.identity_id;
  const newAgentUid = next.profiles?.agent?.identity_id;
  if ((prev?.configured && raw?.configured === false) || (oldUid && newUid && oldUid !== newUid)
      || (oldAgentUid && newAgentUid && oldAgentUid !== newAgentUid)
      || (prev?.base_url && next.base_url && prev.base_url !== next.base_url)) {
    resetOnlineSession();
  }
  ONLINE.data = next;
  // Kira-only field: the shared normalizer is the two-plugin gate and stays
  // byte-identical to Nori, so this key is mapped here instead. True means the
  // host plugin config already allows plain HTTP: the switch is forced on.
  next.allowHttpLocked = raw?.allow_http_locked === true;
  if (Array.isArray(raw?.installation_seated_rooms)) {
    syncInstallationSeats(next.installationSeatedRooms);
  } else {
    next.installationSeatedRooms = [...ONLINE.installationSeated];
  }
  // The two-step forget confirmation points at saved credentials: once they are
  // gone, an armed button must not fire the logout flow again.
  if (forgetConfirm && !next.configured) forgetConfirm.disarm();
  return next;
}

/** 拉一次在线状态。`quiet` 用于轮询：失败时保留上一份数据，不闪错误。 */
async function loadOnline({ quiet = false, automatic = false } = {}) {
  const card = onlineCard();
  if (!card) return null;
  if (globalThis.navigator?.onLine === false || (onlineReadSeq && (automatic || onlineReadSeq >= onlineLastCmdSeq))) {
    return ONLINE.data;
  }
  const reqSeq = onlineReadSeq = ++onlineReqSeq;
  try {
    const data = await hostApi("/online");
    // 命令响应已经应用过更新的帧：比它更早发出的 GET 晚到就丢弃（不回退）。
    if (reqSeq < onlineLastCmdSeq) return ONLINE.data;
    resetOnlineRetry();
    if (automatic && (!onlinePageAvailable() || ONLINE.busy || onlineDraftBlocksPoll())) return ONLINE.data;
    const next = normalizeOnline(data);
    const frame = next && next.room
      ? { roomId: next.room.id, version: next.room.version, seq: next.room.seq }
      : null;
    if (staleRoomFrame(ONLINE.lastApplied, frame) && !authorityRestarted(ONLINE.lastApplied, frame)) return ONLINE.data;
    adoptOnline(data, next);
    ONLINE.lastApplied = frame;
    ONLINE.state = resolveState(ONLINE.data, quiet ? ONLINE.state : "idle");
    if (ONLINE.state === "bad") ONLINE.state = resolveState(ONLINE.data, "idle");
    ONLINE.error = "";
    card.classList.remove("hidden");
    renderOnline();
    return ONLINE.data;
  } catch (err) {
    if (reqSeq < onlineLastCmdSeq) return ONLINE.data;
    const status = Number(err && err.status) || 0;
    // Every failure retries with bounded backoff: a single 401/404 during login
    // must never strand the poller, otherwise the room stops following the authority.
    onlineFailures = Math.min(onlineFailures + 1, 5);
    onlineRetryAt = Date.now() + Math.min(30000, 5000 * 2 ** (onlineFailures - 1));
    // 没有在线能力（旧后端 404 / 未登录 401 / 方法不支持）→ 不显示死入口
    if (!ONLINE.data && [401, 403, 404, 405, 501].includes(status)) {
      card.classList.add("hidden");
      return null;
    }
    if (quiet && ONLINE.data) return ONLINE.data;
    ONLINE.state = "bad";
    ONLINE.error = onlineErrorText(err);
    card.classList.remove("hidden");
    renderOnline();
    return null;
  } finally {
    if (onlineReadSeq === reqSeq) {
      onlineReadSeq = 0;
      scheduleOnlinePoll();
    }
  }
}

/** 单次定时器自续：每拍都按当前房间状态重算间隔，
 * 等待房→开局→终局的状态切换不会卡在上一档的节奏里。 */
function scheduleOnlinePoll({ catchUp = false } = {}) {
  if (ONLINE.poll) clearTimeout(ONLINE.poll);
  ONLINE.poll = 0;
  if (!onlinePageAvailable()) return;
  // Before the first snapshot, retry a transient failure only a few times.
  if (!ONLINE.data?.configured && (ONLINE.data || (!catchUp && onlineFailures >= 4))) return;
  const delay = Math.max(catchUp ? 0 : pollDelay(), onlineRetryAt - Date.now());
  ONLINE.poll = setTimeout(() => {
    ONLINE.poll = 0;
    if (!canAutoRefreshOnline()) {
      scheduleOnlinePoll();
      return;
    }
    return loadOnline({ quiet: true, automatic: true });
  }, delay);
}

function pollDelay() {
  const data = ONLINE.data;
  // `active` means the connection task is running (possibly reconnecting):
  // follow it faster so 「连接中」 turns into the lobby without a 6s stall.
  if (!data || !data.connected) return data?.active ? 2000 : 6000;
  const room = data && (data.room || data.spectatorRoom);
  if (room) {
    // 对局中 3s 足够跟手；渲染层会做「未变化不重画」，慢一点不丢步。
    if (room.status === "playing") return 3000;
    if (room.status === "waiting" || room.status === "starting") return 3000;
    return 8000;
  }
  if (data && data.agentRoom && data.agentRoom.status === "playing") return 2500;
  return $("panel-online")?.classList.contains("hidden") ? 10000 : 3000;
}

/** 命令成功后的补拉：这是对权威结果的确认，必须越过轮询退避。
 *  只保留「在途读」与后台页面的限制，避免把刚拿到的确认拖到下一次轮询。 */
function refreshAfterCommand() {
  onlineFailures = 0;
  onlineRetryAt = 0;
  return refreshOnlineIfReady();
}

function refreshSoon(delays) {
  for (const delay of delays) {
    ONLINE.timers.push(setTimeout(refreshAfterCommand, delay));
  }
}

function clearTimers() {
  while (ONLINE.timers.length) clearTimeout(ONLINE.timers.pop());
}

/* ---------------- 渲染：人物 / 头像 ---------------- */

/* Failed sources share a cooldown; cached avatar nodes retry in place. */
const AVATAR_FAIL_TTL_MS = 5 * 60 * 1000;
const failedAvatarSrcs = new Map();
const avatarRetries = new WeakMap();
/** A src that already decoded stays decoded: skip the letter fallback repaint and
 * decode eagerly so a roster/room rebuild doesn't flash initials first. */
const loadedAvatarSrcs = new Set();

function avatarKnownFailed(src) {
  const until = failedAvatarSrcs.get(src);
  if (until == null) return false;
  if (Date.now() >= until) {
    failedAvatarSrcs.delete(src);
    return false;
  }
  return true;
}

function retryFailedAvatars(slot) {
  for (const box of slot.querySelectorAll(".online-avatar")) avatarRetries.get(box)?.();
}

/** 本机人类身份：只有它才配「你」的描边，别把名册里每个人都画成自己。 */
function isLocalHuman(person) {
  const me = ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.human;
  return !!(me && person && me.identity_id && person.identity_id === me.identity_id);
}

/** 本机 AI 身份：只有这台机器的主 AI 才配「队友」徽标，远端 AI 不标。 */
function isLocalAgent(person) {
  const mine = ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.agent;
  return !!(mine && person && mine.identity_id && person.identity_id === mine.identity_id);
}

/** 本机玩家：紫色「你」徽标（名册与档案共用）。 */
function youBadge() {
  const badge = el("span", "you-badge", "你");
  badge.title = "这台机器上的你";
  return badge;
}

/** 本机 AI：粉色「队友」徽标；远端 AI 没有。 */
function agentBadge() {
  const badge = el("span", "agent-badge", "队友");
  badge.title = "这台机器的主 AI";
  return badge;
}

/** 名字 + 徽标的一行（名册/档案共用，避免徽标掉到第二行）。 */
function personNameRow(person, { you = false } = {}) {
  const row = el("div", "person-name");
  row.appendChild(el("b", null, person.display));
  if (you || isLocalHuman(person)) row.appendChild(youBadge());
  if (isLocalAgent(person)) row.appendChild(agentBadge());
  return row;
}

function avatarNode(person, { you = false } = {}) {
  const box = el("span", `online-avatar${person.kind === "agent" ? " is-agent" : " is-human"}${you ? " is-me" : ""}`);
  box.setAttribute("aria-hidden", "true");
  const fallback = avatarFallback(person.identity_id, person.display);
  let fallbackNode = null;
  const paintFallback = () => {
    if (!fallbackNode) {
      fallbackNode = el("span", "online-avatar-fallback");
      box.appendChild(fallbackNode);
    }
    fallbackNode.textContent = fallback.initial;
    box.style.background = `hsl(${fallback.hue} 58% ${fallback.lightness}%)`;
    box.style.color = "#fff";
  };
  const clearFallback = () => {
    if (!fallbackNode) return;
    fallbackNode.remove();
    fallbackNode = null;
  };
  const src = safeAvatarUrl(person.avatar_url, {
    origin: location.origin,
    baseUrl: ONLINE.data && ONLINE.data.base_url,
  });
  if (!src) {
    paintFallback();
    return box;
  }
  const tryImage = () => {
    if (avatarKnownFailed(src)) {
      if (!fallbackNode) paintFallback();
      avatarRetries.set(box, tryImage);
      return;
    }
    avatarRetries.delete(box);
    const loaded = loadedAvatarSrcs.has(src);
    // Previously decoded images can skip the initial-letter repaint.
    if (!loaded) paintFallback();
    const img = document.createElement("img");
    img.alt = "";
    img.loading = loaded ? "eager" : "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("load", () => {
      loadedAvatarSrcs.add(src);
      failedAvatarSrcs.delete(src);
      clearFallback();
    }, { once: true });
    img.addEventListener("error", () => {
      loadedAvatarSrcs.delete(src);
      failedAvatarSrcs.set(src, Date.now() + AVATAR_FAIL_TTL_MS);
      img.remove();
      paintFallback();
      avatarRetries.set(box, tryImage);
    }, { once: true });
    img.src = src;
    box.appendChild(img);
  };
  tryImage();
  return box;
}

function personRow(person, { editable = false, you = false } = {}) {
  const row = el("div", `online-person${person.kind === "agent" ? " is-agent" : " is-human"}`);
  row.dataset.kind = person.kind;
  row.dataset.uid = person.identity_id || "";
  row.appendChild(avatarNode(person, { you: you || isLocalHuman(person) }));

  const who = el("div", "who");
  who.appendChild(personNameRow(person, { you }));
  const sub = [];
  if (person.client_family) sub.push(person.client_family);
  if (sub.length) who.appendChild(el("span", null, sub.join(" · ")));
  row.appendChild(who);

  row.appendChild(el("span", "online-role", profileLabel(person.kind)));

  if (editable) {
    const edit = el("button", "btn ghost sm", "改称呼");
    edit.type = "button";
    edit.setAttribute("aria-label", `修改${profileLabel(person.kind)}的昵称`);
    edit.addEventListener("click", () => startProfileEdit(row, person));
    row.appendChild(edit);
  }
  return row;
}

/** Waiting people come from authoritative occupants; never synthesize empty seats. */
function waitingPeople(room) {
  if (!room) return [];
  if (Array.isArray(room.occupants) && room.occupants.length) return room.occupants;
  return (room.seats || [])
    .filter((row) => row && row.occupied && row.person)
    .map((row) => ({ identity_id: row.person.identity_id, seat: row.seat, ready: row.ready, profile: row.person }));
}

function roomPeopleCount(room) {
  return room && room.status === "waiting" ? waitingPeople(room).length : (room && room.participants ? room.participants.length : 0);
}

function startProfileEdit(row, person) {
  const who = row.querySelector(".who");
  if (!who || !ONLINE.data || !ONLINE.data.writable) return;
  who.textContent = "";

  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 128;
  input.value = person.display;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", `${profileLabel(person.kind)}的昵称`);
  input.className = "online-name-input";

  const save = el("button", "btn primary sm", "保存");
  save.type = "button";
  const cancel = el("button", "btn ghost sm", "取消");
  cancel.type = "button";
  const useLocal = el("button", "btn ghost sm", "使用本机昵称");
  useLocal.type = "button";

  who.appendChild(input);
  const actions = el("span", "online-name-actions");
  actions.appendChild(save);
  actions.appendChild(useLocal);
  actions.appendChild(cancel);
  who.appendChild(actions);

  const stop = () => {
    ONLINE.profilesKey = "";
    renderOnline();
  };
  cancel.addEventListener("click", stop);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); stop(); }
    if (e.key === "Enter") { e.preventDefault(); save.click(); }
  });
  async function updateDisplay(useDefault) {
    if (save.disabled) return;
    const display = input.value.trim();
    if (!useDefault && (!display || Array.from(display).length > 80)) {
      toast("请输入 1–80 字的昵称", "error");
      input.focus();
      return;
    }
    save.disabled = useLocal.disabled = true;
    save.textContent = "保存中…";
    const session = onlineSession;
    try {
      const data = await hostApi("/online/profile", {
        method: "POST",
        body: { kind: person.kind, ...(useDefault ? { local: true } : { display }) },
      });
      if (session !== onlineSession) return;
      if (data && typeof data === "object" && ("profiles" in data || "connected" in data)) {
        adoptOnline(data);
      }
      toast("大厅称呼已更新", "ok");
      await loadOnline({ quiet: true });
      if (session !== onlineSession) return;
      // A no-op save leaves the profile card unchanged, so the memoized
      // re-render would keep the editor open; close it explicitly instead.
      stop();
    } catch (err) {
      if (session !== onlineSession) return;
      // 后端还没实现该端点时，别让人以为已经改好了
      const status = Number(err && err.status) || 0;
      toast(status === 404 || status === 405 ? "服务端还没开放改称呼" : onlineErrorText(err), "error");
      stop();
    } finally {
      save.disabled = useLocal.disabled = false;
      save.textContent = "保存";
    }
  }
  save.addEventListener("click", () => updateDisplay(false));
  useLocal.addEventListener("click", () => updateDisplay(true));
  input.focus();
  input.select();
}

/* ---------------- 渲染：大厅 / 房间 ---------------- */

/* ---------------- 大厅聊天（社区式；房间聊天不走这里） ----------------
 *
 * 层级：身份行（头像·昵称·角色·时间）→ 引用块（可选）→ 正文（@ 高亮）。
 * 交互：右键 / 长按 / 键盘 Shift+F10 打开同一条消息菜单；“⋯”按钮常驻可发现；
 *      输入框打 @ 或点菜单「@ 提到」打开按 UID 选择的候选。
 * 约束：浏览器只送 {text, mentions:[{identity_id}], quote:{seq,msg_id}}；
 *      展示用的摘录/昵称一律以权威回传为准，不从本地猜。
 */

const CHAT_GROUP_WINDOW_MS = 5 * 60 * 1000;

function chatClock(ts) {
  const ms = Number(ts) > 0 ? (Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts)) : 0;
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString()
    ? hm
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/** 消息所属的自然日：`key` 只用来判断是否换天，`label` 是给人看的那一行。
 *  同一天的消息靠行内时间分辨，日期分隔只在换天处出现一次。 */
function chatDayInfo(ts) {
  const ms = Number(ts) > 0 ? (Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts)) : 0;
  if (!ms) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const now = new Date();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  const label = days === 0 ? "今天"
    : days === 1 ? "昨天"
      : d.getFullYear() === now.getFullYear()
        ? `${d.getMonth() + 1}月${d.getDate()}日`
        : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return { key: `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`, label };
}

/** 大厅可见身份：在线名单 + 本机人类/AI，按 UID 去重（@ 目标必须来自这里）。 */
function lobbyPeople() {
  const data = ONLINE.data || {};
  const out = [];
  const seen = new Set();
  const push = (person) => {
    if (!person || !person.identity_id || seen.has(person.identity_id)) return;
    seen.add(person.identity_id);
    out.push(person);
  };
  for (const person of (data.lobby && data.lobby.roster) || []) push(person);
  const profiles = data.profiles || {};
  push(profiles.human);
  push(profiles.agent);
  return out;
}

/** 昵称 + 撞名时的 UID 短尾；不重名时不加噪音。 */
function personLabel(person, collisions) {
  const name = String((person && person.display) || "").trim() || "未命名";
  const tail = shortUid(person && person.identity_id);
  return collisions && collisions.has(name) && tail ? `${name} · ${tail}` : name;
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 正文：把权威 @ 目标渲染成胶囊；正文里没出现的 @ 目标补在末尾。 */
function renderLineBody(node, text, mentions) {
  const list = (Array.isArray(mentions) ? mentions : [])
    .filter((m) => m && m.identity_id && String(m.display || "").trim());
  if (!list.length) {
    node.appendChild(document.createTextNode(text));
    return;
  }
  const names = list.map((m) => String(m.display)).sort((a, b) => b.length - a.length);
  // 同名时胶囊也带上 UID 尾，和 @ 候选/compose chip 的消歧口径一致。
  const sameName = new Map();
  for (const item of list) sameName.set(item.display, (sameName.get(item.display) || 0) + 1);
  const labelOf = (item) => (sameName.get(item.display) > 1
    ? `${item.display} · ${shortUid(item.identity_id)}`
    : item.display);
  const re = new RegExp(`@(?:${names.map(escapeRe).join("|")})`, "g");
  const used = new Set();
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) node.appendChild(document.createTextNode(text.slice(last, m.index)));
    const name = m[0].slice(1);
    const target = list.find((item) => String(item.display) === name);
    const chip = el("span", "chat-mention", `@${target ? labelOf(target) : m[0].slice(1)}`);
    if (target) {
      chip.dataset.uid = target.identity_id;
      used.add(target.identity_id);
    }
    node.appendChild(chip);
    last = m.index + m[0].length;
  }
  if (last < text.length) node.appendChild(document.createTextNode(text.slice(last)));
  for (const item of list) {
    if (used.has(item.identity_id)) continue;
    node.appendChild(document.createTextNode(" "));
    const chip = el("span", "chat-mention", `@${labelOf(item)}`);
    chip.dataset.uid = item.identity_id;
    node.appendChild(chip);
  }
}

/** 一条消息的附件节点：本地缓存地址优先，否则从 configured authority 拼；失败给可读占位。 */
function lobbyMediaNode(line) {
  if (!line || !line.media) return null;
  const cached = mountCachedMedia(line.media, { title: line.text || "" });
  if (cached) return cached;
  return mountLobbyMedia(line.media, {
    baseUrl: (ONLINE.data && ONLINE.data.base_url) || "",
    title: line.text || "",
    key: line.key || line.msgId || (line.seq == null ? "" : String(line.seq)),
  });
}

/** 附件类别（图片/语音）用于引用摘录与读屏文案；不是媒体返回空串。 */
function lobbyMediaLabel(line) {
  return line && line.media ? lobbyMediaKindLabel(line.media) : "";
}

/** 无正文的媒体行也要有可读文案，不能给行留一个空冒号。 */
function lobbyLineText(line) {
  const text = String((line && line.text) || "").trim();
  const media = lobbyMediaLabel(line);
  if (media && text) return `${media}，${text}`;
  return media || text || "消息";
}

/** 引用块正文：本地摘录优先；目标在当前窗口且是媒体行时给出「图片/语音」。 */
function quoteExcerptText(quote, quoted) {
  const excerpt = String((quote && quote.text) || "").trim();
  if (excerpt) return excerpt;
  if (!quoted) return "引用了未知消息";
  return String(quoted.text || "").trim() || lobbyMediaLabel(quoted) || "消息";
}

/** 引用块：只按 msg_id 在本地历史窗口 + 实时尾里找；找不到就写明未知。 */
function quoteBlockNode(quote, quoted, { selector = "", collisions = null } = {}) {
  if (!quote) return null;
  const block = el("blockquote", "line-quote");
  const quotedName = quoted
    ? personLabel({ display: quoted.sender, identity_id: quoted.uid }, collisions)
    : String(quote.sender || "").trim();
  if (quoted) {
    block.classList.add(quoted.role === "agent" ? "is-agent" : "is-human");
    if (quoted.uid) block.dataset.uid = quoted.uid;
  }
  if (quotedName) block.appendChild(el("span", "line-quote-name", quotedName));
  block.appendChild(el("span", "line-quote-text", quoteExcerptText(quote, quoted)));
  if (quoted && quoted.msgId && selector) {
    block.title = "跳到原消息";
    block.tabIndex = 0;
    block.setAttribute("role", "button");
    block.setAttribute("aria-label", `跳到 ${quotedName || "被引用"} 的原消息`);
    const jump = () => {
      const target = document.querySelector(`${selector} [data-msg-id="${quoted.msgId}"]`);
      if (!target) return;
      target.scrollIntoView({ block: "center" });
      target.classList.add("is-flash");
      setTimeout(() => target.classList.remove("is-flash"), 1200);
    };
    block.addEventListener("click", (e) => { e.stopPropagation(); jump(); });
    block.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      jump();
    });
  } else {
    block.classList.add("is-orphan");
  }
  return block;
}

/** 系统播报行：居中纯文本，无头像/昵称/角色章/菜单，也不参与连写。 */
function systemLobbyLine(line, isNew) {
  const row = el("div", `online-line lobby-line is-system${isNew ? " is-new" : ""}`);
  row.dataset.msgId = line.msgId || "";
  row.dataset.kind = "system";
  // 服务端已产出最终文案，原样展示，不在客户端重建结果。
  row.appendChild(el("div", "line-system-text", line.text || ""));
  return row;
}

/** 一条大厅消息行。`interactive` 才挂右键/长按/键盘菜单（引用）。 */
function lobbyLine(line, { people, interactive, isNew, store }) {
  if (line.role === "system") return systemLobbyLine(line, isNew);
  const collisions = sharedDisplayNames(people);
  const isAgent = line.role === "agent";
  const row = el("div", `online-line lobby-line${isAgent ? " is-agent" : ""}${isNew ? " is-new" : ""}`);
  row.dataset.msgId = line.msgId || "";
  row.dataset.uid = line.uid || "";
  row.dataset.kind = isAgent ? "agent" : "human";
  if (line.pending) {
    row.dataset.pending = "1";
    row.classList.add("is-pending");
  }
  if (line.uid && isLocalHuman({ identity_id: line.uid })) row.classList.add("is-me");

  const av = avatarNode({
    identity_id: line.uid,
    display: line.sender,
    kind: isAgent ? "agent" : "human",
  });
  av.classList.add("is-inline");
  row.appendChild(av);

  const main = el("div", "line-main");
  const head = el("div", "line-head");
  const name = el("b", "line-name", personLabel({ display: line.sender, identity_id: line.uid }, collisions));
  name.title = line.sender;
  head.appendChild(name);
  head.appendChild(el("span", `online-role ${isAgent ? "is-agent" : "is-human"}`, profileLabel(isAgent ? "agent" : "human")));
  if (line.uid && isLocalHuman({ identity_id: line.uid })) head.appendChild(el("span", "line-you", "你"));
  const clock = chatClock(line.ts);
  if (clock) head.appendChild(el("time", "line-time", clock));
  main.appendChild(head);

  if (line.quote) {
    const quoted = store ? store.byId(line.quote.msg_id) : null;
    const block = quoteBlockNode(line.quote, quoted, { selector: "#online-lobby", collisions });
    if (block) main.appendChild(block);
  }

  const body = el("div", "line-body");
  const media = lobbyMediaNode(line);
  if (media) {
    // 附件在前、正文（caption）在后；正文单独包一层，保持 @ 胶囊的行内排版。
    body.classList.add("has-media");
    body.appendChild(media);
    if (line.text) {
      const caption = el("span", "line-text");
      renderLineBody(caption, line.text, line.mentions);
      body.appendChild(caption);
    }
  } else {
    renderLineBody(body, line.text, line.mentions);
  }
  main.appendChild(body);
  row.appendChild(main);

  if (interactive) {
    row.tabIndex = 0;
    row.setAttribute("role", "article");
    row.setAttribute("aria-label", `${line.sender}${clock ? `，${clock}` : ""}：${lobbyLineText(line)}`);
    const more = el("button", "line-more", "⋯");
    more.type = "button";
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-label", "消息操作");
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      const rect = more.getBoundingClientRect();
      openChatMenu(row, line, rect.left, rect.bottom);
    });
    row.appendChild(more);
    bindLineActions(row, line);
  }
  return row;
}

/* ---------------- 大厅聊天：本地历史 + 实时增量 ----------------
 *
 * 首载只拉一次 `/online/chat/history`，之后 WS 的 `chat` 帧逐条追加；
 * 节点只做增量（新行 append、ACK 转正/失败 remove），不整块重画。
 * 历史窗口按宿主顺序原样渲染，实时尾按 msg_id 排序去重。
 */

const LOBBY_EMPTY_TEXT = "大厅还没人说话，打个招呼吧";

/** 聊天 WS 地址：宿主 bearer 走 query（浏览器 WS 不能带 Authorization 头）。 */
function chatWsUrl(scope, room, cursor) {
  return chatSocketUrl({ basePath: WS_BASE, scope, room, cursor, token: localToken() });
}

function chatHistoryRequest(scope, room) {
  const params = new URLSearchParams({ scope });
  if (room) params.set("room", room);
  return api(`/online/chat/history?${params}`);
}

function ensureLobbyChatView() {
  if (ONLINE.lobbyChat) return ONLINE.lobbyChat;
  const view = {
    col: null,
    scroller: null,
    live: null,
    jump: null,
    status: null,
    gap: null,
    empty: null,
    store: createChatStore({ scope: "lobby", mineId: myIdentityId() }),
    nodes: new Map(),
    last: null,
    dayKey: "",
    replyBar: null,
    mentionBar: null,
    input: null,
    send: null,
    count: null,
    link: null,
    linkText: null,
    linkState: "",
    hint: null,
  };
  view.col = buildLobbyChatColumn(view);
  ONLINE.lobbyChat = view;
  syncLobbyChatComposer(view);
  return view;
}

/** Header hint: expanded adds how to collapse; narrow screens drop it via CSS.
 *  Touch devices have no Esc, so the keyboard half stays off there. */
const LOBBY_CHAT_HINT = {
  compact: "长按或右键可引用",
  expanded: "长按或右键可引用 · Esc 还原",
  expandedTouch: "长按或右键可引用",
};

/** Chat link state -> header pill (copy and colour follow the link state). */
const LOBBY_CHAT_LINK_COPY = {
  "": ["connecting", "准备中"],
  loading: ["connecting", "同步中"],
  connecting: ["connecting", "连接中"],
  live: ["live", "已连接"],
  gap: ["warn", "补齐中"],
  retrying: ["warn", "重连中"],
  error: ["warn", "连接出错"],
};

function buildLobbyChatHead(view) {
  const head = el("header", "block-head lobby-chat-head");
  const title = el("h3", null, "大厅聊天");
  title.id = "lobby-chat-title";
  head.appendChild(title);

  // Count and link state only show when expanded; the small card head has no room.
  const count = el("span", "chip block-count lobby-chat-count");
  count.id = "lobby-chat-count";
  head.appendChild(count);
  view.count = count;

  const link = el("span", "lobby-chat-link");
  link.id = "lobby-chat-link";
  link.dataset.state = "connecting";
  link.appendChild(el("i", "lobby-chat-link-dot"));
  const linkText = el("span", "lobby-chat-link-text", "连接中");
  link.appendChild(linkText);
  head.appendChild(link);
  view.link = link;
  view.linkText = linkText;

  const hint = el("span", "block-hint", LOBBY_CHAT_HINT.compact);
  head.appendChild(hint);
  view.hint = hint;

  const expand = el("button", "chat-expand");
  expand.type = "button";
  expand.id = "lobby-chat-expand";
  expand.setAttribute("aria-controls", "lobby-chat");
  expand.setAttribute("aria-keyshortcuts", "Escape");
  expand.addEventListener("click", toggleLobbyChatSheet);
  head.appendChild(expand);
  return head;
}

function buildLobbyChatColumn(view) {
  const col = el("section", "hall-block chat lobby-chat");
  col.setAttribute("aria-label", "大厅聊天");
  col.appendChild(buildLobbyChatHead(view));

  const status = el("p", "chat-status hidden");
  status.id = "lobby-chat-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  col.appendChild(status);
  view.status = status;

  const scroller = el("div", "online-chat");
  scroller.id = "lobby-chat";
  scroller.setAttribute("role", "log");
  scroller.setAttribute("aria-label", "大厅聊天记录");
  scroller.tabIndex = 0;
  view.scroller = scroller;
  // 滚动锚点只绑一次：面板跨轮询复用，不能在每次重绘时叠加监听。
  scroller.addEventListener("scroll", () => {
    const distance = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    ONLINE.lobbyScroll = { top: scroller.scrollTop, atBottom: distance <= 24 };
    if (ONLINE.lobbyScroll.atBottom) ONLINE.lobbyNewCount = 0;
    updateChatJump();
  }, { passive: true });

  const live = el("p", "chat-live sr-only");
  live.id = "lobby-chat-live";
  live.setAttribute("aria-live", "polite");
  live.setAttribute("aria-atomic", "true");
  view.live = live;

  const wrap = el("div", "chat-scroll-wrap");
  wrap.appendChild(scroller);
  wrap.appendChild(live);

  const gap = el("p", "chat-gap hidden");
  gap.id = "lobby-chat-gap";
  gap.setAttribute("role", "status");
  view.gap = gap;
  wrap.appendChild(gap);

  const jump = el("button", "chat-jump hidden");
  jump.type = "button";
  jump.setAttribute("aria-label", "回到最新消息");
  jump.appendChild(el("span", "chat-jump-ic", "↓"));
  jump.appendChild(el("span", "chat-jump-text", "有新消息"));
  jump.addEventListener("click", () => {
    ONLINE.lobbyNewCount = 0;
    scroller.scrollTop = scroller.scrollHeight;
    updateChatJump();
  });
  wrap.appendChild(jump);
  view.jump = jump;
  col.appendChild(wrap);

  col.appendChild(buildLobbyChatComposer(view));
  renderLobbyChatHistory(view);
  return col;
}

function buildLobbyChatComposer(view) {
  const wrap = el("div", "online-compose lobby-compose");
  view.replyBar = el("div", "compose-attach reply-attach hidden");
  view.mentionBar = el("div", "compose-attach mention-attach hidden");
  wrap.appendChild(view.replyBar);
  wrap.appendChild(view.mentionBar);

  const row = el("div", "compose-row");
  const input = el("input", "compose-input");
  input.type = "text";
  input.maxLength = 280;
  input.placeholder = "在大厅说一句，输入 @ 可提到在线玩家";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "在大厅说一句");
  input.addEventListener("keydown", (e) => onComposerKey(e, input));
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", "mention-pop");
  input.addEventListener("input", () => {
    ++lobbyComposeRevision;
    ONLINE.lobbyDraft = input.value;
    onComposerInput(input);
  });
  input.addEventListener("blur", () => {
    const open = ONLINE.lobbyMention;
    setTimeout(() => { if (ONLINE.lobbyMention === open) closeMentionPop(); }, 120);
  });
  const send = el("button", "btn primary sm", "发送");
  send.type = "button";
  send.addEventListener("click", () => sendLobbyChat(input));
  row.appendChild(input);
  row.appendChild(send);
  wrap.appendChild(row);
  view.input = input;
  view.send = send;
  return wrap;
}

/** 引用/@ 条与输入框状态：面板不重建，靠这里就地同步。 */
function syncLobbyChatComposer(view = ONLINE.lobbyChat) {
  if (!view || !view.input) return;
  const disabled = !ONLINE.data || !ONLINE.data.writable;
  view.input.disabled = disabled;
  view.send.disabled = disabled;
  // At 320–360px the full hint would clip; keep the useful half (@ mentions).
  const tight = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 360px)").matches;
  const placeholder = disabled
    ? (tight ? "只读大厅：不能发言" : "只读大厅：现在只能看，不能发言")
    : (tight ? "说一句，@ 可提到在线的人" : "在大厅说一句，输入 @ 可提到在线玩家");
  if (view.input.placeholder !== placeholder) view.input.placeholder = placeholder;
  if (document.activeElement !== view.input) view.input.value = ONLINE.lobbyDraft || "";

  view.replyBar.textContent = "";
  view.replyBar.classList.toggle("hidden", !ONLINE.lobbyReply);
  if (ONLINE.lobbyReply) {
    view.replyBar.appendChild(el("span", "attach-label", "引用"));
    view.replyBar.appendChild(el("span", "attach-text", ONLINE.lobbyReply.excerpt || "这条消息"));
    const clear = el("button", "attach-clear", "×");
    clear.type = "button";
    clear.setAttribute("aria-label", "取消引用");
    clear.addEventListener("click", () => {
      ++lobbyComposeRevision;
      ONLINE.lobbyReply = null;
      syncLobbyChatComposer(view);
      renderOnline();
    });
    view.replyBar.appendChild(clear);
  }

  view.mentionBar.textContent = "";
  view.mentionBar.classList.toggle("hidden", !ONLINE.lobbyMentions.length);
  if (ONLINE.lobbyMentions.length) {
    const collisionNames = sharedDisplayNames(lobbyPeople());
    for (const m of ONLINE.lobbyMentions) {
      const label = personLabel({ display: m.display, identity_id: m.identity_id }, collisionNames);
      const chip = el("span", "mention-chip", `@${label || shortUid(m.identity_id)}`);
      chip.dataset.uid = m.identity_id;
      const clear = el("button", "attach-clear", "×");
      clear.type = "button";
      clear.setAttribute("aria-label", `移除 @${m.display || ""}`);
      clear.addEventListener("click", () => {
        ++lobbyComposeRevision;
        ONLINE.lobbyMentions = ONLINE.lobbyMentions.filter((item) => item.identity_id !== m.identity_id);
        syncLobbyChatComposer(view);
        renderOnline();
      });
      chip.appendChild(clear);
      view.mentionBar.appendChild(chip);
    }
  }
}

function setLobbyChatStatus(view, state) {
  if (!view) return;
  // The pill always renders; the long status line below only appears on problems
  // (and is what screen readers announce).
  view.linkState = String(state || "");
  syncLobbyChatLink(view);
  syncLobbyChatEmpty(view);
  if (!view.status) return;
  const text = state === "loading" ? "正在同步大厅聊天…"
    : state === "connecting" ? "正在连接聊天…"
      : state === "retrying" ? "聊天连接断开，正在重连…"
        : state === "error" ? "聊天连接出错，正在重试…"
          : "";
  view.status.textContent = text;
  view.status.classList.toggle("hidden", !text);
}

/** Header pill copy: connected / reconnecting / syncing; colour comes from data-state. */
function syncLobbyChatLink(view = ONLINE.lobbyChat) {
  if (!view || !view.link) return;
  const [tone, text] = LOBBY_CHAT_LINK_COPY[view.linkState || ""] || LOBBY_CHAT_LINK_COPY[""];
  if (view.link.dataset.state !== tone) view.link.dataset.state = tone;
  if (view.linkText && view.linkText.textContent !== text) view.linkText.textContent = text;
  // The long status line is visually hidden when expanded; the pill title carries it.
  const detail = view.status && !view.status.classList.contains("hidden") ? view.status.textContent : "";
  const title = detail || `聊天${text}`;
  if (view.link.title !== title) view.link.title = title;
}

/** Header count: lobby roster length only (same source as the hall header). */
function syncLobbyChatHead(view = ONLINE.lobbyChat) {
  if (!view) return;
  const roster = (ONLINE.data && ONLINE.data.lobby && ONLINE.data.lobby.roster) || [];
  if (view.count) {
    const text = roster.length ? `${roster.length} 人在线` : "暂无人在线";
    if (view.count.textContent !== text) view.count.textContent = text;
  }
  syncLobbyChatLink(view);
}

/* Expanded is modal: the page must not scroll behind the backdrop. We lock .hub
 * (the page's own scroller) and compensate the lost scrollbar width with
 * --chat-lock-gap so locking/unlocking never shifts the page sideways. Changing
 * overflow clamps the current scrollTop to 0, so remember it in ONLINE.hubScroll
 * and put it back on unlock — closing the panel must not bounce to the top. */
function setLobbyChatScrollLock(on) {
  const body = typeof document !== "undefined" ? document.body : null;
  if (!body || !body.classList) return;
  const scroller = document.querySelector(".hub");
  // Some test doubles model style as a plain object: only use a real CSSStyleDeclaration.
  const style = body.style && typeof body.style.setProperty === "function" ? body.style : null;
  if (on) {
    // Polling re-applies this every few seconds: once locked, nothing else to do
    // (and no extra layout reads in the middle of a render).
    if (body.classList.contains("chat-expanded")) return;
    ONLINE.hubScroll = scroller ? scroller.scrollTop || 0 : 0;
    // The page scroller is .hub, so its own scrollbar is the width we lose.
    const raw = scroller ? scroller.offsetWidth - scroller.clientWidth : 0;
    const gap = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
    const prev = style ? style.getPropertyValue("--chat-lock-gap") : "";
    const next = gap > 0 ? `${gap}px` : "";
    // Polling re-applies this every few seconds; only touch style when it changes.
    if (style && prev !== next) {
      if (next) style.setProperty("--chat-lock-gap", next);
      else style.removeProperty("--chat-lock-gap");
    }
    body.classList.add("chat-expanded");
    return;
  }
  const restore = ONLINE.hubScroll;
  ONLINE.hubScroll = 0;
  body.classList.remove("chat-expanded");
  if (style) style.removeProperty("--chat-lock-gap");
  // Still hidden within this frame, so writing scrollTop would clamp to 0;
  // restore on the next frame instead.
  if (scroller && restore) {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { scroller.scrollTop = restore; });
    else scroller.scrollTop = restore;
  }
}

function setLobbyChatGap(view, info) {
  ONLINE.lobbyChatGap = info || null;
  if (!view || !view.gap) return;
  const gap = info && info.gap === true;
  view.gap.textContent = "";
  view.gap.classList.toggle("hidden", !gap);
  if (!gap) return;
  view.gap.appendChild(document.createTextNode(info.exhausted
    ? "有消息可能没接上。"
    : `有消息可能没接上，正在重试（还剩 ${info.remaining} 次）。`));
  if (!info.exhausted) return;
  const retry = el("button", "btn ghost sm chat-gap-retry", "重新同步");
  retry.type = "button";
  retry.addEventListener("click", () => restartLobbyChat());
  view.gap.appendChild(retry);
}

function startLobbyChatLink() {
  if (!ONLINE.data || !ONLINE.data.connected) return;
  if (ONLINE.lobbyChatLink) return;
  const view = ensureLobbyChatView();
  const link = createChatLink({
    loadHistory: () => chatHistoryRequest("lobby", ""),
    wsUrl: (cursor) => chatWsUrl("lobby", "", cursor),
    onHistory: (data) => {
      if (!data || !Array.isArray(data.lines)) return;
      view.store.setHistory(data.lines);
      setLobbyChatGap(view, null);
      renderLobbyChatHistory(view);
    },
    onLine: (line) => {
      const result = view.store.appendLive(line);
      applyLobbyChatDelta(view, result);
    },
    onStatus: (state) => setLobbyChatStatus(view, state),
    onGap: (info) => setLobbyChatGap(view, info),
  });
  ONLINE.lobbyChatLink = link;
  link.start();
}

function stopLobbyChatLink() {
  if (!ONLINE.lobbyChatLink) return;
  ONLINE.lobbyChatLink.stop();
  ONLINE.lobbyChatLink = null;
}

function restartLobbyChat() {
  stopLobbyChatLink();
  const view = ONLINE.lobbyChat;
  if (view) {
    view.store.reset();
    renderLobbyChatHistory(view);
    setLobbyChatGap(view, null);
  }
  startLobbyChatLink();
}

/** Empty state copy per link state: an empty list while still syncing is not the
 *  same thing as "nobody has said anything", and saying so would be a lie. */
const LOBBY_EMPTY_COPY = {
  loading: ["正在同步大厅聊天…", "历史消息接上之后就会出现在这里。"],
  connecting: ["正在连接聊天…", "连上之后就能看到大厅消息。"],
  gap: ["正在补齐大厅聊天…", "中间漏掉的消息正在补，已经收到的会保留。"],
  retrying: ["聊天连接断开，正在重连…", "已经收到的消息会保留，恢复后继续补齐。"],
  error: ["聊天连接出错，正在重试…", "已经收到的消息会保留，稍后会自动恢复。"],
  empty: [LOBBY_EMPTY_TEXT, "输入 @ 可以叫上在线的人；长按或右键消息可以引用。"],
};

function emptyLobbyChatNode(copy = LOBBY_EMPTY_COPY.empty) {
  const box = el("div", "online-empty lobby-empty");
  const mark = el("span", "lobby-empty-mark");
  mark.setAttribute("aria-hidden", "true");
  box.appendChild(mark);
  box.appendChild(el("p", "lobby-empty-title", copy[0]));
  box.appendChild(el("p", "lobby-empty-note", copy[1]));
  return box;
}

/** Refresh an empty placeholder in place (loading -> empty, error -> empty). */
function syncLobbyChatEmpty(view) {
  if (!view || !view.empty || !view.empty.isConnected) return;
  const copy = LOBBY_EMPTY_COPY[view.linkState] || LOBBY_EMPTY_COPY.empty;
  const title = view.empty.querySelector(".lobby-empty-title");
  const note = view.empty.querySelector(".lobby-empty-note");
  if (title && title.textContent !== copy[0]) title.textContent = copy[0];
  if (note && note.textContent !== copy[1]) note.textContent = copy[1];
}

function renderLobbyChatHistory(view) {
  const scroller = view.scroller;
  scroller.textContent = "";
  view.nodes.clear();
  view.last = null;
  view.dayKey = "";
  const lines = view.store.lines();
  for (const line of lines) appendLobbyChatLine(view, line, { fresh: false });
  view.empty = lines.length ? null : emptyLobbyChatNode(LOBBY_EMPTY_COPY[view.linkState] || LOBBY_EMPTY_COPY.empty);
  if (view.empty) scroller.appendChild(view.empty);
  // 首载按阅读锚点落位：贴底读最新，向上翻着保持原位。
  scroller.scrollTop = ONLINE.lobbyScroll.atBottom ? scroller.scrollHeight : ONLINE.lobbyScroll.top;
  updateChatJump();
}

/** 按 store 的权威顺序找这一行该插在哪个已存在节点之前；末尾/找不到返回 null。 */
function chatLineBeforeNode(view, line) {
  const lines = view.store.lines();
  const at = lines.findIndex((item) => item.key === line.key);
  if (at < 0) return null;
  for (let i = at + 1; i < lines.length; i += 1) {
    const node = view.nodes.get(lines[i].key);
    if (node && node.isConnected) return node;
  }
  return null;
}

function appendLobbyChatLine(view, line, { fresh = false, before = null } = {}) {
  if (view.empty) {
    view.empty.remove();
    view.empty = null;
  }
  const scroller = view.scroller;
  const atEnd = !before;
  if (!line.pending && atEnd) {
    const day = chatDayInfo(line.ts);
    if (day && day.key !== view.dayKey) {
      view.dayKey = day.key;
      view.last = null;
      const marker = el("div", "chat-day", day.label);
      scroller.appendChild(marker);
    }
  }
  const grouped = atEnd && !line.pending && line.role !== "system" && view.last && view.last.uid === line.uid
    && line.uid && line.ts && view.last.ts && Math.abs(line.ts - view.last.ts) <= CHAT_GROUP_WINDOW_MS;
  const row = lobbyLine(line, { people: lobbyPeople(), interactive: true, isNew: fresh, store: view.store });
  if (grouped) row.classList.add("is-grouped");
  if (before) scroller.insertBefore(row, before);
  else scroller.appendChild(row);
  view.nodes.set(line.key, row);
  if (atEnd && !line.pending) {
    view.last = line;
  }
  return row;
}

function updateLobbyChatLine(view, line) {
  const old = view.nodes.get(line.key);
  if (!old) {
    appendLobbyChatLine(view, line, { fresh: false, before: chatLineBeforeNode(view, line) });
    return;
  }
  const row = lobbyLine(line, { people: lobbyPeople(), interactive: true, isNew: false, store: view.store });
  // ACK 转正后行可能换了权威顺序：按 store 重新插入，不能原地替换。
  const before = chatLineBeforeNode(view, line);
  if (before) view.scroller.insertBefore(row, before);
  else view.scroller.appendChild(row);
  old.remove();
  view.nodes.set(line.key, row);
}

function removeLobbyChatLine(view, key) {
  const node = view.nodes.get(key);
  if (!node) return;
  node.remove();
  view.nodes.delete(key);
  if (!view.nodes.size) {
    view.empty = emptyLobbyChatNode();
    view.scroller.appendChild(view.empty);
  }
}

/** 实时增量：新行按 store 的权威顺序插入；乐观行始终在尾部按发送顺序排队。 */
function applyLobbyChatDelta(view, result) {
  if (!result) return;
  let added = 0;
  for (const line of result.added || []) {
    appendLobbyChatLine(view, line, { fresh: true, before: chatLineBeforeNode(view, line) });
    added += 1;
  }
  for (const line of result.updated || []) updateLobbyChatLine(view, line);
  for (const key of result.removed || []) removeLobbyChatLine(view, key);
  if (!added) return;
  if (ONLINE.lobbyScroll.atBottom) {
    view.scroller.scrollTop = view.scroller.scrollHeight;
  } else {
    ONLINE.lobbyNewCount += added;
    view.live.textContent = added === 1 ? "有 1 条新消息" : `有 ${added} 条新消息`;
  }
  updateChatJump();
}

function lobbyChatColumn() {
  return ensureLobbyChatView().col;
}

function updateChatJump() {
  const jump = document.querySelector("#online-lobby .chat-jump");
  if (!jump) return;
  const count = ONLINE.lobbyNewCount;
  // 向上翻着就有入口：有新消息时报条数，没有新消息就只写「回到最新」，
  // 免得读完往上翻之后没有回到底部的路。
  const atBottom = ONLINE.lobbyScroll.atBottom;
  jump.classList.toggle("hidden", count <= 0 && atBottom);
  const text = jump.querySelector(".chat-jump-text");
  const label = count > 0 ? `${count} 条新消息` : "回到最新";
  if (text && text.textContent !== label) text.textContent = label;
}

/* ---------------- Lobby chat expanded (desktop stage / tablet + phone sheet) ----------------
 *
 * 复用对局页聊天窗那套「一个按钮切面板状态类」的做法，不另开弹层：
 * 面板还是同一个 DOM（#lobby-chat 不搬家），所以轮询重建后只要把状态类写回去，
 * 阅读位置和草稿就仍由 captureLobbyScroll / ONLINE.lobbyDraft 接住。
 * 状态只存在内存里（本页禁止写 storage），换服/登出随 resetOnlineChatState 归零。
 *
 * Geometry lives in CSS: desktop scales with the viewport (1280≈864 -> 1920≈1172 ->
 * 2560≈1479, capped at 1680) at 84vh height. <=1024px becomes a sheet whose height
 * follows the visual viewport, so only sheet mode writes --chat-sheet-h/-top and
 * desktop never hard-codes a height.
 */
const LOBBY_CHAT_SHEET_MQ = "(max-width: 1024px)";
const LOBBY_CHAT_BACKDROP_CLASS = "lobby-chat-backdrop";

/** 面板此刻是不是 sheet 口径（决定要不要 JS 量高度、开面板后焦点落哪）。 */
function lobbyChatSheetNarrow() {
  return typeof window.matchMedia === "function" && window.matchMedia(LOBBY_CHAT_SHEET_MQ).matches;
}

/** Touch device: do not autofocus the composer, the soft keyboard would cover it. */
function lobbyChatTouchFirst() {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

/** 当前是否真的处于「放大」：面板还在、且没被 tab 藏起来。宽窄屏都算，
 *  两边只是几何不同（CSS 断点覆盖同一套状态类）。 */
function lobbyChatSheetOn() {
  if (!ONLINE.chatExpanded) return false;
  const col = document.querySelector("#online-lobby .lobby-chat");
  return !!(col && col.isConnected && col.getClientRects().length);
}

/** 窄屏整屏面板按视觉视口取高：软键盘弹出时页面可视区变小，输入框才不会被顶出屏幕。
 *  桌面面板不写任何高度变量 —— 固定一个 visualViewport 高度会把居中面板拉变形。 */
function syncLobbyChatSheetSize() {
  const col = document.querySelector("#online-lobby .lobby-chat");
  const vv = window.visualViewport;
  if (!col) return;
  if (!vv || !col.classList.contains("is-expanded") || !lobbyChatSheetNarrow()) {
    col.style.removeProperty("--chat-sheet-h");
    col.style.removeProperty("--chat-sheet-top");
    return;
  }
  // Only write when the numbers actually changed: polling re-applies this several
  // times a second while resizing, and identical writes still dirty style.
  const h = `${Math.round(vv.height)}px`;
  const top = `${Math.round(vv.offsetTop)}px`;
  if (col.style.getPropertyValue("--chat-sheet-h") !== h) col.style.setProperty("--chat-sheet-h", h);
  if (col.style.getPropertyValue("--chat-sheet-top") !== top) col.style.setProperty("--chat-sheet-top", top);
}

/* 遮罩：放大时才存在的一个节点，点它等于「还原」。点面板正文不能关面板。
 * 关键：遮罩必须和面板在同一个层叠上下文里。app.css 给 `body > main` 设了
 * `position: relative; z-index: 1`，所以 main 是一个层叠上下文；面板
 * `.lobby-chat.is-expanded` 的 z-index:40 只在 main 内部生效。若把遮罩挂到 body，
 * 它在根层以 39 直接压过整个 main（1），点面板正文反而点到遮罩、一开就关。
 * 因此挂到 #online-lobby 所在的大厅壳 #online-hall（它不随轮询重绘被清空，
 * 也不在 #online-lobby / #lobby-chat 里）。Kira 的 .online-hall 还带
 * `isolation: isolate`，自己就是层叠上下文根——只挂 main 仍会被根层 39 压过，
 * 所以优先挂 #online-hall，没有再退回最近的 main，最后才 body。 */
let lobbyChatBackdrop = null;

function lobbyChatBackdropHost() {
  const lobby = document.querySelector("#online-lobby");
  if (!lobby) return document.body;
  const find = (selector) => (typeof lobby.closest === "function" ? lobby.closest(selector) : null);
  // 大厅壳是稳定节点：轮询只清 #online-lobby 的子节点，不重建 #online-hall。
  const hall = find("#online-hall");
  if (hall) return hall;
  return find("main") || document.body;
}

function dropLobbyChatBackdrop() {
  if (!lobbyChatBackdrop) return;
  lobbyChatBackdrop.remove();
  lobbyChatBackdrop = null;
}

function ensureLobbyChatBackdrop() {
  // 层叠上下文必须与面板相同：优先大厅壳，其次 main，最后 body。
  const host = lobbyChatBackdropHost();
  if (!host) return null;
  if (lobbyChatBackdrop && lobbyChatBackdrop.isConnected) return lobbyChatBackdrop;
  const node = el("div", LOBBY_CHAT_BACKDROP_CLASS);
  node.setAttribute("aria-hidden", "true"); // 纯装饰层：读屏不念它
  node.addEventListener("click", closeLobbyChatSheet);
  host.appendChild(node);
  lobbyChatBackdrop = node;
  return node;
}

/** 把 ONLINE.chatExpanded 落到 DOM 上：面板类 + 按钮文案 + 面板高度 + 遮罩。
 *  每次大厅重绘后都要跑一次（重绘出来的节点是新的）。 */
function applyLobbyChatSheet() {
  const on = lobbyChatSheetOn();
  if (ONLINE.chatExpanded && !on) ONLINE.chatExpanded = false; // leave tab / room takeover collapses
  // Lock before the panel becomes fixed: fixed takes it out of flow, .hub gets
  // shorter and the browser clamps scrollTop to 0, so read it first. Unlock only
  // after the class is removed.
  if (on) setLobbyChatScrollLock(true);
  const col = document.querySelector("#online-lobby .lobby-chat");
  if (col) {
    col.classList.toggle("is-expanded", on);
    // 放大态视觉上就是模态：读屏按对话框播报（可见标题同时是对话框名字），Tab 由
    // 列上的 keydown 围栏，背景不会被 Tab 进去按 Enter。
    if (on) {
      col.setAttribute("role", "dialog");
      col.setAttribute("aria-modal", "true");
      // The visible title is the dialog's name too, so screen readers announce the
      // same words sighted users see (aria-label stays as the compact fallback).
      col.setAttribute("aria-labelledby", "lobby-chat-title");
    } else {
      col.removeAttribute("role");
      col.removeAttribute("aria-modal");
      col.removeAttribute("aria-labelledby");
    }
  }
  const view = ONLINE.lobbyChat;
  const hintText = on
    ? (lobbyChatTouchFirst() ? LOBBY_CHAT_HINT.expandedTouch : LOBBY_CHAT_HINT.expanded)
    : LOBBY_CHAT_HINT.compact;
  if (view && view.hint && view.hint.textContent !== hintText) view.hint.textContent = hintText;
  syncLobbyChatHead(view);
  if (!on) setLobbyChatScrollLock(false);
  const btn = document.querySelector("#lobby-chat-expand");
  if (btn) {
    const label = on ? "还原聊天窗口" : "放大聊天窗口";
    btn.textContent = on ? "还原" : "放大";
    btn.title = on ? `${label}（Esc）` : label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-expanded", String(on));
  }
  syncLobbyChatSheetSize();
  if (on) ensureLobbyChatBackdrop();
  else dropLobbyChatBackdrop();
}

/** 打开后把焦点送进输入框 —— 放大本来就是为了说话。
 *  sheet 口径或触屏不抢焦点：一按就弹软键盘会盖掉半屏，那里保持按钮焦点更顺手。 */
function focusLobbyChatComposer() {
  const input = document.querySelector("#online-lobby .lobby-chat .compose-input");
  if (!input || input.disabled) return false;
  input.focus({ preventScroll: true });
  return true;
}

function focusLobbyChatButton() {
  const btn = document.querySelector("#lobby-chat-expand");
  if (btn) btn.focus({ preventScroll: true });
}

function openLobbyChatSheet() {
  ONLINE.chatExpanded = true;
  applyLobbyChatSheet();
  // 贴底阅读时放大后仍停在最新一条；向上翻着的保持原位（不改阅读位置）。
  const box = document.querySelector("#online-lobby #lobby-chat");
  if (box && ONLINE.lobbyScroll.atBottom) box.scrollTop = box.scrollHeight;
  if (!ONLINE.chatExpanded) return; // 面板已经不在了（切走/被房间接管）
  const pointerFine = !lobbyChatSheetNarrow() && !lobbyChatTouchFirst();
  if (!pointerFine || !focusLobbyChatComposer()) focusLobbyChatButton();
}

/** 还原：Esc、点遮罩、再点按钮都走这里，焦点还回按钮。 */
function closeLobbyChatSheet() {
  if (!ONLINE.chatExpanded) return;
  ONLINE.chatExpanded = false;
  applyLobbyChatSheet();
  focusLobbyChatButton();
}

function toggleLobbyChatSheet() {
  if (ONLINE.chatExpanded) closeLobbyChatSheet();
  else openLobbyChatSheet();
}

/** 只在启动时绑一次：监听只做「已展开时同步高度」，没展开直接返回，开销可忽略。 */
function bindLobbyChatSheet() {
  const vv = window.visualViewport;
  if (vv) {
    const sync = () => { if (ONLINE.chatExpanded) syncLobbyChatSheetSize(); };
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
  }
  if (typeof window.matchMedia !== "function") return;
  const mq = window.matchMedia(LOBBY_CHAT_SHEET_MQ);
  const onWidth = () => { if (ONLINE.chatExpanded) applyLobbyChatSheet(); };
  if (typeof mq.addEventListener === "function") mq.addEventListener("change", onWidth);
  else if (typeof mq.addListener === "function") mq.addListener(onWidth);
  // 面板会被轮询重建，按键只能绑在 document 上：绑在列节点时，重建后焦点落回
  // body，Esc/Tab 都收不到，模态语义（role=dialog + aria-modal）就破了。
  // 输入框自己拦掉的 Esc（关 @ 候选）已经 preventDefault，不再顺手关面板。
  document.addEventListener("keydown", (e) => {
    if (!ONLINE.chatExpanded) return;
    if (e.key === "Escape") {
      if (e.defaultPrevented) return;
      e.preventDefault();
      closeLobbyChatSheet();
      return;
    }
    if (e.key !== "Tab") return;
    const col = document.querySelector("#online-lobby .lobby-chat");
    if (!col) return;
    const items = [...col.querySelectorAll(
      "button, input, textarea, select, a[href], [tabindex]:not([tabindex='-1'])",
    )].filter((node) => !node.disabled && node.getClientRects().length);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    // 焦点已被重绘甩到面板外：先拉回面板，Tab 不会再掉进背景的「加入」按钮。
    if (!col.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
      return;
    }
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

function onComposerKey(e, input) {
  if (ONLINE.lobbyMention) {
    const rows = Array.from(document.querySelectorAll("#mention-pop .mention-item"));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      ONLINE.lobbyMention.index = (ONLINE.lobbyMention.index + dir + rows.length) % Math.max(rows.length, 1);
      highlightMention();
      return;
    }
    if ((e.key === "Enter" || e.key === "Tab") && rows.length) {
      e.preventDefault();
      pickMentionByIndex(input, ONLINE.lobbyMention.index);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMentionPop();
      return;
    }
  }
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 22) {
    e.preventDefault();
    sendLobbyChat(input);
    return;
  }
  if (e.key === "Backspace" && !input.value && ONLINE.lobbyMentions.length) {
    ++lobbyComposeRevision;
    ONLINE.lobbyMentions = ONLINE.lobbyMentions.slice(0, -1);
    syncLobbyChatComposer();
    renderOnline();
  }
}

/** 输入 @ 时按 token 打开候选；候选只来自在线名单（服务端会按在线/成员校验）。 */
function onComposerInput(input) {
  const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
  const before = input.value.slice(0, caret);
  const match = before.match(/(?:^|[\s])@([^\s@]*)$/);
  if (!match) { closeMentionPop(); return; }
  openMentionPop(input, match[1]);
}

function openMentionPop(input, query) {
  const anchor = input.getBoundingClientRect();
  ONLINE.lobbyMention = {
    anchor: { left: anchor.left, top: anchor.top, width: anchor.width, bottom: anchor.bottom },
    query: String(query || ""),
    index: 0,
  };
  renderMentionPop();
}

function closeMentionPop() {
  const open = ONLINE.lobbyMention;
  ONLINE.lobbyMention = null;
  const pop = document.getElementById("mention-pop");
  if (pop) pop.remove();
  if (open) flushDeferredOnlineRender();
}

function mentionCandidates(query) {
  const people = lobbyPeople();
  const q = String(query || "").trim().toLowerCase();
  const collisions = sharedDisplayNames(people);
  return people
    .filter((person) => {
      if (!q) return true;
      return String(person.display || "").toLowerCase().includes(q)
        || shortUid(person.identity_id).toLowerCase().includes(q);
    })
    .map((person) => ({ person, label: personLabel(person, collisions) }));
}

function renderMentionPop() {
  const state = ONLINE.lobbyMention;
  if (!state) return;
  let pop = document.getElementById("mention-pop");
  if (!pop) {
    pop = el("div", "mention-pop");
    pop.id = "mention-pop";
    pop.setAttribute("role", "listbox");
    pop.setAttribute("aria-label", "@ 提到");
    document.body.appendChild(pop);
  }
  pop.textContent = "";
  const items = mentionCandidates(state.query);
  state.items = items; // 键盘选择与当前显示一致，即使后台轮询已更新花名册。
  if (!items.length) {
    pop.appendChild(el("p", "mention-empty", "没有匹配的在线玩家"));
  } else {
    state.index = Math.min(state.index, items.length - 1);
    items.forEach((item, index) => {
      const btn = el("button", `mention-item${index === state.index ? " is-active" : ""}`);
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", index === state.index ? "true" : "false");
      const av = avatarNode(item.person);
      av.classList.add("is-inline");
      btn.appendChild(av);
      btn.appendChild(el("span", "mention-name", item.label));
      btn.appendChild(el("span", `online-role ${item.person.kind === "agent" ? "is-agent" : "is-human"}`, profileLabel(item.person.kind)));
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => pickMention(item.person));
      pop.appendChild(btn);
    });
  }
  pop.style.left = `${Math.max(8, Math.min(state.anchor.left, window.innerWidth - 288))}px`;
  pop.style.top = `${Math.max(8, state.anchor.top - pop.offsetHeight - 8)}px`;
}

function highlightMention() {
  const pop = document.getElementById("mention-pop");
  if (!pop || !ONLINE.lobbyMention) return;
  Array.from(pop.querySelectorAll(".mention-item")).forEach((node, index) => {
    const on = index === ONLINE.lobbyMention.index;
    node.classList.toggle("is-active", on);
    node.setAttribute("aria-selected", on ? "true" : "false");
  });
}

function pickMentionByIndex(input, index) {
  const item = ONLINE.lobbyMention?.items?.[index];
  if (item) pickMention(item.person, input);
}

function pickMention(person, input = document.querySelector("#online-lobby .compose-input")) {
  if (!person || !person.identity_id) return;
  ++lobbyComposeRevision;
  if (!ONLINE.lobbyMentions.some((m) => m.identity_id === person.identity_id)) {
    ONLINE.lobbyMentions.push({ identity_id: person.identity_id, display: person.display, kind: person.kind });
  }
  if (input) {
    const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, caret);
    const after = input.value.slice(caret);
    // 正文只插原名（正文胶囊按 display 匹配）；消歧用的 UID 短尾只出现在候选与 chip 上。
    const replaced = before.replace(/@([^\s@]*)$/, () => `@${person.display} `);
    input.value = replaced + after;
    ONLINE.lobbyDraft = input.value;
    const pos = replaced.length;
    input.focus();
    input.setSelectionRange(pos, pos);
  }
  closeMentionPop();
  syncLobbyChatComposer();
  renderOnline();
  const next = document.querySelector("#online-lobby .compose-input");
  if (next) next.focus();
}

/* ---------------- 消息菜单（右键 / 长按 / 键盘） ---------------- */

function bindLineActions(row, line) {
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    // 触屏长按已经开过这行的菜单时，浏览器随后补的 contextmenu 不再重开。
    if (ONLINE.lobbyMenu && ONLINE.lobbyMenu.row === row) return;
    openChatMenu(row, line, e.clientX, e.clientY);
  });
  row.addEventListener("keydown", (e) => {
    // 引用块/「⋯」自己处理 Enter；不在这里再触发一次菜单。
    if (e.target !== row) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const rect = row.getBoundingClientRect();
      openChatMenu(row, line, rect.left + 12, rect.top + 16);
      return;
    }
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const rect = row.getBoundingClientRect();
      openChatMenu(row, line, rect.left + 12, rect.top + 16);
    }
  });
  let timer = 0;
  let origin = null;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = 0; } origin = null; };
  row.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    origin = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      timer = 0;
      if (origin) openChatMenu(row, line, origin.x, origin.y);
      origin = null;
    }, 480);
  });
  row.addEventListener("pointermove", (e) => {
    if (!origin) return;
    if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 8) cancel();
  });
  row.addEventListener("pointerup", cancel);
  row.addEventListener("pointercancel", cancel);
  row.addEventListener("pointerleave", cancel);
}

function closeChatMenu({ restoreFocus = false } = {}) {
  const open = ONLINE.lobbyMenu;
  ONLINE.lobbyMenu = null;
  const menu = document.getElementById("chat-menu");
  if (menu) menu.remove();
  if (open && typeof open.cleanup === "function") open.cleanup();
  if (restoreFocus && open && open.row && open.row.isConnected) open.row.focus({ preventScroll: true });
  if (open) flushDeferredOnlineRender();
}

function openChatMenu(row, line, x, y) {
  closeChatMenu();
  const items = [
    {
      label: "引用回复",
      onPick: () => {
        // 没有 msg_id 的旧行无法被权威复核，宁可不发假引用。
        if (!line.msgId) { toast("这条消息来自旧版本，暂不支持引用", "error"); return; }
        ++lobbyComposeRevision;
        ONLINE.lobbyReply = {
          msgId: line.msgId,
          // 引用只带 msg_id；这里只是输入区的本地预览，真值以行内摘录为准。
          excerpt: line.text || lobbyMediaLabel(line),
          sender: line.sender,
        };
        syncLobbyChatComposer();
        renderOnline();
        focusLobbyComposer();
      },
    },
    {
      label: "@ 提到",
      onPick: () => {
        const input = focusLobbyComposer();
        if (!input) return;
        const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
        const needsSpace = caret > 0 && !/\s$/.test(input.value.slice(0, caret));
        ++lobbyComposeRevision;
        input.value = `${input.value.slice(0, caret)}${needsSpace ? " " : ""}@${input.value.slice(caret)}`;
        ONLINE.lobbyDraft = input.value;
        const pos = caret + (needsSpace ? 1 : 0) + 1;
        input.setSelectionRange(pos, pos);
        openMentionPop(input, "");
      },
    },
  ];
  // 纯附件行没有可复制的正文：不摆一个点了没反应的菜单项。
  if (line.text) {
    items.push({
      label: "复制文本",
      onPick: () => copyText(line.text),
    });
  }
  const menu = el("div", "chat-menu");
  menu.id = "chat-menu";
  menu.setAttribute("role", "menu");
  menu.tabIndex = -1;
  items.forEach((item, index) => {
    const btn = el("button", `chat-menu-item${index === 0 ? " is-first" : ""}`, item.label);
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    btn.addEventListener("click", () => { closeChatMenu(); item.onPick(); });
    menu.appendChild(btn);
  });
  document.body.appendChild(menu);
  const anchorX = x;
  const anchorY = y;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;

  const onKey = (e) => {
    const nodes = Array.from(menu.querySelectorAll(".chat-menu-item"));
    const at = nodes.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); closeChatMenu({ restoreFocus: true }); }
    else if (e.key === "ArrowDown") { e.preventDefault(); nodes[(at + 1) % nodes.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); nodes[(at - 1 + nodes.length) % nodes.length]?.focus(); }
  };
  const onOutside = (e) => { if (!menu.contains(e.target)) closeChatMenu(); };
  // 菜单是 fixed 定位：滚动、行重绘、视口尺寸变化都不该把它关掉，
  // 只按原始落点重新夹紧一次；离开大厅的状态变化也会收起菜单。
  const place = (atX, atY) => {
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(atX, window.innerWidth - box.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(atY, window.innerHeight - box.height - 8))}px`;
  };
  const onResize = () => place(anchorX, anchorY);
  const cleanup = () => {
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
  };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", onResize);
  ONLINE.lobbyMenu = { msgId: line.msgId, row, cleanup };
  menu.focus({ preventScroll: true });
  const first = menu.querySelector(".chat-menu-item");
  if (first) first.focus({ preventScroll: true });
}

async function copyText(text) {
  const value = String(text || "");
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      toast("已复制", "ok");
      return;
    }
  } catch { /* 落到 execCommand 兜底 */ }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try { document.execCommand("copy"); } catch { /* 忽略 */ }
  area.remove();
}

function focusLobbyComposer() {
  const input = document.querySelector("#online-lobby .compose-input");
  if (!input || input.disabled) return null;
  input.focus({ preventScroll: true });
  return input;
}

/** 发送大厅聊天：没引用/@ 时载荷与历史逐字节相同；失败把草稿/引用/@ 一起放回。 */
async function sendLobbyChat(input) {
  const liveInput = document.querySelector("#online-lobby .compose-input");
  if (liveInput && input !== liveInput) return;
  const text = String((ONLINE.lobbyDraft || (input && input.value) || "")).trim();
  if (!text || !ONLINE.data || !ONLINE.data.writable) return;
  // 候选期间离线的人先剔掉，别把可预期的 400 甩给用户。
  const roster = lobbyPeople();
  const online = new Set(roster.map((p) => p.identity_id));
  const dropped = ONLINE.lobbyMentions.filter((m) => !online.has(m.identity_id));
  const picked = ONLINE.lobbyMentions.filter((m) => online.has(m.identity_id));
  // 解析必须用**完整名册**：先剔掉已挑选的人会让重名/重尾的歧义凭空消失，
  // @ 同名的人反而被解析到另一位、白白多 ping 一个人。名额放到合并阶段再算。
  const pickedIds = new Set(picked.map((m) => m.identity_id));
  const typed = resolveTypedMentions(text, roster)
    .filter((m) => !pickedIds.has(m.identity_id))
    .slice(0, Math.max(0, MAX_CHAT_MENTIONS - picked.length));
  const mentions = [...picked, ...typed];
  if (dropped.length) toast("有人已离开大厅，已移除对应的 @", "error");
  const quote = ONLINE.lobbyReply;
  const payload = chatPayload({ text, mentions });
  // 引用只上行 msg_id：目标是否存在由服务端忽略，本地按 msg_id 解析。
  if (quote && quote.msgId) payload.quote = { msg_id: quote.msgId };
  const rid = newRid();
  const view = ONLINE.lobbyChat;
  const me = ONLINE.data.profiles && ONLINE.data.profiles.human;
  if (view) {
    const pending = view.store.send({
      rid, text, sender: (me && me.display) || "", uid: (me && me.identity_id) || "",
    });
    if (pending) {
      appendLobbyChatLine(view, pending, { fresh: true, before: chatLineBeforeNode(view, pending) });
      if (ONLINE.lobbyScroll.atBottom) view.scroller.scrollTop = view.scroller.scrollHeight;
    }
  }
  const session = onlineSession;
  const revision = ++lobbyComposeRevision;
  if (input) input.value = "";
  ONLINE.lobbyDraft = "";
  ONLINE.lobbyReply = null;
  ONLINE.lobbyMentions = [];
  closeMentionPop();
  closeChatMenu();
  syncLobbyChatComposer(view);
  renderOnline();
  const result = await onlineCommand(ONLINE_COMMAND.lobbyChat, { payload, rid });
  if (result.ok && !(result.data && result.data.applied === false)) {
    const msgId = ackMsgId(result.data, rid);
    if (view && msgId) applyLobbyChatDelta(view, view.store.ack(rid, msgId));
    return;
  }
  if (view) applyLobbyChatDelta(view, view.store.fail(rid));
  if (session === onlineSession && revision === lobbyComposeRevision) {
    // 输入框可能已被轮询换掉：只恢复当前会话中尚未被编辑的草稿。
    ONLINE.lobbyDraft = text;
    ONLINE.lobbyReply = quote;
    // 失败只恢复选择器挑出来的 @；手打的 @ 仍在正文里，不额外变 chip。
    ONLINE.lobbyMentions = picked;
    restoreComposerText("#online-lobby", text);
    syncLobbyChatComposer(view);
    renderOnline();
  }
}

function renderProfiles() {
  const slot = $("online-profiles");
  if (!slot || !ONLINE.data) return;
  const profiles = ONLINE.data.profiles;
  const key = JSON.stringify([
    profiles.human, profiles.agent, ONLINE.data.writable,
    ONLINE.data.connected, ONLINE.avatarPublish, profilesShareName(profiles),
  ]);
  if (key === ONLINE.profilesKey && slot.firstChild) {
    retryFailedAvatars(slot);
    return;
  }
  ONLINE.profilesKey = key;
  slot.textContent = "";
  for (const [kind, person] of [["human", profiles.human], ["agent", profiles.agent]]) {
    if (person) {
      slot.appendChild(personRow(person, { editable: ONLINE.data.writable, you: kind === "human" }));
      // 主 AI 的头像可以主动发布到权威：只在已连接时露出入口，
      // 单独占一行，确认文案与两个按钮不被档案行挤窄。
      if (kind === "agent" && ONLINE.data.connected) slot.appendChild(agentAvatarPublish(kind, person));
    } else {
      const row = el("div", "online-person is-empty");
      row.appendChild(el("span", "online-empty", `${profileLabel(kind)}：未登记`));
      slot.appendChild(row);
    }
  }
  if (profilesShareName(profiles)) {
    slot.appendChild(el("p", "identity-note", "两个昵称一样，按右边的角色标签区分。"));
  }
}

/**
 * 「发布本机人设头像」：把当前 Kira 人设参考图作为主 AI 在权威上的公开头像。
 * 只认用户显式确认（两步）；不自动上传，也不提供清除入口。
 * 已有线上头像会被替换——确认文案里讲清楚，外观对所有在线玩家可见。
 */
function agentAvatarPublish(kind, person) {
  const state = ONLINE.avatarPublish;
  const box = el("div", "avatar-publish");
  if (state.error) {
    const err = el("p", "id-err avatar-publish-err", state.error);
    err.setAttribute("role", "alert");
    box.appendChild(err);
  }
  if (!state.confirm) {
    const open = el("button", "btn ghost sm avatar-publish-open", "发布本机人设头像");
    open.type = "button";
    open.id = "online-agent-avatar";
    open.disabled = state.busy || !ONLINE.data || !ONLINE.data.writable;
    open.title = "把当前 Kira 人设头像发布到在线大厅（对所有人可见）";
    open.addEventListener("click", () => {
      ONLINE.avatarPublish = { confirm: true, busy: false, error: "" };
      renderOnline();
    });
    box.appendChild(open);
    return box;
  }
  const note = el("p", "avatar-publish-note",
    "这张头像会公开显示在在线大厅，并替换这台服务器上主 AI 现在用的头像。");
  note.id = "online-agent-avatar-note";
  box.appendChild(note);
  const actions = el("div", "online-name-actions");
  const yes = el("button", "btn primary sm", state.busy ? "发布中…" : "确认发布");
  yes.type = "button";
  yes.id = "online-agent-avatar-confirm";
  yes.setAttribute("aria-describedby", "online-agent-avatar-note");
  yes.disabled = state.busy || !ONLINE.data || !ONLINE.data.writable;
  yes.addEventListener("click", () => publishAgentAvatar());
  const no = el("button", "btn ghost sm", "取消");
  no.type = "button";
  no.id = "online-agent-avatar-cancel";
  no.disabled = state.busy;
  no.addEventListener("click", () => {
    ONLINE.avatarPublish = { confirm: false, busy: false, error: "" };
    renderOnline();
  });
  actions.appendChild(yes);
  actions.appendChild(no);
  box.appendChild(actions);
  return box;
}

async function publishAgentAvatar() {
  if (ONLINE.avatarPublish.busy) return;
  const session = onlineSession;
  ONLINE.avatarPublish = { confirm: true, busy: true, error: "" };
  renderOnline();
  try {
    const data = await hostApi("/online/profile", {
      method: "POST",
      body: { kind: "agent", local_avatar: true },
    });
    if (session !== onlineSession) return;
    // 后端回的是该身份的 profile（不是整份状态）：先就地更新，再拉一次权威状态。
    const agent = ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.agent;
    if (data && typeof data === "object" && data.avatar_url && agent) {
      agent.avatar_url = data.avatar_url;
    }
    ONLINE.avatarPublish = { confirm: false, busy: false, error: "" };
    toast("已发布本机人设头像（在线大厅可见）", "ok");
    renderOnline();
    await loadOnline({ quiet: true });
  } catch (err) {
    if (session !== onlineSession) return;
    const code = String((err && err.code) || "");
    const message = code === "local_avatar_unavailable"
      ? "当前 Kira 人设没有可用的头像。"
      : onlineErrorText(err);
    ONLINE.avatarPublish = { confirm: true, busy: false, error: message };
    renderOnline();
  }
}

/* ---------------- 大厅三块：在线玩家 / 房间 / 聊天 ----------------
 * 每块自带标题 + 计数 + 自己的滚动容器与空状态，桌面三列、窄屏单列。
 * 沿用宿主语言（天蓝/粉紫、软拟物卡片），不做 Discord 的深灰频道皮肤。
 */

function blockHead(title, count, hint) {
  const head = el("header", "block-head");
  head.appendChild(el("h3", null, title));
  if (count != null) head.appendChild(el("span", "chip block-count", String(count)));
  if (hint) head.appendChild(el("span", "block-hint", hint));
  return head;
}

function blockEmpty(title, note) {
  const box = el("div", "block-empty");
  box.appendChild(el("p", "block-empty-title", title));
  if (note) box.appendChild(el("p", "block-empty-note", note));
  return box;
}

/** Lobby roster/rooms signature. Any visible field change must produce a new key;
 * chat is deliberately absent (it has its own incremental DOM and WS link). */
function lobbyBlocksKey(roster, rooms) {
  const data = ONLINE.data || {};
  return JSON.stringify([
    roster.map((person) => [
      person.identity_id, person.kind, person.display, person.avatar_url, person.client_family,
      // The roster watch button must appear/disappear/relabel with the room it points at.
      person.activity ? [person.activity.room_id, person.activity.kind, person.activity.status] : null,
    ]),
    rooms.map((card) => [
      card.id, card.title, card.kind, card.status, card.visibility,
      card.count, card.capacity, card.host, card.joinable ? 1 : 0,
    ]),
    data.agentRoom, data.room ? data.room.id : "", data.room ? data.room.seat : null,
    data.spectatorRoom ? data.spectatorRoom.id : "", data.installationSeatedRooms,
    data.profiles?.human?.identity_id, data.profiles?.agent?.identity_id,
    data.writable, ONLINE.selectedUid, ONLINE.selectedRoom,
    ONLINE.pairedJoinRoom, ONLINE.agentControlBusy, ONLINE.spectatorBusy,
    capability("spectate"), capability("agentControl"),
  ]);
}

function renderLobbyBlocks(slot, lobby) {
  const key = lobbyBlocksKey(lobby.roster, lobby.rooms);
  const chatColumn = ONLINE.lobbyChat ? ONLINE.lobbyChat.col : null;
  const oldRoster = slot.querySelector(".roster-block");
  const oldRooms = slot.querySelector(".rooms-block");
  if (key !== ONLINE.lobbyBlocksKey || !oldRoster || !oldRooms) {
    ONLINE.lobbyBlocksKey = key;
    // Replace only the two content blocks. The chat column is a resident node:
    // never move or clear it, so scroll, focus and running animations stay put.
    const nextRoster = rosterBlock(lobby.roster);
    const nextRooms = roomsBlock(lobby);
    if (oldRoster) oldRoster.replaceWith(nextRoster);
    else slot.appendChild(nextRoster);
    if (oldRooms) oldRooms.replaceWith(nextRooms);
    else slot.appendChild(nextRooms);
  } else {
    retryFailedAvatars(oldRoster);
  }
  if (!chatColumn) {
    slot.appendChild(lobbyChatColumn());
  } else if (chatColumn.parentNode !== slot) {
    slot.appendChild(chatColumn);
  }
  // 重绘出来的节点是新的：把「放大」状态和面板高度补回去。
  applyLobbyChatSheet();
  startLobbyChatLink();
  syncOnlineTab();
}

function rosterBlock(roster) {
  const sec = el("section", "hall-block roster-block");
  sec.setAttribute("aria-label", "在线成员");
  sec.appendChild(blockHead("在线成员", roster.length));
  const body = el("div", "block-body");
  if (!roster.length) {
    body.appendChild(blockEmpty("大厅里还没有别人", "连上之后，其他人的名字会出现在这里。"));
  } else {
    const list = el("div", "roster-list");
    for (const person of roster) list.appendChild(rosterRow(person));
    body.appendChild(list);
  }
  sec.appendChild(body);
  return sec;
}

/** 本机 AI 是否正坐在这间房里（等待/进行中/准备中）。 */
function ownAgentSeatRoom(roomId) {
  const agent = ONLINE.data && ONLINE.data.agentRoom;
  if (!agent || agent.id !== roomId) return null;
  return ["waiting", "playing", "starting"].includes(agent.status) ? agent : null;
}

function rosterRow(person) {
  const row = el("div", "roster-row");
  row.dataset.uid = person.identity_id || "";
  row.dataset.kind = person.kind || "human";
  if (ONLINE.selectedUid === person.identity_id) row.classList.add("is-selected");

  // Mentioning stays the row's main action, on a real button: the watch status
  // must not be nested inside another interactive control, or keyboard/screen
  // readers would merge the two actions.
  const main = el("button", "roster-main");
  main.type = "button";
  main.setAttribute("aria-label", `提到 ${person.display}`);
  main.appendChild(avatarNode(person, { you: isLocalHuman(person) }));
  const who = el("div", "roster-who");
  who.appendChild(personNameRow(person));
  const sub = [];
  if (person.client_family) sub.push(person.client_family);
  if (sub.length) who.appendChild(el("span", null, sub.join(" · ")));
  main.appendChild(who);
  const mention = () => mentionFromRoster(person);
  main.addEventListener("click", () => { ONLINE.selectedUid = person.identity_id; mention(); });

  row.appendChild(main);
  const tail = el("div", "roster-tail");
  // 观战入口只复用既有 spectateRoom(roomId)：没有第二条订阅/错误/退出流程。
  const activity = rosterActivityButton(person, {
    online: ONLINE,
    capability,
    ownAgentRoom: ownAgentSeatRoom,
    gameName: (kind) => GAME_NAMES[kind],
    onWatch: (roomId) => spectateRoom(roomId),
  });
  if (activity) tail.appendChild(activity);
  tail.appendChild(el("span", "online-role", profileLabel(person.kind)));
  row.appendChild(tail);
  // Row padding and the role chip still mention like before; the real buttons
  // each handle their own action.
  row.addEventListener("click", (event) => {
    if (event.target.closest && event.target.closest(".roster-main, .roster-activity")) return;
    ONLINE.selectedUid = person.identity_id;
    mention();
  });
  return row;
}

function mentionFromRoster(person) {
  if (!ONLINE.data || !ONLINE.data.writable || !person?.identity_id) return;
  ++lobbyComposeRevision;
  if (!ONLINE.lobbyMentions.some((m) => m.identity_id === person.identity_id)) {
    ONLINE.lobbyMentions.push({ identity_id: person.identity_id, display: person.display, kind: person.kind });
  }
  const input = document.querySelector("#online-lobby .compose-input");
  if (input) {
    const prefix = input.value && !/\s$/.test(input.value) ? " " : "";
    input.value = `${input.value}${prefix}@${person.display} `;
    ONLINE.lobbyDraft = input.value;
  }
  syncLobbyChatComposer();
  renderOnline();
  focusLobbyComposer();
}

function roomsBlock(lobby) {
  const cards = lobby.rooms;
  const sec = el("section", "hall-block rooms-block");
  sec.setAttribute("aria-label", "房间列表");
  sec.appendChild(blockHead("房间", cards.length, "公开房可直接加入"));
  const body = el("div", "block-body");
  const list = el("div", "room-list");
  const agentRoom = ONLINE.data.agentRoom;
  if (agentRoom && agentRoom.status === "waiting" && !cards.some((card) => card.id === agentRoom.id)) {
    list.appendChild(agentRoomCard(agentRoom));
  }
  for (const card of cards) list.appendChild(roomCard(card));
  if (!list.childNodes.length) {
    body.appendChild(blockEmpty("还没有等待中的房间", "点右上角「创建房间」开一间，或等别人开桌。"));
  } else {
    body.appendChild(list);
  }
  sec.appendChild(body);
  return sec;
}

function agentRoomCard(info) {
  const card = el("div", "room-card is-agent");
  card.dataset.room = info.id;
  const main = el("div", "room-main");
  main.appendChild(el("b", "room-title", `AI 队友开的桌 · ${GAME_NAMES[info.kind] || info.kind || "房间"}`));
  const meta = el("div", "room-meta");
  for (const bit of [roomStatusText(info.status), info.ready ? "已准备" : "未准备", info.owned ? "AI 是房主" : "AI 已入席"]) {
    if (bit) meta.appendChild(el("span", "chip room-chip", bit));
  }
  main.appendChild(meta);
  card.appendChild(main);
  // 等待中的 AI 房同样是「加入游戏」（follower 订阅），不是观战。
  if (!ONLINE.data.room && !ONLINE.data.spectatorRoom) {
    const actions = el("div", "room-actions");
    actions.appendChild(roomAction("加入游戏", "primary", `online-agentcard-join-${info.id}`,
      () => joinPairedRoom(info.id), { disabled: ONLINE.pairedJoinRoom === info.id }));
    card.appendChild(actions);
  }
  return card;
}

function roomCard(card) {
  const seats = card.capacity ? `${card.count}/${card.capacity} 人` : card.count ? `${card.count} 人` : "";
  const playable = boardSupport(card.kind);
  const box = el("div", "room-card");
  box.dataset.room = card.id;
  box.tabIndex = 0;
  box.setAttribute("role", "listitem");
  box.setAttribute("aria-label", `${roomTitle(card)}，${roomStatusText(card.status)}`);
  if (ONLINE.selectedRoom === card.id) { box.classList.add("is-selected"); box.setAttribute("aria-current", "true"); }
  if (!playable) box.classList.add("is-unsupported");

  const main = el("div", "room-main");
  main.appendChild(el("b", "room-title", roomTitle(card)));
  const meta = el("div", "room-meta");
  const bits = [roomStatusText(card.status), seats];
  if (card.visibility === "unlisted") bits.push("非公开");
  if (!playable) bits.push("网页棋盘未接入");
  for (const bit of bits.filter(Boolean)) meta.appendChild(el("span", "chip room-chip", bit));
  main.appendChild(meta);
  box.appendChild(main);

  const actions = el("div", "room-actions");
// 本安装已在这桌占席：另一身份（人类/AI）的加入入口收起，只保留对应入口。
  // AI 在席不等于「不能加入」：本方玩家走「加入游戏」订阅同一席，不占第二席。
  const conflict = seatedConflict(card.id);
  const paired = pairedAgentRoom(card.id);
  if (conflict) {
    const chip = el("span", "chip room-chip is-seated", conflict === "agent" ? "AI 已占席" : "已占席");
    chip.title = seatedConflictNote(conflict);
    meta.appendChild(chip);
  }
const pairedLive = paired && ["waiting", "starting", "playing"].includes(card.status);
  if (playable && pairedLive && !ONLINE.data.room && !ONLINE.data.spectatorRoom) {
    actions.appendChild(roomAction("加入游戏", "primary", `online-paired-join-${card.id}`,
      () => joinPairedRoom(card.id), { disabled: ONLINE.pairedJoinRoom === card.id }));
  }
  if (playable && card.joinable && !paired && conflict !== "agent" && conflict !== "installation") {
    actions.appendChild(roomAction("加入", "primary", `online-join-${card.id}`, () => joinOnlineRoom(card.id)));
  }
  // Waiting rooms are observable too (paired-human seat transfer happens there);
  // an AI-seated room never sends its own player to spectate.
  if (playable && !pairedLive && capability("spectate")
    && ["waiting", "playing", "settled"].includes(card.status) && !ONLINE.data.room) {
    actions.appendChild(roomAction("观战", "ghost", `online-watch-${card.id}`, () => spectateRoom(card.id),
      { disabled: ONLINE.spectatorBusy }));
  }
  if (playable && card.joinable && ONLINE.data.agentRoom === null && !ONLINE.data.room
    && !paired && conflict !== "human" && conflict !== "installation") {
    actions.appendChild(roomAction("让 AI 加入", "ghost", `online-agent-join-${card.id}`,
      () => agentControl("join", { room: card.id }), { disabled: ONLINE.agentControlBusy === "join" }));
  }
  if (actions.childNodes.length) box.appendChild(actions);

  const select = () => {
    ONLINE.selectedRoom = ONLINE.selectedRoom === card.id ? "" : card.id;
    renderOnline();
  };
  box.addEventListener("click", (e) => { if (!e.target.closest(".btn")) select(); });
  box.addEventListener("keydown", (e) => {
    if (e.target !== box) return;
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(); }
  });
  return box;
}

function roomAction(label, kind, id, onClick, { className = "", disabled = false } = {}) {
  const btn = el("button", `btn ${kind} sm ${className}`.trim(), label);
  btn.type = "button";
  if (id) btn.id = id;
  btn.disabled = !ONLINE.data || !ONLINE.data.writable || disabled;
  btn.addEventListener("click", (e) => { e.stopPropagation(); onClick(btn); });
  return btn;
}

/* ---------------- 视图切换：本地棋桌 / 在线大厅 ---------------- */

const HUB_TABS = { local: "tab-local", online: "tab-online" };
const HUB_PANELS = { local: "panel-local", online: "panel-online" };

function showHubTab(name, { focus = false } = {}) {
  const next = name === "online" ? "online" : "local";
  for (const key of ["local", "online"]) {
    const btn = $(HUB_TABS[key]);
    const panel = $(HUB_PANELS[key]);
    if (!btn || !panel) continue;
    const on = key === next;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
    panel.classList.toggle("hidden", !on);
    if (on && focus) btn.focus({ preventScroll: true });
  }
  const inner = document.querySelector(".hub-inner");
  if (inner) inner.classList.toggle("is-online", next === "online");
  if (next === "online") {
    renderOnline();
    loadOnline({ quiet: true });
  } else {
    closeChatMenu();
    closeMentionPop();
    // 回到本地视图时收起整屏群聊：面板藏起来后不该留着「已放大」的状态。
    ONLINE.chatExpanded = false;
    applyLobbyChatSheet();
  }
}

function syncOnlineTab() {
  const chip = $("tab-online-count");
  if (chip) {
    const data = ONLINE.data;
    const online = data && data.connected && data.lobby ? data.lobby.roster.length : 0;
    chip.textContent = online ? String(online) : "";
    chip.classList.toggle("hidden", !online);
  }
  const prompt = $("online-connect-prompt");
  if (prompt) {
    const data = ONLINE.data;
    const connected = !!(data && data.connected);
    const registered = !!(data && data.configured);
    const active = !!(data && data.active);
    // Saved credentials but temporarily offline: hide members/rooms/chat and
    // leave only the 「上线」 path. Unconfigured falls back to the enrollment card.
    prompt.classList.toggle("hidden", connected);
    const title = $("online-connect-title");
    const note = $("online-connect-note");
    const button = $("online-connect-open");
    if (registered && !connected && active) {
      if (title) title.textContent = "正在连接在线大厅";
      if (note) note.textContent = "正在用已保存的登录连接；连上后就会显示成员、房间和聊天。要停下就打开右上角的「在线大厅」点「离线」。";
      if (button) button.textContent = "连接中…";
      if (button) button.disabled = true;
    } else if (registered && !connected) {
      if (title) title.textContent = "在线大厅暂时离线";
      if (note) note.textContent = "登录还留着。点「上线」用已保存的登录重新连接；要改地址或启动设置，打开右上角的「在线大厅」。";
      if (button) button.textContent = ONLINE.linkAction === "connect" ? "上线中…" : "上线大厅";
      if (button) button.disabled = !!ONLINE.linkAction || !(data && data.writable);
    } else {
      if (title) title.textContent = "连上别人的机器，一起下棋打牌";
      if (note) note.textContent = "在线大厅用一台独立服务器做裁判。填写服务器地址和登录令牌后就能看到在线玩家、开房和聊天；本机的棋桌不用登录。";
      if (button) button.textContent = "打开连接设置";
      if (button) button.disabled = false;
    }
  }
}

function initHubTabs() {
  const tablist = document.querySelector(".hub-tablist");
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  for (const tab of tabs) {
    tab.addEventListener("click", () => showHubTab(tab.id === HUB_TABS.online ? "online" : "local"));
    tab.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const at = tabs.indexOf(document.activeElement);
      const index = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1
        : (at + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      showHubTab(tabs[index].id === HUB_TABS.online ? "online" : "local");
    });
  }
  $("online-connect-open")?.addEventListener("click", () => {
    const data = ONLINE.data;
    // Saved credentials but offline: the landing button is 「上线」, so connect
    // without expanding the drawer. While `active` (already reconnecting) the
    // button is disabled and the drawer's 「离线」 is the way out.
    if (data && data.configured && !data.active && !data.connected) {
      linkControl.connect();
      return;
    }
    const card = onlineCard();
    if (!card) return;
    card.open = true;
    card.scrollIntoView({ block: "center" });
    card.querySelector("summary")?.focus({ preventScroll: true });
  });
}

/* ---------------- 建房 / AI 开桌弹窗 ---------------- */

function fillKindSelect(select, value) {
  if (!select) return;
  select.textContent = "";
  for (const kind of BOARD_KINDS) {
    const opt = document.createElement("option");
    opt.value = kind;
    opt.textContent = GAME_NAMES[kind] || kind;
    select.appendChild(opt);
  }
  select.value = BOARD_KINDS.includes(value) ? value : BOARD_KINDS[0];
}

function fillVisibilitySelect(select) {
  if (!select) return;
  select.textContent = "";
  for (const [value, label] of [["public", "公开"], ["unlisted", "非公开"]]) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  }
  select.value = ONLINE.agentCreateVisibility === "unlisted" ? "unlisted" : "public";
}

function openHubDialog(id, focusId) {
  const dialog = $(id);
  if (!dialog) return;
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  const target = focusId && $(focusId);
  if (target) target.focus({ preventScroll: true });
}

function closeHubDialog(id) {
  const dialog = $(id);
  if (!dialog) return;
  if (typeof dialog.close === "function") {
    if (dialog.open) dialog.close();
  } else {
    dialog.removeAttribute("open");
  }
}

/** 头部动作按「是否在房间 / 只读 / 有没有 AI 能力」显隐，不留点了会 409 的入口。 */
function syncHallActions() {
  const data = ONLINE.data;
  const inRoom = !!(data && (data.room || data.spectatorRoom));
  const writable = !data || data.writable;
  const canAgent = !!(data && data.profiles && data.profiles.agent && capability("agentControl"));
  const create = $("online-create-open");
  if (create) {
    create.classList.toggle("hidden", inRoom || !writable);
    create.disabled = !writable;
    create.title = inRoom ? "先离开当前房间再开新房" : "";
  }
  const agentCreate = $("online-agent-create-open");
  if (agentCreate) {
    agentCreate.classList.toggle("hidden", inRoom || !writable || !canAgent);
    agentCreate.disabled = !writable || !canAgent;
    agentCreate.title = !canAgent ? "这台机器还没登记 AI 档案" : inRoom ? "先离开当前房间" : "";
  }
}

function initRoomDialogs() {
  const kind = $("online-create-kind");
  const agentKind = $("online-agent-kind");
  const visibility = $("online-agent-visibility");
  fillKindSelect(kind, ONLINE.createKind);
  fillKindSelect(agentKind, ONLINE.agentCreateKind);
  fillVisibilitySelect(visibility);
  kind?.addEventListener("change", () => { ONLINE.createKind = kind.value; });
  agentKind?.addEventListener("change", () => { ONLINE.agentCreateKind = agentKind.value; });
  visibility?.addEventListener("change", () => { ONLINE.agentCreateVisibility = visibility.value; });

  $("online-create-open")?.addEventListener("click", () => {
    fillKindSelect(kind, ONLINE.createKind);
    showOnlineError("room-dialog-err", "");
    openHubDialog("room-dialog", "online-create");
  });
  $("online-agent-create-open")?.addEventListener("click", () => {
    fillKindSelect(agentKind, ONLINE.agentCreateKind);
    fillVisibilitySelect(visibility);
    showOnlineError("agent-dialog-err", "");
    openHubDialog("agent-dialog", "online-agent-create");
  });
  const createBtn = $("online-create");
  createBtn?.addEventListener("click", async () => {
    if (!kind || createBtn.disabled) return;
    showOnlineError("room-dialog-err", "");
    createBtn.disabled = true;
    const label = createBtn.textContent;
    createBtn.textContent = "创建中…";
    try {
      const ok = await createOnlineRoom(kind.value);
      if (ok) closeHubDialog("room-dialog");
      // toast 会被 <dialog> 遮住：失败原因必须写进弹窗自己的错误行。
      else showOnlineError("room-dialog-err", ONLINE.lastCommandError || "房间没建成，稍后再试");
    } finally {
      createBtn.disabled = false;
      createBtn.textContent = label;
    }
  });
  const agentBtn = $("online-agent-create");
  agentBtn?.addEventListener("click", async () => {
    if (!agentKind || agentBtn.disabled) return;
    const session = onlineSession;
    showOnlineError("agent-dialog-err", "");
    agentBtn.disabled = true;
    const label = agentBtn.textContent;
    agentBtn.textContent = "开桌中…";
    try {
      const ok = await agentControl("create", {
        kind: agentKind.value,
        visibility: visibility ? visibility.value : "public",
      });
      if (session !== onlineSession) return;
      if (ok) closeHubDialog("agent-dialog");
      else if (ok === false) showOnlineError("agent-dialog-err", ONLINE.lastCommandError || "AI 桌没开成，稍后再试");
    } finally {
      agentBtn.disabled = false;
      agentBtn.textContent = label;
    }
  });
}


/** A match in progress gets the one-screen room view; status only, no game data. */
function isLiveRoom(room) {
  return !!room && (room.status === "playing" || room.status === "settled");
}

function syncLiveRoomLayout(room) {
  const inner = typeof document === "undefined" ? null : document.querySelector(".hub-inner");
  if (!inner) return;
  inner.classList.toggle("is-room-live", isLiveRoom(room));
}

function renderHall() {
  const hall = $("online-hall");
  const lobbySlot = $("online-lobby");
  const roomSlot = $("online-room");
  if (!hall || !lobbySlot || !roomSlot) return;
  // 行要重绘，菜单的锚点会失效：先收起，避免留下指向已删除行的浮层。
  if (ONLINE.lobbyMenu) closeChatMenu();
  // 离开大厅时清掉聊天浮层与 @ 候选，别把残影带进房间视图。
  closeMentionPop();
  const data = ONLINE.data;
  const lobby = data && data.lobby;
  const shown = data && (data.room || data.spectatorRoom);
  // A running room switches to the one-screen view: the decorative hero (and
  // the lobby tab bar) drops away and the room becomes a full-height
  // board + rail layout, so the action band never falls below the fold.
  // This only toggles page chrome; leaving the room or returning to the lobby
  // restores it.
  syncLiveRoomLayout(shown);
  // 断线只是暂时看不到权威帧：保留已挂好的棋盘/房间壳，回来时不再重复 mount。
  if (!data || !data.connected) {
    hall.classList.add("hidden");
    // 整块大厅藏起来时面板也看不见了：放大态与滚动锁要一起收，否则页面会
    // 停在一个用户既看不到、又退不出的滚动锁里。
    closeLobbyChatSheet();
    ONLINE.hallView = "";
    // 聊天链接连的是本机插件，不随大厅服务器的 connected 状态停：断线期间
    // 它自己退避重试，回来时不必等下一帧重建才恢复。
    disposeLobbyMedia();
    return;
  }
  if (!lobby && !shown) {
    hall.classList.add("hidden");
    closeLobbyChatSheet();
    removeRoomShell();
    stopLobbyChatLink();
    teardownRoomChat();
    ONLINE.roomFrame = "";
    ONLINE.hallView = "";
    disposeLobbyMedia();
    return;
  }
  hall.classList.remove("hidden");
  // 进房间/观战时大厅聊天区不在 DOM 里：把阅读锚点复位成「贴底」，
  // 回到大厅时从最新消息开始，而不是跳回上一次的旧位置。
  if (shown) {
    ONLINE.lobbyScroll = { top: 0, atBottom: true };
    ONLINE.lobbyNewCount = 0;
    // 房间/观战接管时大厅列被清空：放大态和 body 上的遮罩要一起收掉，
    // 否则房间视图会被半透明遮罩盖住，回大厅还会自动重新展开。
    closeLobbyChatSheet();
    stopLobbyChatLink();
  }

  const title = $("hall-title");
  const count = $("hall-count");
  if (shown) {
    const spectate = watching(shown);
    title.textContent = spectate ? `观战 · ${roomTitle(shown)}` : roomTitle(shown);
    const bits = [roomStatusText(shown.status)];
    const people = roomPeopleCount(shown);
    if (spectate) {
      bits.push(`${people} 人在桌上`);
    } else {
      if (people) bits.push(`${people} 人在房间里`);
      if (shown.seat !== null) bits.push(`你的座位 ${shown.seat + 1}`);
    }
    if (shown.agentDriving) bits.push(`${agentName()}${delegateWord(shown)}`);
    count.textContent = bits.filter(Boolean).join(" · ");
    count.classList.toggle("hidden", !bits.filter(Boolean).length);

    lobbySlot.classList.add("hidden");
    lobbySlot.textContent = "";
    roomSlot.classList.remove("hidden");
    // 缓存里的媒体节点是跨帧复用的：只有真的换了视图才清，否则每轮轮询都会
    // 掐掉正在播放的房间语音、并让房间图片每 3 秒重建一次。
    const view = `${spectate ? "watch" : "room"}:${shown.id}`;
    if (ONLINE.hallView !== view) {
      ONLINE.hallView = view;
      disposeLobbyMedia();
    }
    renderRoom(roomSlot, shown);
    return;
  }

  title.textContent = "在线大厅";
  count.textContent = `${lobby.roster.length} 人在线 · ${lobby.rooms.length} 个房间${ONLINE.data.agentRoom ? " · 本机 AI 有桌" : ""}`;
  count.classList.remove("hidden");
  ONLINE.hallView = "lobby";
  roomSlot.classList.add("hidden");
  roomSlot.textContent = "";
  removeRoomShell();
  ONLINE.roomFrame = "";

  // 房间/观战分支会给大厅列加 hidden；回大厅必须摘掉，否则只剩一栏抬头、
  // 三列全被 display:none 吞掉（表现为“退出房间后大厅空白”）。
  lobbySlot.classList.remove("hidden");
  teardownRoomChat();
  renderLobbyBlocks(lobbySlot, lobby);
}

/** Remember whether this room was started with allow_takeover. The default only
 *  applies to new starts; never infer permission for an already-started room. */
function noteTakeoverPermission(roomId, allowed) {
  const id = String(roomId || "").trim();
  if (!id) return;
  ONLINE.takeoverPermission.set(id, allowed === true ? "yes" : "no");
}

/** Offering takeover in the AI panel requires this session's explicit
 *  allow-takeover start, or an authoritative preview for that room. */
function takeoverOfferNow() {
  const data = ONLINE.data;
  const info = data && data.agentRoom;
  if (!data || !data.writable || !info?.seated || info.status !== "playing") return false;
  if (data.room || data.spectatorRoom) return false;
  if (ONLINE.takeoverDenied.has(info.id)) return false;
  return ONLINE.takeoverPermission.get(info.id) === "yes";
}

/**
 * 本机 AI 的桌（`GET /online` 的 `agent_room`）：只看安全标量，
 * 控制一律走 `POST /online/agent/control`。两台机器的 AI 可以互相对局，
 * 两边的人都不必坐在椅子上。
 */
/** Own-AI controls live in the online drawer, matching Nori's hierarchy. The
 *  lobby slot itself stays exactly roster / rooms / chat. */
function renderAgentRoom() {
  const slot = $("online-agent-room");
  if (!slot) return;
  const data = ONLINE.data;
  const person = data && data.profiles && data.profiles.agent;
  const show = !!(data && data.connected && person && capability("agentControl"));
  slot.classList.toggle("hidden", !show);
  if (!show) {
    if (slot.firstChild) slot.textContent = "";
    ONLINE.agentRoomKey = "";
    return;
  }
  const active = document.activeElement;
  if (active && slot.contains(active) && /^(INPUT|SELECT)$/.test(active.tagName)) return;
  const agent = data.profiles && data.profiles.agent;
  const key = JSON.stringify([
    data.agentRoom, data.writable, ONLINE.agentControlBusy, ONLINE.agentStart,
    ONLINE.agentJoinId, ONLINE.privateJoinOpen, ONLINE.pairedJoinRoom,
    ONLINE.takeoverBusy, takeoverOfferNow(), capability("agentControl"),
    // The panel headline and takeover label use this profile, and the join
    // buttons depend on whether a spectator room is already open.
    agent ? [agent.identity_id, agent.display] : null,
    data.spectatorRoom ? 1 : 0,
    data.room ? [data.room.id, data.room.status, data.room.agentDriving, data.room.seat] : null,
  ]);
  if (key === ONLINE.agentRoomKey && slot.firstChild) return;
  ONLINE.agentRoomKey = key;
  slot.textContent = "";
  slot.appendChild(renderAgentPanel());
}

function renderAgentPanel() {
  const info = ONLINE.data && ONLINE.data.agentRoom;
  const panel = el("div", "agent-panel");
  const head = el("div", "agent-panel-head");
  head.appendChild(el("h3", null, `本机 AI · ${agentName()}`));
  if (info) {
    const chip = el("span", "chip", GAME_NAMES[info.kind] || info.kind || "对局");
    head.appendChild(chip);
  }
  panel.appendChild(head);

  if (!info) {
    panel.appendChild(el("p", "online-empty", "公开房直接在房间列表点「让 AI 加入」。"));
    // 开桌走弹窗（与大厅「创建房间」同一套），面板里不再常驻选择器。
    const createRow = el("div", "online-create");
    const create = el("button", "btn primary sm", "AI 开一桌");
    create.type = "button";
    create.id = "online-agent-create-open-panel";
    create.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    create.addEventListener("click", () => {
      fillKindSelect($("online-agent-kind"), ONLINE.agentCreateKind);
      fillVisibilitySelect($("online-agent-visibility"));
      showOnlineError("agent-dialog-err", "");
      openHubDialog("agent-dialog", "online-agent-create");
    });
    createRow.appendChild(create);
    panel.appendChild(createRow);

    const privateJoin = el("details", "online-private-join");
    privateJoin.open = ONLINE.privateJoinOpen;
    const summary = el("summary", null, "让 AI 加入非公开房");
    summary.addEventListener("click", () => { ONLINE.privateJoinOpen = !privateJoin.open; });
    privateJoin.appendChild(summary);
    const joinRow = el("div", "online-create");
    const joinId = document.createElement("input");
    joinId.type = "text";
    joinId.id = "online-agent-join-id";
    joinId.maxLength = 16;
    joinId.autocomplete = "off";
    joinId.spellcheck = false;
    joinId.placeholder = "粘贴房间号";
    joinId.setAttribute("aria-label", "让本机 AI 加入的房间号");
    joinId.setAttribute("aria-describedby", "online-agent-join-err");
    joinId.disabled = !ONLINE.data || !ONLINE.data.writable;
    joinId.value = ONLINE.agentJoinId; // 轮询会整块重建这块面板，值从内存里接回来
    const joinErr = el("p", "id-err hidden");
    joinErr.id = "online-agent-join-err";
    joinErr.setAttribute("role", "alert");
    const join = el("button", "btn ghost sm", ONLINE.agentControlBusy === "join" ? "入席中…" : "AI 加入这桌");
    join.type = "button";
    join.id = "online-agent-join";
    join.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    // 房间号先在本地过一遍：不是服务端认得的形状就不出网，直接给人话
    join.addEventListener("click", () => {
      const typed = joinId.value.trim();
      ONLINE.agentJoinId = joinId.value;
      if (!looksLikeRoomId(typed)) {
        joinErr.textContent = errorCopy("online_room_id_bad");
        joinErr.classList.remove("hidden");
        joinId.focus();
        return;
      }
      // 本安装已在这桌占席：不要再让 AI 去抢第二席（后端也会 409）。
      const conflict = seatedConflict(typed);
      if (conflict === "human" || conflict === "installation") {
        joinErr.textContent = seatedConflictNote(conflict);
        joinErr.classList.remove("hidden");
        return;
      }
      joinErr.classList.add("hidden");
      agentControl("join", { room: typed });
    });
    joinId.addEventListener("input", () => {
      ONLINE.agentJoinId = joinId.value;
      joinErr.classList.add("hidden");
    });
    joinRow.appendChild(joinId);
    joinRow.appendChild(join);
    privateJoin.appendChild(joinRow);
    privateJoin.appendChild(joinErr);
    panel.appendChild(privateJoin);
    return panel;
  }

  const state = [
    roomStatusText(info.status),
    info.owned ? "AI 是房主" : "AI 已入座",
    info.status === "waiting" ? (info.ready ? "已准备" : "未准备") : "",
    info.status === "playing" && info.agentDriving ? "AI 在执子" : "",
  ].filter(Boolean);
  panel.appendChild(el("p", "agent-panel-state", state.join(" · ")));

  const actions = el("div", "online-actions");
  if (info.status === "waiting" && info.seated) {
    const ready = el("button", `btn ${info.ready ? "ghost" : "primary"} sm`, ONLINE.agentControlBusy === "ready" ? "提交中…" : info.ready ? "AI 取消准备" : "AI 准备");
    ready.type = "button";
    ready.id = "online-agent-ready";
    ready.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    ready.addEventListener("click", () => agentControl("ready", { room: info.id, payload: { ready: !info.ready } }));
    actions.appendChild(ready);

    // 等待房同样是「加入游戏」：配对人类可直接订阅等待房（follower），
    // 不占第二席、不改 AI 的占用；入席/接管仍走既有 room.seat.transfer。
    if (!ONLINE.data.room && !ONLINE.data.spectatorRoom) {
      actions.appendChild(roomActionButton({
        label: ONLINE.pairedJoinRoom === info.id ? "加入中…" : "加入游戏",
        cls: "ghost",
        id: "online-agent-join-seat",
        disabled: ONLINE.pairedJoinRoom === info.id || !ONLINE.data.writable,
        onClick: () => joinPairedRoom(info.id),
      }));
    } else if (ONLINE.data.room && ONLINE.data.room.id === info.id) {
      actions.appendChild(el("span", "online-note", "你已加入同一席；换席后可准备开局"));
    }

    if (info.owned) {
      const start = el(
        "button",
        `btn ${info.canStart ? "primary" : "ghost"} sm`,
        ONLINE.agentControlBusy === "start" ? "开局中…" : "AI 开局"
      );
      start.type = "button";
      start.id = "online-agent-start";
      start.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable || !info.canStart;
      start.addEventListener("click", () => startRoomByAgent(info, readAgentStartSettings()));
      actions.appendChild(start);
    } else {
      actions.appendChild(el("span", "online-note", "等房主开局"));
    }
  }
  if (info.status === "playing") {
    if (!ONLINE.data.room && !ONLINE.data.spectatorRoom) {
      // 本方玩家在 AI 在席房的入口是「加入游戏」：订阅本安装的同一席，
      // 不占第二席、不改 AI 的席主/代次，也不自动切执子状态。
      actions.appendChild(roomActionButton({
        label: ONLINE.pairedJoinRoom === info.id ? "加入中…" : "加入游戏",
        cls: "primary",
        id: "online-agent-join-seat",
        disabled: ONLINE.pairedJoinRoom === info.id || !ONLINE.data.writable,
        onClick: () => joinPairedRoom(info.id),
      }));
    } else if (ONLINE.data.room && ONLINE.data.room.id === info.id) {
      actions.appendChild(el("span", "online-note", "你已在同一席；接管席位可自己出手，或交给 AI 代下"));
    }
    // 观战页（服务端给出显式 takeover 预览）沿用同一接管入口；加入后由房间操作区提供。
    if (takeoverOfferNow()) {
      const takeover = el("button", "btn ghost sm", ONLINE.takeoverBusy ? "换席中…" : `和${agentName()}换席`);
      takeover.type = "button";
      takeover.id = "online-agent-takeover";
      takeover.disabled = ONLINE.takeoverBusy || !ONLINE.data.writable;
      takeover.addEventListener("click", () => takeOverAgentSeat({ id: info.id }));
      actions.appendChild(takeover);
    }
  }
  const leave = el("button", "btn ghost sm", ONLINE.agentControlBusy === "leave" ? "离桌中…" : "AI 离桌");
  leave.type = "button";
  leave.id = "online-agent-leave";
  leave.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
  leave.addEventListener("click", () => agentControl("leave", { room: info.id }));
  actions.appendChild(leave);
  panel.appendChild(actions);

  if (info.status === "waiting" && info.owned) {
    // 开局设置：只出现服务端允许的四个键；默认值就是合法值。
    const row = el("div", "agent-start-settings");
    const mode = smallSelect("online-agent-mode", "mode", [["casual", "休闲"], ["ranked", "排位"]], ONLINE.agentStart.mode);
    const timeout = smallSelect(
      "online-agent-timeout",
      "timeout_policy",
      [["bot", "超时交给 AI"], ["forfeit", "超时判负"], ["pause", "超时暂停"]],
      ONLINE.agentStart.timeout_policy
    );
    const seconds = document.createElement("input");
    seconds.id = "online-agent-turn-seconds";
    seconds.type = "number";
    seconds.min = "10";
    seconds.max = "3600";
    seconds.step = "10";
    seconds.value = String(ONLINE.agentStart.turn_seconds);
    seconds.setAttribute("aria-label", "每手时限（秒）");
    seconds.disabled = !ONLINE.data.writable;
    seconds.addEventListener("change", () => {
      const n = Math.trunc(Number(seconds.value));
      if (Number.isInteger(n) && n > 0) ONLINE.agentStart.turn_seconds = n;
      else seconds.value = String(ONLINE.agentStart.turn_seconds);
    });
    const takeover = document.createElement("label");
    takeover.className = "agent-toggle";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "online-agent-allow-takeover";
    box.checked = ONLINE.agentStart.allow_takeover;
    box.addEventListener("change", () => { ONLINE.agentStart.allow_takeover = box.checked; });
    takeover.appendChild(box);
    takeover.appendChild(document.createTextNode(" 允许我接管 AI 的席位（仅本局）"));
    row.appendChild(mode);
    row.appendChild(timeout);
    row.appendChild(seconds);
    row.appendChild(takeover);
    panel.appendChild(row);
  }

  panel.appendChild(el("p", "identity-note", `房间号 ${info.id} · 同一间房在两台机器上各让 AI 上桌，就能由 AI 对打。`));
  return panel;
}

function smallSelect(id, key, options, value) {
  const select = document.createElement("select");
  select.id = id;
  for (const [val, label] of options) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    select.appendChild(opt);
  }
  select.value = value;
  select.disabled = !ONLINE.data || !ONLINE.data.writable;
  select.addEventListener("change", () => { ONLINE.agentStart[key] = select.value; });
  return select;
}

function readAgentStartSettings() {
  return { ...ONLINE.agentStart };
}

/** 在线服务器上的 AI 队友称呼：优先用服务端下发的公开昵称，拿不到才用中性词。
 * 不写死身份词，也不冒充宿主当前人设（这里的座位是插件自己的对弈 agent）。 */
function agentName() {
  const agent = ONLINE.data && ONLINE.data.profiles.agent;
  const display = agent && agent.display ? String(agent.display).trim() : "";
  return display || "AI 队友";
}

/** 本机 AI 队友是否已在这间房里（对局看椅主，等待房看权威成员名单）。
 *  注意「在房」≠「持席」：等待房的成员可能还没绑椅子（occupants 的 seat 为 null），
 *  座位归属判断请用 agentHoldsSeat，不要拿这个函数折人称。 */
function agentSeated(room) {
  const agentId = ONLINE.data && ONLINE.data.profiles.agent
    ? ONLINE.data.profiles.agent.identity_id
    : "";
  const rows = [
    ...(room.participants || []),
    ...(room.occupants || []).map((row) => row && row.profile),
  ];
  return rows.some((p) => p && p.kind === "agent" && (!agentId || p.identity_id === agentId));
}

/**
 * 本机主 AI 是否占着我这一席（权威椅主归属；「在房里 / 在名单里」不算持席）。
 * - 本席已有权威椅主资料：一律按椅主判（是本机 agent 才认，human 持席绝不被
 *   冲突的旧成员名单覆盖）；
 * - 只有等待房且本席还没有椅主资料（还没绑椅子）时，才用权威 occupants 里本机
 *   agent 的行补证：座号必须正好对得上。绝不按昵称、角色或「在不在房间」猜，
 *   对局/开局中一律不拿成员名单代替椅主。
 */
function agentHoldsSeat(room) {
  const agent = ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.agent;
  const agentId = agent && agent.identity_id ? agent.identity_id : "";
  // 身份拿不到时不认（不能把别人的 AI 或空资料当成本机在席）。
  if (!agentId) return false;
  if (room.viewerRole !== "player" || !Number.isInteger(room.seat)) return false;
  const seat = mySeat(room);
  const owner = seat && seat.person ? seat.person : null;
  if (owner) return owner.identity_id === agentId;
  if (room.status !== "waiting") return false;
  return (room.occupants || []).some((row) => (
    row && row.identity_id === agentId && row.seat === room.seat
  ));
}

/**
 * 座位卡「谁在打这一席」的覆盖参数（交给 online-room.js 的 roomMatch，保持纯函数：
 * 这里只读本地状态，不改棋盘能否落子）。
 * - 人类持席但本机主 AI 正在代下：那一席显示 AI 的公开资料，也不再标「你」；
 * - 本机 AI 自己占着椅子：人称折成 -1，AI 的座位不会被标成「你」。
 */
function roomSeatIdentity(room) {
  const agent = (ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.agent) || null;
  // 只有本机 AI 确实是这一席的椅主才算 aiSeated（见 agentHoldsSeat）：仅仅参与这间房
  // （等待房名单里还没绑椅子、或另坐别席）不等于持席，否则会把玩家自己的座位折成
  // 观战，并连带压掉代下片。本机 agent 身份拿不到时按 false 兜底。
  const aiSeated = agentHoldsSeat(room);
  const driving = room.agentDriving === true && !aiSeated;
  return {
    driverSeat: driving && Number.isInteger(room.seat) ? room.seat : null,
    driverPerson: agent,
    aiSeated,
  };
}

/**
 * 本机主 AI 正坐着的权威房。玩家进这间房走「加入游戏」（订阅本安装的同一席），
 * 不是观战；加入不会新增第二席，也不改 AI 的席主/代次/执子状态。
 */
function pairedAgentRoom(roomId) {
  const info = ONLINE.data && ONLINE.data.agentRoom;
  return !!(info && info.seated && info.id === roomId);
}

/**
 * 房主身份只从结构化字段取：服务端 `room.state.host_identity`（权威），
 * 其次大厅卡片 `host_identity`，最后是「本次会话亲手建的这个房」（服务端
 * 暂时没下发时的兜底）。三者都没有时就诚实地说看不出房主，绝不用昵称/角色猜。
 */
function hostState(room) {
  const human = ONLINE.data && ONLINE.data.profiles.human;
  const myId = human ? human.identity_id : "";
  const lobby = ONLINE.data && ONLINE.data.lobby;
  const card = ((lobby && lobby.rooms) || []).find((row) => row.id === room.id) || null;
  const hostId = room.host || (card && card.host) || "";
  if (hostId && myId) {
    return { known: true, mine: hostId === myId, source: room.host ? "room" : "card" };
  }
  if (ONLINE.createdRooms.has(room.id)) {
    return { known: true, mine: true, source: "created" };
  }
  return { known: false, mine: false, source: "" };
}

/* ---------------- 房间：本地同构舞台 + 侧栏 ----------------
 *
 * 在线房间与本地对局页共用 shared/match-render.js：座位卡片 → 棋盘（+ 信息条）→
 * 状态行 → 操作区，侧栏是对局记录 + 聊天。这里只做接线和差异点：
 * - avatars / kindLabelOf：座位头像只认权威头像，不写「对手/陪练」；
 * - delegateName：代下文案用在线 AI 的昵称；
 * - statusOf：房间生命周期（暂停/归档/解散/本局结束）的文案；
 * - 保留 Kira 特有的终局贴纸/彩纸与 AI 面板。
 * 房间壳按 (房间, 棋种, 视角) 只建一次，轮询只更新内容：棋盘宿主、聊天面板、
 * 输入框、滚动位置与键盘焦点都不会被整块重绘冲掉。
 */

/** 日志面板显示的最近手数（与本地对局页同一档）。 */
const ROOM_LOG_LIMIT = 12;
/** 首次进入时自动补拉的走子页数上限；其余交给「继续载入」。 */
const MOVE_PAGE_AUTO = 3;
/** 走子日志瞬时失败（网络/5xx）后的退避窗口：窗口内不再自动重试，避免风暴。 */
const MOVE_RETRY_MS = 15000;

/** best-effort：把累积的走子记录写到当前房间投影上，让任何走 roomToMatchView
 * 的地方也能读到 log/logNext/logTruncated。
 * 主路径不依赖它——`updateRoomShell`/`syncBoard` 始终显式传参；这里只是回退链，
 * 房间对象每次轮询都会换新的，写入只服务「这一帧」。 */
function stashMoveLog(room) {
  if (!room || room.id !== ONLINE.moveRoom) return;
  room.log = ONLINE.moveLog;
  room.logNext = ONLINE.moveNext;
  room.logTruncated = ONLINE.moveTruncated;
}

/** 当前要画的房间：自己的房间优先；观战时画独立的 spectator_room。 */
function boardRoom() {
  const data = ONLINE.data;
  if (!data) return null;
  return data.room || data.spectatorRoom || null;
}

/** 观战投影和「自己的房间」都是同一套渲染器，但只能看不能下。 */
function watching(room) {
  const data = ONLINE.data;
  return !!(data && room && data.spectatorRoom && data.spectatorRoom.id === room.id && !data.room);
}

/** 我的在线身份（"你"的归属只认 UID）。 */
function myIdentityId() {
  return (ONLINE.data && ONLINE.data.profiles && ONLINE.data.profiles.human
    && ONLINE.data.profiles.human.identity_id) || "";
}

function roomShellKey(room, watch) {
  return `${room.id}:${room.kind}:${watch ? "watch" : "play"}`;
}

// Use the displayed seat's public profile, not the local match page's agent avatar.
function roomSeatAvatar({ seat }) {
  const person = seat && seat.person;
  if (!person) return null;
  const src = safeAvatarUrl(person.avatar_url, {
    origin: typeof location === "undefined" ? "" : location.origin,
    baseUrl: (ONLINE.data && ONLINE.data.base_url) || "",
  });
  const agent = person.kind === "agent";
  // seatAvatarEl 内部已做同一套 TTL 失败缓存；这里不要再调 match-render 的
  // 私有 avatarKnownFailed（未导入会 ReferenceError）。
  if (!src) return { fallback: true, agent };
  return { src, agent };
}

/** 房间壳：舞台（座位/棋盘/信息条/状态/操作/聊天入口）+ 侧栏（记录/聊天）。 */
function buildRoomShell({ slot, room, watch }) {
  const rootEl = el("div", "room-shell");

  const stage = el("div", "stage room-stage");
  const seatsHost = el("div", "seats reveal");
  seatsHost.setAttribute("aria-label", "座位");
  const boardShell = el("div", "board-shell reveal");
  const skel = el("div", "board-skel skel");
  skel.setAttribute("aria-hidden", "true");
  boardShell.appendChild(skel);
  const boardMeta = el("div", "board-meta hidden");
  boardMeta.setAttribute("aria-label", "棋局信息");
  const boardPlaceholder = el("div", "board-placeholder hidden");
  const statusLine = el("p", "status-line k-wait");
  // 稳定钩子：状态行就是房间的回合行（与本地对局页同一份渲染核心）。
  statusLine.id = "online-turn";
  statusLine.setAttribute("aria-live", "polite");
  statusLine.textContent = "正在进入房间…";
  const actionRow = el("div", "action-row");
  actionRow.setAttribute("tabindex", "-1");
  const dock = el("div", "chat-dock");
  stage.appendChild(seatsHost);
  stage.appendChild(boardShell);
  stage.appendChild(boardMeta);
  stage.appendChild(boardPlaceholder);
  stage.appendChild(statusLine);
  stage.appendChild(actionRow);
  stage.appendChild(dock);

  const side = el("aside", "side-col room-side");
  side.setAttribute("aria-label", "对局侧栏");
  const logPanel = el("section", "log-panel");
  logPanel.setAttribute("aria-label", "对局记录");
  logPanel.appendChild(el("div", "log-head", "对局记录"));
  const logList = el("ol", "log-list");
  logList.setAttribute("aria-label", "对局记录");
  logPanel.appendChild(logList);
  const logFoot = el("div", "log-foot");
  const logMore = el("button", "btn ghost sm log-more", "载入更多记录");
  logMore.type = "button";
  logFoot.appendChild(logMore);
  logPanel.appendChild(logFoot);
  side.appendChild(logPanel);
  const chatHost = el("div", "side-chat");
  side.appendChild(chatHost);
  // 聊天回填入口（服务端实时投影只带最近一段）：与记录面板的分页同一节奏。
  const chatFoot = el("div", "chat-foot");
  const chatStatus = el("span", "chat-status hidden");
  chatStatus.setAttribute("role", "status");
  const chatRetry = el("button", "btn ghost sm chat-more hidden", "重新同步");
  chatRetry.type = "button";
  chatRetry.id = "online-chat-retry";
  chatFoot.appendChild(chatStatus);
  chatFoot.appendChild(chatRetry);

  rootEl.appendChild(stage);
  rootEl.appendChild(side);

  const shell = {
    key: roomShellKey(room, watch),
    slot,
    root: rootEl,
    roomId: room.id,
    watch,
    room,
    stage,
    side,
    seatsHost,
    boardShell,
    boardMeta,
    boardPlaceholder,
    statusLine,
    actionRow,
    dock,
    logPanel,
    logList,
    logMore,
    logFoot,
    chatHost,
    chatFoot,
    chatStatus,
    chatRetry,
    chat: null,
    renderer: null,
    boardTries: 0,
  };

  shell.renderer = createMatchRender({
    seatsHost,
    boardShell,
    boardMeta,
    boardSkeleton: skel,
    logList,
    statusLine,
    onPlace: (place) => submitRendererMove(place && place.move),
    delegateName: () => agentName(),
    avatars: roomSeatAvatar,
    // 在线房间不写「对手/陪练」：座位身份由头像与在线昵称承担。
    kindLabelOf: () => "",
    // roomMatch classifies the displayed profile, not the raw chair owner.
    identityOf: ({ seat }) => (seat && seat.kind === "ai" ? "agent" : "human"),
    extraChipsOf: (ctx) => roomSeatChips(shell.room)(ctx),
    statusOf: () => roomStatusOverride(shell.room),
    logLimit: ROOM_LOG_LIMIT,
    ghostSeats: false,
    emptyLogTextOf: (match) => roomEmptyLog(shell.room, {
      denied: ONLINE.moveDenied === shell.room.id,
      supported: capability("moves"),
      match,
    }),
    boardOpts: () => {
      const current = shell.room;
      return {
        canAct: !shell.watch && humanTurn(current),
        busy: ONLINE.moveBusy,
        over: !current || current.status !== "playing",
        hostName: agentName(),
      };
    },
  });

  logMore.addEventListener("click", () => {
    const current = boardRoom();
    if (current) loadMoveHistory(current);
  });
  chatRetry.addEventListener("click", () => {
    const current = boardRoom();
    if (current) restartRoomChat(shell, current);
  });

  shell.chat = createChatPanel({
    panelHost: chatHost,
    chipHost: dock,
    title: "房间聊天",
    // 在线模块不写浏览器存储：折叠状态只在本页内存里（chat-panel 传 null 即不落盘）。
    storage: null,
    getAgentName: () => agentName(),
    // 失败时面板自己给内联提示；命令层已经 toast 过，不再重复。
    onError: null,
    ordered: true,
    // 实时尾按权威 msg_id 排序；乐观行（rid:）永远垫底。
    orderKey: (m) => (String(m.id).startsWith("rid:") ? null : m.id),
    optimisticId: () => `rid:${newRid()}`,
    transport: {
      async load() {
        // 历史由 WS 链接首载（见 startRoomChatLink），面板这里只负责渲染。
        return { enabled: roomChatEnabled(shell.room), messages: [] };
      },
      async send(text, { optimisticId = "" } = {}) {
        const current = shell.room;
        const entry = roomChatEntry(current.id);
        const rid = String(optimisticId).replace(/^rid:/, "") || newRid();
        const result = await onlineCommand(ONLINE_COMMAND.roomChat, {
          room: current.id,
          payload: { text },
          rid,
        });
        if (!result.ok || (result.data && result.data.applied === false)) {
          throw new Error(ONLINE.lastCommandError || "消息没发出去，请重试");
        }
        const msgId = ackMsgId(result.data, rid);
        if (!msgId || ONLINE.roomChat !== entry) return { replaceId: optimisticId };
        const me = ONLINE.data.profiles && ONLINE.data.profiles.human;
        const line = {
          key: `msg:${msgId}`, id: msgId, msg_id: msgId, role: "player",
          sender: (me && me.display) || "", uid: (me && me.identity_id) || "",
          text, ts: Date.now(), mine: true,
        };
        // The archive or a live echo may have won the race with the ACK.
        if (entry.store.byId(msgId)) return { replaceId: optimisticId };
        const { added } = entry.store.appendLive(line);
        const accepted = added[0];
        return { message: accepted && entry.store.byId(msgId) === accepted
          ? chatLineMessage(accepted, entry.index) : null, replaceId: optimisticId };
      },
    },
    media: createRoomChatMedia({
      baseUrl: () => (ONLINE.data && ONLINE.data.base_url) || "",
      title: () => "",
    }),
  });
  shell.chat.mount();
  chatHost.appendChild(chatFoot);
  return shell;
}

/** 开局前（waiting / starting）还没有任何一手可记：把「对局记录」整块收起，
 *  房间聊天独占右栏并撑到舞台同高；「载入更早的聊天」从栏底挪进聊天面板里。
 *  playing / settled / archived / abandoned 仍按原来的两列（记录在上、聊天在下），
 *  几何由 chrome-online-room-geometry 钉住。只切类、只搬同一个分页节点，
 *  不重建 shell、不碰棋盘宿主，状态机与渲染器保持一份。 */
function syncPreGameLayout(shell, room) {
  const preGame = room.status === "waiting" || room.status === "starting";
  shell.root.classList.toggle("is-pre-game", preGame);
  shell.side.classList.toggle("is-pre-game", preGame);
  shell.logPanel.classList.toggle("hidden", preGame);
  // 记录面板收起后，聊天回填是右栏唯一的分页入口：开局前收进面板自身。
  const footHost = preGame ? shell.chat.root : shell.chatHost;
  if (shell.chatFoot.parentNode !== footHost) footHost.appendChild(shell.chatFoot);
}

/** 房间壳内的一切内容更新（不新建 shell、不搬棋盘宿主）。 */
function updateRoomShell(shell, room, ctx) {
  shell.room = room;
  shell.watch = ctx.watch;
  syncPreGameLayout(shell, room);
  const match = roomMatch(room, {
    ...roomSeatIdentity(room),
    log: ONLINE.moveRoom === room.id ? ONLINE.moveLog : [],
    logNext: ONLINE.moveNext,
    logTruncated: ONLINE.moveTruncated,
  });

  shell.renderer.setBusy(ONLINE.moveBusy);
  shell.renderer.seats(match);
  shell.renderer.status(match);
  // The renderer already skips identical seat/log content; the log key also folds
  // in the empty-state copy inputs (denied / unsupported) that are not in `match`.
  shell.renderer.log(match, roomLogKey(match, room));

  // 棋盘：拿到局面且这个棋种有网页棋盘才挂；等待房给一句人话，不留空画布。
  const canBoard = !!room.view && boardSupport(room.kind);
  shell.boardShell.classList.toggle("hidden", !canBoard);
  shell.boardPlaceholder.classList.toggle("hidden", canBoard);
  if (canBoard) {
    // The board only re-runs on a visible position/status change. A move-log page
    // arriving changes the room UI key but not the board; skip the redundant update.
    const boardKey = JSON.stringify([
      match.kind, match.view, match.me, room.status, ONLINE.moveBusy, shell.watch, room.agentDriving,
      match.seats.map((seat) => seat.name),
    ]);
    if (boardKey === shell.boardKey) {
      // No visual board change.
    } else {
      // Hidden tabs report a zero-width host: mount only once it is visible, so
      // the canvas is not initialized at 0 size. Environments without
      // requestAnimationFrame (Node tests/headless) mount immediately.
      const mountBoard = () => {
        shell.boardKey = boardKey;
        shell.renderer.board(match);
        syncResultGlass(room, shell);
        maybeConfetti(room);
      };
      if (shell.boardShell.clientWidth || shell.boardTries > 0 || typeof requestAnimationFrame !== "function") {
        mountBoard();
      } else if (!shell.boardRetry) {
        shell.boardRetry = requestAnimationFrame(() => {
          shell.boardRetry = 0;
          shell.boardTries += 1;
          if (ONLINE.roomShell === shell) updateRoomShell(shell, shell.room, roomContext(shell.room));
        });
      }
    }
  } else {
    shell.boardPlaceholder.textContent = room.status === "waiting" || room.status === "starting"
      ? "开局后，棋盘会出现在这里。"
      : boardSupport(room.kind)
        ? "棋局还没同步过来，稍等一下。"
        : "这个棋种在网页上还没有棋盘；可以先回大厅看看别的桌。";
  }

  syncNoticeLine(shell, room);
  renderRoomActions(shell.actionRow, room, ctx);
  syncRoomChat(shell, room);
  syncLogFoot(shell, room);
  ensureMoveLog(room);
}

/** 回合提醒（`room.notice`）落在状态行下方，随壳复用。 */
function syncNoticeLine(shell, room) {
  let node = shell.notice || null;
  const next = turnNoticeLine(room);
  if (!next) {
    if (node) node.remove();
    shell.notice = null;
    return;
  }
  if (!node) {
    node = next;
    shell.notice = node;
    shell.stage.insertBefore(node, shell.actionRow);
    return;
  }
  if (node.textContent !== next.textContent) node.textContent = next.textContent;
  node.className = next.className;
}

/** 房间聊天状态：面板常驻，链接按 room id 常驻；切房/离开时整体收掉。 */
function roomChatEntry(roomId) {
  if (ONLINE.roomChat && ONLINE.roomChat.id === roomId) return ONLINE.roomChat;
  teardownRoomChat();
  const store = createChatStore({ scope: "room", mineId: myIdentityId() });
  ONLINE.roomChat = { id: roomId, link: null, store, index: { get: store.byId } };
  return ONLINE.roomChat;
}

function teardownRoomChat() {
  stopRoomChatLink();
  ONLINE.roomChat = null;
}

function stopRoomChatLink() {
  if (!ONLINE.roomChat || !ONLINE.roomChat.link) return;
  ONLINE.roomChat.link.stop();
  ONLINE.roomChat.link = null;
}

function setRoomChatStatus(shell, text) {
  if (!shell || !shell.chatStatus) return;
  shell.chatStatus.textContent = text || "";
  shell.chatStatus.classList.toggle("hidden", !text);
}

function setRoomChatGap(shell, info) {
  if (!shell || !shell.chatRetry) return;
  const gap = !!(info && info.gap);
  shell.chatRetry.classList.toggle("hidden", !gap || !info.exhausted);
  shell.chatRetry.disabled = !gap || !info.exhausted;
}

function startRoomChatLink(shell, room) {
  const entry = roomChatEntry(room.id);
  if (entry.link) return;
  const link = createChatLink({
    loadHistory: () => chatHistoryRequest("room", room.id),
    wsUrl: (cursor) => chatWsUrl("room", room.id, cursor),
    onHistory: (data) => {
      if (!data || !Array.isArray(data.lines)) return;
      entry.store.setHistory(data.lines);
      const { history, tail } = entry.store.state();
      const messages = (rows) => rows.map((line) => chatLineMessage(line, entry.index)).filter(Boolean);
      shell.chat.replaceAll(messages(history), { liveTail: messages(tail) });
      setRoomChatGap(shell, null);
      setRoomChatStatus(shell, "");
    },
    onLine: (line) => {
      const { added, updated } = entry.store.appendLive(line);
      const accepted = added[0] || updated[0];
      if (!accepted || entry.store.byId(accepted.msgId) !== accepted) return;
      const message = chatLineMessage(accepted, entry.index);
      if (message) shell.chat.sync([message]);
    },
    onStatus: (state) => {
      setRoomChatStatus(shell, state === "loading" ? "正在同步房间聊天…"
        : state === "connecting" ? "正在连接聊天…"
          : state === "retrying" ? "聊天连接断开，正在重连…"
            : state === "error" ? "聊天连接出错，正在重试…" : "");
      if (state === "loading") setRoomChatGap(shell, null);
    },
    onGap: (info) => {
      setRoomChatGap(shell, info);
      if (info && info.gap) {
        setRoomChatStatus(shell, info.exhausted
          ? "有消息可能没接上。"
          : `有消息可能没接上，正在重试（还剩 ${info.remaining} 次）。`);
      }
    },
  });
  entry.link = link;
  link.start();
}

function restartRoomChat(shell, room) {
  stopRoomChatLink();
  setRoomChatGap(shell, null);
  startRoomChatLink(shell, room);
}

/**
 * 房间聊天输入是否可用。权限按权威身份判：
 * - 观战订阅（spectator）在活跃房可发言；
 * - 等待/开局中，成员与已加入的配对 follower（订阅同一席但未换座）都可
 *   发言——服务端对配对 follower 同样放行（room_chat 按成员/驱动/等待
 *   follower 准入），这里不再摆只读输入框；
 * - 对局中只有持席的 driver 可发言（观战走上面的 spectator 分支）；
 * - 终局/归档只读。
 */
function roomChatEnabled(room) {
  if (!(ONLINE.data && ONLINE.data.writable) || !liveRoomChat(room)) return false;
  if (watching(room)) return true;
  if (room.status === "waiting" || room.status === "starting") {
    // 已把这间房当「我的房间」订阅（成员或 follower）：订阅即有发言权。
    if (ONLINE.data.room && ONLINE.data.room.id === room.id) return true;
    const myId = myIdentityId();
    if (myId && room.host === myId) return true;
    const rows = room.occupants || [];
    // 权威 occupants 是等待房成员名单；没有它时按既有加入记录兜底。
    if (rows.length) return !!myId && rows.some((row) => row && row.identity_id === myId);
    return ONLINE.admittedRooms.has(room.id) && !pairedAgentRoom(room.id);
  }
  return room.viewerRole === "player";
}

/** 聊天：面板本身常驻；链接负责首载历史与实时增量。 */
function syncRoomChat(shell, room) {
  const panel = shell.chat;
  if (!panel) return;
  panel.setEnabled(roomChatEnabled(room));
  if (ONLINE.roomChat && ONLINE.roomChat.id !== room.id) teardownRoomChat();
  startRoomChatLink(shell, room);
}

/**
 * Poll fallback: the room frame no longer rebuilds on chat, so a dropped WS line
 * must still appear. Merge the authoritative `room.chat` slice through the same
 * store (msg_id dedup) and sync both new rows and corrections to the live tail.
 */
function reconcileRoomChat(room) {
  const entry = ONLINE.roomChat;
  const shell = ONLINE.roomShell;
  if (!room || !entry || !shell || !shell.chat || entry.id !== room.id) return;
  if (!Array.isArray(room.chat) || !room.chat.length) return;
  const accepted = new Set();
  for (const raw of room.chat) {
    const { added, updated } = entry.store.appendLive({ ...raw, sender: raw.display });
    for (const line of [...added, ...updated]) accepted.add(line);
  }
  const messages = [...accepted]
    .filter((line) => entry.store.byId(line.msgId) === line)
    .map((line) => chatLineMessage(line, entry.index))
    .filter(Boolean);
  if (messages.length) shell.chat.sync(messages);
}

/** 记录面板底部的分页状态：能不能继续拉、拉到哪了。 */
function syncLogFoot(shell, room) {
  const more = shell.logMore;
  const loaded = ONLINE.moveRoom === room.id ? ONLINE.moveRows.length : 0;
  const supported = capability("moves");
  const denied = ONLINE.moveDenied === room.id;
  // 服务端没这个能力 / 这间房明确拒绝时都不留死按钮：空的记录区已经说清楚了。
  more.classList.toggle("hidden", !supported || denied);
  if (!supported || denied) return;
  const complete = !ONLINE.moveTruncated && loaded > 0;
  more.disabled = ONLINE.logBusy || complete || !(ONLINE.data && ONLINE.data.writable);
  if (ONLINE.logBusy) more.textContent = "载入中…";
  else if (complete) more.textContent = `已载入全部 ${loaded} 手`;
  else if (loaded) more.textContent = `继续载入记录（已载入 ${loaded} 手）`;
  else more.textContent = "载入对局记录";
}

/* ---------------- 操作区 ---------------- */

function roomActionButton({ label, cls = "", id = "", disabled = false, onClick, pressed = null }) {
  const btn = el("button", `btn sm${cls ? ` ${cls}` : ""}`, label);
  btn.type = "button";
  if (id) btn.id = id;
  // 稳定键：整行重绘后把键盘焦点还回同一个按钮（与本地对局页同一套）。
  btn.dataset.act = id || label;
  btn.disabled = disabled;
  if (pressed != null) btn.setAttribute("aria-pressed", pressed ? "true" : "false");
  if (onClick) btn.addEventListener("click", onClick);
  return btn;
}

function renderRoomActions(row, room, ctx) {
  const focusKey = focusKeyOf([row], typeof document === "undefined" ? null : document.activeElement);
  row.textContent = "";
  if (!room.id) return;

  const { waiting, starting, closed, watch, readiness, waitingMember, host, agentHosted, agentRoom, seated } = ctx;
  const readyToStart = canStart(room);
  const note = (text) => {
    if (text) row.prepend(el("span", "online-note", text));
  };

  if (watch) {
    // 观战席可聊天，但不能操作棋盘；
    // 只有服务端明确给了授权提示（换席上场 / 开局前换座位）才给动作。
    const ownAiPlaying = !!(ctx.agentRoom?.seated && ctx.agentRoom.id === room.id && ctx.agentRoom.status === "playing");
    const transfer = room.status === "waiting" ? seatTransferButton(room) : null;
    const takeover = room.takeoverAvailable === true && !ONLINE.takeoverDenied.has(room.id)
      ? roomActionButton({
        label: ONLINE.takeoverBusy ? "换席中…" : "换席上场",
        cls: "ghost",
        id: "online-spectate-takeover",
        disabled: ONLINE.takeoverBusy || !ONLINE.data.writable,
        onClick: () => takeOverAgentSeat(room),
      })
      : null;
    note(takeover
      ? "观战中：可以换席上场，由你接手"
      : transfer
        ? "观战中：可以在开局前把这一席换到自己名下"
        : ownAiPlaying
          ? "观战中：这是你的主 AI 在打"
          : "观战中：可以聊天，不能出手");
    if (transfer) row.appendChild(transfer);
    if (takeover) row.appendChild(takeover);
    row.appendChild(roomActionButton({
      label: "退出观战",
      cls: "ghost",
      id: "online-spectate-exit",
      disabled: ONLINE.spectatorBusy || !ONLINE.data.writable,
      onClick: exitSpectate,
    }));
    restoreFocus(focusKey, [row]);
    return;
  }

  let hint = "";
  if (waiting) {
    if (waitingMember) {
      const readyState = readiness.ready;
      row.appendChild(roomActionButton({
        label: ONLINE.readyBusy ? "提交中…" : readyState ? "取消准备" : "准备",
        cls: readyState ? "ghost" : "primary",
        id: "online-ready",
        disabled: ONLINE.readyBusy || !ONLINE.data.writable,
        onClick: () => toggleReady(room, !readyState),
      }));
      if (!readiness.seated) hint = "点「准备」后入座";
    }

    const transfer = seatTransferButton(room);
    if (transfer) row.appendChild(transfer);

    // 开局：只有确认是房主才给按钮，看不出房主就不给（不做假入口）
    if (agentHosted) {
      // AI 房主：人类不给普通开局按钮，改用专用端点（见下）
      if (!readyToStart) hint = `等${agentName()}和你都准备好`;
    } else if (host.known && host.mine) {
      row.appendChild(roomActionButton({
        label: ONLINE.startBusy ? "开局中…" : "开始对局",
        cls: readyToStart ? "primary" : "ghost",
        id: "online-start",
        disabled: ONLINE.startBusy || !ONLINE.data.writable || !readyToStart,
        onClick: () => startRoom(room),
      }));
      if (!readyToStart) {
        const need = seatBounds(room.kind).min;
        hint = need > 2
          ? `要 ${need} 个人、每人点准备，才能开局`
          : "要两个人、而且每人都点了准备，才能开局";
      }
    } else if (!host.known) {
      hint = "看不出谁是房主，等对面开局";
    } else if (!seated) {
      hint = "等房主开局";
    }

    if (seated) {
      if (!hint) hint = agentHosted ? `${agentName()}是房主，准备好请它开局` : `${agentName()}已在房间里`;
    } else {
      row.appendChild(roomActionButton({
        label: ONLINE.agentBusy ? "邀请中…" : `邀请${agentName()}入席`,
        cls: "ghost",
        id: "online-room-agent-join",
        disabled: ONLINE.agentBusy || ONLINE.agentInvited === room.id || !ONLINE.data.writable,
        onClick: () => inviteOnlineAgent(room),
      }));
      if (ONLINE.agentInvited === room.id) hint = `已发出邀请，正在等${agentName()}坐下…`;
    }
    // follower（AI 占席、人类只订阅了同一席）没有 occupancy：不发准备/开局，
    // 只按权威预览走等待房的显式换席。
    if (!waitingMember && transfer) hint = "点「换我入座」接管这一席，再准备开局";

    // AI 队友是房主时，开局按钮由它自己按（浏览器只发一个受控请求）。
    if (agentHosted && agentRoom.canStart) {
      row.appendChild(roomActionButton({
        label: ONLINE.startBusy ? "开局中…" : `请${agentName()}开局`,
        cls: "primary",
        id: "online-room-agent-start",
        disabled: ONLINE.startBusy || !ONLINE.data.writable,
        onClick: () => startRoomByAgent(room),
      }));
    }
  } else if (room.status === "settled") {
    hint = "本局已结束，记录在服务端";
  } else if (starting) {
    hint = "正在开局…";
  } else if (closed) {
    hint = room.status === "abandoned" ? "这间房已经解散" : "这间房已归档";
  } else {
    const verb = turnVerb(room);
    const aiSeat = ownsAiSeat(room);
    // 与 humanTurn（棋盘是否可点）同一口径：本机已能出手就别再要求接管。
    hint = humanTurn(room)
      ? `轮到你${verb}`
      : aiSeat
        ? `${agentName()}在席执子；接管席位后由你上场`
        : myTurn(room)
          ? `${agentName()}正在执子；停掉代下后由你${verb}`
          : "等对手行动";
    // 未坐下：说明只能看，不给落子文案
    if (room.viewerRole !== "player" || room.seat === null) hint = "观战中：只能看，不能出手";

    // 只切本机主 AI 的执子模式：代下期间人类不出手，停掉后恢复。
    // 加入 ≠ 接管：AI 仍在席时先给「接管这一席」，接管后才出现执子开关。
    if (room.viewerRole === "player" && room.seat !== null && !ownsAiSeat(room)) {
      const delegated = room.agentDriving === true;
      const word = delegateWord(room);
      row.appendChild(roomActionButton({
        label: ONLINE.delegateBusy
          ? "提交中…"
          : delegated ? `停止${agentName()}${word}` : `让${agentName()}${word}`,
        cls: `ghost online-delegate${delegated ? " on" : ""}`,
        id: "online-delegate",
        pressed: delegated,
        disabled: ONLINE.delegateBusy || !ONLINE.data.writable,
        onClick: () => toggleDelegate(room, !delegated),
      }));
    }
  }

  // 收回这一席（从本机 AI 手里拿回控制）：本机 AI 正坐着这把椅子，
  // 且权威明确给了 takeover 预览（allow_takeover 且配对人类可接管）才出现。
  if (ownsAiSeat(room) && room.takeover && room.status !== "settled"
      && room.status !== "archived" && room.status !== "abandoned") {
    row.appendChild(roomActionButton({
      label: ONLINE.takeoverBusy ? "换席中…" : "接管这一席",
      cls: "ghost",
      id: "online-takeover",
      disabled: ONLINE.takeoverBusy || !ONLINE.data.writable,
      onClick: () => takeOverAgentSeat(room),
    }));
  }

  // 认输：进行中的玩家可用，载荷取权威席位。
  if (resignPayload(room) && capability("resign")) row.appendChild(resignButton(room));

  // 观察中/已坐下都不影响「离开房间」；观战走独立的退出观战。
  row.appendChild(roomActionButton({
    label: "离开房间",
    cls: "ghost",
    id: "online-room-leave",
    disabled: !ONLINE.data.writable,
    onClick: () => onlineCommand(ONLINE_COMMAND.roomLeave, { room: room.id }),
  }));

  note(hint);
  if (ONLINE.roomError) {
    const err = el("p", "id-err", ONLINE.roomError);
    err.id = "online-room-agent-err";
    err.setAttribute("role", "alert");
    row.appendChild(err);
  } else if (waiting) {
    row.appendChild(el("p", "identity-note", "准备后由房主开局；AI 队友只进这间等待中的房间。"));
  }
  restoreFocus(focusKey, [row]);
}

/* ---------------- 房间上下文 ---------------- */

function roomContext(room) {
  const watch = watching(room);
  const waiting = room.status === "waiting";
  const starting = room.status === "starting";
  const closed = room.status === "archived" || room.status === "abandoned";
  // 等待房准备之前服务端还没绑椅子（成员会投影成 spectator）：用成员资格判断，
  // 而不是只看 mySeat。旁观者四条依据都不成立，拿不到准备入口；观战席更不行。
  const readiness = waitingReadiness(room, {
    myId: myIdentityId(),
    // 本会话 create/join 的受理记录只在「这一席仍属本安装」时才算成员；
    // AI 占席时人类只是 follower，准备/开局必须按真实 occupancy 门控。
    admitted: ONLINE.admittedRooms.has(room.id) && !pairedAgentRoom(room.id),
    spectating: watch,
  });
  const agentRoom = ONLINE.data && ONLINE.data.agentRoom;
  const agentHosted = !!(agentRoom && agentRoom.id === room.id && agentRoom.owned);
  return {
    watch,
    waiting,
    starting,
    closed,
    readiness,
    waitingMember: !!(readiness && readiness.member),
    // 宿主 AI 是这间房的房主时，开局由它自己按（走专用控制端点）
    host: hostState(room),
    agentHosted,
    agentRoom,
    seated: agentSeated(room),
  };
}

/* ---------------- 终局结果层（Kira 特有） ---------------- */

/** 终局结果层：胜/负贴纸只给本局参局者；房主观战或和棋不叠贴纸。 */
function resultGlass(room) {
  if (room.status !== "settled" || room.seat === null) return null;
  const winners = (room.outcome && room.outcome.winners) || [];
  // A settled room without a winner is a draw (or another no-winner ending).
  // Never turn that into a loss sticker.
  if (!winners.length) return null;
  const won = winners.includes(room.seat);
  const glass = el("div", "online-result");
  const img = document.createElement("img");
  img.className = `result-sticker ${won ? "win" : "lose"}`;
  img.src = won ? "./assets/sticker-win.png" : "./assets/sticker-lose.png";
  img.alt = won ? "这局你赢了" : "这局输了";
  img.addEventListener("error", () => img.remove(), { once: true });
  glass.appendChild(img);
  glass.appendChild(el("span", "result-text", settledText(room)));
  return glass;
}

/**
 * 结果层只建一次：每次重渲染重建会让贴纸动画重新播一遍（截屏/视觉都抖）。
 */
function syncResultGlass(room, shell = ONLINE.roomShell) {
  if (!shell || !shell.boardShell) return;
  let glass = shell.boardShell.querySelector(".online-result");
  if (room && room.status === "settled") {
    if (!glass) {
      glass = resultGlass(room);
      if (glass) shell.boardShell.appendChild(glass);
    }
  } else if (glass) {
    glass.remove();
  }
}

function maybeConfetti(room) {
  if (!room || room.status !== "settled" || room.seat === null) return;
  const winners = (room.outcome && room.outcome.winners) || [];
  if (!winners.includes(room.seat)) return;
  const key = `${room.id}:${room.version}`;
  if (key === ONLINE.resultKey) return;
  ONLINE.resultKey = key;
  const shell = ONLINE.roomShell;
  if (shell && shell.boardShell) confettiBurst(shell.boardShell);
}

/** 只用当前局面重画棋盘（落子在途/结束后立刻反馈，不必等下一次轮询）。 */
function syncBoard() {
  const shell = ONLINE.roomShell;
  const room = boardRoom();
  if (!shell || !shell.renderer || !room) return;
  shell.renderer.setBusy(ONLINE.moveBusy);
  shell.renderer.refresh(roomMatch(room, {
    ...roomSeatIdentity(room),
    log: ONLINE.moveRoom === room.id ? ONLINE.moveLog : [],
    logNext: ONLINE.moveNext,
    logTruncated: ONLINE.moveTruncated,
  }));
}

/* ---------------- 房间主渲染 ---------------- */

/** Move-log render key: logModels reads seat names/kinds, labels and the mode /
 * aeroplane colour fields, so the full projection is part of the key; otherwise
 * a rename or role change with identical moves leaves stale log rows. */
function roomLogKey(match, room) {
  const v = match.view && typeof match.view === "object" ? match.view : null;
  const logView = v ? {
    players: v.players, mode: v.mode, difficulty: v.difficulty, options: v.options,
  } : null;
  return JSON.stringify([
    match.kind, match.labels, match.seats, match.mode_options, match.options,
    match.log, logView, room.status,
    ONLINE.moveDenied === room.id, capability("moves"),
  ]);
}

function roomUiKey(room) {
  // Version is neutralised: some servers bump it for chat/transport frames. Real
  // visible changes are still captured by seats/turn/outcome/view and the move
  // cursor below; `staleRoomFrame` continues to use the raw version.
  const visible = { ...room, version: 0, chat: [], chatSeq: 0 };
  return [
    roomFrameKey(visible),
    room.view ? JSON.stringify(room.view) : "",
    // Only the paused phase changes Kira's visible status line.
    room.turn?.phase === "paused" ? "paused" : "",
    // Local AI control can change the visible action band without a board version.
    room.agentDriving ? "drive" : "",
    ONLINE.roomError,
    ONLINE.data && ONLINE.data.writable ? "w" : "ro",
    watching(room) ? "watch" : "play",
    ONLINE.readyBusy ? "rb" : "", ONLINE.startBusy ? "sb" : "", ONLINE.agentBusy ? "ab" : "",
    ONLINE.agentInvited === room.id ? "inv" : "", ONLINE.delegateBusy ? "db" : "",
    ONLINE.seatTransferBusy ? "st" : "",
    ONLINE.takeoverBusy ? "tb" : "",
    ONLINE.moveBusy ? "mb" : "", ONLINE.logBusy ? "lb" : "",
    ONLINE.resignArmed === room.id ? "armed" : "", capability("resign") ? "res" : "",
    ONLINE.moveRoom === room.id ? `mv${ONLINE.moveRows.length}:${ONLINE.moveTruncated ? 1 : 0}` : "mv0",
    ONLINE.moveDenied === room.id ? "mvdeny" : "",
    ONLINE.data && ONLINE.data.agentRoom ? ONLINE.data.agentRoom.status : "",
  ].join("|");
}

function removeRoomShell() {
  const shell = ONLINE.roomShell;
  ONLINE.roomShell = null;
  if (!shell) return;
  ONLINE.resultKey = "";
  try {
    if (shell.chat) shell.chat.destroy();
    if (shell.renderer) shell.renderer.destroy();
  } catch {
    /* 销毁失败不影响换房 */
  }
  teardownRoomChat();
  if (shell.root && shell.root.parentNode) shell.root.parentNode.removeChild(shell.root);
}

/**
 * 房间视图（玩家与观战同一套渲染层）。房间壳按 (房间, 棋种, 视角) 复用：
 * 同一帧的轮询不重画；帧变了也只更新文字/按钮，不搬棋盘宿主与聊天面板。
 */
function renderRoom(slot, room) {
  if (!room) return;
  const watch = watching(room);
  const uiKey = `${watch ? "watch|" : ""}${roomUiKey(room)}`;
  const shellKey = roomShellKey(room, watch);
  let shell = ONLINE.roomShell;
  if (shell && (shell.key !== shellKey || shell.slot !== slot)) {
    removeRoomShell();
    shell = null;
  }
  if (shell && ONLINE.roomFrame === uiKey && slot.firstChild) {
    ONLINE.roomFrame = uiKey;
    syncNoticeTicker();
    return;
  }
  ONLINE.roomFrame = uiKey;

  // 换了房间就丢掉上一间的「已邀请/错误」残留
  if (ONLINE.agentInvited && ONLINE.agentInvited !== room.id) ONLINE.agentInvited = "";
  if (!room.id) ONLINE.roomError = "";
  if (ONLINE.moveRoom !== room.id) resetMoveLog(room.id);

  const seated = agentSeated(room);
  if (seated) ONLINE.agentInvited = "";

  const ctx = roomContext(room);
  if (!shell) {
    slot.textContent = "";
    shell = ONLINE.roomShell = buildRoomShell({ slot, room, watch });
    slot.appendChild(shell.root);
  }
  updateRoomShell(shell, room, ctx);
  syncNoticeTicker();
}

/* ---------------- 走子日志（room.move.history） ---------------- */

function resetMoveLog(roomId = "") {
  ONLINE.moveRoom = roomId;
  ONLINE.moveGeneration += 1;
  ONLINE.moveRows = [];
  ONLINE.moveLog = [];
  ONLINE.moveNext = 0;
  ONLINE.moveTruncated = false;
  ONLINE.moveBusy = false;
  ONLINE.logBusy = false;
  ONLINE.moveVersion = -1;
  ONLINE.moveRetryAt = 0;
  ONLINE.moveDenied = "";
}

/**
 * 自动补拉记录：房间版本前进就再拉一次（一局里每落一手都会涨一版），
 * 所以面板始终跟得上，不需要玩家手动点。观战席/未开局/只读部署不拉。
 *
 * 防风暴：`moveVersion` 记的是「尝试过的版本」（无论成败都推进），短暂失败再叠
 * 一个 MOVE_RETRY_MS 退避窗口——同一版本在窗口内绝不重复请求；窗口到期后由
 * 下一次轮询渲染用**同一个 since** 续上（不丢行）；窗口内的「重试」只来自面板按钮。
 */
function ensureMoveLog(room) {
  if (!room || !room.id) return;
  if (ONLINE.moveRoom !== room.id) resetMoveLog(room.id);
  // 观战与玩家同一条读权（服务端 room_moves_history 允许 admitted spectator）。
  if (!room.view) return; // 还没开局：没有走子可记
  if (!(ONLINE.data && ONLINE.data.writable)) return;
  if (ONLINE.logBusy || !capability("moves")) return;
  if (ONLINE.moveDenied === room.id) return; // 本房已明确拒绝：不再自动打
  const version = Number(room.version);
  const target = Number.isInteger(version) ? version : ONLINE.moveVersion + 1;
  if (ONLINE.moveVersion >= target) {
    // 这一版已经尝试过：只有退避窗口到期才允许再自动试一次（同游标续拉）。
    if (!(ONLINE.moveRetryAt && Date.now() >= ONLINE.moveRetryAt)) return;
  }
  loadMoveHistory(room, { auto: true, version: target });
}

/**
 * 轮询兜底：房间帧没变时 `renderRoom` 会提早返回，`updateRoomShell` 里的补拉
 * 就不会发生——一次瞬时失败后，静止的房间要等到下一版才补得回缺的那一行
 * （最坏是终局后最后一手永远缺）。这里让每次轮询都过一遍 `ensureMoveLog`，
 * 闸门（logBusy / moveVersion / moveRetryAt）全在它里面，稳定态只是几次比较。
 */
function pollMoveLog() {
  const data = ONLINE.data;
  if (!data || !data.connected) return;
  const room = boardRoom();
  if (!room || !room.id) return;
  ensureMoveLog(room);
}

/**
 * 拉走子记录（`room.move.history {since}`）。分页与聊天回填同一模式：
 * - since 游标只送服务端返回的 next（`publicCommandPayload` 兜住坏值 → 0）；
 * - 进房/每次版本前进自动补拉，最多 MOVE_PAGE_AUTO 页；剩余页交给面板底部按钮；
 * - 按钮每点一次只走一页，用户自己决定翻多少。
 *
 * 失败语义（门禁裁决，两仓同一张表）：
 * - unsupported_command / 404 / 405 / 501（含 remote_protocol 的 404/405/501：
 *   旧服务端没有这个命令，回的是 text/plain）→ 会话级 markUnsupported("moves")，
 *   日志区说「这间服务器还没有对局记录接口。」；
 * - 403 / 409 → 只记本房 moveDenied（换房/换视角不受影响），文案交给观战/本房说明；
 * - 网络 / 5xx / 503（含网关回的 HTML 页 remote_protocol + 502/503）→ 瞬时：
 *   每版最多一次自动尝试 + MOVE_RETRY_MS 退避，不丢行。
 *
 * 无论成败，finally 都把 moveVersion 推到本次 target：这是防「失败即重试」风暴的
 * 唯一闸门（否则 finally 的 renderOnline 会立刻再触发一次自动尝试）。
 */
async function loadMoveHistory(room, { auto = false, version = null } = {}) {
  if (ONLINE.logBusy || !room || !room.id) return;
  const current = boardRoom();
  if (!current || current.id !== room.id) return;
  if (!(ONLINE.data && ONLINE.data.writable)) return;
  if (!capability("moves")) return;
  if (ONLINE.moveRoom !== room.id) resetMoveLog(room.id);
  // A room/session change bumps moveGeneration (resetMoveLog) or onlineSession.
  // Old pages must not write rows, cursors, errors, or logBusy after that.
  const session = onlineSession;
  const generation = ONLINE.moveGeneration;
  const stillCurrent = () => session === onlineSession
    && generation === ONLINE.moveGeneration
    && ONLINE.moveRoom === room.id;
  const versionNow = Number(current.version);
  const target = Number.isInteger(version) ? version : Number.isInteger(versionNow) ? versionNow : ONLINE.moveVersion;
  ONLINE.logBusy = true;
  renderOnline();
  let pages = 0;
  let payloadSeen = false;
  let transient = false;
  try {
    do {
      const page = await hostApi("/online/command", {
        method: "POST",
        body: commandFrame({
          type: ONLINE_COMMAND.roomMoveHistory,
          room: room.id,
          // 公开命令的载荷只有 since；坏值/缺失一律归 0（服务端也按 0 兜底）。
          payload: publicCommandPayload(ONLINE_COMMAND.roomMoveHistory, { since: ONLINE.moveNext }),
          rid: newRid(),
        }),
      });
      if (!stillCurrent()) return;
      const pageObject = movePageOf(page);
      if (!pageObject) break; // 形状不认识：下面按「后端还没有」收口
      payloadSeen = true;
      const norm = normalizeMoves(pageObject);
      const merged = mergeMoveRows(ONLINE.moveRows, norm);
      ONLINE.moveRows = merged;
      ONLINE.moveLog = movesLog(merged);
      ONLINE.moveTruncated = norm.truncated === true;
      // next 非法/空页（null）时沿用手里游标，不把翻页位置写坏。
      if (Number.isInteger(norm.next) && norm.next >= 0) ONLINE.moveNext = norm.next;
      stashMoveLog(room);
      pages += 1;
      if (!ONLINE.moveTruncated) break;
    } while (pages < (auto ? MOVE_PAGE_AUTO : 1));
    if (!payloadSeen) {
      // 旧服务端：命令存在但回包没有 moves 页 → 视为会话级没有这个能力。
      markUnsupported("moves");
    }
    ONLINE.moveRetryAt = 0;
  } catch (err) {
    if (!stillCurrent()) return;
    const status = Number(err && err.status) || 0;
    const code = String((err && err.code) || "");
    if (code === "unsupported_command" || [404, 405, 501].includes(status)) {
      // 旧服务端没有这个命令，或它回的是 text/plain 404：会话级判「无能力」。
      // remote_protocol 只看状态码：网关的 502/503 HTML 页是瞬时故障，不是没接口，
      // 否则一次网关抖动就把「对局记录」整个会话封掉（要重新登录才回来）。
      markUnsupported("moves");
      ONLINE.moveRetryAt = 0;
    } else if (status === 403 || status === 409) {
      // 观战席与玩家使用同一条自动补拉路径（服务端允许 admitted spectator 读取）。
      // 观战/无权/回合态拒绝：只影响这一间房，不封全局能力（换房当玩家仍可拉）。
      ONLINE.moveDenied = room.id;
      ONLINE.moveRetryAt = 0;
    } else {
      // 网络 / 5xx / 503：瞬时问题，退避后同游标续拉，绝不静默丢行。
      transient = true;
      ONLINE.moveRetryAt = Date.now() + MOVE_RETRY_MS;
      ONLINE.roomError = onlineErrorText(err);
    }
  } finally {
    // A newer generation owns logBusy/version/error state now. Do not clear or
    // overwrite it from this stale request.
    if (!stillCurrent()) return;
    // 风暴闸门：无论成败都算「这一版已经尝试过」。瞬时失败额外进入退避窗口，
    // 到期后由轮询渲染用同一个 since 续上；期间只有面板按钮能主动重试。
    ONLINE.moveVersion = target;
    if (!transient && ONLINE.moveRetryAt) ONLINE.moveRetryAt = 0;
    ONLINE.logBusy = false;
    renderOnline();
  }
}
/**
 * 回合提醒（`room.notice`）：服务端只发给该出手的人，所以这里再核一次
 * 「确实轮到我、且没有交给 AI 代下」。秒数按本地时钟算，deadline 是权威值。
 */
function turnNoticeLine(room) {
  if (!room.notice || watching(room) || room.agentDriving === true || !myTurn(room)) return null;
  const remaining = room.notice.deadline - Date.now() / 1000;
  const text = noticeText(room.notice, { remaining, mine: true });
  if (!text) return null;
  const p = el("p", `online-notice${room.notice.code === "turn_final" ? " is-final" : ""}`, text);
  p.id = "online-notice";
  p.setAttribute("role", "status");
  return p;
}

/** 只在本回合有提醒时跑 1s 定时器；节点消失或提醒结束就自我清理。 */
function syncNoticeTicker() {
  const room = ONLINE.data && ONLINE.data.room;
  const node = typeof document === "undefined" ? null : document.getElementById("online-notice");
  if (node && room && room.notice) {
    if (!ONLINE.noticeTimer) {
      ONLINE.noticeTimer = setInterval(() => {
        const live = document.getElementById("online-notice");
        const current = ONLINE.data && ONLINE.data.room;
        if (!live || !current || !current.notice) {
          clearInterval(ONLINE.noticeTimer);
          ONLINE.noticeTimer = 0;
          return;
        }
        live.textContent = noticeText(current.notice, {
          remaining: current.notice.deadline - Date.now() / 1000,
          mine: true,
        });
      }, 1000);
    }
    return;
  }
  if (ONLINE.noticeTimer) {
    clearInterval(ONLINE.noticeTimer);
    ONLINE.noticeTimer = 0;
  }
}

/** 活跃房间可发言，终局仍可翻阅记录。 */
function liveRoomChat(room) {
  return ["waiting", "starting", "playing"].includes(room?.status);
}

/** 能力判据：后端显式说了就听；没说过先试一次，失败后本次会话收起入口。 */
function capability(name) {
  if (ONLINE.unsupported[name]) return false;
  const caps = ONLINE.data && ONLINE.data.capabilities;
  if (caps && caps[name] === false) return false;
  return true;
}

function markUnsupported(name) {
  ONLINE.unsupported[name] = true;
  if (!ONLINE.data) return;
  ONLINE.data.capabilities = { ...ONLINE.data.capabilities, [name]: false };
}

/**
 * 同一安装在一间房里只能占一个席位：这个房间已经被哪一边占了？
 * 返回 "human" / "agent" / "installation"（只知道占了、分不清）/ ""。
 * 只读 `installation_seated_rooms` 与两份公开投影，不当作权限依据。
 */
function seatedConflict(roomId) {
  if (!roomId || !ONLINE.installationSeated.has(roomId)) return "";
  const human = ONLINE.data && ONLINE.data.room;
  if (human && human.id === roomId && human.seat !== null) return "human";
  const agent = ONLINE.data && ONLINE.data.agentRoom;
  if (agent && agent.id === roomId) return "agent";
  return "installation";
}

function seatedConflictNote(conflict) {
  return conflict ? errorCopy("installation_seated") : "";
}

/** 认输载荷：只取权威房间投影里的两个数，页面不另算、不回退到旧值。 */
function resignPayload(room) {
  if (!room || room.status !== "playing" || room.viewerRole !== "player") return null;
  if (!Number.isInteger(room.seat) || !Number.isInteger(room.chairEpoch)) return null;
  return { seat: room.seat, expected_chair_epoch: room.chairEpoch };
}

/** 认输：沿用本机对局的二次确认（先点一次进入待确认，4 秒后自动复位）。 */
function resignButton(room) {
  const armed = ONLINE.resignArmed === room.id;
  const btn = el("button", `btn ${armed ? "danger" : "ghost"} sm`,
    ONLINE.moveBusy ? "认输中…" : armed ? "再点一次确认认输" : "认输");
  btn.type = "button";
  btn.id = "online-resign";
  btn.disabled = ONLINE.moveBusy || !ONLINE.data.writable;
  btn.addEventListener("click", () => {
    if (!armed) {
      ONLINE.resignArmed = room.id;
      toast("再点一次确认认输", "info");
      renderOnline();
      clearTimeout(ONLINE.resignTimer);
      ONLINE.resignTimer = setTimeout(() => {
        ONLINE.resignTimer = 0;
        ONLINE.resignArmed = "";
        if (ONLINE.data && ONLINE.data.room) renderOnline();
      }, 4000);
      return;
    }
    clearTimeout(ONLINE.resignTimer);
    ONLINE.resignTimer = 0;
    ONLINE.resignArmed = "";
    resignRoom(room);
  });
  return btn;
}

async function resignRoom(room) {
  const payload = resignPayload(room);
  if (!payload) return;
  ONLINE.moveBusy = true;
  renderOnline();
  const result = await onlineCommand(ONLINE_COMMAND.roomResign, { room: room.id, payload });
  ONLINE.moveBusy = false;
  if (!result.ok) {
    const code = ONLINE.lastCommandErrorCode || "";
    const status = ONLINE.lastCommandErrorStatus;
    // 只把「服务端没这个命令」当成没能力：载荷错误/瞬时冲突只提示，
    // 不能让一帧 400 把入口在整个会话里藏掉（刷新前无法重试）。
    if (code === "unsupported_command" || [404, 405, 501].includes(status)) {
      markUnsupported("resign");
    }
  }
  renderOnline();
}

/** 这把椅子是不是本机 AI 坐着（按 identity_id，不按昵称）。 */
function ownsAiSeat(room) {
  const agent = ONLINE.data && ONLINE.data.profiles.agent;
  if (!agent || room.viewerRole !== "player" || room.seat === null) return false;
  const row = mySeat(room);
  return !!(row && row.person && row.person.identity_id === agent.identity_id);
}

/** 建房：room.create 只带 kind，房间可见性用服务端默认（public）。 */
async function createOnlineRoom(kind) {
  const pick = String(kind || "").trim();
  if (!pick || ONLINE.pendingKind) return false;
  if (!boardSupport(pick)) {
    toast(errorCopy("online_board_unsupported"), "error");
    return false;
  }
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return false;
  }
  if (ONLINE.data.room) {
    toast(errorCopy("online_already_in_room"), "error");
    return false;
  }
  ONLINE.pendingKind = pick;
  ONLINE.roomError = "";
  renderOnline();
  let created = "";
  try {
    const data = await onlineCommand(ONLINE_COMMAND.roomCreate, { payload: { kind: pick } });
    if (!data.ok) return false; // onlineCommand 已经 toast 过
    created = String((data.data && (data.data.room_id || data.data.id)) || "");
    if (created) {
      ONLINE.createdRooms.add(created);
      ONLINE.admittedRooms.add(created);
    }
    await loadOnline({ quiet: true });
    return true;
  } finally {
    ONLINE.pendingKind = "";
    renderOnline();
  }
}

/** 加入别人的等待房：受理即记入 admittedRooms，等待房还没绑椅子时也能点准备。 */
async function joinOnlineRoom(roomId) {
  const id = String(roomId || "").trim();
  if (!id || !ONLINE.data || !ONLINE.data.writable) return;
  if (ONLINE.data.room) {
    toast(errorCopy("online_already_in_room"), "error");
    return;
  }
  const result = await onlineCommand(ONLINE_COMMAND.roomJoin, { room: id });
  if (result.ok) {
    ONLINE.admittedRooms.add(id);
    refreshSoon([250]);
  }
}

/**
 * 加入本机 AI 正在坐的同一席（订阅本安装的 driver 视图）。
 * 这不是接管：席位仍属 AI，`chair_epoch` 与执子状态都不变；也不发占席写命令。
 */
async function joinPairedRoom(roomId) {
  const id = String(roomId || "").trim();
  if (!id || !ONLINE.data || !ONLINE.data.writable || ONLINE.pairedJoinRoom) return;
  if (ONLINE.data.room) {
    toast(errorCopy("online_already_in_room"), "error");
    return;
  }
  ONLINE.pairedJoinRoom = id;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomSubscribe, { room: id });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([300, 1000]);
  } finally {
    ONLINE.pairedJoinRoom = "";
    renderOnline();
  }
}

/** 退出观战：命令在途时锁按钮，避免连点把订阅状态和权威快照搅乱。 */
async function exitSpectate() {
  if (!ONLINE.data || !ONLINE.data.writable || ONLINE.spectatorBusy) return;
  ONLINE.spectatorBusy = true;
  renderOnline();
  try {
    await onlineCommand(ONLINE_COMMAND.unspectate, {});
  } finally {
    ONLINE.spectatorBusy = false;
    renderOnline();
  }
}

async function spectateRoom(roomId) {
  const id = String(roomId || "").trim();
  if (!id || !ONLINE.data || !ONLINE.data.writable || ONLINE.spectatorBusy) return;
  if (ONLINE.data.room) {
    toast("你还在自己的房间里，先离开房间再观战", "error");
    return;
  }
  ONLINE.spectatorBusy = true;
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.spectate, { room: id });
    if (result.ok) refreshSoon([300, 900]);
  } finally {
    ONLINE.spectatorBusy = false;
    renderOnline();
  }
}

/** 准备/取消准备：只改自己那把椅子。 */
async function toggleReady(room, ready) {
  if (ONLINE.readyBusy) return;
  ONLINE.readyBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomReady, {
      room: room.id,
      payload: { ready: Boolean(ready) },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([250]);
  } finally {
    ONLINE.readyBusy = false;
    renderOnline();
  }
}

/** 房主开局：服务端自己再校验房主/人数/全员准备。 */
async function startRoom(room) {
  if (ONLINE.startBusy) return;
  ONLINE.startBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomStart, {
      room: room.id,
      payload: { mode: "casual" },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([400, 1200]);
  } finally {
    ONLINE.startBusy = false;
    renderOnline();
  }
}

/** 本机 AI 控制完成后的提示：每个 op 一句，不把内部状态词说给用户。 */
const AGENT_CONTROL_DONE = {
  create: "本机 AI 已开好一桌",
  join: "本机 AI 已入席",
  start: "本机 AI 已开局",
  leave: "本机 AI 已离桌",
};

/**
 * 本机 AI 的一切操作都走宿主的专用控制端点 `POST /online/agent/control`：
 * 浏览器永远拿不到 agent 的会话凭据，也不在这里替它拼房间/座位。
 * 请求体现在统一由 `agentControlBody` 生成（只允许服务端认识的键）。
 * 当前会话已提交成功返回 true（即使旧 ACK 不再更新 UI，建桌弹窗仍可关闭）；
 * 当前失败返回 false，被更新命令盖过的失败返回 null（不显示错误）。换会话返回 false，调用方不更新弹窗。
 */
async function agentControl(op, { room = "", kind = "", visibility = "", payload } = {}) {
  if (ONLINE.agentControlBusy) return false;
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return false;
  }
  const body = agentControlBody(op, { room, kind, visibility, payload });
  if (!body) {
    // 本地预检失败：房间号形状不对时给具体提示，而不是笼统的「请求没被接受」
    const badRoom = op !== "create" && !looksLikeRoomId(room);
    ONLINE.roomError = errorCopy(badRoom ? "online_room_id_bad" : "invalid_request");
    renderOnline();
    return false;
  }
  ONLINE.agentControlBusy = op;
  ONLINE.roomError = "";
  renderOnline();
  const session = onlineSession;
  const reqSeq = ++onlineReqSeq;
  try {
    const data = await hostApi("/online/agent/control", { method: "POST", body });
    if (session !== onlineSession) return false;
    const done = op === "ready"
      ? (payload && payload.ready ? "本机 AI 已就位" : "本机 AI 已取消准备")
      : AGENT_CONTROL_DONE[op] || "已交给本机 AI";
    if (reqSeq >= onlineLastCmdSeq) {
      onlineLastCmdSeq = ++onlineReqSeq;
      if (op === "join") {
        ONLINE.agentJoinId = "";
        ONLINE.privateJoinOpen = false;
      }
      // 这是 ACK，不是快照；只接纳明确返回的占席列表（包括空列表）。
      if (Array.isArray(data?.installation_seated_rooms)) {
        const { installationSeatedRooms } = normalizeOnlineState(data);
        syncInstallationSeats(installationSeatedRooms);
      }
      if (op === "start") noteTakeoverPermission(room, payload?.allow_takeover === true);
      toast(done, "ok");
    }
    refreshSoon([300, 900, 1800]);
    return true;
  } catch (err) {
    if (session !== onlineSession) return false;
    if (reqSeq < onlineLastCmdSeq) return null;
    ONLINE.roomError = onlineErrorText(err);
    toast(ONLINE.roomError, "error");
    return false;
  } finally {
    if (session === onlineSession) {
      ONLINE.agentControlBusy = "";
      renderOnline();
    }
  }
}

/** AI 是房主时由它自己开局（同一个控制端点，只带允许的开局设置）。 */
function startRoomByAgent(room, settings) {
  return agentControl("start", { room: room.id, payload: settings || { mode: "casual" } });
}

/**
 * 提交渲染器给出的动作（`onPlace({move})`）。
 * 渲染器已经做过该棋种的选择/升变/选色/叫分，这里不再二次解释，
 * 只原样拼成服务端 `{type:"move", move}`，并带齐 CAS 三件套。
 */
async function submitRendererMove(move) {
  const room = ONLINE.data && ONLINE.data.room;
  if (!room || ONLINE.moveBusy) return;
  const text = String(move == null ? "" : move).trim();
  if (!text) return;
  if (watching(room)) return; // 观战渲染器不会给按钮，这里再兜一层
  if (!humanTurn(room)) return;
  const payload = roomActionPayload(room, { type: "move", move: text });
  if (!payload) {
    ONLINE.roomError = "回合还没同步好，稍等一下再出手";
    renderOnline();
    return;
  }
  ONLINE.moveBusy = true;
  ONLINE.roomError = "";
  syncBoard();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomAction, { room: room.id, payload });
    if (!result.ok) {
      ONLINE.roomError = ONLINE.lastCommandError || "";
      // 棋局已经变了（对手先落子/回合过期）：立刻同步一次，别让人对着旧盘重试
      loadOnline({ quiet: true });
    } else {
      refreshSoon([250, 900]);
    }
  } finally {
    ONLINE.moveBusy = false;
    syncBoard();
    renderOnline();
  }
}

/** Waiting-room own-installation seat transfer. The browser sends only the
 *  target owner; the host backend resolves the CAS version. Presence of
 *  `seatTransfer` is the authority gate. */
function seatTransferButton(room) {
  const transfer = room && room.seatTransfer;
  if (!transfer) return null;
  const btn = el(
    "button",
    "btn primary sm online-seat-transfer",
    ONLINE.seatTransferBusy
      ? "提交中…"
      : transfer.owner === "human" ? "换我入座" : "交给 AI 入座"
  );
  btn.type = "button";
  btn.id = "online-seat-transfer";
  btn.disabled = ONLINE.seatTransferBusy || !ONLINE.data.writable;
  btn.addEventListener("click", () => transferWaitingSeat(room));
  return btn;
}

async function transferWaitingSeat(room) {
  const transfer = room && room.seatTransfer;
  if (!transfer || ONLINE.seatTransferBusy || !ONLINE.data || !ONLINE.data.writable) return;
  ONLINE.seatTransferBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomSeatTransfer, {
      room: room.id,
      payload: { owner: transfer.owner },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([0, 300, 900]);
  } finally {
    ONLINE.seatTransferBusy = false;
    renderOnline();
  }
}

/** 切换本机 AI 执子：仅插件消费 `room.control {agent_driving}`。 */
async function toggleDelegate(room, delegate) {
  if (ONLINE.delegateBusy) return;
  ONLINE.delegateBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomControl, {
      room: room.id,
      payload: { agent_driving: Boolean(delegate) },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([300, 1000]);
  } finally {
    ONLINE.delegateBusy = false;
    renderOnline();
  }
}

/** 从本机 AI 手里收回这一席：`room.takeover`，payload 必须为空。 */
async function takeOverAgentSeat(room) {
  if (ONLINE.takeoverBusy || !room || !room.id) return;
  const roomId = room.id;
  ONLINE.takeoverBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomTakeover, { room: room.id });
    if (!result.ok) {
      if (ONLINE.lastCommandErrorCode === "unsupported_command" || [404, 405, 501].includes(ONLINE.lastCommandErrorStatus)) {
        ONLINE.takeoverDenied.add(roomId);
      }
      ONLINE.roomError = ONLINE.lastCommandError || "";
    } else {
      ONLINE.takeoverDenied.delete(roomId);
      refreshSoon([300, 1000]);
    }
  } finally {
    ONLINE.takeoverBusy = false;
    renderOnline();
  }
}

/**
 * 邀请 AI 入席：POST /online/agent/join {}（宿主鉴权 + 只读部署会被服务端拦）。
 * 后端是「发出后异步入席」，返回的 state 可能还没包含座位，所以成功后短轮询几次。
 */
async function inviteOnlineAgent(room) {
  if (!ONLINE.data || !ONLINE.data.writable || ONLINE.agentBusy) return;
  ONLINE.agentBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const data = await hostApi("/online/agent/join", { method: "POST", body: {} });
    if (data && typeof data === "object" && ["configured", "connected", "lobby", "profiles", "room"].some((k) => k in data)) {
      ONLINE.data = normalizeOnline(data);
      ONLINE.state = resolveState(ONLINE.data, "ok");
    }
    ONLINE.agentInvited = room.id;
    toast(`已邀请${agentName()}入席`, "ok");
    scheduleAgentRefresh();
  } catch (err) {
    ONLINE.roomError = onlineErrorText(err);
  } finally {
    ONLINE.agentBusy = false;
    renderOnline();
  }
}

/** 入席是异步的：短轮询几次，让座位/错误尽快出现。 */
function scheduleAgentRefresh() {
  clearTimers();
  for (const delay of [700, 1800, 3500]) {
    ONLINE.timers.push(setTimeout(refreshOnlineIfReady, delay));
  }
  // 服务端受理了但一直没坐下：别把按钮永久锁在「等待中」，给一次重试
  ONLINE.timers.push(setTimeout(() => {
    const room = ONLINE.data && ONLINE.data.room;
    if (!room || agentSeated(room)) return;
    if (!ONLINE.agentInvited) return;
    ONLINE.agentInvited = "";
    ONLINE.roomError = `${agentName()}还没坐下，可以再试一次`;
    renderOnline();
  }, 9000));
}

/** 轮询重渲染前，把正在输入的大厅/房间草稿接回来（别让人打字打到一半被清空）。
 * 「AI 加入这桌」的房间号也在其中：值与内存同步，这里额外记住焦点和选区。 */
function captureOnlineDraft() {
  const active = document.activeElement;
  if (!active || typeof active.closest !== "function") return null;
  if (active.id === "online-agent-join-id") {
    return {
      join: true,
      start: active.selectionStart,
      end: active.selectionEnd,
      direction: active.selectionDirection,
    };
  }
  const wrap = active.closest(".online-compose");
  if (!wrap || !wrap.closest("#online-hall")) return null;
  const lobby = !!wrap.closest("#online-lobby");
  return {
    value: lobby ? ONLINE.lobbyDraft : active.value,
    room: !!wrap.closest("#online-room"),
    start: active.selectionStart,
    end: active.selectionEnd,
  };
}

function restoreOnlineDraft(draft) {
  if (!draft) return;
  if (draft.join) {
    const input = $("online-agent-join-id");
    if (!input || input.disabled) return;
    input.focus({ preventScroll: true });
    if (typeof draft.start === "number" && typeof input.setSelectionRange === "function") {
      try {
        input.setSelectionRange(draft.start, draft.end ?? draft.start, draft.direction || "none");
      } catch {
        /* 非文本输入没有选区，忽略 */
      }
    }
    return;
  }
  const scope = draft.room ? "#online-room" : "#online-lobby";
  const input = document.querySelector(`${scope} .online-compose input`);
  if (!input || input.disabled) return;
  input.value = draft.value;
  input.focus({ preventScroll: true });
  if (typeof draft.start === "number" && typeof input.setSelectionRange === "function") {
    try { input.setSelectionRange(draft.start, draft.end ?? draft.start); } catch { /* 非文本输入忽略 */ }
  }
}

/** 大厅聊天的滚动锚点：贴底才跟着新消息走，向上阅读时保持原位并计未读。 */
function captureLobbyScroll() {
  const box = document.querySelector("#online-lobby #lobby-chat");
  // 隐藏的 tab 里量不到真实位置：保留上一次的锚点，别把阅读位置写成 0。
  if (!box || !box.clientHeight) return ONLINE.lobbyScroll;
  const distance = box.scrollHeight - box.clientHeight - box.scrollTop;
  ONLINE.lobbyScroll = { top: box.scrollTop, atBottom: distance <= 24 };
}

function restoreLobbyScroll() {
  const box = document.querySelector("#online-lobby #lobby-chat");
  if (!box) return;
  // 滚动监听在列创建时只绑一次（面板跨轮询复用），这里只还原阅读锚点。
  if (ONLINE.lobbyScroll.atBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = ONLINE.lobbyScroll.top;
}

/** 失败回填：先写进当前视图里的活输入框，再重绘（只补空输入框）。 */
function restoreComposerText(scope, text) {
  const input = document.querySelector(`${scope} .online-compose input`);
  if (!input || input.disabled || input.value) return;
  input.value = text;
  if (document.activeElement === input) {
    const end = text.length;
    try { input.setSelectionRange(end, end); } catch { /* 老浏览器忽略 */ }
  }
}

/* ---------------- 渲染：在线卡 ---------------- */

function flushDeferredOnlineRender() {
  if (!onlineRenderDeferred) return;
  queueMicrotask(() => {
    if (onlineRenderDeferred && !ONLINE.lobbyMenu && !ONLINE.lobbyMention) renderOnline();
  });
}

function renderOnline() {
  const card = onlineCard();
  if (!card) return;
  const data = ONLINE.data;
  const context = JSON.stringify([
    onlineSession, data?.configured, data?.connected, data?.active, data?.writable,
    data?.autoLogin, data?.allowHttp, data?.allowHttpLocked, data?.base_url,
    data?.profiles?.human?.identity_id, data?.profiles?.agent?.identity_id,
    !!data?.lobby, data?.room?.id, data?.spectatorRoom?.id,
    ONLINE.linkAction, ONLINE.prefBusy, ONLINE.forgetArmed,
  ]);
  if (ONLINE.lobbyMenu || ONLINE.lobbyMention) {
    // 普通大厅更新延迟重绘，保留浮层锚点；切房、断线等变化不能被浮层挡住。
    if (context === renderedOnlineContext) {
      onlineRenderDeferred = true;
      return;
    }
    closeChatMenu();
    closeMentionPop();
  }
  onlineRenderDeferred = false;
  renderedOnlineContext = context;
  const connected = !!(data && data.connected);
  // Registered but offline: credentials stay, re-enrolling would only 409;
  // offer 「上线」 only.
  const registered = !!(data && data.configured);
  // active: connection task started (may be reconnecting); connected only means ready.
  const active = !!(data && data.active);
  const linkActive = active || connected;
  const writable = data ? data.writable : true;
  const locked = ONLINE.busy || ONLINE.linkAction || ONLINE.prefBusy || !writable;
  const connecting = !connected && active;
  const state = ONLINE.busy || ONLINE.linkAction || connecting ? "busy" : ONLINE.state;
  card.dataset.state = state;

  const label = $("online-state");
  if (label) {
    // 「连接中」/「已离线」 only appear with saved credentials; never mix with
    // a never-logged-in 「未连接」. A read-only deployment can still be connected:
    // 「只读」 must not read as a normal 「已连接」.
    label.textContent = connected
      ? stateLabel(writable ? "ok" : "readonly")
      : registered
        ? connecting || ONLINE.linkAction === "connect" ? "· 连接中" : "· 已离线"
        : stateLabel(state);
  }

  const form = $("online-form");
  const body = $("online-body");
  if (form) form.classList.toggle("hidden", connected || registered);
  if (body) body.classList.toggle("hidden", !connected && !registered);

  // The startup preference is filled from server state only; toggling never caches credentials locally.
  const autoBox = $("online-auto-login");
  if (autoBox) {
    autoBox.checked = data ? data.autoLogin === true : false;
    autoBox.disabled = locked || !data;
  }

  // 地址：固定服务器时只读展示；否则回填上次的地址（不含任何凭据），令牌框永远空
  const urlInput = $("online-url");
  const fixed = data && data.server_url ? data.server_url : "";
  if (urlInput) {
    if (fixed) {
      urlInput.value = fixed;
      urlInput.readOnly = true;
    } else {
      urlInput.readOnly = false;
      if (!urlInput.value && data && data.base_url) urlInput.value = data.base_url;
    }
  }
  const fixedNote = $("online-server-note");
  if (fixedNote) fixedNote.classList.toggle("hidden", !fixed);
  const readonlyNote = $("online-readonly-note");
  if (readonlyNote) readonlyNote.classList.toggle("hidden", writable);
  // Plain-HTTP switch: mirrors the effective server value. The host plugin can
  // force it on (`allow_http_locked`): the box then stays checked and cannot be
  // turned off from this page. A fixed https address is never parsed or judged
  // here, so the switch would have nothing to govern and stays hidden; a fixed
  // plain-http address still needs it, because it governs the egress policy.
  const allowPref = $("online-allow-http-pref");
  if (allowPref) {
    const allowRelevant = !fixed || /^http:\/\//i.test(fixed) || data?.allowHttp === true;
    allowPref.classList.toggle("hidden", !allowRelevant);
  }
  const allowBox = $("online-allow-http");
  if (allowBox) {
    allowBox.checked = data ? data.allowHttp === true : false;
    allowBox.disabled = locked || !data || data.allowHttpLocked === true;
  }
  const allowLockedNote = $("online-allow-http-locked");
  if (allowLockedNote) {
    allowLockedNote.classList.toggle("hidden", !(data && data.allowHttpLocked === true));
  }
  // Shown only when the server allows http: plain http traffic is unencrypted.
  // The host plugin can force that mode; in that case keep the classic wording
  // that says the plugin config is what allows it.
  const httpNote = $("online-http-note");
  if (httpNote) {
    httpNote.classList.toggle("hidden", !(data && data.allowHttp === true));
    httpNote.textContent = data && data.allowHttpLocked === true
      ? "宿主插件已允许公网 HTTP；明文连接可能泄露令牌，建议使用 HTTPS。"
      : "已允许明文 HTTP；令牌会以明文发出，建议使用 HTTPS。";
  }
  for (const id of ["online-url", "online-token", "online-connect", "online-token-eye"]) {
    const node = $(id);
    if (node) node.disabled = locked;
  }
  const connect = $("online-connect");
  if (connect) connect.textContent = ONLINE.busy ? "登录中…" : "登录大厅";

  const meta = $("online-meta");
  if (meta) {
    // With saved credentials the connection state is explained by the landing note below,
    // so the same sentence is not printed twice.
    meta.textContent = connected
      ? "已连上在线大厅。本机的棋桌和对局照常可用。"
      : registered
        ? "本机的棋桌和对局照常可用。"
        : "连上后可以和别的机器的人同坐一桌；本机棋桌不用登录。";
  }
  const offlineNote = $("online-offline-note");
  if (offlineNote) {
    offlineNote.classList.toggle("hidden", connected || !registered);
    offlineNote.textContent = connecting
      ? "正在用已保存的登录连接在线大厅；连上后就会出现成员、房间和聊天。"
      : "登录已经保存，当前不在线。点「上线」用已保存的登录重新连接；本机的棋桌和对局照常可用。";
  }

  // `active` (not connected) means the task started: offer 「离线」 to cancel even while reconnecting.
  const connectNow = $("online-connect-now");
  if (connectNow) {
    connectNow.classList.toggle("hidden", !registered || linkActive);
    connectNow.disabled = locked;
    connectNow.textContent = ONLINE.linkAction === "connect" ? "上线中…" : "上线";
  }
  const disconnect = $("online-disconnect");
  if (disconnect) {
    disconnect.classList.toggle("hidden", !linkActive);
    disconnect.disabled = locked;
    disconnect.textContent = ONLINE.linkAction === "disconnect" ? "断开中…" : "离线";
  }
  // 忘记登录 participates in the same mutex: never let it run (or look runnable)
  // while another full-state action is adopting.
  const forget = $("online-forget");
  if (forget) {
    forget.disabled = locked;
    // The armed label must survive every repaint: it is derived from state, not
    // written once by the click handler.
    forget.textContent = ONLINE.linkAction === "forget"
      ? "忘记中…"
      : ONLINE.forgetArmed ? "确认忘记？" : "忘记登录";
    forget.classList.toggle("danger", ONLINE.forgetArmed && ONLINE.linkAction !== "forget");
  }

  // Keep one read-only explanation (outside the form / saved-login body), not a red error.
  if (!ONLINE.busy && !ONLINE.linkAction && !ONLINE.prefBusy && ONLINE.state !== "bad") {
    showOnlineError("online-login-err", "");
  } else if (ONLINE.state === "bad" && ONLINE.error) {
    showOnlineError("online-login-err", ONLINE.error);
  }
  // Saved-credential action failures stay on state: re-applying them here keeps
  // the message visible after finally's re-render; the next action clears it.
  if (!ONLINE.linkAction && !ONLINE.prefBusy) showOnlineError("online-link-err", ONLINE.linkError);

  const summary = $("online-summary");
  if (summary) {
    summary.textContent = "";
    const shown = (data && (data.base_url || data.server_url)) || "";
    if (shown) {
      summary.appendChild(document.createTextNode("服务器："));
      const b = document.createElement("b");
      b.textContent = shown;
      summary.appendChild(b);
    }
    if (ONLINE.busy) summary.appendChild(document.createTextNode("正在连服务器…"));
  }

  syncHallActions();
  if (leaderboard) leaderboard.syncConnection(!!(data && data.connected));
  // 切到「本地棋桌」时整页在线面板是隐藏的：这时的轮询不重画大厅/档案，
  // 否则阅读位置会被量成 0、未读也被误标已读。回到在线 tab 会补一次渲染。
  const panel = $("panel-online");
  if (panel && panel.classList.contains("hidden")) {
    // 切到「本地棋桌」时大厅 DOM 只是隐藏：停掉缓存中的语音，避免后台继续出声。
    ONLINE.hallView = "";
    disposeLobbyMedia();
    syncOnlineTab();
    return;
  }
  if (connected) {
    renderProfiles();
    renderAgentRoom();
  } else {
    if ($("online-profiles")) $("online-profiles").textContent = "";
    const agentSlot = $("online-agent-room");
    if (agentSlot) {
      agentSlot.textContent = "";
      agentSlot.classList.add("hidden");
    }
  }
  const draft = captureOnlineDraft();
  captureLobbyScroll();
  renderHall();
  // renderRoom no longer repaints on a chat-only frame: the poll side must
  // reconcile the room chat snapshot through the store.
  reconcileRoomChat(boardRoom());
  pollMoveLog();
  restoreOnlineDraft(draft);
  restoreLobbyScroll();
  updateChatJump();
  syncOnlineTab();
  syncNoticeTicker();
}

/* ---------------- 命令 ---------------- */

async function onlineCommand(type, { room = "", payload, rid = "" } = {}) {
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return { ok: false };
  }
  const session = onlineSession;
  try {
    const data = await hostApi("/online/command", {
      method: "POST",
      body: commandFrame({ type, room, payload, rid: rid || newRid() }),
    });
    if (session !== onlineSession) return { ok: false };
    ONLINE.roomError = "";
    ONLINE.lastCommandErrorCode = "";
    // 命令响应比任何在途 GET 都新：占一个更大的号，旧 GET 回来时会被丢弃。
    onlineLastCmdSeq = ++onlineReqSeq;
    // Commands may return a non-state result (e.g. lobby chat ack): only a
    // state-shaped reply is adopted; a chat ACK is complete on its own and
    // must not trigger an extra GET /online.
    const looksLikeState = data && typeof data === "object"
      && ["configured", "connected", "lobby", "profiles", "room"].some((key) => key in data);
    // 真实聊天 ACK 是 `{applied, msg_id, seq/chat_seq}`，不带 rid；用 applied+msg_id
    // 认它，别因缺 rid 把一次完整回执当成未知结果再 GET。
    const ackShaped = data && typeof data === "object" && "applied" in data && "msg_id" in data;
    if (looksLikeState) {
      const next = adoptOnline(data);
      ONLINE.lastApplied = next && next.room
        ? { roomId: next.room.id, version: next.room.version, seq: next.room.seq }
        : null;
      ONLINE.state = resolveState(ONLINE.data, "ok");
      renderOnline();
    } else if (!ackShaped) {
      await loadOnline({ quiet: true });
      if (session !== onlineSession) return { ok: false };
    }
    ONLINE.lastCommandError = "";
    // 离开后不再把旧的 create/join 受理记录当成「这一席还是我的」。
    if (type === ONLINE_COMMAND.roomLeave && room) ONLINE.admittedRooms.delete(room);
    return { ok: true, data };
  } catch (err) {
    if (session !== onlineSession) return { ok: false };
    ONLINE.lastCommandError = onlineErrorText(err);
    ONLINE.lastCommandErrorCode = String((err && err.code) || "");
    ONLINE.lastCommandErrorStatus = Number((err && err.status) || 0);
    toast(ONLINE.lastCommandError, "error");
    return { ok: false };
  }
}

/* ---------------- 登录 / 忘记 ---------------- */

function resetOnlineSession() {
  ++onlineSession;
  onlineLastCmdSeq = ++onlineReqSeq;
  resetOnlineRetry();
  ONLINE.lastApplied = null;
  ONLINE.agentControlBusy = "";
  ONLINE.seatTransferBusy = false;
  ONLINE.agentStart.allow_takeover = true;
  ONLINE.takeoverPermission.clear();
  ONLINE.takeoverDenied.clear();
  ONLINE.unsupported = {}; // 换服/换账号后重新探测能力，不把旧服务端的结论带到新会话
  syncInstallationSeats([]);
  ONLINE.hallView = "";
  disposeLobbyMedia();
  resetOnlineChatState();
}

/** Re-judge the address field under the current allow-http mode. The switch
 *  changes exactly which plain-http origins are acceptable, so a stale
 *  insecure-URL rejection must clear (or come back) without waiting for a
 *  submit; otherwise 登录大厅 stays blocked by an error that no longer applies. */
function revalidateOnlineUrl() {
  const input = $("online-url");
  const box = $("online-url-err");
  if (!input || !box || input.readOnly) return;
  const text = String(input.value || "").trim();
  // An untouched empty field is not an error yet; never greet the toggle with one.
  if (!text) {
    showOnlineError("online-url-err", "");
    return;
  }
  const parsed = normalizeServerUrl(text, { allowHttp: ONLINE.data?.allowHttp === true });
  const hadError = !box.classList.contains("hidden");
  // Plain http is re-judged every time (that is what the switch controls);
  // any other message is re-applied only if the user was already seeing it.
  if (parsed.error === "online_insecure_url" || (hadError && parsed.error)) {
    showOnlineError("online-url-err", errorCopy(parsed.error));
  } else {
    showOnlineError("online-url-err", "");
  }
}

async function submitOnlineLogin(ev) {
  ev.preventDefault();
  if (ONLINE.busy || ONLINE.linkAction || ONLINE.prefBusy) return;
  clearOnlineErrors();

  const urlInput = $("online-url");
  const fixed = ONLINE.data && ONLINE.data.server_url ? ONLINE.data.server_url : "";
  let url = fixed;
  if (!url) {
    // Only server state can relax http; the browser preference is not authority.
    const parsed = normalizeServerUrl(urlInput.value, {
      allowHttp: ONLINE.data?.allowHttp === true,
    });
    if (parsed.error) {
      showOnlineError("online-url-err", errorCopy(parsed.error));
      urlInput.focus();
      return;
    }
    url = parsed.url;
    urlInput.value = parsed.url;
  }

  const tokenInput = $("online-token");
  const token = tokenInput.value.trim();
  tokenInput.value = ""; // 先清空：提交后无论成败都不把令牌留在 DOM 里
  if (!token) {
    showOnlineError("online-token-err", errorCopy("online_token_missing"));
    tokenInput.focus();
    return;
  }

  // Default false: the body stays {url, token}; only a checked box adds the optional auto_login.
  const autoLogin = $("online-auto-login")?.checked === true;

  ONLINE.busy = true;
  renderOnline();
  try {
    const reply = await hostApi("/online/login", {
      method: "POST",
      body: autoLogin ? { url, token, auto_login: true } : { url, token },
    });
    ONLINE.data = null;
    resetOnlineSession();
    // Fixed contract: login returns the full state, including auto_login.
    adoptOnline(reply);
    ONLINE.state = resolveState(ONLINE.data, "ok");
    ONLINE.error = "";
    toast("已登录在线大厅", "ok");
    // 刚连上就切到在线视图：点「登录大厅」的意图就是进大厅。
    showHubTab("online");
  } catch (err) {
    ONLINE.state = "bad";
    ONLINE.error = onlineErrorText(err);
  } finally {
    ONLINE.busy = false;
    renderOnline();
    scheduleOnlinePoll();
  }
}

async function forgetOnline() {
  if (!ONLINE.data || !ONLINE.data.writable) return;
  // One full-state action at a time: connect / disconnect / the preference
  // write / the first login all adopt whole /online snapshots, so their order
  // must be total. The buttons are also disabled by the same flags.
  if (ONLINE.busy || ONLINE.linkAction || ONLINE.prefBusy) return;
  ONLINE.linkAction = "forget";
  renderOnline();
  try {
    const data = await hostApi("/online/logout", { method: "POST", body: {} });
    // The logout reply is newer than any GET launched before it: claim the
    // sequence so late reads cannot resurrect the logged-in state.
    onlineLastCmdSeq = ++onlineReqSeq;
    clearTimers();
    ONLINE.data = null;
    resetOnlineSession();
    // Fixed contract: logout returns the full state, which keeps auto_login.
    if (data && typeof data === "object" && "configured" in data) {
      const next = adoptOnline(data);
      ONLINE.lastApplied = next && next.room
        ? { roomId: next.room.id, version: next.room.version, seq: next.room.seq }
        : null;
    }
    ONLINE.state = "idle";
    ONLINE.error = "";
    ONLINE.agentInvited = "";
    ONLINE.agentJoinId = "";
    ONLINE.privateJoinOpen = false;
    ONLINE.roomError = "";
    clearOnlineErrors();
    const tokenInput = $("online-token");
    if (tokenInput) tokenInput.value = "";
    toast("已忘记这台服务器的登录", "ok");
  } catch (err) {
    toast(onlineErrorText(err), "error");
  } finally {
    ONLINE.linkAction = "";
    renderOnline();
    scheduleOnlinePoll();
  }
  await loadOnline({ quiet: true });
}

/** First click arms 忘记登录, the second one inside the window runs the logout.
 *  The host renders plugin pages in a sandboxed iframe without `allow-modals`,
 *  so window.confirm is blocked there and silently returns false: the dialog
 *  never appeared and the button looked dead. */
function onForgetClick() {
  if (!ONLINE.data || !ONLINE.data.writable) return;
  if (ONLINE.busy || ONLINE.linkAction || ONLINE.prefBusy) return;
  forgetConfirm.click();
}

/* ---------------- 绑定 ---------------- */

/** 首页启动时调用一次：绑定折叠卡，静默拉一次在线状态。 */
export function initOnlineHub() {
  const card = onlineCard();
  if (!card) return;
  if (card.dataset.bound === "1") return;
  card.dataset.bound = "1";

  forgetConfirm = createArmConfirm({
    state: ONLINE,
    key: "forgetArmed",
    onChange(armed) {
      // The label alone is terse; spell out what the second click clears. The
      // startup-auto-login preference is kept, so say that too.
      if (armed) {
        toast("再点一次确认忘记：会清掉这台机器保存的凭据，启动时自动登录的勾选会保留", "info");
      }
      renderOnline();
    },
    onConfirm: () => { forgetOnline(); },
  });

  linkControl = createOnlineLinkControl({
    state: ONLINE,
    api: hostApi,
    acceptState(reply) {
      // A state reply is newer than any in-flight GET: claim a larger request
      // sequence so the stale GET is dropped.
      onlineLastCmdSeq = ++onlineReqSeq;
      const next = adoptOnline(reply);
      // Keep the applied-room frame in step with onlineCommand: without this,
      // a disconnect/reconnect cycle could leave lastApplied pointing at a room
      // version the next poll would (wrongly) discard as stale.
      ONLINE.lastApplied = next && next.room
        ? { roomId: next.room.id, version: next.room.version, seq: next.room.seq }
        : null;
      return next;
    },
    render: renderOnline,
    schedulePoll: scheduleOnlinePoll,
    toast,
    errorText: onlineErrorText,
    setLinkError: setOnlineLinkError,
    showOnlineTab: () => showHubTab("online"),
    revalidateUrl: revalidateOnlineUrl,
    disarmForget: () => forgetConfirm.disarm(),
  });

  initHubTabs();
  initRoomDialogs();
  leaderboard = createLeaderboard({
    online: ONLINE,
    api,
    errorText: onlineErrorText,
    showHubTab,
  });
  leaderboard.init();
  $("online-form").addEventListener("submit", submitOnlineLogin);
  $("online-forget").addEventListener("click", onForgetClick);
  $("online-refresh").addEventListener("click", () => loadOnline({ quiet: true }));
  $("online-hall-refresh")?.addEventListener("click", () => loadOnline({ quiet: true }));
  $("online-auto-login")?.addEventListener("change", (e) => linkControl.saveAutoLogin(e.currentTarget.checked === true));
  $("online-allow-http")?.addEventListener("change", (e) => linkControl.saveAllowHttp(e.currentTarget.checked === true));
  $("online-connect-now")?.addEventListener("click", () => linkControl.connect());
  $("online-disconnect")?.addEventListener("click", () => linkControl.disconnect());

  $("online-token-eye").addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const input = $("online-token");
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    btn.setAttribute("aria-pressed", reveal ? "true" : "false");
    btn.textContent = reveal ? "隐藏" : "显示";
    input.focus();
  });

  $("online-url").addEventListener("input", () => showOnlineError("online-url-err", ""));
  $("online-token").addEventListener("input", () => showOnlineError("online-token-err", ""));

  // Opening an unloaded card explicitly probes the endpoint.
  card.addEventListener("toggle", () => {
    const bar = card.closest(".hero-bar");
    if (bar) bar.classList.toggle("online-open", card.open);
    if (card.open && !ONLINE.data) loadOnline({ quiet: true });
  });

  document.addEventListener("compositionstart", (e) => e.target.closest?.(".online-compose") && e.target.classList.add("is-composing"));
  document.addEventListener("compositionend", (e) => e.target.classList.remove("is-composing"));
  const catchUp = () => scheduleOnlinePoll({ catchUp: true });
  document.addEventListener("visibilitychange", catchUp);
  window.addEventListener("online", catchUp);
  window.addEventListener("offline", catchUp);
  // 窄屏整屏群聊：软键盘/横竖屏改变视觉视口时同步面板高度（只在不展开时直接返回）。
  bindLobbyChatSheet();

  loadOnline({ quiet: true });
}

/** 测试专用：把「当前挂在槽里的房间壳」按真实结构挂上，覆盖 playing→settled 的切换路径。 */
export function setRoomShellForTest(shell) {
  ONLINE.roomShell = shell;
}

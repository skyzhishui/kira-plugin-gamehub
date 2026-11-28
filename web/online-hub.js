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
 * - 观战是服务端下发的独立 spectator_room（只读）；本机 AI 的房间只走
 *   POST /online/agent/control，浏览器永远拿不到 agent 的会话凭据。
 */

import { hostApi } from "./shared/api.js?v=k16";
import { toast } from "./shared/toast.js";
import { GAME_NAMES } from "./shared/matches.js?v=k16";
import { ensureGameSheets, loadGameModule } from "./games/registry.js?v=k17";
import { confettiBurst } from "./shared/confetti.js";
import {
  BOARD_KINDS,
  SPECTATE_NOTE,
  agentControlBody,
  avatarFallback,
  boardSupport,
  canStart,
  chatPayload,
  commandFrame,
  errorCopy,
  humanTurn,
  looksLikeRoomId,
  mergeChatEvents,
  mySeat,
  myTurn,
  newRid,
  normalizeEvents,
  normalizeOnlineState,
  normalizeServerUrl,
  noticeText,
  profileLabel,
  profilesShareName,
  resolveState,
  roomActionPayload,
  rendererMatch,
  roomFrameKey,
  safeAvatarUrl,
  seatsFromViewer,
  staleRoomFrame,
  seatBounds,
  seatLabel,
  seatLayout,
  sharedDisplayNames,
  shortUid,
  stateLabel,
  waitingReadiness,
} from "./shared/online-core.js?v=k32";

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
  roomChatHistory: "room.chat.history",
  roomCreate: "room.create",
  roomJoin: "room.join",
  roomLeave: "room.leave",
  roomReady: "room.ready",
  roomStart: "room.start",
  roomAction: "room.action",
  // 认输：载荷只含权威视图里的 seat / expected_chair_epoch（宿主后端再复核）。
  roomResign: "room.resign",
  roomTakeover: "room.takeover",
  roomDelegate: "room.delegate",
  roomSeatTransfer: "room.seat.transfer",
  spectate: "spectate.subscribe",
  unspectate: "spectate.unsubscribe",
};

/** 牌桌类棋种：宿主是宽牌桌，不是正方形棋盘（CSS 也按这个分档）。 */
const CARD_KINDS = new Set(["uno", "doudizhu"]);

/** 每个棋种「出手」的说法：一句人话，不把棋类术语套到牌桌上。 */
const TURN_VERB = {
  gomoku: "落子", reversi: "落子", chess: "走子",
  uno: "出牌", doudizhu: "出牌", aeroplane: "掷骰",
};

/** 按服务端局面细分动作词（斗地主叫分 ≠ 出牌，UNO 挑战 ≠ 出牌）。 */
function turnVerb(room) {
  const phase = room && room.view && typeof room.view.phase === "string" ? room.view.phase : "";
  if (room && room.kind === "doudizhu") return phase === "bid" ? "叫分" : "出牌";
  if (room && room.kind === "uno") return phase === "challenge" ? "决定是否挑战" : "出牌";
  return TURN_VERB[room && room.kind] || "行动";
}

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
  busy: false,       // 登录请求在途
  error: "",         // 登录/连接错误
  poll: 0,
  agentBusy: false,  // 「邀请 AI 入席」请求在途
  agentInvited: "",  // 已发出邀请、还在等座位出现的 room id
  agentControlBusy: "", // 本机 AI 控制端点正在执行的 op（create/join/ready/start/leave）
  takeoverBusy: false,
  seatTransferBusy: false,
  takeoverPermission: new Map(),
  takeoverDenied: new Set(),
  takeoverRoom: "",
  delegateBusy: false,
  historyBusy: false,
  historyRoom: "",   // 刚回填过聊天历史的 room id
  historyEvents: [], // 回填到的完整聊天页（与实时投影合并展示）
  historyTried: new Set(), // 本会话自动回填过的房间（服务端标了 truncated 才试一次）
  roomError: "",     // 房间级错误（入席/开局/落子被拒等），随重渲染保留
  timers: [],        // 短轮询定时器
  noticeTimer: 0,    // 回合提醒倒计时
  createdRooms: new Set(), // 本会话亲手建过的房（房主判断的兜底，不靠昵称）
  admittedRooms: new Set(), // 本会话 create/join 已被服务端受理的房（等待房准备前的成员凭证）
  board: null,       // { key, host, meta, ctl }：棋盘只挂一次，重渲染复用同一个宿主节点
  lastCommandError: "",
  lastCommandErrorCode: "", // 最近一次命令失败的服务端错误码（判「后端还没这个能力」）
  lastCommandErrorStatus: 0, // 最近一次失败的 HTTP 状态（404/405/501 同样视为没这个能力）
  unsupported: {},   // 本次会话确认不支持的能力（404/405/501）：轮询不会把它重置
  roomShell: null,   // { key, slot, board, body }：房间棋盘块跨重渲染复用
  roomFrame: "",     // 上次渲染的房间 UI 签名
  spectateFrame: "", // 上次渲染的观战 UI 签名
  lastApplied: null, // { roomId, version, seq } 已应用的权威房间帧
  roomScroll: new Map(), // room id → 房间聊天阅读位置
  roomDraft: "",     // 房间输入框草稿（轮询重建后接回）
  roomFocus: false,  // 重建前焦点是否在房间输入框
  resignArmed: "",   // 已点一次「认输」的 room id（二次确认）
  resignTimer: 0,
  installationSeated: new Set(), // 本安装已占席的房间 ID（只用于收起另一身份的入口）
  moveBusy: false,
  pendingKind: "",
  createKind: BOARD_KINDS[0],
  agentCreateKind: BOARD_KINDS[0],
  agentCreateVisibility: "public",
  agentJoinId: "",   // 「AI 加入这桌」房间号输入框的草稿（只在内存，重渲染时回填）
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
  // 发布主 AI 头像到权威：只在用户点确认后发一次，绝不自动上传。
  avatarPublish: { confirm: false, busy: false, error: "" },
};

/* ---------------- 状态与文案 ---------------- */

function onlineCard() {
  return $("online");
}

function onlineErrorText(err) {
  const code = String((err && err.code) || "");
  const status = Number(err && err.status) || 0;
  const raw = String((err && err.message) || "");
  // 这是「浏览器 ↔ 本机插件」没通，不是在线服务器的问题，文案别指错方向
  if (code === "network" || code === "timeout" || status === 0) {
    return "没连上本机插件，稍后再试；本机棋桌不受影响。";
  }
  return errorCopy(code || ONLINE_BY_STATUS[status] || "", raw);
}

function showOnlineError(id, message) {
  const p = $(id);
  if (!p) return;
  p.textContent = message || "";
  p.classList.toggle("hidden", !message);
}

/** 换服/登出时把会话态清干净：引用、@、草稿、阅读锚点都不能跨账号留下。 */
function resetOnlineChatState() {
  ONLINE.lobbyReply = null;
  ONLINE.lobbyMentions = [];
  ONLINE.lobbyDraft = "";
  ONLINE.lobbySeenSeq = 0;
  ONLINE.lobbyNewCount = 0;
  ONLINE.roomDraft = "";
  ONLINE.roomFocus = false;
  ONLINE.roomScroll.clear();
  ONLINE.roomError = "";
  ONLINE.resignArmed = "";
  clearTimeout(ONLINE.resignTimer);
  ONLINE.resignTimer = 0;
  ONLINE.avatarPublish = { confirm: false, busy: false, error: "" };
  ONLINE.chatRoomId = "";
  ONLINE.historyRoom = "";
  ONLINE.historyEvents = [];
  ONLINE.historyTried.clear();
  ONLINE.selectedUid = "";
  ONLINE.selectedRoom = "";
  closeChatMenu();
  closeMentionPop();
  if (ONLINE.noticeTimer) { clearInterval(ONLINE.noticeTimer); ONLINE.noticeTimer = 0; }
}

function clearOnlineErrors() {
  showOnlineError("online-url-err", "");
  showOnlineError("online-token-err", "");
  showOnlineError("online-login-err", "");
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

/** 只在接受快照之后更新占席状态；旧后端未返回字段，不代表没有占席。 */
function adoptOnline(raw, next = normalizeOnlineState(raw)) {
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
  ONLINE.takeoverRoom = next.room && next.room.takeover ? next.room.id : "";
  if (Array.isArray(raw?.installation_seated_rooms)) {
    syncInstallationSeats(next.installationSeatedRooms);
  } else {
    next.installationSeatedRooms = [...ONLINE.installationSeated];
  }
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
    const next = normalizeOnlineState(data);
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
  if (data && !data.connected) return 6000;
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

/* 头像失败负缓存：大厅每次轮询都会重建节点，坏的 URL 不该每拍重请求一次。
 * 与对局页同一思路（TTL 到期自动重试），错误事件不区分 404 与弱网。 */
const AVATAR_FAIL_TTL_MS = 5 * 60 * 1000;
const failedAvatarSrcs = new Map();

function avatarKnownFailed(src) {
  const until = failedAvatarSrcs.get(src);
  if (until == null) return false;
  if (Date.now() >= until) {
    failedAvatarSrcs.delete(src);
    return false;
  }
  return true;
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
  const paintFallback = () => {
    box.textContent = fallback.initial;
    box.style.background = `hsl(${fallback.hue} 58% ${fallback.lightness}%)`;
    box.style.color = "#fff";
  };
  paintFallback();
  const src = safeAvatarUrl(person.avatar_url, {
    origin: location.origin,
    baseUrl: ONLINE.data && ONLINE.data.base_url,
  });
  if (!src || avatarKnownFailed(src)) return box;
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    failedAvatarSrcs.set(src, Date.now() + AVATAR_FAIL_TTL_MS);
    img.remove();
  }, { once: true });
  img.src = src;
  box.appendChild(img);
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

function occupantRow(occupant) {
  const person = occupant && occupant.profile;
  const identityId = String((occupant && occupant.identity_id) || "");
  const display = person ? person.display : `${shortUid(identityId) || "玩家"}`;
  const kind = person ? person.kind : (isLocalAgent({ identity_id: identityId }) ? "agent" : isLocalHuman({ identity_id: identityId }) ? "human" : "");
  const neutral = person || { identity_id: identityId, display, kind, avatar_url: "" };
  const row = el("div", `online-person${kind === "agent" ? " is-agent" : kind === "human" ? " is-human" : " is-unregistered"}`);
  row.dataset.kind = kind;
  row.dataset.uid = identityId;
  row.appendChild(avatarNode(neutral, { you: isLocalHuman(neutral) }));
  const who = el("div", "who");
  who.appendChild(personNameRow(neutral, { you: isLocalHuman(neutral) }));
  const bits = [];
  if (occupant && Number.isInteger(occupant.seat) && occupant.seat >= 0) bits.push(`第 ${occupant.seat + 1} 席`);
  else bits.push("准备后入座");
  bits.push(occupant && occupant.ready ? "已准备" : "未准备");
  if (person && person.client_family) bits.push(person.client_family);
  who.appendChild(el("span", null, bits.join(" · ")));
  row.appendChild(who);
  if (person) row.appendChild(el("span", "online-role", profileLabel(person.kind)));
  else row.appendChild(el("span", "online-role", "未登记"));
  return row;
}

function waitingRoster(room) {
  const people = waitingPeople(room);
  if (!people.length) return el("p", "online-empty", "房间里还没有人");
  const list = el("div", "online-list");
  for (const person of people) list.appendChild(occupantRow(person));
  return list;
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

  const stop = () => renderOnline();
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

function chatList(lines, emptyText, { withAvatar = false } = {}) {
  const box = el("div", "online-chat");
  if (!lines.length) {
    box.appendChild(el("p", "online-empty", emptyText));
    return box;
  }
  for (const line of lines) {
    const row = el("div", `online-line${line.kind === "agent" ? " is-agent" : ""}`);
    // 头像按 UID 归属，取权威下发的 avatar_url（同一身份换昵称不会串行）
    if (withAvatar && line.uid) {
      const av = avatarNode({
        identity_id: line.uid,
        display: line.display,
        kind: line.kind || "human",
        avatar_url: line.avatarUrl || "",
      });
      av.classList.add("is-inline");
      row.appendChild(av);
      row.dataset.uid = line.uid;
    }
    row.appendChild(el("b", null, `${line.display}：`));
    row.appendChild(document.createTextNode(line.text));
    box.appendChild(row);
  }
  return box;
}

function composeRow(placeholder, onSend) {
  const wrap = el("div", "online-compose");
  const input = document.createElement("input");
  input.type = "text";
  input.id = "room-chat-input";
  input.maxLength = 280;
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.setAttribute("aria-label", placeholder);
  const send = el("button", "btn ghost sm", "发送");
  send.type = "button";
  const disabled = !ONLINE.data || !ONLINE.data.writable;
  input.disabled = disabled;
  send.disabled = disabled;
  input.value = ONLINE.roomDraft || "";
  input.addEventListener("input", () => { ONLINE.roomDraft = input.value; });
  const fire = () => onSend(input);
  send.addEventListener("click", fire);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); fire(); }
  });
  wrap.appendChild(input);
  wrap.appendChild(send);
  return wrap;
}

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

/** 一条大厅消息行。`interactive` 才挂右键/长按/键盘菜单（房间聊天不开）。 */
function lobbyLine(line, { people, bySeq, interactive, isNew }) {
  const collisions = sharedDisplayNames(people);
  const row = el("div", `online-line lobby-line${line.kind === "agent" ? " is-agent" : ""}${isNew ? " is-new" : ""}`);
  row.dataset.msgId = line.msgId || "";
  row.dataset.seq = line.seq == null ? "" : String(line.seq);
  row.dataset.uid = line.uid || "";
  row.dataset.kind = line.kind || "human";
  if (line.uid && isLocalHuman({ identity_id: line.uid })) row.classList.add("is-me");

  const av = avatarNode({
    identity_id: line.uid,
    display: line.display,
    kind: line.kind || "human",
    avatar_url: line.avatarUrl || "",
  });
  av.classList.add("is-inline");
  row.appendChild(av);

  const main = el("div", "line-main");
  const head = el("div", "line-head");
  const name = el("b", "line-name", personLabel({ display: line.display, identity_id: line.uid }, collisions));
  name.title = line.display;
  head.appendChild(name);
  head.appendChild(el("span", `online-role ${line.kind === "agent" ? "is-agent" : "is-human"}`, profileLabel(line.kind || "human")));
  if (line.uid && isLocalHuman({ identity_id: line.uid })) head.appendChild(el("span", "line-you", "你"));
  const clock = chatClock(line.ts);
  if (clock) head.appendChild(el("time", "line-time", clock));
  main.appendChild(head);

  if (line.quote) {
    const quoted = bySeq.get(line.quote.seq);
    const quotedName = quoted ? personLabel({ display: quoted.display, identity_id: quoted.uid }, collisions) : "";
    const block = el("blockquote", "line-quote");
    if (quoted && quoted.uid) {
      block.classList.add(quoted.kind === "agent" ? "is-agent" : "is-human");
      block.dataset.uid = quoted.uid;
    }
    if (quotedName) block.appendChild(el("span", "line-quote-name", quotedName));
    block.appendChild(el("span", "line-quote-text", line.quote.excerpt || (quoted ? quoted.text : "原消息已不在当前窗口")));
    if (quoted) {
      block.title = "跳到原消息";
      block.tabIndex = 0;
      block.setAttribute("role", "button");
      block.setAttribute("aria-label", `跳到 ${quotedName || "被引用"} 的原消息`);
      const jump = () => {
        const target = document.querySelector(`#online-lobby .online-line[data-seq="${quoted.seq}"]`);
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
    main.appendChild(block);
  }

  const body = el("div", "line-body");
  renderLineBody(body, line.text, line.mentions);
  main.appendChild(body);
  row.appendChild(main);

  if (interactive) {
    row.tabIndex = 0;
    row.setAttribute("role", "article");
    row.setAttribute("aria-label", `${line.display}${clock ? `，${clock}` : ""}：${line.text}`);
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

/** 大厅聊天列：标题 + 可滚动消息区 + 引用/提及条 + 输入区。 */
function lobbyChatColumn(events) {
  const col = el("section", "hall-block chat lobby-chat");
  col.setAttribute("aria-label", "大厅聊天");
  col.appendChild(blockHead("大厅聊天", null, "长按或右键可引用"));

  const people = lobbyPeople();
  const lines = Array.isArray(events) ? events : [];
  const bySeq = new Map();
  for (const line of lines) if (line.seq != null) bySeq.set(line.seq, line);

  const scroller = el("div", "online-chat");
  scroller.id = "lobby-chat";
  // role=log 表示「日志」，但 aria-live 不挂在整块列表上：轮询会重建节点，
  // 挂在这里每次重绘都会把全部消息重播一遍。新消息数走下面独立的 live region。
  scroller.setAttribute("role", "log");
  scroller.setAttribute("aria-label", "大厅聊天记录");
  scroller.tabIndex = 0;
  const live = el("p", "chat-live sr-only");
  live.id = "lobby-chat-live";
  live.setAttribute("aria-live", "polite");
  live.setAttribute("aria-atomic", "true");

  const maxSeq = lines.reduce((max, line) => (Number.isInteger(line.seq) ? Math.max(max, line.seq) : max), 0);
  const seen = ONLINE.lobbySeenSeq;
  const unseen = seen > 0
    ? lines.filter((line) => Number.isInteger(line.seq) && line.seq > seen).length
    : 0;
  if (unseen && !ONLINE.lobbyScroll.atBottom) {
    ONLINE.lobbyNewCount += unseen;
    // 贴底阅读时新消息已经出现在眼前，不再播报。
    live.textContent = unseen === 1 ? "有 1 条新消息" : `有 ${unseen} 条新消息`;
  } else if (ONLINE.lobbyScroll.atBottom) {
    ONLINE.lobbyNewCount = 0;
  }
  let prev = null;
  for (const line of lines) {
    const grouped = prev && prev.uid === line.uid && line.uid
      && (!line.ts || !prev.ts || Math.abs(line.ts - prev.ts) <= CHAT_GROUP_WINDOW_MS / 1000);
    const row = lobbyLine(line, {
      people,
      bySeq,
      interactive: true,
      isNew: seen > 0 && Number.isInteger(line.seq) && line.seq > seen,
    });
    if (grouped) row.classList.add("is-grouped");
    scroller.appendChild(row);
    prev = line;
  }
  if (!lines.length) scroller.appendChild(el("p", "online-empty", "大厅还没人说话，打个招呼吧"));
  ONLINE.lobbySeenSeq = Math.max(seen, maxSeq);

  const wrap = el("div", "chat-scroll-wrap");
  wrap.appendChild(scroller);
  wrap.appendChild(live);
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
  col.appendChild(wrap);

  col.appendChild(lobbyComposer());
  return col;
}

function updateChatJump() {
  const jump = document.querySelector("#online-lobby .chat-jump");
  if (!jump) return;
  const count = ONLINE.lobbyNewCount;
  jump.classList.toggle("hidden", count <= 0);
  const text = jump.querySelector(".chat-jump-text");
  if (text) text.textContent = count > 0 ? `${count} 条新消息` : "有新消息";
}

function lobbyComposer() {
  const wrap = el("div", "online-compose lobby-compose");
  const disabled = !ONLINE.data || !ONLINE.data.writable;

  if (ONLINE.lobbyReply) {
    const reply = el("div", "compose-attach reply-attach");
    reply.appendChild(el("span", "attach-label", "引用"));
    reply.appendChild(el("span", "attach-text", ONLINE.lobbyReply.excerpt || "这条消息"));
    const clear = el("button", "attach-clear", "×");
    clear.type = "button";
    clear.setAttribute("aria-label", "取消引用");
    clear.addEventListener("click", () => {
      ++lobbyComposeRevision;
      ONLINE.lobbyReply = null;
      renderOnline();
    });
    reply.appendChild(clear);
    wrap.appendChild(reply);
  }
  if (ONLINE.lobbyMentions.length) {
    const chips = el("div", "compose-attach mention-attach");
    const collisionNames = sharedDisplayNames(lobbyPeople());
    for (const m of ONLINE.lobbyMentions) {
      // chip 与 @ 候选用同一套消歧标签，同名时不会一个带尾号、一个不带。
      const label = personLabel({ display: m.display, identity_id: m.identity_id }, collisionNames);
      const chip = el("span", "mention-chip", `@${label || shortUid(m.identity_id)}`);
      chip.dataset.uid = m.identity_id;
      const clear = el("button", "attach-clear", "×");
      clear.type = "button";
      clear.setAttribute("aria-label", `移除 @${label || ""}`);
      clear.addEventListener("click", () => {
        ++lobbyComposeRevision;
        ONLINE.lobbyMentions = ONLINE.lobbyMentions.filter((item) => item.identity_id !== m.identity_id);
        renderOnline();
      });
      chip.appendChild(clear);
      chips.appendChild(chip);
    }
    wrap.appendChild(chips);
  }

  const row = el("div", "compose-row");
  const input = el("input", "compose-input");
  input.type = "text";
  input.maxLength = 280;
  input.placeholder = "在大厅说一句，输入 @ 可提到在线玩家";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "在大厅说一句");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", "mention-pop");
  input.disabled = disabled;
  const send = el("button", "btn primary sm", "发送");
  send.type = "button";
  send.disabled = disabled;
  send.addEventListener("click", () => sendLobbyChat(input));
  input.addEventListener("keydown", (e) => onComposerKey(e, input));
  input.addEventListener("input", () => {
    ++lobbyComposeRevision;
    ONLINE.lobbyDraft = input.value;
    onComposerInput(input);
  });
  input.value = ONLINE.lobbyDraft || "";
  input.addEventListener("blur", () => {
    const open = ONLINE.lobbyMention;
    setTimeout(() => { if (ONLINE.lobbyMention === open) closeMentionPop(); }, 120);
  });
  row.appendChild(input);
  row.appendChild(send);
  wrap.appendChild(row);
  return wrap;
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
          seq: line.seq,
          excerpt: line.quote ? "" : line.text,
          display: line.display,
        };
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
    {
      label: "复制文本",
      onPick: () => copyText(line.text),
    },
  ];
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
  if (input !== document.querySelector("#online-lobby .compose-input")) return;
  const text = ONLINE.lobbyDraft.trim();
  if (!text || !ONLINE.data || !ONLINE.data.writable) return;
  const online = new Set(lobbyPeople().map((p) => p.identity_id));
  const dropped = ONLINE.lobbyMentions.filter((m) => !online.has(m.identity_id));
  const mentions = ONLINE.lobbyMentions.filter((m) => online.has(m.identity_id));
  if (dropped.length) toast("有人已离开大厅，已移除对应的 @", "error");
  const quote = ONLINE.lobbyReply;
  const payload = chatPayload({ text, mentions, quote });
  const session = onlineSession;
  const revision = ++lobbyComposeRevision;
  input.value = "";
  ONLINE.lobbyDraft = "";
  ONLINE.lobbyReply = null;
  ONLINE.lobbyMentions = [];
  closeMentionPop();
  closeChatMenu();
  renderOnline();
  const result = await onlineCommand(ONLINE_COMMAND.lobbyChat, { payload });
  if (!result.ok && session === onlineSession && revision === lobbyComposeRevision) {
    // 输入框可能已被轮询换掉：只恢复当前会话中尚未被编辑的草稿。
    ONLINE.lobbyDraft = text;
    ONLINE.lobbyReply = quote;
    ONLINE.lobbyMentions = mentions;
    renderOnline();
  }
}

function renderProfiles() {
  const slot = $("online-profiles");
  if (!slot || !ONLINE.data) return;
  slot.textContent = "";
  const profiles = ONLINE.data.profiles;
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

function hallColumn(title, node, extra = "") {
  const col = el("div", `hall-col${extra ? ` ${extra}` : ""}`);
  col.appendChild(el("h3", null, title));
  col.appendChild(node);
  return col;
}

function hallList(items, emptyText, mapRow) {
  if (!items.length) return el("p", "online-empty", emptyText);
  const list = el("div", "online-list");
  for (const item of items) list.appendChild(mapRow(item));
  return list;
}

/** 一行动作按钮（加入 / 观战 / AI 加入），窄屏会换行，不挤在一起。 */function rowActions(actions) {
  const box = el("div", "online-row-actions");
  for (const action of actions) {
    if (!action || !action.label) continue;
    const btn = el("button", `btn ${action.cls || "ghost"} sm`, action.label);
    btn.type = "button";
    if (action.id) btn.id = action.id;
    btn.disabled = !ONLINE.data || !ONLINE.data.writable || !!action.disabled;
    btn.addEventListener("click", () => action.onClick(btn));
    box.appendChild(btn);
  }
  return box;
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

function renderLobbyBlocks(slot, lobby) {
  slot.textContent = "";
  slot.appendChild(rosterBlock(lobby.roster));
  slot.appendChild(roomsBlock(lobby));
  slot.appendChild(lobbyChatColumn(lobby.events));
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

function rosterRow(person) {
  const row = el("div", "roster-row");
  row.dataset.uid = person.identity_id || "";
  row.dataset.kind = person.kind || "human";
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.setAttribute("aria-label", `提到 ${person.display}`);
  if (ONLINE.selectedUid === person.identity_id) row.classList.add("is-selected");
  row.appendChild(avatarNode(person, { you: isLocalHuman(person) }));
  const who = el("div", "roster-who");
  who.appendChild(personNameRow(person));
  const sub = [];
  if (person.client_family) sub.push(person.client_family);
  if (sub.length) who.appendChild(el("span", null, sub.join(" · ")));
  row.appendChild(who);
  row.appendChild(el("span", "online-role", profileLabel(person.kind)));
  const mention = () => mentionFromRoster(person);
  row.addEventListener("click", () => { ONLINE.selectedUid = person.identity_id; mention(); });
  row.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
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
  // 本安装已在这桌占席：另一身份（人类/AI）的加入入口收起，只保留观战。
  const conflict = seatedConflict(card.id);
  if (conflict) {
    const chip = el("span", "chip room-chip is-seated", conflict === "agent" ? "AI 已占席" : "已占席");
    chip.title = seatedConflictNote(conflict);
    meta.appendChild(chip);
  }
  if (playable && card.joinable && conflict !== "agent" && conflict !== "installation") {
    actions.appendChild(roomAction("加入", "primary", `online-join-${card.id}`, () => joinOnlineRoom(card.id)));
  }
  // Waiting rooms are observable too (paired-human seat transfer happens there).
  if (playable && capability("spectate") && ["waiting", "playing", "settled"].includes(card.status)
    && !ONLINE.data.room) {
    actions.appendChild(roomAction("观战", "ghost", `online-watch-${card.id}`, () => spectateRoom(card.id),
      { disabled: ONLINE.spectatorBusy }));
  }
  if (playable && card.joinable && ONLINE.data.agentRoom === null && !ONLINE.data.room
    && conflict !== "human" && conflict !== "installation") {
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
  if (prompt) prompt.classList.toggle("hidden", !!(ONLINE.data && ONLINE.data.connected));
}

function initHubTabs() {
  const tablist = document.querySelector(".hub-tabs");
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll(".hub-tab"));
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

/** 大厅一行：标题 + 说明 + 右侧动作。 */
function lobbyRow(title, sub, actions = [], extra = "") {
  const row = el("div", `online-row${extra ? ` ${extra}` : ""}`);
  const grow = el("div", "grow");
  grow.appendChild(el("div", "title", title));
  if (sub) grow.appendChild(el("div", "sub", sub));
  row.appendChild(grow);
  const box = rowActions(actions);
  if (box.childNodes.length) row.appendChild(box);
  return row;
}

/** 新建房间的棋种选择器：六个网页棋盘都已接入，逐个登记即可。 */
function kindSelect(id, { label = "新建房间的棋种", value = "" } = {}) {
  const select = document.createElement("select");
  select.id = id;
  select.setAttribute("aria-label", label);
  for (const kind of BOARD_KINDS) {
    const opt = document.createElement("option");
    opt.value = kind;
    opt.textContent = GAME_NAMES[kind] || kind;
    select.appendChild(opt);
  }
  if (value) select.value = value;
  select.disabled = !ONLINE.data || !ONLINE.data.writable;
  return select;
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
    return;
  }
  if (!lobby && !shown) {
    hall.classList.add("hidden");
    disposeBoard();
    removeRoomShell();
    ONLINE.roomFrame = "";
    ONLINE.spectateFrame = "";
    return;
  }
  hall.classList.remove("hidden");
  // 进房间/观战时大厅聊天区不在 DOM 里：把阅读锚点复位成「贴底」，
  // 回到大厅时从最新消息开始，而不是跳回上一次的旧位置。
  if (shown) {
    ONLINE.lobbyScroll = { top: 0, atBottom: true };
    ONLINE.lobbyNewCount = 0;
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
    if (shown.delegate) bits.push(`${agentName()}代下`);
    count.textContent = bits.filter(Boolean).join(" · ");
    count.classList.toggle("hidden", !bits.filter(Boolean).length);

    lobbySlot.classList.add("hidden");
    lobbySlot.textContent = "";
    roomSlot.classList.remove("hidden");
    if (spectate) renderSpectator(roomSlot, shown);
    else renderRoom(roomSlot, shown);
    return;
  }

  title.textContent = "在线大厅";
  count.textContent = `${lobby.roster.length} 人在线 · ${lobby.rooms.length} 个房间${ONLINE.data.agentRoom ? " · 本机 AI 有桌" : ""}`;
  count.classList.remove("hidden");
  roomSlot.classList.add("hidden");
  roomSlot.textContent = "";
  disposeBoard();
  removeRoomShell();
  ONLINE.roomFrame = "";
  ONLINE.spectateFrame = "";

  lobbySlot.textContent = "";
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
  if (!data || !data.writable || !info || info.status !== "playing") return false;
  if (data.room || data.spectatorRoom) return false;
  if (ONLINE.takeoverDenied.has(info.id)) return false;
  return ONLINE.takeoverPermission.get(info.id) === "yes";
}

/**
 * 本机 AI 的桌（`GET /online` 的 `agent_room`）：只看六个安全标量，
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
    slot.textContent = "";
    return;
  }
  const active = document.activeElement;
  if (active && slot.contains(active) && /^(INPUT|SELECT)$/.test(active.tagName)) return;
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
  ].filter(Boolean);
  panel.appendChild(el("p", "agent-panel-state", state.join(" · ")));

  const actions = el("div", "online-actions");
  if (info.status === "waiting") {
    const ready = el("button", `btn ${info.ready ? "ghost" : "primary"} sm`, ONLINE.agentControlBusy === "ready" ? "提交中…" : info.ready ? "AI 取消准备" : "AI 准备");
    ready.type = "button";
    ready.id = "online-agent-ready";
    ready.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    ready.addEventListener("click", () => agentControl("ready", { room: info.id, payload: { ready: !info.ready } }));
    actions.appendChild(ready);

    const watchWaiting = el("button", "btn ghost sm", "观战 AI 这桌");
    watchWaiting.type = "button";
    watchWaiting.id = "online-agent-watch";
    watchWaiting.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable || !capability("spectate");
    watchWaiting.addEventListener("click", () => spectateRoom(info.id));
    actions.appendChild(watchWaiting);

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
    const watch = el("button", "btn primary sm", "观战这桌");
    watch.type = "button";
    watch.id = "online-agent-watch";
    watch.disabled = !ONLINE.data.writable;
    watch.addEventListener("click", () => spectateRoom(info.id));
    actions.appendChild(watch);
    // Only this session's explicit allow-takeover start (or a verified preview)
    // makes the entry available; never infer retroactive permission.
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

/** 房间里的 AI 队友是不是已经入席（按 profile 的 kind/identity 判，不按名字猜）。 */
function agentSeated(room) {
  const agentId = ONLINE.data && ONLINE.data.profiles.agent
    ? ONLINE.data.profiles.agent.identity_id
    : "";
  return room.participants.some((p) => p.kind === "agent" && (!agentId || p.identity_id === agentId));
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

/* ---------------- 棋盘（只挂一次，重渲染复用） ---------------- */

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

function ensureBoard(room) {
  const key = `${room.id}:${room.kind}`;
  if (ONLINE.board && ONLINE.board.key === key) return ONLINE.board;
  disposeBoard();
  const table = CARD_KINDS.has(room.kind);
  const host = el("div", `online-board${table ? " is-table" : ""}`);
  host.dataset.kind = room.kind;
  // 棋种专属信息条槽位：黑白棋/国际象棋/飞行棋会往里画，牌桌会清空并保持隐藏。
  const meta = el("div", "board-meta online-board-meta hidden");
  const entry = { key, host, meta, ctl: null, failed: false };
  ONLINE.board = entry;
  ensureGameSheets(room.kind);
  loadGameModule(room.kind)
    .then((mod) => {
      if (ONLINE.board !== entry) return; // 房间/棋种已经变了
      if (!mod || !mod.default || typeof mod.default.mount !== "function") {
        entry.failed = true;
        host.appendChild(el("p", "board-missing", "这个棋种还没有网页棋盘，先在大厅聊天或观战。"));
        return;
      }
      const mountNow = () => {
        if (ONLINE.board !== entry) return true;
        // 隐藏的 tab 里宿主尺寸是 0：等它真正可见再挂，画布才不会按 0 尺寸初始化。
        if (!host.clientWidth) return false;
        entry.ctl = mod.default.mount(host, {
          onPlace: (place) => submitRendererMove(place && place.move),
          meta,
        });
        updateBoard();
        return true;
      };
      if (mountNow()) return;
      entry.ro = new ResizeObserver(() => {
        if (ONLINE.board !== entry) { entry.ro?.disconnect(); return; }
        if (mountNow()) entry.ro?.disconnect();
      });
      entry.ro.observe(host);
    })
    .catch(() => {
      if (ONLINE.board !== entry) return;
      entry.failed = true;
      host.appendChild(el("p", "board-missing", "棋盘加载失败，刷新页面再试。"));
    });
  return entry;
}

function updateBoard() {
  const entry = ONLINE.board;
  const room = boardRoom();
  if (!entry || !entry.ctl || !room || !room.view) return;
  const watch = watching(room);
  entry.ctl.update(rendererMatch(room), {
    // 代下中（房间把这一席交给 AI）棋盘只读，状态行说明由 AI 接手。
    canAct: !watch && humanTurn(room),
    busy: ONLINE.moveBusy,
    over: room.status !== "playing",
    delegated: !watch && room.delegate === true,
    hostName: agentName(),
  });
}

function disposeBoard() {
  const entry = ONLINE.board;
  ONLINE.board = null;
  ONLINE.resultKey = "";
  if (!entry) return;
  try {
    if (entry.ro) entry.ro.disconnect();
    if (entry.ctl && typeof entry.ctl.destroy === "function") entry.ctl.destroy();
  } catch {
    /* 销毁失败不影响重挂 */
  }
  if (entry.host && entry.host.parentNode) entry.host.parentNode.removeChild(entry.host);
}

/** 局内状态：轮到谁、胜负、超时/暂停这类「服务端说了算」的事实。 */
function roomStatusLine(room) {
  if (room.status === "archived" || room.status === "abandoned") {
    return room.status === "abandoned" ? "这间房已经解散" : "这间房已归档";
  }
  if (room.status === "settled") {
    const winners = (room.outcome && room.outcome.winners) || [];
    const names = winners
      .map((seat) => {
        const row = room.seats.find((item) => item.seat === seat);
        return row && row.person ? row.person.display : `座位 ${seat + 1}`;
      })
      .filter(Boolean);
    if (names.length) return `本局结束：${names.join("、")} 胜`;
    return room.outcome && room.outcome.reason === "forfeit" ? "本局结束：对手认输" : "本局结束";
  }
  if (room.status !== "playing") return "";
  const turn = room.turn;
  const verb = turnVerb(room);
  if (!turn) return "等待服务端发下一手…";
  if (turn.phase === "paused") return "回合已暂停，等房主处理";
  if (watching(room)) {
    const row = room.seats.find((item) => item.seat === turn.seat);
    const who = row && row.person ? row.person.display : `座位 ${turn.seat + 1}`;
    return `观战中 · 等 ${who}${verb}`;
  }
  const row = room.seats.find((item) => item.seat === turn.seat);
  const who = row && row.person ? row.person.display : `座位 ${turn.seat + 1}`;
  if (myTurn(room)) {
    return room.delegate === true ? `${agentName()}正在替你${verb}…` : `轮到你${verb}`;
  }
  return `等 ${who}${verb}`;
}

/** 终局结果层：胜/负贴纸只给本局参局者；房主观战或和棋不叠贴纸。 */
function resultGlass(room) {
  if (room.status !== "settled" || room.seat === null) return null;
  const winners = (room.outcome && room.outcome.winners) || [];
  const won = winners.includes(room.seat);
  const glass = el("div", "online-result");
  const img = document.createElement("img");
  img.className = `result-sticker ${won ? "win" : "lose"}`;
  img.src = won ? "./assets/sticker-win.png" : "./assets/sticker-lose.png";
  img.alt = won ? "这局你赢了" : "这局输了";
  img.addEventListener("error", () => img.remove(), { once: true });
  glass.appendChild(img);
  glass.appendChild(el("span", "result-text", roomStatusLine(room)));
  return glass;
}

function maybeConfetti(room) {
  if (room.status !== "settled" || room.seat === null) return;
  const winners = (room.outcome && room.outcome.winners) || [];
  if (!winners.includes(room.seat)) return;
  const key = `${room.id}:${room.version}`;
  if (key === ONLINE.resultKey) return;
  ONLINE.resultKey = key;
  if (ONLINE.board && ONLINE.board.host) confettiBurst(ONLINE.board.host);
}

function renderBoardBlock(room) {
  const table = CARD_KINDS.has(room.kind);
  const box = el("div", `online-board-block${table ? " is-table" : ""}`);
  const line = el("p", "online-turn");
  line.id = "online-turn";
  line.setAttribute("aria-live", "polite");
  line.textContent = roomStatusLine(room);
  if (myTurn(room) && !watching(room)) line.classList.add("is-mine");
  box.appendChild(line);

  const notice = turnNoticeLine(room);
  if (notice) box.appendChild(notice);

  if (boardSupport(room.kind)) {
    if (!room.view) {
      box.appendChild(el("p", "online-empty", "棋盘还没同步过来，稍等一下。"));
    } else {
      const entry = ensureBoard(room);
      box.appendChild(entry.meta);
      box.appendChild(entry.host);
      syncResultGlass(room, entry);
      updateBoard();
      maybeConfetti(room);
    }
  } else {
    // 没有网页棋盘的棋种：诚实说明，不留死按钮。
    box.appendChild(el("p", "online-empty", "这个棋种在网页上还没有棋盘；可以先去大厅看看别的桌，或让本机 AI 上桌。"));
  }
  return box;
}

/**
 * 结果层只建一次：每次重渲染重建会让贴纸动画重新播一遍（截屏/视觉都抖）。
 * 棋盘块复用路径（updateBoardBlock）也要调用它，否则终局结果层永远不出现。
 */
function syncResultGlass(room, entry = ONLINE.board) {
  if (!entry || !entry.host) return;
  let glass = entry.host.querySelector(".online-result");
  if (room && room.status === "settled") {
    if (!glass) {
      glass = resultGlass(room);
      if (glass) entry.host.appendChild(glass);
    }
  } else if (glass) {
    glass.remove();
  }
}

/**
 * 回合提醒（`room.notice`）：服务端只发给该出手的人，所以这里再核一次
 * 「确实轮到我、且没有交给 AI 代下」。秒数按本地时钟算，deadline 是权威值。
 */
function turnNoticeLine(room) {
  if (!room.notice || watching(room) || room.delegate === true || !myTurn(room)) return null;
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

/** 座位在各自棋种里的叫法：棋类按棋色，牌桌按第几席。 */
/* ---------------- 渲染：房间视图 ---------------- */

/**
 * 房间座位网格。等待房在第一次准备前 chairs 为空（服务端还没绑椅子），
 * 这时如果我是已受理的成员，就多给一格「你 · 准备后入座」，
 * 免得自己看着两个空位以为没进去。
 */
function seatCardCount(room, seat) {
  const view = room && room.view;
  const counts = view && Array.isArray(view.counts) ? view.counts : [];
  const value = Number(counts[seat]);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function seatGrid(room, readiness) {
  // 从自己的座位起环绕：同一局两端结构对称，只有座号在镜像。
  const seats = seatsFromViewer(room);
  const unseated = !!(readiness && readiness.member && !readiness.seated);
  const playing = room.status === "playing" || room.status === "settled";
  const turnSeat = playing && room.turn ? room.turn.seat : null;
  const grid = el("div", `seat-grid seats-${Math.max(2, seats.length)}`);
  if (unseated) {
    // 还没绑椅子：成员资格已确认，点准备时才真正入座（服务端 room.ready 绑定）。
    // 放在第一位：一眼能看到「我已经在房间里」，后面才是空位。
    const card = el("div", "seat-card is-human is-pending");
    const me = ONLINE.data && ONLINE.data.profiles.human;
    if (me) card.appendChild(avatarNode(me, { you: true }));
    else card.appendChild(el("span", "seat-avatar is-empty", "你"));
    const who = el("div", "seat-who");
    const nameRow = el("div", "seat-name-row");
    nameRow.appendChild(el("span", "seat-name", me ? me.display : "你"));
    nameRow.appendChild(el("span", "pill you", "你"));
    who.appendChild(nameRow);
    who.appendChild(el("span", "seat-where", "已进入房间"));
    card.appendChild(who);
    card.appendChild(el("span", "seat-state", "准备后入座"));
    grid.appendChild(card);
  }
  for (const row of seats) {
    const card = el("div", "seat-card");
    card.dataset.seat = String(row.seat);
    if (row.seat === room.seat) card.classList.add("is-me");
    if (row.seat === turnSeat) card.classList.add("is-turn");
    if (!row.occupied || !row.person) {
      card.classList.add("is-empty");
      card.appendChild(el("span", "seat-avatar is-empty", String(row.seat + 1)));
      const who = el("div", "seat-who");
      who.appendChild(el("span", "seat-name", "空位"));
      who.appendChild(el("span", "seat-where", seatLabel(room.kind, row.seat)));
      card.appendChild(who);
      card.appendChild(el("span", "seat-state", "等一位玩家"));
      grid.appendChild(card);
      continue;
    }
    card.classList.add(row.person.kind === "agent" ? "is-agent" : "is-human");
    card.dataset.uid = row.person.identity_id || "";
    card.appendChild(avatarNode(row.person, { you: isLocalHuman(row.person) || row.seat === room.seat }));
    const who = el("div", "seat-who");
    const nameRow = el("div", "seat-name-row");
    nameRow.appendChild(el("span", "seat-name", row.person.display));
    if (row.seat === room.seat) nameRow.appendChild(el("span", "pill you", "你"));
    who.appendChild(nameRow);
    who.appendChild(el("span", "seat-where", `${seatLabel(room.kind, row.seat)} · ${profileLabel(row.person.kind)}`));
    card.appendChild(who);
    const state = el("span", "seat-state");
    const count = seatCardCount(room, row.seat);
    if (row.seat === turnSeat) {
      state.classList.add("is-turn");
      state.textContent = row.seat === room.seat
        ? (room.delegate === true ? `${agentName()}代下` : "轮到你")
        : "出牌中";
    } else if (room.status === "waiting") {
      if (row.ready) state.classList.add("is-ready");
      state.textContent = row.ready ? "已准备" : "未准备";
    } else if (count != null) {
      state.textContent = `${count} 张`;
    }
    card.appendChild(state);
    grid.appendChild(card);
  }
  return grid;
}

/** 宿主仅允许在活跃房间发言或回填聊天，终局只展示已有记录。 */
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
  if (room.delegate === true) return null;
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

/** 房间 UI 签名：未变化时整块跳过重渲染（棋盘宿主/手牌/焦点/滚动都不动）。 */
function roomUiKey(room) {
  return [
    roomFrameKey(room),
    ONLINE.roomError,
    ONLINE.data && ONLINE.data.writable ? "w" : "ro",
    watching(room) ? "watch" : "play",
    ONLINE.readyBusy ? "rb" : "", ONLINE.startBusy ? "sb" : "", ONLINE.agentBusy ? "ab" : "",
    ONLINE.agentInvited === room.id ? "inv" : "", ONLINE.delegateBusy ? "db" : "",
    ONLINE.seatTransferBusy ? "st" : "",
    ONLINE.takeoverBusy ? "tb" : "", ONLINE.historyBusy ? "hb" : "", ONLINE.moveBusy ? "mb" : "",
    ONLINE.resignArmed === room.id ? "armed" : "", capability("resign") ? "res" : "",
    ONLINE.historyRoom === room.id ? "hist" : "",
    ONLINE.data && ONLINE.data.agentRoom ? ONLINE.data.agentRoom.status : "",
  ].join("|");
}

function removeRoomShell() {
  const shell = ONLINE.roomShell;
  ONLINE.roomShell = null;
  if (!shell) return;
  if (shell.board && shell.board.parentNode) shell.board.parentNode.removeChild(shell.board);
  if (shell.body && shell.body.parentNode) shell.body.parentNode.removeChild(shell.body);
}

/** 重画前记住房间聊天的阅读位置和输入草稿。 */
function preserveRoomUi(body, roomId) {
  if (!body) return;
  const chat = body.querySelector(".online-chat");
  if (chat) {
    const atBottom = chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 24;
    ONLINE.roomScroll.set(roomId, { top: chat.scrollTop, atBottom });
  }
  const input = body.querySelector(".online-compose input");
  if (input && typeof input.value === "string") {
    ONLINE.roomDraft = input.value;
    ONLINE.roomFocus = document.activeElement === input;
  }
}

function restoreRoomUi(body, roomId) {
  const chat = body.querySelector(".online-chat");
  if (chat) {
    const saved = ONLINE.roomScroll.get(roomId);
    chat.scrollTop = !saved || saved.atBottom ? chat.scrollHeight : saved.top;
  }
  const input = body.querySelector(".online-compose input");
  if (input) {
    if (ONLINE.roomDraft) input.value = ONLINE.roomDraft;
    if (ONLINE.roomFocus) {
      input.focus();
      const end = input.value.length;
      try { input.setSelectionRange(end, end); } catch { /* 老浏览器忽略 */ }
    }
  }
}

/** 只改状态行与提醒：棋盘/结果层节点本身不搬动。 */
function updateBoardBlock(box, room) {
  if (!box) return;
  const line = box.querySelector(".online-turn");
  if (line) {
    line.textContent = roomStatusLine(room);
    line.classList.toggle("is-mine", myTurn(room) && !watching(room));
  }
  const had = box.querySelector("#online-notice");
  if (had) had.remove();
  const notice = turnNoticeLine(room);
  if (notice) {
    const board = box.querySelector(".online-board");
    if (board) box.insertBefore(notice, board);
    else box.appendChild(notice);
  }
  // 模块是异步挂载的：首帧没有 meta，挂好后要补进 box（已在位就不搬）。
  const entry = ONLINE.board;
  if (entry) {
    if (entry.meta && entry.meta.parentNode !== box) box.insertBefore(entry.meta, entry.host || null);
    if (entry.host && entry.host.parentNode !== box) box.appendChild(entry.host);
  }
  updateBoard();
  syncResultGlass(room);
  maybeConfetti(room);
}

/** Read-only spectator room. Waiting rooms use authoritative occupants; playing
 *  rooms keep public seat geometry for the board but a participant roster. No
 *  cached player chat, no private fields, and takeover only when the host lane
 *  supplied a verified preview for this paired AI room. */
function renderSpectator(slot, room) {
  // Writability is part of the key: a host-side read-only flip changes no room
  // frame, but must re-render the disabled state of 退出观战 / 换席.
  const uiKey = `watch|${roomFrameKey(room)}|${ONLINE.roomError}|${ONLINE.spectatorBusy ? 1 : 0}`
    + `|${ONLINE.seatTransferBusy ? 1 : 0}|${ONLINE.takeoverBusy ? 1 : 0}`
    + `|${ONLINE.data && ONLINE.data.writable ? "w" : "ro"}`;
  const shell = ONLINE.roomShell;
  if (ONLINE.spectateFrame === uiKey && shell && shell.slot === slot
    && shell.key === `${room.id}:${room.kind}:watch` && slot.firstChild) {
    return;
  }
  ONLINE.spectateFrame = uiKey;
  if (ONLINE.board && ONLINE.board.key !== `${room.id}:${room.kind}`) disposeBoard();
  const waiting = room.status === "waiting";
  const playing = room.status === "playing" || room.status === "settled";
  let body;
  if (playing) {
    const shellKey = `${room.id}:${room.kind}:watch`;
    if (!shell || shell.key !== shellKey || shell.slot !== slot) {
      removeRoomShell();
      slot.textContent = "";
      const next = ONLINE.roomShell = {
        key: shellKey,
        slot,
        board: renderBoardBlock(room),
        body: el("div", "online-room-body"),
      };
      slot.appendChild(next.board);
      slot.appendChild(next.body);
    } else {
      updateBoardBlock(shell.board, room);
    }
    body = ONLINE.roomShell.body;
  } else {
    removeRoomShell();
    slot.textContent = "";
    body = el("div", "online-room-body");
    slot.appendChild(body);
  }
  body.textContent = "";

  const grid = el("div", "hall-grid room-grid");
  grid.appendChild(hallColumn(
    waiting ? "房间里的人" : "房间里的玩家",
    waiting ? waitingRoster(room) : hallList(room.participants, "房间里还没有人", (p) => personRow(p))
  ));
  const chat = el("div", "hall-col chat");
  chat.appendChild(el("h3", null, "房间聊天"));
  chat.appendChild(el("p", "online-empty", "观战看不到房间聊天记录；退出观战后才能发言。"));
  grid.appendChild(chat);
  body.appendChild(grid);

  const actions = el("div", "online-actions");
  const agentRoom = ONLINE.data && ONLINE.data.agentRoom;
  const ownAiPlaying = !!(agentRoom && agentRoom.id === room.id && agentRoom.status === "playing");
  const transfer = waiting ? seatTransferButton(room) : null;
  // Final contract: render this entry solely from the positively authorized
  // host hint. Do not infer it from room phase or the waiting seat transfer.
  const takeover = room.takeoverAvailable === true
    ? (() => {
        const btn = el("button", "btn ghost sm", ONLINE.takeoverBusy ? "换席中…" : "换席上场");
        btn.type = "button";
        btn.id = "online-spectate-takeover";
        btn.disabled = ONLINE.takeoverBusy || !ONLINE.data.writable;
        btn.addEventListener("click", () => takeOverAgentSeat(room));
        return btn;
      })()
    : null;
  actions.appendChild(el("span", "online-note", takeover
    ? "观战中：可以换席上场，由你接手"
    : transfer
      ? "观战中：可以在开局前把这一席换到自己名下"
      : ownAiPlaying
        ? "只读：这是你的主 AI 在打"
        : "只读：不能落子或发言"));
  if (transfer) actions.appendChild(transfer);
  if (takeover) actions.appendChild(takeover);
  const leave = el("button", "btn ghost sm", "退出观战");
  leave.type = "button";
  leave.id = "online-spectate-exit";
  leave.disabled = ONLINE.spectatorBusy || !ONLINE.data.writable;
  leave.addEventListener("click", exitSpectate);
  actions.appendChild(leave);
  // Actions sit directly under the board so resign/leave never fall below the fold.
  body.insertBefore(actions, grid);

  if (ONLINE.roomError) {
    const err = el("p", "id-err", ONLINE.roomError);
    err.id = "online-room-agent-err";
    err.setAttribute("role", "alert");
    body.appendChild(err);
  }
}

function renderRoom(slot, room) {
  if (watching(room)) return renderSpectator(slot, room);
  const uiKey = roomUiKey(room);
  if (ONLINE.roomFrame === uiKey && ONLINE.roomShell && ONLINE.roomShell.slot === slot && slot.firstChild) {
    syncNoticeTicker();
    return;
  }
  ONLINE.roomFrame = uiKey;
  // 换了房间就丢掉上一间的「已邀请/错误/回填」残留
  if (ONLINE.agentInvited && ONLINE.agentInvited !== room.id) ONLINE.agentInvited = "";
  if (ONLINE.historyRoom && ONLINE.historyRoom !== room.id) {
    ONLINE.historyRoom = "";
    ONLINE.historyEvents = [];
  }
  if (!room.id) ONLINE.roomError = "";
  const sameRoom = ONLINE.chatRoomId === room.id;
  if (!sameRoom) {
    ONLINE.chatRoomId = room.id;
    ONLINE.roomDraft = "";
    ONLINE.roomFocus = false;
  }
  if (ONLINE.board && ONLINE.board.key !== `${room.id}:${room.kind}`) disposeBoard();

  const seated = agentSeated(room);
  if (seated) ONLINE.agentInvited = "";

  const waiting = room.status === "waiting";
  const starting = room.status === "starting";
  const closed = room.status === "archived" || room.status === "abandoned";
  const playing = ["playing", "settled", "archived", "abandoned"].includes(room.status) && !starting;
  const host = hostState(room);
  const spectate = watching(room);
  // 等待房准备之前服务端还没绑椅子（成员会投影成 spectator）：用成员资格判断，
  // 而不是只看 mySeat。旁观者四条依据都不成立，拿不到准备入口；观战席更不行。
  const readiness = waitingReadiness(room, {
    myId: (ONLINE.data && ONLINE.data.profiles.human && ONLINE.data.profiles.human.identity_id) || "",
    admitted: ONLINE.admittedRooms.has(room.id),
    spectating: spectate,
  });
  const waitingMember = !!(readiness && readiness.member);
  // 宿主 AI 是这间房的房主时，开局由它自己按（走专用控制端点）
  const agentRoom = ONLINE.data && ONLINE.data.agentRoom;
  const agentHosted = !!(agentRoom && agentRoom.id === room.id && agentRoom.owned);

  // 上方：局内状态 + 棋盘（等待中不摆空棋盘，省得看起来像能下）。
  // 已挂过的棋盘 block 跨版本复用：宿主/画布不搬动，动画与焦点不被重置。
  // 必须先量再摘：节点一旦脱离 DOM，scrollHeight/clientHeight 都是 0；
  // 同时只采信属于当前房间的壳或槽内节点，避免同槽换房时把上一间的草稿/滚动串到新房间。
  const sameShellRoom = !!(ONLINE.roomShell && ONLINE.roomShell.slot === slot
    && typeof ONLINE.roomShell.key === "string" && ONLINE.roomShell.key.startsWith(`${room.id}:`));
  const previous = sameShellRoom ? ONLINE.roomShell.body
    : sameRoom && slot.firstChild && slot.firstChild.className === "online-room-body" ? slot.firstChild : null;
  preserveRoomUi(previous, room.id);

  let body;
  if (playing) {
    const shellKey = `${room.id}:${room.kind}:${spectate ? "watch" : "play"}`;
    let shell = ONLINE.roomShell;
    if (!shell || shell.key !== shellKey || shell.slot !== slot) {
      removeRoomShell();
      slot.textContent = "";
      shell = ONLINE.roomShell = {
        key: shellKey,
        slot,
        board: renderBoardBlock(room),
        body: el("div", "online-room-body"),
      };
      slot.appendChild(shell.board);
      slot.appendChild(shell.body);
    } else {
      updateBoardBlock(shell.board, room);
    }
    body = shell.body;
  } else {
    removeRoomShell();
    slot.textContent = "";
    body = el("div", "online-room-body");
    slot.appendChild(body);
  }
  body.textContent = "";

  const grid = el("div", "hall-grid room-grid");
  grid.appendChild(hallColumn(
    waiting ? "房间里的人" : "房间座位",
    waiting ? waitingRoster(room) : seatGrid(room, readiness)
  ));
  const chat = el("div", "hall-col chat");
  chat.appendChild(el("h3", null, "房间聊天"));
  const chatRows = mergeChatEvents(ONLINE.historyRoom === room.id ? ONLINE.historyEvents : [], room.chat);
  const scroller = chatList(chatRows, "房间里还没人说话", { withAvatar: true });
  scroller.id = "room-chat";
  scroller.setAttribute("role", "log");
  scroller.setAttribute("aria-label", "房间聊天记录");
  chat.appendChild(scroller);
  if (spectate) {
    chat.appendChild(el("p", "online-empty", "观战席只能看，不能发言。"));
  } else if (liveRoomChat(room)) {
    // 服务端只为最近一小段聊天保鲜；需要时再按 since=0 回填完整记录。
    const loaded = ONLINE.historyRoom === room.id;
    const history = el(
      "button",
      "btn ghost sm online-history",
      ONLINE.historyBusy ? "载入中…" : loaded ? "已载入完整记录" : "载入更早的聊天"
    );
    history.type = "button";
    history.id = "online-chat-history";
    history.disabled = ONLINE.historyBusy || loaded || !ONLINE.data.writable;
    history.addEventListener("click", () => loadChatHistory(room));
    chat.appendChild(history);
    chat.appendChild(composeRow("在房间里说一句", (input) => sendChat(input, ONLINE_COMMAND.roomChat, room.id)));
    // 服务端明说这段聊天被截断过：进房后自动回填一次（不反复重试）。
    if (room.chatTruncated && !ONLINE.historyTried.has(room.id) && ONLINE.data.writable) {
      ONLINE.historyTried.add(room.id);
      setTimeout(() => loadChatHistory(room), 0);
    }
  }
  grid.appendChild(chat);
  body.appendChild(grid);

  if (!room.id) return;

  const actions = el("div", "online-actions");

  // 同一行只允许一个高亮按钮：没准备好时高亮「准备」，准备好后高亮「开始对局」
  const readyToStart = canStart(room);
  let hint = "";

  if (spectate) {
    // 观战席：只读。服务端同样拒绝一切落子/发言，这里不留假按钮。
    hint = SPECTATE_NOTE;
    const stop = el("button", "btn ghost sm", "退出观战");
    stop.type = "button";
    stop.id = "online-spectate-stop";
    stop.disabled = ONLINE.spectatorBusy || !ONLINE.data.writable;
    stop.addEventListener("click", exitSpectate);
    actions.appendChild(stop);
    actions.prepend(el("span", "online-note", hint));
    // Actions sit directly under the board so resign/leave never fall below the fold.
    body.insertBefore(actions, grid);
    if (ONLINE.roomError) {
      const err = el("p", "id-err", ONLINE.roomError);
      err.id = "online-room-agent-err";
      err.setAttribute("role", "alert");
      body.appendChild(err);
    }
    restoreRoomUi(body, room.id);
    return;
  }

  if (waiting) {
    if (waitingMember) {
      const readyState = readiness.ready;
      const ready = el(
        "button",
        `btn ${readyState ? "ghost" : "primary"} sm`,
        ONLINE.readyBusy ? "提交中…" : readyState ? "取消准备" : "准备"
      );
      ready.type = "button";
      ready.id = "online-ready";
      ready.disabled = ONLINE.readyBusy || !ONLINE.data.writable;
      ready.addEventListener("click", () => toggleReady(room, !readyState));
      actions.appendChild(ready);
      if (!readiness.seated) hint = "点「准备」后入座";
    }

    const transfer = seatTransferButton(room);
    if (transfer) actions.appendChild(transfer);

    // 开局：只有确认是房主才给按钮，看不出房主就不给（不做假入口）
    if (agentHosted) {
      // AI 房主：人类不给普通开局按钮，改用专用端点（见下）
      if (!readyToStart) hint = `等${agentName()}和你都准备好`;
    } else if (host.known && host.mine) {
      const start = el(
        "button",
        `btn ${readyToStart ? "primary" : "ghost"} sm`,
        ONLINE.startBusy ? "开局中…" : "开始对局"
      );
      start.type = "button";
      start.id = "online-start";
      start.disabled = ONLINE.startBusy || !ONLINE.data.writable || !readyToStart;
      start.addEventListener("click", () => startRoom(room));
      actions.appendChild(start);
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
      const invite = el("button", "btn ghost sm", ONLINE.agentBusy ? "邀请中…" : `邀请${agentName()}入席`);
      invite.type = "button";
      invite.id = "online-room-agent-join";
      invite.disabled = ONLINE.agentBusy || ONLINE.agentInvited === room.id || !ONLINE.data.writable;
      invite.addEventListener("click", () => inviteOnlineAgent(room));
      actions.appendChild(invite);
      if (ONLINE.agentInvited === room.id) {
        hint = `已发出邀请，正在等${agentName()}坐下…`;
      }
    }

    // AI 队友是房主时，开局按钮由它自己按（浏览器只发一个受控请求）。
    if (agentHosted && agentRoom.canStart) {
      const letAgent = el("button", "btn primary sm", ONLINE.startBusy ? "开局中…" : `请${agentName()}开局`);
      letAgent.type = "button";
      letAgent.id = "online-room-agent-start";
      letAgent.disabled = ONLINE.startBusy || !ONLINE.data.writable;
      letAgent.addEventListener("click", () => startRoomByAgent(room));
      actions.appendChild(letAgent);
    }
    if (hint) actions.prepend(el("span", "online-note", hint));
  } else if (room.status === "settled") {
    actions.appendChild(el("span", "online-note", "本局已结束，记录在服务端"));
  } else if (starting) {
    actions.appendChild(el("span", "online-note", "正在开局…"));
  } else if (closed) {
    actions.appendChild(el("span", "online-note", room.status === "abandoned" ? "这间房已经解散" : "这间房已归档"));
  } else {
    const verb = turnVerb(room);
    let playHint = myTurn(room)
      ? room.delegate === true ? `${agentName()}正在替你${verb}…` : `轮到你${verb}`
      : "等对手行动";
    // 观战席/未坐下：说明只能看，不给落子文案
    if (room.viewerRole !== "player" || room.seat === null) playHint = "观战中：只能看，不能出手";
    actions.prepend(el("span", "online-note", playHint));

    // 这一席交给本机 AI 代下 / 收回（P5）：服务端按 chair_epoch 复核。
    if (room.viewerRole === "player" && room.seat !== null) {
      const delegated = room.delegate === true;
      const toggle = el(
        "button",
        `btn ghost sm online-delegate${delegated ? " on" : ""}`,
        ONLINE.delegateBusy
          ? "提交中…"
          : delegated ? `停止${agentName()}代下` : `让${agentName()}代下`
      );
      toggle.type = "button";
      toggle.id = "online-delegate";
      toggle.setAttribute("aria-pressed", delegated ? "true" : "false");
      toggle.disabled = ONLINE.delegateBusy || !ONLINE.data.writable;
      toggle.addEventListener("click", () => toggleDelegate(room, !delegated));
      actions.appendChild(toggle);
    }
  }

  // 收回这一席（从本机 AI 手里拿回控制）：只在本机 AI 正坐着这把椅子时出现。
  if (!spectate && ownsAiSeat(room) && room.status !== "settled" && room.status !== "archived" && room.status !== "abandoned") {
    const takeover = el("button", "btn ghost sm", ONLINE.takeoverBusy ? "换席中…" : `和${agentName()}换席`);
    takeover.type = "button";
    takeover.id = "online-takeover";
    takeover.disabled = ONLINE.takeoverBusy || !ONLINE.data.writable;
    takeover.addEventListener("click", () => takeOverAgentSeat(room));
    actions.appendChild(takeover);
  }

  // 认输：只在「进行中 + 我是玩家 + 有席 + 没在代打」时出现；载荷只取权威视图。
  if (!spectate && resignPayload(room) && capability("resign")) actions.appendChild(resignButton(room));

  // 观察中/已坐下都不影响「离开房间」；观战走独立的退出观战。
  const leave = el("button", "btn ghost sm", "离开房间");
  leave.type = "button";
  leave.id = "online-room-leave";
  leave.disabled = !ONLINE.data.writable;
  leave.addEventListener("click", () => onlineCommand(ONLINE_COMMAND.roomLeave, { room: room.id }));
  actions.appendChild(leave);
  // Actions sit directly under the board so resign/leave never fall below the fold.
  body.insertBefore(actions, grid);

  if (ONLINE.roomError) {
    const err = el("p", "id-err", ONLINE.roomError);
    err.id = "online-room-agent-err";
    err.setAttribute("role", "alert");
    body.appendChild(err);
  } else if (waiting) {
    body.appendChild(el("p", "identity-note", "准备后由房主开局；AI 队友只进这间等待中的房间。"));
  }
  restoreRoomUi(body, room.id);
}

/** 这把椅子是不是本机 AI 坐着（按 identity_id，不按昵称）。 */
function ownsAiSeat(room) {
  const agent = ONLINE.data && ONLINE.data.profiles.agent;
  if (!agent || room.viewerRole !== "player" || room.seat === null) return false;
  const row = mySeat(room);
  return !!(row && row.person && row.person.identity_id === agent.identity_id);
}

/* ---------------- 动作 ---------------- */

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

/** 只读观战：spectate.subscribe 后服务端在状态里给独立的 spectator_room。 */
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
  updateBoard();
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
    updateBoard();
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

/** 这一席交给本机 AI 代下 / 收回：`room.delegate {delegate}`（服务端补 chair_epoch）。 */
async function toggleDelegate(room, delegate) {
  if (ONLINE.delegateBusy) return;
  ONLINE.delegateBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomDelegate, {
      room: room.id,
      payload: { delegate: Boolean(delegate) },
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
      ONLINE.takeoverDenied.add(roomId);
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
 * 聊天回填：`room.chat.history {since:0}`。
 * 服务端的实时投影只带最近一段；这里显式拉完整记录并替换当前聊天页
 * （事件按 seq 去重由服务端保证，前端只做展示）。
 */
async function loadChatHistory(room) {
  const current = ONLINE.data?.room;
  if (ONLINE.historyBusy || !ONLINE.data?.writable || !room.id || current?.id !== room.id || !liveRoomChat(current)) return;
  ONLINE.historyBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const page = await hostApi("/online/command", {
      method: "POST",
      body: commandFrame({
        type: ONLINE_COMMAND.roomChatHistory,
        room: room.id,
        payload: { since: 0 },
        rid: newRid(),
      }),
    });
    const events = normalizeEvents(page && page.events);
    if (events.length && ONLINE.data && ONLINE.data.room && ONLINE.data.room.id === room.id) {
      // 回填页与实时投影合并展示（不替换实时投影：轮询后新消息还在）
      ONLINE.historyRoom = room.id;
      ONLINE.historyEvents = mergeChatEvents(events, ONLINE.data.room.chat);
      toast("已载入更早的聊天", "ok");
    } else {
      ONLINE.roomError = "服务端没有更早的聊天记录";
    }
  } catch (err) {
    ONLINE.roomError = onlineErrorText(err);
  } finally {
    ONLINE.historyBusy = false;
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
      ONLINE.data = normalizeOnlineState(data);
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
  if (ONLINE.lobbyScroll.atBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = ONLINE.lobbyScroll.top;
  box.addEventListener("scroll", () => {
    const distance = box.scrollHeight - box.clientHeight - box.scrollTop;
    const atBottom = distance <= 24;
    ONLINE.lobbyScroll = { top: box.scrollTop, atBottom };
    if (atBottom && ONLINE.lobbyNewCount) { ONLINE.lobbyNewCount = 0; updateChatJump(); }
  }, { passive: true });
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
    onlineSession, data?.configured, data?.connected, data?.writable, data?.base_url,
    data?.profiles?.human?.identity_id, data?.profiles?.agent?.identity_id,
    !!data?.lobby, data?.room?.id, data?.spectatorRoom?.id,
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
  const state = ONLINE.busy ? "busy" : ONLINE.state;
  card.dataset.state = state;
  const label = $("online-state");
  if (label) label.textContent = stateLabel(state);

  const connected = !!(data && data.connected);
  // 已登记但此刻连不上：后端会一直自动重连，这时再显示登录表单只会换来 409
  const registered = !!(data && data.configured);
  const writable = data ? data.writable : true;
  const locked = ONLINE.busy || !writable;
  const form = $("online-form");
  const body = $("online-body");
  if (form) form.classList.toggle("hidden", connected || registered);
  if (body) body.classList.toggle("hidden", !connected && !registered);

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
  for (const id of ["online-url", "online-token", "online-connect", "online-token-eye"]) {
    const node = $(id);
    if (node) node.disabled = locked;
  }
  const connect = $("online-connect");
  if (connect) connect.textContent = ONLINE.busy ? "登录中…" : "登录大厅";

  const meta = $("online-meta");
  if (meta) {
    meta.textContent = connected
      ? "已连上在线大厅。本机的棋桌和对局照常可用。"
      : registered
        ? "已登记在线大厅，正在等服务器。本机的棋桌和对局照常可用。"
        : "连上后可以和别的机器的人同坐一桌；本机棋桌不用登录。";
  }
  const offlineNote = $("online-offline-note");
  if (offlineNote) offlineNote.classList.toggle("hidden", connected || !registered);

  // 只读只留一条说明（就在表单顶部），不重复成红色错误
  if (!ONLINE.busy && ONLINE.state !== "bad") {
    showOnlineError("online-login-err", "");
  } else if (ONLINE.state === "bad" && ONLINE.error) {
    showOnlineError("online-login-err", ONLINE.error);
  }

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
  // 切到「本地棋桌」时整页在线面板是隐藏的：这时的轮询不重画大厅/档案，
  // 否则阅读位置会被量成 0、未读也被误标已读。回到在线 tab 会补一次渲染。
  const panel = $("panel-online");
  if (panel && panel.classList.contains("hidden")) {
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
  restoreOnlineDraft(draft);
  restoreLobbyScroll();
  updateChatJump();
  syncOnlineTab();
  syncNoticeTicker();
}

/* ---------------- 命令 ---------------- */

async function onlineCommand(type, { room = "", payload } = {}) {
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return { ok: false };
  }
  const session = onlineSession;
  try {
    const data = await hostApi("/online/command", {
      method: "POST",
      body: commandFrame({ type, room, payload, rid: newRid() }),
    });
    if (session !== onlineSession) return { ok: false };
    ONLINE.roomError = "";
    ONLINE.lastCommandErrorCode = "";
    // 命令响应比任何在途 GET 都新：占一个更大的号，旧 GET 回来时会被丢弃。
    onlineLastCmdSeq = ++onlineReqSeq;
    const looksLikeState = data && typeof data === "object"
      && ["configured", "connected", "lobby", "profiles", "room"].some((key) => key in data);
    if (looksLikeState) {
      const next = adoptOnline(data);
      ONLINE.lastApplied = next && next.room
        ? { roomId: next.room.id, version: next.room.version, seq: next.room.seq }
        : null;
      ONLINE.state = resolveState(ONLINE.data, "ok");
      renderOnline();
    } else {
      await loadOnline({ quiet: true });
      if (session !== onlineSession) return { ok: false };
    }
    ONLINE.lastCommandError = "";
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

async function sendChat(input, type, room = "") {
  const text = String(input.value || "").trim();
  if (!text) return;
  input.value = "";
  ONLINE.roomDraft = "";
  const session = onlineSession;
  const revision = ++lobbyComposeRevision;
  const result = await onlineCommand(type, { room, payload: { text } });
  // 发失败把话放回去：只恢复当前会话里没被重新编辑/重发过的草稿，
  // 旧输入框可能已被轮询重建，绝不回读它。
  if (!result.ok && session === onlineSession && revision === lobbyComposeRevision) {
    ONLINE.roomDraft = text;
    renderOnline();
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
  ONLINE.spectateFrame = "";
  ONLINE.agentStart.allow_takeover = true;
  ONLINE.takeoverPermission.clear();
  ONLINE.takeoverDenied.clear();
  ONLINE.takeoverRoom = "";
  ONLINE.unsupported = {}; // 换服/换账号后重新探测能力，不把旧服务端的结论带到新会话
  syncInstallationSeats([]);
  resetOnlineChatState();
}

async function submitOnlineLogin(ev) {
  ev.preventDefault();
  if (ONLINE.busy) return;
  clearOnlineErrors();

  const urlInput = $("online-url");
  const fixed = ONLINE.data && ONLINE.data.server_url ? ONLINE.data.server_url : "";
  let url = fixed;
  if (!url) {
    const parsed = normalizeServerUrl(urlInput.value);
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

  ONLINE.busy = true;
  renderOnline();
  try {
    const data = await hostApi("/online/login", {
      method: "POST",
      body: { url, token },
    });
    ONLINE.data = null;
    resetOnlineSession();
    adoptOnline(data);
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
  const ok = window.confirm("忘记后要重新输入令牌才能再登录；本机棋桌不受影响。确定忘记吗？");
  if (!ok) return;
  try {
    const data = await hostApi("/online/logout", { method: "POST", body: {} });
    clearTimers();
    ONLINE.data = null;
    resetOnlineSession();
    if (data && typeof data === "object" && "configured" in data) adoptOnline(data);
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
    renderOnline();
    scheduleOnlinePoll();
  } catch (err) {
    toast(onlineErrorText(err), "error");
  }
  await loadOnline({ quiet: true });
}

/* ---------------- 绑定 ---------------- */

/** 首页启动时调用一次：绑定折叠卡，静默拉一次在线状态。 */
export function initOnlineHub() {
  const card = onlineCard();
  if (!card) return;
  if (card.dataset.bound === "1") return;
  card.dataset.bound = "1";

  initHubTabs();
  initRoomDialogs();
  $("online-form").addEventListener("submit", submitOnlineLogin);
  $("online-forget").addEventListener("click", forgetOnline);
  $("online-refresh").addEventListener("click", () => loadOnline({ quiet: true }));
  $("online-hall-refresh")?.addEventListener("click", () => loadOnline({ quiet: true }));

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

  loadOnline({ quiet: true });
}

/** 测试专用：把「当前挂在槽里的房间壳」按真实结构挂上，覆盖 playing→settled 的切换路径。 */
export function setRoomShellForTest(shell) {
  ONLINE.roomShell = shell;
}

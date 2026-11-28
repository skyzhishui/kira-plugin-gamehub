/* match.js — 对局页：座位条 / canvas 棋盘 / 动作行 / 状态行 / 走子日志。
 *
 * - token：URL ?t= 优先，其次 sessionStorage["gamehub_match_<id>"]；都没有即观战
 * - 连接：MatchConnection（先 GET 快照再连 WS，退避心跳，hidden 暂停）
 * - 状态以服务端 MatchView 为唯一真相：本地不做乐观落子；409 → 重拉快照 + toast
 * - 所有服务端文本一律 textContent 渲染
 * - Seat bubbles use Match.chat deltas and explicit coach replies from the match
 *   conversation, not its mirrors of Match.chat says.
 * - Seat bubbles are text-only (match.chat carries text); the image/voice rich
 *   media layer is not wired up, so the .seat-bubble-media container stays empty
 *   and collapsed via CSS :empty
 */

import { api, ApiError, MatchConnection, readSessionToken, writeSessionToken } from "./shared/api.js?v=k18";
import { spectatorMode, enterSpectator } from "./shared/spectator.js?v=k18";
import { errorText } from "./shared/i18n.js";
import { toast } from "./shared/toast.js";
import { confettiBurst } from "./shared/confetti.js";
import { loadGameModule } from "./games/registry.js?v=k18";
import { createChatPanel } from "./chat-panel.js?v=k18";
import {
  fetchUiConfig,
  isChatReadOnly,
  isExternalNotMirrored,
  noticeTargetFromConfig,
  chatStatusText,
  createSpeechBubbleFeed,
  COACH_SEAT,
  CHAT_READ_ONLY_HINT,
} from "./shared/chat.js?v=k18";
import {
  createBubbleQueue,
  BUBBLE_MIN_SHOW_MS,
  BUBBLE_MAX_SHOW_MS,
} from "./shared/bubble-queue.js";
import {
  isPractice,
  isCoachMatch,
  isThreeSeatMatch,
  noriSeatOf,
  noriRoleOf,
  turnSeatOf,
  seatIdentity,
  seatIdentityLabel,
  delegatedOf,
  canDelegate,
  delegatedTurnStatus,
  delegateAction,
  restartPayload,
  restartLabel,
  seatDisplay,
  seatLabelOf,
  seatColorName,
  seatStoneClass,
  seatMarkClass,
  seatKindLabel,
  levelOf,
  levelVisible,
  supportsLevels,
  LEVEL_VALUES,
  LEVEL_LABELS,
  LEVEL_HINTS,
  MATE_NOTE_TEXT,
  setPersonaName,
  setHostAgentName,
  getHostAgentName,
  setAgentAvatar,
  setHostAvatar,
  getAgentAvatar,
  getHostAvatar,
} from "./shared/mode.js?v=k18";
import {
  moveText as doudizhuMoveText,
  parseCard as doudizhuParseCard,
  seatRoleLabel as doudizhuRoleLabel,
  seatRoleClass as doudizhuRoleClass,
} from "./games/doudizhu/logic.js";
import { cardChip as doudizhuCardChip } from "./games/doudizhu/table.js?v=k18";
// Aeroplane's colour vocabulary comes from the game module itself (pink/blue/gold/
// purple). Keeping the same ?v=3 query as games/aeroplane/index.js reuses the one
// module instance instead of pulling a second, potentially stale copy.
import {
  COLOUR_LABELS as aeroColourLabels,
  COLOUR_THEME as aeroColourTheme,
} from "./games/aeroplane/logic.js?v=3";
// UNO 的日志/牌面口径单独一套：不复用 doudizhuParseCard / doudizhuMoveText，
// 否则 play/draw/end/challenge 会被翻成斗地主的「过」或原样英文。
import { logTextOf as unoLogText } from "./games/uno/logic.js?v=2";
import { GAME_NAMES } from "./shared/matches.js?v=k18";
import { focusKeyOf, restoreFocus } from "./shared/focus-keep.js";
import "./shared/atmo.js";

const $ = (id) => document.getElementById(id);

/** 牌类棋种：共用「张数/出牌/记录」这层壳；斗地主专属的叫分、地主农民、
 * 局数倍数等分支必须继续用 isDoudizhu 判定，不能顺手按牌类放开。 */
const CARD_KINDS = new Set(["doudizhu", "uno"]);
const LOG_SHOW = 12;

/* ---------------- 状态 ---------------- */

const params = new URLSearchParams(location.search);
const pageStartedAt = performance.now();
const matchId = (params.get("id") || params.get("game") || "").trim();
const urlToken = params.get("t") || "";
let seatToken = spectatorMode() ? "" : urlToken || (matchId ? readSessionToken(matchId) : "");
if (urlToken && matchId) writeSessionToken(matchId, urlToken);

let conn = null;
let pageDisposed = false;
let view = null; // 最新 MatchView（服务端唯一真相）
let busy = false; // 动作在途：禁用落子与按钮
let gameCtl = null; // 游戏模块控制器
let moduleReady = null;
let resignArmed = false;
let resignTimer = 0;
let chatWin = null; // 对局聊天窗口（chat-panel.js；座位气泡仍由下方 chat 对象负责）

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text); // 一律 textContent，杜绝 HTML 注入
  return n;
}

function getToken() {
  return conn && conn.tokenRejected ? "" : seatToken;
}

function gameName(kind) {
  return GAME_NAMES[kind] || kind || "对局";
}

function shortId(id) {
  const s = String(id || "");
  // 末尾 6 位即可辨认；再剥掉可能落在开头的分隔符（对局 #-new-3 → #new-3）
  return (s.length > 6 ? s.slice(-6) : s).replace(/^[-_]+/, "");
}

/* ---------------- 派生状态 ---------------- */

function isOver(match) {
  if (!match) return false;
  const st = match.status || {};
  if (st.outcome != null && st.outcome !== "") return true;
  const v = match.view;
  // 终局信号按棋种取：五子棋 winLine/full；黑白棋 over（吃光/双停/满盘）；
  // 斗地主 phase=over（打满局数）。缺字段安全降级为「未结束」。
  return !!(v && (v.winLine || v.full || v.over || v.phase === "over"));
}

function canAct(match) {
  return !!(match && typeof match.me === "number" && match.me >= 0 && !isOver(match) && !busy);
}

/* Current-turn seat: single source is turnSeatOf in shared/mode.js (the lobby and
 * the match page share one three-seat rule), so this file keeps no second copy. */
function waitingOnSeat(match) {
  const seat = turnSeatOf(match);
  if (seat) return seat;
  // UNO 的 view 用 current（不是 turn）：服务端缺 waitingOn 的旧帧按它兜底。
  // 单一真相仍是 turnSeatOf；这里只是它的缺字段回退，不引入第二套三席规则。
  const v = match && match.view;
  const seats = Array.isArray(match && match.seats) ? match.seats : [];
  const cur = v && v.current != null ? Number(v.current) : NaN;
  if (Number.isInteger(cur) && cur >= 0 && seats[cur]) return { index: cur, seat: seats[cur] };
  return null;
}

function isCardGame(match) {
  return CARD_KINDS.has(String((match && match.kind) || ""));
}

function isDoudizhu(match) {
  return String((match && match.kind) || "") === "doudizhu";
}

function isUno(match) {
  return String((match && match.kind) || "") === "uno";
}

/** 牌类「出牌中」的措辞：斗地主分叫分/出牌，UNO 的 +4 阶段叫应手。 */
function cardThinkingVerb(match) {
  const phase = String((match && match.view && match.view.phase) || "");
  if (isDoudizhu(match)) return phase === "bid" ? "叫分中…" : "出牌中…";
  return phase === "challenge" ? "应手中…" : "出牌中…";
}

/** 代下/代打的措辞：斗地主是代打，UNO 是代出，棋盘是代下。 */
function delegateWord(match) {
  if (isDoudizhu(match)) return "代打";
  if (isUno(match)) return "代出";
  return "代下";
}

function isAeroplane(match) {
  return String((match && match.kind) || "") === "aeroplane";
}

/* Aeroplane colour for a log seat: read view.players[].colour, never the seat index
 * (a two-player table is seat 0 pink / seat 1 gold, so seat-as-colour would paint the
 * second seat blue). Missing seat or colour returns null so callers keep a neutral
 * dot instead of guessing. */
function aeroColourOf(match, seatIndex) {
  if (!Number.isInteger(seatIndex)) return null;
  const players = match && match.view && Array.isArray(match.view.players) ? match.view.players : [];
  // Current views carry seat; older snapshots fall back to array order, still by colour.
  const indexed = players[seatIndex];
  const player =
    players.find((p) => p && p.seat === seatIndex) || (indexed && indexed.seat == null ? indexed : null);
  const colour = player ? player.colour : null;
  return Number.isInteger(colour) && colour >= 0 && colour < aeroColourTheme.length ? colour : null;
}

/** 座位卡上是否显示「剩余张数」：牌类公开信息（counts）。 */
function seatCountOf(match, index) {
  if (!isCardGame(match)) return null;
  const counts = match.view && Array.isArray(match.view.counts) ? match.view.counts : [];
  const n = Number(counts[index]);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function turnVerb(match) {
  const v = match && match.view;
  if (isCardGame(match)) {
    if (isDoudizhu(match)) return String(v && v.phase) === "bid" ? "叫分" : "出牌";
    return String(v && v.phase) === "challenge" ? "应手" : "出牌";
  }
  if (match && match.kind === "chess") return "走棋";
  if (match && match.kind === "aeroplane") return String(v && v.phase) === "choose" ? "选飞机" : "掷骰";
  return "落子";
}

function statusInfo(match) {
  const st = match.status || {};
  if (isOver(match)) return { kind: "over", text: st.resultText || "对局结束" };
  const w = waitingOnSeat(match);
  const mine = typeof match.me === "number" && match.me >= 0;
  const practice = isPractice(match);
  // S3/S4 代下状态行：持久展示（开 → 本方回合「人设代下中…」/ 对方回合「等待接手」）
  const delegated = mine && delegatedOf(match);
  const delInfo = delegatedTurnStatus({
    mine,
    delegated,
    myTurn: !!(w && w.index === match.me),
    act: delegateWord(match),
  });
  if (delInfo) return delInfo;
  if (w) {
    const { index, seat } = w;
    if (match.me === index) return { kind: "your-turn", text: `轮到你${turnVerb(match)}` };
    if (seat.kind === "human" && !seat.joined) return { kind: "wait", text: "等待对手入座…" };
    const identity = seatIdentity(match, seat, index);
    if (isCardGame(match)) {
      const verb = cardThinkingVerb(match);
      if (identity === "nori") return { kind: "thinking", text: `${getHostAgentName()}${verb}` };
      return { kind: "thinking", text: `${seatDisplay(seat, index, practice, match.labels)} ${verb}` };
    }
    if (identity === "nori") return { kind: "thinking", text: `${getHostAgentName()}思考中…` };
    return { kind: "thinking", text: `${seatDisplay(seat, index, practice, match.labels)} 思考中…` };
  }
  return { kind: "wait", text: "等待开局…" };
}

/* ---------------- 时间格式 ---------------- */

function asDate(t) {
  if (t == null || t === "") return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtClock(t) {
  const d = asDate(t);
  if (!d) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/* ---------------- 渲染 ---------------- */

const CONN_TEXT = {
  loading: "连接中…",
  connecting: "连接中…",
  live: "实时同步",
  retrying: "重连中…",
  paused: "已暂停",
  stopped: "插件已停用",
  missing: "对局不存在",
};

/* Connection state -> chip modifier class. The paused-while-backgrounded state
 * from MatchConnection is named "hidden", which cannot be used as a class directly:
 * the global .hidden utility is display:none !important and would swallow the
 * whole "paused" chip. It is mapped to "paused" instead. */
function connClassOf(state) {
  return state === "hidden" ? "paused" : state;
}

function renderConn(state, info = {}) {
  const chip = $("conn-chip");
  chip.className = `conn-chip ${connClassOf(state)}`;
  $("conn-label").textContent = CONN_TEXT[state === "hidden" ? "paused" : state] || state;
  const banner = $("recon-banner");
  const show = state === "retrying";
  banner.classList.toggle("hidden", !show);
  if (show) {
    banner.textContent = `连接断开，正在重连${info.attempt ? `（第 ${info.attempt} 次）` : ""}…`;
  }
}

function applyView(match) {
  if (pageDisposed || !match || !match.id) return;
  // 防回退：version 单调
  if (view && Number.isFinite(+match.version) && Number.isFinite(+view.version) && +match.version < +view.version) {
    return;
  }
  const first = !view;
  view = match;

  $("m-title").textContent = gameName(match.kind);
  $("m-sub").textContent = `对局 #${shortId(match.id)}`;
  const mine = typeof match.me === "number" && match.me >= 0;
  $("spectate-chip").classList.toggle("hidden", mine);
  $("spectate-chip").textContent = "观战中";

  renderSeats(match);
  renderMateZone(match);
  speechFeed.applyMatch(match);
  renderStatus(match);
  showResultSticker(match);
  maybeConfetti(match);
  renderLog(match);
  renderActions(match);

  if (first) document.title = `${gameName(match.kind)} · 游戏中心`;
  ensureModule(match).then(() => refreshBoard());
}

function refreshBoard() {
  if (pageDisposed || !gameCtl || !view) return;
  // 代下中棋盘不归人手：人设接手本方回合，落子输入关闭（状态行有说明）
  const humanPlays = canAct(view) && !delegatedOf(view);
  gameCtl.update(view, {
    canAct: humanPlays,
    busy,
    over: isOver(view),
    delegated: delegatedOf(view),
    // 模块状态行（如飞行棋「代下中」）用当前宿主名，不写死任何身份词。
    hostName: getHostAgentName(),
  });
}

/* Seat avatar: on load failure fall back to the name's first character while
 * keeping a same-size slot, so card height and bubble anchoring
 * does not collapse on a 404. The bundled agent-avatar.png already has an alpha
 * channel, so no runtime colour-keying is needed.
 * 已失败的 src → 重试期限（TTL Map）：座位卡随 WS 帧重建，若每次都再建
 * <img> 会重复发起 404 并闪一帧破图——期限内直接给占位，不再请求。
 * 错误事件无法区分 404 与网络抖动，故不永久定格：过期后下一帧自动重试
 * （插件缺席的真 404 每个 TTL 最多多一次请求，可忽略；弱网恢复后无需整页刷新）。 */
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

function seatAvatarFallback(name, thinking, agent) {
  const fb = el(
    "span",
    "seat-avatar avatar-fallback" + (agent ? " agent-avatar" : "") + (thinking ? " wiggle" : "")
  );
  fb.setAttribute("aria-hidden", "true");
  fb.textContent = Array.from(String(name || "?").trim())[0] || "?";
  return fb;
}

function seatAvatarEl(src, name, thinking, { agent = false } = {}) {
  if (avatarKnownFailed(src)) return seatAvatarFallback(name, thinking, agent);
  const av = document.createElement("img");
  av.className = "seat-avatar" + (agent ? " agent-avatar" : "") + (thinking ? " wiggle" : "");
  av.src = src;
  av.alt = "";
  av.addEventListener("error", () => {
    failedAvatarSrcs.set(src, Date.now() + AVATAR_FAIL_TTL_MS);
    if (!av.isConnected) return; // 已被重渲染换下：换新节点自己走占位分支
    av.replaceWith(seatAvatarFallback(name, thinking, agent));
  });
  return av;
}

/* 状态行 pill：文字包一层 .pill-text——320px 窄屏双 pill（如「人设代下」+
 * 「行棋中」）收缩时文字走省略号，而不是整枚被 .seat-chips 的 overflow
 * 裁掉。固定两行高度不变，完整状态仍在文字与语义里。 */
function chipsPill(cls, text) {
  const p = el("span", cls);
  p.appendChild(el("span", "pill-text", text));
  return p;
}

function renderSeats(match) {
  const box = $("seats");
  box.textContent = "";
  const seats = Array.isArray(match.seats) ? match.seats : [];
  // Three-seat detection shares one rule with the lobby and the turn-seat helper
  // (shared/mode.js); this file keeps no local seat-count copy.
  const three = isThreeSeatMatch(match);
  // 四席（飞行棋四人局）单独一档：桌面四列、窄屏 2×2；三席（斗地主）CSS 原样保留。
  const four = seats.length === 4;
  box.classList.toggle("seats-3", three && !four);
  box.classList.toggle("seats-4", four);
  const over = isOver(match);
  const w = waitingOnSeat(match);
  // 陪练局（人设是队友）：对手座位是陪练/进阶对手，绝不挂人设头像冒充对手；
  // 但对手自己的名字照常展示，仅名字缺席时兜底「陪练」。
  const practice = isPractice(match);
  // 三人桌（斗地主）：座位身份一律按 seat_drivers 判定，不按名字猜；
  // 人设参战局里人设本人座位按「对手位」语义处理（气泡/头像只挂他自己的座位）。
  const noriSeat = three ? noriSeatOf(match) : null;
  const noriSeatStyle = noriSeat != null && noriRoleOf(match) === "player";
  const seatPractice = (i) => practice || (noriSeatStyle && i !== noriSeat);
  const cardGame = isCardGame(match);
  // 牌类两人局（UNO 1v1）：座位卡用「头像 + 剩余张数角标」，与三人桌斗地主
  // 同一显示模式；牌桌没有黑白子语义，也不再留纯色小标。
  box.classList.toggle("seats-card", cardGame && !three);

  seats.forEach((seat, i) => {
    const tile = el("div", "seat");
    if (!over && w && w.index === i) tile.classList.add("active");
    if (three) tile.classList.add("seat-compact");

    const identity = seatIdentity(match, seat, i);
    const name = seatDisplay(seat, i, seatPractice(i), match.labels);
    const thinking = !over && !!(w && w.index === i);
    const isMine = typeof match.me === "number" && match.me === i;
    tile.dataset.seat = String(i);
    tile.dataset.identity = identity;

    // 头像口径：
    // - game_agent 座位（进阶对手/教练席）→ 插件自有 agent-avatar（默认 nori，可上传替换）；
    // - 宿主主 agent 座位 → 当前人设的自拍参考图（宿主下发 host_avatar）；
    //   宿主没配参考图时用名字首字占位，绝不借用 game_agent 的头像；
    // - 陪练/人类座位 → 名字首字占位，不冒充任何人设。
    let avatar = null;
    if (identity === "agent") {
      avatar = seatAvatarEl(getAgentAvatar(), name, thinking, { agent: true });
    } else if (identity === "nori" && getHostAvatar()) {
      avatar = seatAvatarEl(getHostAvatar(), name, thinking, { agent: true });
    } else if ((three || cardGame) && (identity === "human" || identity === "bot" || identity === "nori")) {
      avatar = seatAvatarFallback(name, thinking, false);
    }
    // 牌类两人局：宿主人设没配自拍参考图时也要有头像（首字占位），不留空槽。
    if (!avatar && cardGame) avatar = seatAvatarFallback(name, thinking, false);

    // 牌桌（斗地主三席 / UNO 两人局）：头像在左并带「剩余张数」角标
    // （公开信息），头像/身份/思考/气泡仍按座位一比一归属，绝不串台。
    if (three || cardGame) {
      const wrap = el("span", "seat-av-wrap");
      if (avatar) wrap.appendChild(avatar);
      const count = seatCountOf(match, i);
      if (count != null) {
        const badge = el("span", "dz-count-badge", String(count));
        badge.title = `还剩 ${count} 张牌`;
        badge.setAttribute("aria-label", `还剩 ${count} 张牌`);
        wrap.appendChild(badge);
      }
      tile.appendChild(wrap);
    } else {
      tile.appendChild(el("span", seatMarkClass(match, i)));
    }

    const main = el("div", "seat-main");
    // 身份行：名字单行省略（完整名字进 title），身份小片紧随其后；
    // 状态行（思考中/代下中/等待加入）单独一行且高度固定——思考态切换不撑高卡片。
    const idRow = el("div", "seat-name-row");
    const nameEl = el("span", "seat-name", name);
    nameEl.title = name;
    idRow.appendChild(nameEl);
    if (isMine) idRow.appendChild(el("span", "pill you", "你"));
    // 三人桌：身份由名字承担（人设名/进阶对手名/陪练名），不再叠「陪练」小片；
    // 阵营片移到状态行，名字获得完整一行（375px 不挤成「阿…」）。
    // 教练/预设局同样按驱动判定：两席 coach 局的 agent 座位绝不能挂宿主名。
    const kindLabel = three || isCoachMatch(match)
      ? cardGame ? "" : seatIdentityLabel(match, seat, i)
      : seatKindLabel(seat, seatPractice(i));
    if (kindLabel && kindLabel !== name) idRow.appendChild(el("span", "pill", kindLabel));
    main.appendChild(idRow);

    const chips = el("div", "seat-chips");
    if (cardGame && three) {
      // 窄屏隐藏头像后，张数改由状态行左侧的紧凑数字承担（桌面端用头像角标，此处 CSS 隐藏）
      const count = seatCountOf(match, i);
      if (count != null) chips.appendChild(el("span", "dz-seat-count", `${count} 张`));
    }
    // 自家回合是「轮到你」而不是思考中：阵营片照常显示；别家思考中让位给状态
    // 地主/农民只有斗地主有，UNO 的座位卡只写公开张数与「你」。
    if (isDoudizhu(match) && three && !(thinking && !isMine)) {
      const role = doudizhuRoleLabel(match.view, i);
      if (role) chips.appendChild(el("span", `pill dz-role ${doudizhuRoleClass(match.view, i)}`, role));
    }
    if (seat.kind === "human" && !seat.joined) chips.appendChild(chipsPill("pill warn", "等待加入"));
    // S3 代下 pill：所有视角可见（观战也知道这手由人设代下），只读不可切换
    if (!over && delegatedOf(match) && seat.kind === "human") {
      const who = getHostAgentName();
      chips.appendChild(chipsPill("pill accent delegate-pill", `${who}${delegateWord(match)}`));
    }
    if (thinking && !isMine) {
      if (seat.kind === "ai" || seat.kind === "bot") {
        const tp = el("span", "pill think");
        const who = (three ? seatIdentityLabel(match, seat, i) : seatKindLabel(seat, seatPractice(i))) || "思考中";
        const verb = cardGame ? cardThinkingVerb(match).replace(/…$/, "") : "思考中";
        tp.setAttribute("aria-label", `${who}${verb}`);
        tp.appendChild(document.createTextNode(verb));
        if (!cardGame) for (let k = 0; k < 3; k++) tp.appendChild(el("i", "tdot"));
        chips.appendChild(tp);
      } else if (!(seat.kind === "human" && !seat.joined)) {
        chips.appendChild(chipsPill("pill", "行棋中"));
      }
    }
    main.appendChild(chips);
    tile.appendChild(main);

    // 人设/进阶对手座位都挂公共头像 + 各自的 say 气泡（per-seat 单例，
    // 座位每次重渲染时重新挂载，不重建、不打断计时）。
    // 牌类两人局的头像已进左上角头像槽（带张数角标），这里不能再挂一次。
    if (!three && !cardGame && identity === "nori") {
      tile.appendChild(
        getHostAvatar()
          ? seatAvatarEl(getHostAvatar(), name, thinking, { agent: true })
          : seatAvatarFallback(name, thinking, false)
      );
      const bubble = seatBubbleEl(i);
      bubble.classList.remove("bubble-top");
      tile.appendChild(bubble);
    } else if (!three && !cardGame && identity === "agent") {
      tile.appendChild(seatAvatarEl(getAgentAvatar(), name, thinking, { agent: true }));
      tile.appendChild(seatBubbleEl(i));
    } else if (!three && !cardGame && practice && seat.kind !== "human") {
      // 陪练局：对手座位 say 气泡挂对手座位（独立单例）。
      tile.appendChild(seatBubbleEl(i));
    }

    // 牌桌（三人桌斗地主 / 两人局 UNO）：人设/对手 say 气泡都钉在各自座位卡上
    // （per-seat 单例），几何由 .seats-3 / .seats-card 收敛。
    if ((three || cardGame) && seat.kind !== "human") {
      const bubble = seatBubbleEl(i);
      bubble.classList.add("bubble-top");
      tile.appendChild(bubble);
    }

    box.appendChild(tile);
  });

  // 2 座位旧局保持原虚位补位；三人桌座位由服务端下发，不补。
  if (!three) {
    for (let i = seats.length; i < 2; i++) {
      box.appendChild(el("div", "seat ghost-seat", `${seatColorName(seatLabelOf(match.labels, i))}虚位以待`));
    }
  }
}

function renderStatus(match) {
  const line = $("status-line");
  const info = statusInfo(match);
  const aeroplane = String((match && match.kind) || "") === "aeroplane";
  // 飞行棋有模块内的单一 live region（.aero-status，含「掷骰中」与真实结果）；
  // 全局状态行只做视觉提示，避免同一回合被两处 live region 重复朗读。
  // 其它棋种保持原来的 aria-live="polite" 行为。
  if (aeroplane) line.removeAttribute("aria-live");
  else if (!line.hasAttribute("aria-live")) line.setAttribute("aria-live", "polite");
  line.className = `status-line k-${info.kind}`;
  const participant = typeof match.me === "number" && match.me >= 0;
  const spectating = !participant;
  const text = spectating && !isOver(match) ? `观战中 · ${info.text}` : info.text;
  // aria-live="polite": assigning the same string again re-announces it. Only
  // touch the DOM when the text actually changes.
  if (line.textContent !== text) line.textContent = text;
  // 飞行棋参与者有模块自己的状态区：对局中不再重复同一条回合文案。
  // 观战仍保留「观战中 · …」，终局仍沿用原有结果行逻辑（含和棋文字）。
  const aeroDuplicate = aeroplane && participant && !isOver(match);
  // 终局时结果已由玻璃胶囊（贴纸+结果词）呈现，状态行不再重复同一句
  const rt = String((match.status && match.status.resultText) || "");
  const draw = rt.includes("和") || rt.includes("平");
  line.classList.toggle("hidden", aeroDuplicate || (isOver(match) && participant && !draw));
}

/* S3 队友区：陪练局里人设是我方队友——头像/身份/代下状态/发言气泡都在这条
 * 专属区域，绝不占用对手座位。人设参战局（对手位）不渲染本区域。
 * 元素常驻（match.html），每次 applyView 重绘内容；观战同样可见（只读）。
 * 人设不占座（教练阵容）时没有座位号：气泡挂在队友区头像旁，按「教练座位」
 * （-1）的单例队列展示。 */
function renderMateZone(match) {
  const zone = $("mate-zone");
  if (!zone) return;
  const show = !!match && isCoachMatch(match);
  zone.classList.toggle("hidden", !show);
  if (!show) {
    const old = chat.seatBubbles.get(COACH_SEAT);
    if (old && old.parentElement === zone) old.classList.remove("bubble-top");
    return;
  }
  zone.textContent = "";

  const over = isOver(match);
  const mine = typeof match.me === "number" && match.me >= 0;
  const delegated = delegatedOf(match);
  const w = waitingOnSeat(match);
  const noriActing = delegated && !over && mine && !!(w && w.index === match.me);
  // The teammate/coach seat is the host agent (it does the delegating).
  const persona = getHostAgentName();

  // 教练/队友席是宿主主 agent：优先用当前人设的自拍参考图；宿主没配时
  // 用名字首字占位。绝不套 game_agent 的头像。
  const avWrap = el("span", "mate-avatar-wrap");
  const hostSrc = getHostAvatar();
  let av;
  if (hostSrc) {
    av = seatAvatarEl(hostSrc, persona, noriActing, { agent: true });
    av.className = "mate-avatar" + (noriActing ? " wiggle" : "");
  } else {
    av = seatAvatarFallback(persona, noriActing, false);
    av.className = "mate-avatar mate-avatar-fallback" + (noriActing ? " wiggle" : "");
  }
  avWrap.appendChild(av);
  // 人设发言气泡挂头像包裹层内（侧向气泡，尾巴指向头像）。只挂一次：
  // 之前的重复 append 会把气泡移到 zone，导致脱离头像锚点。
  const bubble = seatBubbleEl(COACH_SEAT);
  bubble.classList.remove("bubble-top");
  avWrap.appendChild(bubble);
  zone.appendChild(avWrap);

  const nameBox = el("span", "mate-name-box");
  nameBox.appendChild(el("span", "mate-name", persona));
  nameBox.appendChild(el("span", "pill accent", "队友"));
  zone.appendChild(nameBox);

  const word = delegateWord(match);
  if (!over && delegated) zone.appendChild(el("span", "pill accent mate-pill", `${word}中`));
  else if (!over && canDelegate(match)) zone.appendChild(el("span", "pill mate-standby", `可${word}`));

  // 说明文字单独成块（宽屏与身份/状态同排；窄屏按剩余宽度省略），
  // 绝不把身份行挤换行，队友区高度恒定。
  zone.appendChild(
    el("span", "mate-text", isCardGame(match) ? "聊天里给你支招，也能替你出牌" : MATE_NOTE_TEXT)
  );
}

/* 结果层：半透明毛玻璃胶囊（贴纸 + 结果词）。
 * 参局者终局时出现：胜=sticker-win 从下弹出（overshoot），负=sticker-lose 轻微摇头；
 * 和棋保持克制只改状态行；观战不出结果层；图片缺失自动消失；pointer-events:none 不挡棋盘。 */
function outcomeWinners(match) {
  const o = match && match.status && match.status.outcome;
  const winners = o && typeof o === "object" ? o.winners : null;
  return Array.isArray(winners) ? winners.filter((i) => Number.isInteger(i)) : [];
}

function showResultSticker(match) {
  if (!match) return;
  const slot = $("sticker-slot");
  if (isCardGame(match)) {
    // 牌类终局由牌桌自己的结算面板呈现（分数/春天/炸弹），不叠贴纸。
    if (slot) slot.textContent = "";
    return;
  }
  if (!slot) return;
  slot.textContent = "";
  if (!isOver(match) || typeof match.me !== "number" || match.me < 0) return;
  const rt = String((match.status && match.status.resultText) || "");
  if (rt.includes("和") || rt.includes("平")) return;
  // 胜方以 status.outcome.winners 为准（各棋种座位语义一致）；缺字段时回落
  // 结果文案里的「你执的一方 + 胜」判断，兼容旧视图。座位执色读本局 labels：
  // 国际象棋 seat 0=白方，与通用棋色相反，写死会把胜/负贴纸弄反。
  const winners = outcomeWinners(match);
  const mine = seatLabelOf(match.labels, match.me);
  const won = winners.length ? winners.includes(match.me) : rt.includes(mine) && rt.includes("胜");
  const glass = el("div", "result-glass");
  const img = document.createElement("img");
  img.className = `result-sticker ${won ? "win" : "lose"}`;
  // 胜负贴纸（通用素材，不含角色插画）；缺失自动移除，结果文字兜底。
  img.src = won ? "./assets/sticker-win.png" : "./assets/sticker-lose.png";
  img.alt = won ? "这局你赢了" : "这局输了";
  img.addEventListener("error", () => img.remove());
  glass.appendChild(img);
  glass.appendChild(el("span", "result-text", rt || (won ? "你赢了！" : "这局输了")));
  slot.appendChild(glass);
}

/* 胜利彩纸：进入终局（有胜方）时在棋桌上方爆一次（≤80 片）。
 * 以 matchId+version 为去重键，同一局面不重复放。 */
let confettiKey = "";
function maybeConfetti(match) {
  if (!match || !isOver(match)) return;
  // 牌类终局由牌桌结算面板呈现；不撒彩纸、不叠贴纸（结算里已有胜负/分数）
  if (isCardGame(match)) return;
  const rt = String((match.status && match.status.resultText) || "");
  const win = outcomeWinners(match).length > 0 || (match.view && match.view.winLine) || rt.includes("胜");
  if (!win) return;
  const key = `${match.id}:${match.version}`;
  if (key === confettiKey) return;
  confettiKey = key;
  confettiBurst($("board-shell"));
}

/* Empty-log copy: each game says its own thing — aeroplane opens with a roll, not a
 * stone on a board. */
function emptyLogText(match) {
  if (isCardGame(match)) return "还没有出牌，牌桌等第一手。";
  if (isAeroplane(match)) return "还没有掷骰，等待第一位玩家。";
  return "还没有落子，棋盘等第一手。";
}

/* Log row marker: card games keep the play icon, aeroplane gets a colour dot from the
 * same pink/blue/gold/purple theme as the board and info bar, other board games keep
 * the black/white stone. */
function logMarkEl(match, seatIndex) {
  if (isUno(match)) return el("span", "uno-log-ic");
  if (isCardGame(match)) return el("span", "dz-log-ic");
  if (!isAeroplane(match)) {
    return el("span", `stone-ic sm ${seatStoneClass(match, seatIndex ?? 0)}`);
  }
  const dot = el("span", "aero-dot");
  const colour = aeroColourOf(match, seatIndex);
  if (colour == null) return dot; // no colour: neutral dot, no colour claim
  dot.style.background = aeroColourTheme[colour].mid;
  const label = `${aeroColourLabels[colour]}方`;
  dot.title = label;
  dot.setAttribute("role", "img");
  dot.setAttribute("aria-label", label);
  return dot;
}

function renderLog(match) {
  const list = $("log-list");
  list.textContent = "";
  const log = Array.isArray(match.log) ? match.log : [];
  const recent = log.slice(-LOG_SHOW).reverse();
  if (!recent.length) {
    list.appendChild(el("li", "log-empty", emptyLogText(match)));
    return;
  }
  const seats = Array.isArray(match.seats) ? match.seats : [];
  const practice = isPractice(match);
  recent.forEach((entry, idx) => {
    const li = el("li", "log-row" + (idx === 0 ? " latest" : ""));
    const si = typeof entry.seat === "number" ? entry.seat : null;
    const seat = si != null ? seats[si] : null;
    li.appendChild(logMarkEl(match, si));
    li.appendChild(
      el(
        "span",
        "log-who",
        seat
          ? seatDisplay(seat, si, practice, match.labels)
          : si != null
            ? seatColorName(seatLabelOf(match.labels, si))
            : "—"
      )
    );
    const rawMove = entry.move != null ? String(entry.move) : "?";
    // UNO：独立的中文日志口径。线上 log 条目只有 {seat, move, t}，move 是规范形式，
    // 中文一律由 games/uno/logic.js 自己翻译；不经过 doudizhuParseCard /
    // doudizhuMoveText，否则 play/draw/end/challenge 会被误翻成「过」或原样英文。
    if (isUno(match)) {
      li.appendChild(el("span", "mv", unoLogText(entry) || "?"));
      const ut = fmtClock(entry.t);
      if (ut) li.appendChild(el("time", "log-t", ut));
      list.appendChild(li);
      return;
    }
    // 牌类：出牌记录也渲染真实牌面（花牌/王只显示点数花色角标），叫分/过牌/认输仍用文字。
    // 服务端 log.cards 优先；旧记录/测试 fixture 若只有牌 ID 文本则就地解析。
    const rawCards = Array.isArray(entry.cards) ? entry.cards.filter(Boolean) : [];
    const tokens =
      rawCards.length > 0
        ? rawCards
        : isCardGame(match) && rawMove !== "resign"
          ? rawMove.split(/[\s,，、]+/).filter(Boolean)
          : [];
    const parsed = tokens.map(doudizhuParseCard);
    if (parsed.length && parsed.every(Boolean)) {
      const row = el("span", "dz-log-cards");
      tokens.forEach((token) => row.appendChild(doudizhuCardChip(token)));
      li.appendChild(row);
    } else {
      const shown =
        isCardGame(match) && rawMove !== "resign"
          ? doudizhuMoveText(rawMove)
          : rawMove === "resign"
            ? "认输"
            : rawMove;
      li.appendChild(el("span", "mv", shown || "?"));
    }
    const t = fmtClock(entry.t);
    if (t) li.appendChild(el("time", "log-t", t));
    list.appendChild(li);
  });
}

function actionBtn({ label, cls = "", disabled = false, act = "", onClick }) {
  const b = el("button", `btn${cls ? ` ${cls}` : ""}`, label);
  b.type = "button";
  b.disabled = disabled;
  if (act) b.dataset.act = act; // stable key used to restore focus after rebuilds
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

/* ---------------- Action-row focus retention ----------------
 * The action row (level chips included) is rebuilt wholesale on every WS frame and
 * action response; clearing it also drops the focused node, which used to throw
 * keyboard users back to the top of the page. The capture/restore logic lives in
 * shared/focus-keep.js (DOM-free, unit-tested); here we only supply the two scopes.
 */
const ACTION_SCOPE = () => [$("level-row"), $("actions")];

function actionFocusKey() {
  return focusKeyOf(ACTION_SCOPE(), document.activeElement);
}

function restoreActionFocus(key) {
  restoreFocus(key, ACTION_SCOPE());
}

/** 三档等级（初级/中级/高级）：对人设本人 / 进阶对手显示；陪练没有
 * 威胁分析，不摆三档。是否支持读 MatchView.supports_levels（shared/mode.js
 * ::supportsLevels 统一口径；国际象棋因此自动出现，不再按 kind 硬编码）。
 * 服务端 POST /matches/{id}/mode 是唯一真相，失败不乐观更新（按钮态由下一次
 * 服务端视图纠正）。 */
function renderLevelRow(match) {
  const row = $("level-row");
  if (!row) return;
  row.textContent = "";
  const mine = typeof match.me === "number" && match.me >= 0;
  const show = !!mine && !isOver(match) && supportsLevels(match) && levelVisible(match);
  row.classList.toggle("hidden", !show);
  if (!show) return;
  const current = levelOf(match);
  row.appendChild(el("span", "level-label", "难度"));
  for (const lv of LEVEL_VALUES) {
    const b = el("button", `level-chip${lv === current ? " on" : ""}`, LEVEL_LABELS[lv]);
    b.type = "button";
    b.dataset.level = lv;
    b.dataset.act = `level:${lv}`;
    b.title = LEVEL_HINTS[lv];
    b.setAttribute("aria-pressed", String(lv === current));
    b.disabled = busy;
    b.addEventListener("click", () => onLevelChange(lv));
    row.appendChild(b);
  }
}

async function onLevelChange(level) {
  if (!view || busy) return;
  if (!LEVEL_VALUES.includes(level) || levelOf(view) === level) return;
  if (!seatToken || (conn && conn.tokenRejected)) return;
  busy = true;
  renderActions(view);
  try {
    // 只改等级时 mode/difficulty 留空：服务端沿用当前值（不会把 agent 局降级成陪练）。
    const data = await api(
      `/matches/${encodeURIComponent(matchId)}/mode?t=${encodeURIComponent(seatToken)}`,
      { method: "POST", body: { level } }
    );
    const merged = data && data.mode_options && typeof data.mode_options === "object" ? data.mode_options : null;
    if (merged) view = { ...view, mode_options: { ...(view.mode_options || {}), ...merged } };
    toast(`难度已改为${LEVEL_LABELS[level]}`, "ok");
  } catch (err) {
    toast(errorText(err, "难度切换失败，请重试"), "error");
  } finally {
    busy = false;
    if (view) {
      renderActions(view);
      refreshBoard();
    }
  }
}

function renderActions(match) {
  const row = $("actions");
  // Remember action-area focus (data-act) before the rebuild, restore it after
  const focusKey = actionFocusKey();
  row.textContent = "";
  if (!match) return;
  renderLevelRow(match);
  const over = isOver(match);
  const mine = typeof match.me === "number" && match.me >= 0;

  // S4 重开按钮：操盘者「重开一局」（终局「再来一局」）；观战者「我也来一局」
  if (mine) row.appendChild(actionBtn({
    label: restartLabel({ spectator: !mine, over }),
    cls: mine && !over ? "" : "primary",
    act: "restart",
    disabled: busy,
    onClick: newMatch,
  }));

  // S3 代下开关：仅陪练局/教练阵容 + 本人在座（观战者不渲染，后端同样只认座位口令）
  if (mine && canDelegate(match)) {
    const delegated = delegatedOf(match);
    const word = delegateWord(match);
    row.appendChild(actionBtn({
      label: delegated ? `停止${word}` : `让${getHostAgentName()}${word}`,
      cls: delegated ? "delegate on" : "delegate",
      act: "delegate",
      disabled: busy,
      onClick: onToggleDelegate,
    }));
  }

  if (mine && !over) {
    row.appendChild(actionBtn({
      label: resignArmed ? "再点一次确认认输" : "认输",
      cls: resignArmed ? "danger" : "",
      act: "resign",
      disabled: busy,
      onClick: onResign,
    }));
  }

  if (spectatorMode()) {
    restoreActionFocus(focusKey);
    return;
  }
  if (!over) row.appendChild(actionBtn({ label: "复制观战链接", act: "copy-link", onClick: copyLink }));

  const back = el("a", "btn ghost", "返回大厅");
  back.href = "./index.html";
  back.dataset.act = "back";
  row.appendChild(back);
  restoreActionFocus(focusKey);
}

/* ---------------- 动作 ---------------- */

async function act(body) {
  if (!view || busy) return false;
  if (!seatToken || (conn && conn.tokenRejected)) {
    toast("观战视角不能执行这个操作", "error");
    return false;
  }
  busy = true;
  renderActions(view);
  refreshBoard();
  try {
    const payload = { ...body };
    if (Number.isFinite(+view.version)) payload.client_version = +view.version;
    const data = await api(
      `/matches/${encodeURIComponent(matchId)}/actions?t=${encodeURIComponent(seatToken)}`,
      { method: "POST", body: payload }
    );
    if (data && data.match) applyView(data.match);
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      toast("版本已更新，已同步最新棋局", "info");
      await resnapshot();
    } else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      toast(errorText(err, "没有权限执行这个操作"), "error");
      await resnapshot();
    } else {
      toast(errorText(err, "操作失败，请重试"), "error");
    }
    return false;
  } finally {
    busy = false;
    if (view) {
      renderActions(view);
      refreshBoard();
    }
  }
}

async function resnapshot() {
  if (!conn) return;
  try {
    await conn.pullSnapshot();
  } catch (err) {
    toast(errorText(err, "刷新棋局失败"), "error");
  }
}

function place(p) {
  if (busy || !view || !canAct(view)) return;
  act({ type: "move", move: p.move });
}

function onResign() {
  if (!resignArmed) {
    resignArmed = true;
    renderActions(view);
    toast("再点一次确认认输", "info");
    resignTimer = setTimeout(() => {
      resignArmed = false;
      if (view) renderActions(view);
    }, 4000);
    return;
  }
  clearTimeout(resignTimer);
  resignTimer = 0;
  resignArmed = false;
  act({ type: "resign" });
}

/* S3 代下开关（让人设代下 ⇄ 停止代下）。服务端为唯一真相：
 * - 开：当前已是本方回合 → 立刻触发人设落这一手；否则挂起，轮到本方自动接手（持久）。
 * - 关：人设已被授予的这一手可以下完，下一手起不再代下。
 * 成败以响应为准（失败 act() 已 toast，UI 不谎报状态）。 */
async function onToggleDelegate() {
  if (!view || busy) return;
  const next = !delegatedOf(view);
  const ok = await act(delegateAction(next));
  if (!ok) return;
  const word = delegateWord(view);
  const who = getHostAgentName();
  if (next) {
    const w = waitingOnSeat(view);
    if (w && w.index === view.me) toast(`已开启${word}，${who}正在替你走这一手`, "ok");
    else toast(`已开启${word}，轮到你时${who}接手`, "ok");
  } else {
    toast(`已停止${word}：${who}若正在走这手会走完，下一手起你自己来`, "info");
  }
}

async function newMatch() {
  if (!view || busy) return;
  const over = isOver(view);
  const mine = typeof view.me === "number" && view.me >= 0;
  // 单 actor 单局：未结束就重开必须先认输，否则服务端会返回现有局（看起来像没反应）
  if (!over && mine) {
    if (!window.confirm("当前对局还没结束，重开将判为认输。确定吗？")) return;
  }
  busy = true;
  renderActions(view);
  try {
    if (!over && mine && seatToken && !(conn && conn.tokenRejected)) {
      const payload = { type: "resign" };
      if (Number.isFinite(+view.version)) payload.client_version = +view.version;
      await api(
        `/matches/${encodeURIComponent(matchId)}/actions?t=${encodeURIComponent(seatToken)}`,
        { method: "POST", body: payload }
      );
    }
    // S4：重开沿用当前局的模式/难度（陪练局连难度一起带上）；旧对局回落旧推断
    const data = await api("/matches", { method: "POST", body: restartPayload(view) });
    const m = data && data.match;
    if (!m || !m.id) throw new ApiError("开局响应缺少对局信息", 0);
    writeSessionToken(m.id, data.token || "");
    location.href = `./match.html?id=${encodeURIComponent(m.id)}`;
  } catch (err) {
    toast(errorText(err, "开局失败，请稍后再试"), "error");
  } finally {
    busy = false;
    if (view) renderActions(view);
  }
}

async function copyLink() {
  let url;
  try {
    const invitation = await api(`/matches/${encodeURIComponent(matchId)}/invite`, { method: "POST", body: { origin: location.origin } });
    url = invitation.url;
  } catch (err) {
    toast(errorText(err, "无法创建观战邀请 / Cannot create invitation"), "error");
    return;
  }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
      toast("已复制观战链接", "ok");
      return;
    }
    throw new Error("clipboard unavailable");
  } catch {
    if (legacyCopy(url)) toast("已复制观战链接", "ok");
    else toast("复制失败，请手动复制地址栏链接", "error");
  }
}

function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}


/* ---------------- 游戏模块 ---------------- */

function ensureModule(match) {
  if (moduleReady) return moduleReady;
  const shell = $("board-shell");
  // 棋种专属信息条槽位（黑白棋计数/pass；五子棋保持 hidden，不加高页面）
  const meta = $("board-meta");
  if (meta) {
    meta.textContent = "";
    meta.className = "board-meta hidden";
  }
  const kind = /^[a-z][a-z0-9_]*$/.test(String(match.kind || "")) ? match.kind : "gomoku";
  moduleReady = loadGameModule(kind)
    .then((mod) => {
      if (pageDisposed) return;
      const skel = $("board-skel");
      if (skel) skel.remove();
      if (mod && mod.default && typeof mod.default.mount === "function") {
        gameCtl = mod.default.mount(shell, { onPlace: place, meta });
      } else {
        shell.appendChild(el("p", "board-missing", "该游戏的棋盘组件尚未实现，观战与记录不受影响。"));
      }
    })
    .catch(() => {
      if (pageDisposed) return;
      const skel = $("board-skel");
      if (skel) skel.remove();
      shell.appendChild(el("p", "board-missing", "棋盘加载失败，请刷新重试。"));
    });
  return moduleReady;
}

/* ---------------- Seat bubble rendering and per-seat queues ---------------- */

const chat = {
  holdMs: 3000,
  minShowMs: 1000,
  seatBubbles: new Map(), // 座位号 → 气泡元素（独立于其它座位）
  seatQueues: new Map(), // 座位号 → 排队器
  readOnly: false, // chat_read_only=true（目标为非 web 会话）：只读提示
  statusError: "", // notice_target_error：目标诊断提示
  externalNotice: false, // external_not_mirrored: proactive AI lines go elsewhere (non-blocking)
  chatEnabled: true, // chat_enabled: gates the "you can still talk here" promise
};

function seatBubbleEl(seatIndex) {
  const idx = Number.isFinite(+seatIndex) ? +seatIndex : 0;
  if (!chat.seatBubbles.has(idx)) {
    const b = el("span", "seat-bubble");
    b.setAttribute("aria-hidden", "true"); // 文本不进读屏重复播报
    b.dataset.seat = String(idx);
    b.appendChild(el("span", "seat-bubble-media"));
    b.appendChild(el("span", "seat-bubble-text"));
    chat.seatBubbles.set(idx, b);
  }
  return chat.seatBubbles.get(idx);
}

function renderSeatBubble(seatIndex, item) {
  const idx = Number.isFinite(+seatIndex) ? +seatIndex : 0;
  const b = chat.seatBubbles.get(idx);
  if (!b || !item) return;
  const text = String(item.text == null ? "" : item.text).trim();
  if (!text) return;
  const textEl = b.querySelector(".seat-bubble-text");
  if (textEl) textEl.textContent = text;
  // The media container (.seat-bubble-media) is kept but always empty because
  // match.chat only carries text; CSS :empty collapses it, so there is no dead
  // "clear the media box" code here.
  b.classList.add("show");
}

function hideSeatBubbleAt(seatIndex) {
  const b = chat.seatBubbles.get(+seatIndex);
  if (!b) return;
  b.classList.remove("show");
  const textEl = b.querySelector(".seat-bubble-text");
  if (textEl) textEl.textContent = "";
}

function seatQueue(seatIndex) {
  const idx = Number.isFinite(+seatIndex) ? +seatIndex : 0;
  if (!chat.seatQueues.has(idx)) {
    chat.seatQueues.set(
      idx,
      createBubbleQueue({
        minShowMs: chat.minShowMs,
        maxShowMs: chat.holdMs,
        onShow: (item) => renderSeatBubble(idx, item),
        onHide: () => hideSeatBubbleAt(idx),
      })
    );
  }
  return chat.seatQueues.get(idx);
}

/** 队列化展示一条座位 say（按到达顺序，不合并、不覆盖）。 */
function showSeatSays(seatIndex, text, key) {
  if (!chat.seatBubbles.get(seatIndex)?.isConnected) return;
  seatQueue(seatIndex).enqueue({ key, text });
}

/** 复位全部座位气泡（换局/离页）：销毁排队器、清计时与排队、收起气泡。 */
function hideAllSeatBubbles() {
  chat.seatQueues.forEach((q) => q.dispose());
  chat.seatQueues.clear();
  chat.seatBubbles.forEach((b, idx) => hideSeatBubbleAt(idx));
}

const speechFeed = createSpeechBubbleFeed({ pageStartedAt, enqueue: showSeatSays, reset: hideAllSeatBubbles });

/* Hints: ui-config's chat_read_only, notice_target_error and external_not_mirrored.
 * The match page has no chat input of its own, so the hint bar sits between the
 * board and the action row (silent when the element is absent).
 * external_not_mirrored only explains that the AI's proactive table lines go to
 * another channel; it never disables input, because player lines always publish
 * into gamehub:gm:room and their replies come back to this window. */
function applyChatNotice() {
  const note = $("chat-readonly");
  if (note) {
    note.textContent = chat.readOnly ? CHAT_READ_ONLY_HINT : "";
    note.classList.toggle("hidden", !chat.readOnly);
  }
  const status = $("chat-status");
  if (status) {
    const text = chatStatusText({
      readOnly: chat.readOnly,
      error: chat.statusError,
      externalNotMirrored: chat.externalNotice,
      chatEnabled: chat.chatEnabled,
    });
    status.textContent = text;
    status.classList.toggle("hidden", !text);
    status.classList.toggle("is-info", !!text && !chat.statusError);
  }
}

/** 按局 ui-config：气泡上限 + 只读/诊断 + 人设名（全部可缺省降级）。 */
async function initUiConfig() {
  let cfg;
  try {
    cfg = await fetchUiConfig(matchId);
  } catch (err) {
    console.warn("ui-config 拉取失败（按默认值继续）", err);
    return;
  }
  if (pageDisposed || !cfg || typeof cfg !== "object") return;
  if (cfg.agent_name) setPersonaName(cfg.agent_name);
  // mode "nori" 的座位是宿主 AI 本人（行动通知回合驱动），不是插件人设。
  if (cfg.host_agent_name) setHostAgentName(cfg.host_agent_name);
  // 头像：插件自有 agent-avatar（默认素材或 WebUI 上传版，脏值回落默认）；
  // 宿主主 agent 用当前人设的自拍参考图（空串 = 宿主没配，走首字占位）
  setAgentAvatar(cfg.agent_avatar);
  setHostAvatar(cfg.host_avatar);
  const holdFromCfg = Math.round(Number(cfg.bubble_hold_s) * 1000);
  chat.holdMs = Math.min(
    BUBBLE_MAX_SHOW_MS,
    Math.max(BUBBLE_MIN_SHOW_MS, Number.isFinite(holdFromCfg) && holdFromCfg > 0 ? holdFromCfg : BUBBLE_MAX_SHOW_MS)
  );
  chat.minShowMs = BUBBLE_MIN_SHOW_MS;
  chat.seatQueues.forEach((q) => q.setMaxShowMs(chat.holdMs));
  chat.readOnly = isChatReadOnly(cfg);
  chat.statusError = noticeTargetFromConfig(cfg).error;
  chat.externalNotice = isExternalNotMirrored(cfg);
  chat.chatEnabled = cfg.chat_enabled !== false && !spectatorMode();
  applyChatNotice();
  // 对局聊天窗口：聊天开关（chat_enabled）与宿主主 agent 名（agent 行 sender）
  if (chatWin) chatWin.applyUiConfig(cfg);
  // 人设名可能晚于首帧到达：重绘一次座位/状态文案
  if (view) {
    renderSeats(view);
    renderMateZone(view);
    renderStatus(view);
  }
}

/* ---------------- 对局聊天窗口（chat-panel.js 接线） ----------------
 * 独立的第二块聊天面板：GET /chat 回填 + POST /chat 发送 + WS agent_message
 * （断线重连后由 onLive 触发 refresh 补拉，漏帧自愈）。
 * 桌面挂在右栏走子记录下方；窄屏入口挂在动作行下方（CSS 切抽屉）。
 * match.js 只做接线：构造 / 初始化 / 喂 ui-config 与 agent_message 帧。 */

function initChatPanel() {
  chatWin = createChatPanel({
    matchId,
    panelHost: $("side-chat"),
    chipHost: $("chat-dock"),
    getAgentName: () => getHostAgentName(),
    onError: (err, text) => toast(text || errorText(err, "发送失败，请重试"), "error"),
  });
  chatWin.mount();
  chatWin.load().catch((err) => console.warn("聊天记录加载失败", err));
}

/* ---------------- 缺参 / 启动 ---------------- */

function renderMissing(msg) {
  const shell = $("board-shell");
  shell.textContent = "";
  const box = el("div", "board-missing");
  box.appendChild(el("p", null, msg || "缺少对局 ID，无法进入棋局。"));
  const back = el("a", "btn", "返回大厅");
  back.href = "./index.html";
  box.appendChild(back);
  shell.appendChild(box);
  $("seats").textContent = "";
  $("mate-zone").classList.add("hidden");
  $("mate-zone").textContent = "";
  $("actions").textContent = "";
  $("log-list").textContent = "";
  $("status-line").textContent = "—";
  renderConn("missing");
}

/* 离页清理：销毁气泡排队器（清计时器与排队条目，避免离页后定时器继续跑） */
function disposeChat() {
  pageDisposed = true;
  conn?.destroy();
  speechFeed.dispose();
  if (chatWin) {
    chatWin.destroy();
    chatWin = null;
  }
}
window.addEventListener("pagehide", disposeChat);
// A bfcache restore needs a fresh connection and a new playback cutoff.
window.addEventListener("pageshow", (event) => {
  if (event.persisted && pageDisposed) location.reload();
});

async function bootstrap() {
  if (!matchId) {
    renderMissing();
    return;
  }
  if (spectatorMode()) {
    document.querySelector(".topbar .back")?.remove();
    try {
      await enterSpectator(matchId);
    } catch (err) {
      if (pageDisposed) return;
      renderMissing(err.message);
      document.querySelector(".board-missing a")?.remove();
      return;
    }
  }
  if (pageDisposed) return;
  initChatPanel();
  conn = new MatchConnection({
    matchId,
    getToken,
    onMatch: applyView,
    onStatus: renderConn,
    onError: (err) => toast(errorText(err, "连接出现问题"), "error"),
    onNotice: (msg) => {
      toast(msg, "info");
      if (spectatorMode() && chatWin) chatWin.applyUiConfig({ chat_enabled: false });
    },
    onAgentMessage: (frame) => {
      if (!chatWin) return;
      chatWin.onAgentMessage(frame);
      speechFeed.applyFrame(frame);
    },
    // The connection applies its bootstrap snapshot before opening WS, so the
    // coach anchor already exists. Reuse the panel's existing reconnect fetch.
    onLive: async () => {
      const panel = chatWin;
      if (!panel) return;
      const backfill = await panel.refresh();
      if (chatWin === panel) speechFeed.applyBackfill(backfill);
    },
  });
  conn.start();
  initUiConfig().catch((err) => console.warn("ui-config 初始化失败", err));
}

/* 全局兜底：任何漏网的异步异常都给 toast，不让页面静默坏掉 */
window.addEventListener("unhandledrejection", (e) => {
  const reason = e && e.reason;
  toast(errorText(reason, "出现了一个小问题，请重试"), "error");
});

bootstrap();

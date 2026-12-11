/* match-render.js — 对局渲染核心：座位卡片 / 棋盘外壳 / 状态行 / 对局记录。
 *
 * 本地对局页（match.js）与在线房间（online-hub.js）共用这一份实现：
 * - 棋盘外壳：games/registry.js 的模块契约（mount/update/destroy）只在这里挂载，
 *   页面不按棋种分叉；
 * - 座位卡片：头像/身份片/状态片/代下 pill 一套规则；
 * - 状态行：轮到你 / 思考中 / 代下 / 终局 / 观战一套文案；
 * - 对局记录：log 行 → 色标 + 名字 + 手数 + 时间，牌类走牌面。
 *
 * 两个页面只差「这件事属于谁」，所以差异点全部做成构造参数（都有本地对局页的
 * 默认值，在线房间只覆盖真正不同的那几项）：
 * - delegateName()  代下/思考文案里的名字（本地 = 宿主人设，在线 = 在线 AI 昵称）
 * - avatars(ctx)    座位头像来源（本地 = 插件素材/宿主参考图，在线 = 权威头像）
 * - kindLabelOf()   座位身份片（在线房间不写「对手/陪练」）
 * - extraChipsOf()  额外状态片（在线等待房的「已准备」）
 * - statusOf()      房间生命周期文案（归档/解散/暂停）
 * - bubbleOf()      座位发言气泡（在线房间没有座位气泡，传 null）
 *
 * 纯逻辑（statusInfo / logModels / waitingOnSeat / isOver）不碰 DOM，Node 直接可测；
 * 构造出来的渲染器只操作传进来的宿主节点，不查全局 id，因此同一份代码能挂在
 * 对局页的 #seats 上，也能挂在线房间的动态节点上。
 */

import { ensureGameSheets, loadGameModule } from "../games/registry.js?v=k18";
import {
  isThreeSeatMatch,
  isPractice,
  isCoachMatch,
  noriSeatOf,
  noriRoleOf,
  turnSeatOf,
  seatIdentity,
  seatIdentityLabel,
  delegatedOf,
  delegatedTurnStatus,
  canDelegate,
  seatDisplay,
  seatLabelOf,
  seatColorName,
  seatStoneClass,
  seatMarkClass,
  seatKindLabel,
  getHostAgentName,
  getAgentAvatar,
  getHostAvatar,
  MATE_NOTE_TEXT,
} from "./mode.js?v=k19";
import {
  moveText as doudizhuMoveText,
  parseCard as doudizhuParseCard,
  seatRoleLabel as doudizhuRoleLabel,
  seatRoleClass as doudizhuRoleClass,
} from "../games/doudizhu/logic.js";
import { cardChip as doudizhuCardChip } from "../games/doudizhu/table.js?v=k18";
// Aeroplane's colour vocabulary comes from the game module itself (pink/blue/gold/
// purple). Keeping the same ?v=3 query as games/aeroplane/index.js reuses the one
// module instance instead of pulling a second, potentially stale copy.
import {
  COLOUR_LABELS as aeroColourLabels,
  COLOUR_THEME as aeroColourTheme,
} from "../games/aeroplane/logic.js?v=3";
// UNO 的日志/牌面口径单独一套：不复用 doudizhuParseCard / doudizhuMoveText，
// 否则 play/draw/end/challenge 会被翻成斗地主的「过」或原样英文。
import { logTextOf as unoLogText } from "../games/uno/logic.js?v=2";

/** 牌类棋种：共用「张数/出牌/记录」这层壳；斗地主专属的叫分、地主农民、
 * 局数倍数等分支必须继续用 isDoudizhu 判定，不能顺手按牌类放开。 */
export const CARD_KINDS = new Set(["doudizhu", "uno"]);
export const LOG_SHOW = 12;

/* ---------------- 棋种判定（两个页面同一口径） ---------------- */

export function isCardGame(match) {
  return CARD_KINDS.has(String((match && match.kind) || ""));
}

export function isDoudizhu(match) {
  return String((match && match.kind) || "") === "doudizhu";
}

export function isUno(match) {
  return String((match && match.kind) || "") === "uno";
}

export function isAeroplane(match) {
  return String((match && match.kind) || "") === "aeroplane";
}

/** 终局判定：服务端 status.outcome 优先，其次各棋种自己的终局信号。 */
export function isOver(match) {
  if (!match) return false;
  const st = match.status || {};
  if (st.outcome != null && st.outcome !== "") return true;
  const v = match.view;
  // 终局信号按棋种取：五子棋 winLine/full；黑白棋 over（吃光/双停/满盘）；
  // 斗地主 phase=over（打满局数）。缺字段安全降级为「未结束」。
  return !!(v && (v.winLine || v.full || v.over || v.phase === "over"));
}

/** Draw detection for result presentation.
 * Structured `status.outcome.winners` wins over result text. The text fallback
 * only accepts explicit draw phrases, so a player named 和平 in "和平 胜" is not
 * mistaken for a draw. */
const DRAW_TEXT_RE = /(?:^|[：:，,。；;！!\s])(?:和棋|平局|和局)(?=$|[，,。；;！!\s])/;

export function isDrawResult(match) {
  if (!match) return false;
  const st = match.status || {};
  const outcome = st.outcome;
  if (outcome && typeof outcome === "object") {
    if (Array.isArray(outcome.winners)) {
      return outcome.winners.filter((seat) => Number.isInteger(seat)).length === 0;
    }
    return true;
  }
  return DRAW_TEXT_RE.test(String(st.resultText || ""));
}

/* Current-turn seat: single source is turnSeatOf in shared/mode.js (the lobby and
 * the match page share one three-seat rule), so this module keeps no second copy. */
export function waitingOnSeat(match) {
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

/** 牌类「出牌中」的措辞：斗地主分叫分/出牌，UNO 的 +4 阶段叫应手。 */
export function cardThinkingVerb(match) {
  const phase = String((match && match.view && match.view.phase) || "");
  if (isDoudizhu(match)) return phase === "bid" ? "叫分中…" : "出牌中…";
  return phase === "challenge" ? "应手中…" : "出牌中…";
}

/** 代下/代打的措辞：斗地主是代打，UNO 是代出，棋盘是代下。 */
export function delegateWord(match) {
  if (isDoudizhu(match)) return "代打";
  if (isUno(match)) return "代出";
  return "代下";
}

export function turnVerb(match) {
  const v = match && match.view;
  if (isCardGame(match)) {
    if (isDoudizhu(match)) return String(v && v.phase) === "bid" ? "叫分" : "出牌";
    return String(v && v.phase) === "challenge" ? "应手" : "出牌";
  }
  if (match && match.kind === "chess") return "走棋";
  if (match && match.kind === "aeroplane") return String(v && v.phase) === "choose" ? "选飞机" : "掷骰";
  return "落子";
}

/* ---------------- 座位顺序 ---------------- */

/** 座位卡片的显示顺序（座位号，不是数组下标）。
 * 本地对局页按服务端座位顺序；在线房间把本人座位排到最前（两端结构对称）。
 * 缺省就是 0..n-1，两个页面共用同一条渲染路径，不各自模拟数组。 */
export function seatOrder(match) {
  const seats = Array.isArray(match && match.seats) ? match.seats : [];
  const order = Array.isArray(match && match.order)
    ? match.order.filter((i) => Number.isInteger(i) && i >= 0 && i < seats.length)
    : [];
  const seen = new Set(order);
  for (let i = 0; i < seats.length; i += 1) if (!seen.has(i)) order.push(i);
  return order;
}

/* ---------------- 状态行（纯逻辑） ---------------- */

/**
 * 状态行文案与色调。
 * opts.delegateName 覆盖「代下中/思考中」里的名字（本地 = 宿主人设，
 * 在线 = 在线 AI 昵称）；缺省沿用本地模式层。
 */
export function statusInfo(match, { delegateName = getHostAgentName } = {}) {
  const who = () => String((typeof delegateName === "function" ? delegateName() : delegateName) || "");
  const st = (match && match.status) || {};
  if (isOver(match)) return { kind: "over", text: st.resultText || "对局结束" };
  const w = waitingOnSeat(match);
  const mine = typeof match.me === "number" && match.me >= 0;
  const practice = isPractice(match);
  // S3/S4 代下状态行：持久展示（开 → 本方回合「人设代下中…」/ 对方回合「等待接手」）
  const delegated = mine && delegatedOf(match);
  const act = delegateWord(match);
  const delInfo = delegatedTurnStatus({ mine, delegated, myTurn: !!(w && w.index === match.me), act, name: who() });
  if (delInfo) return delInfo;
  if (w) {
    const { index, seat } = w;
    if (match.me === index) return { kind: "your-turn", text: `轮到你${turnVerb(match)}` };
    if (seat.kind === "human" && !seat.joined) return { kind: "wait", text: "等待对手入座…" };
    // Online rooms stamp each seat with its own identity; only a local-match
    // AI seat has no stamp and may fall back to the host persona name.
    const identity = seat.identity || seatIdentity(match, seat, index);
    if (isCardGame(match)) {
      const verb = cardThinkingVerb(match);
      if (identity === "nori") return { kind: "thinking", text: `${who()}${verb}` };
      return { kind: "thinking", text: `${seatDisplay(seat, index, practice, match.labels)} ${verb}` };
    }
    if (identity === "nori") return { kind: "thinking", text: `${who()}思考中…` };
    return { kind: "thinking", text: `${seatDisplay(seat, index, practice, match.labels)} 思考中…` };
  }
  return { kind: "wait", text: "等待开局…" };
}

/* ---------------- 对局记录（纯逻辑） ---------------- */

/* Empty-log copy: each game says its own thing — aeroplane opens with a roll, not a
 * stone on a board. */
export function emptyLogText(match) {
  if (isCardGame(match)) return "还没有出牌，牌桌等第一手。";
  if (isAeroplane(match)) return "还没有掷骰，等待第一位玩家。";
  return "还没有落子，棋盘等第一手。";
}

/* Log row marker: card games keep the play icon, aeroplane gets a colour dot from the
 * same pink/blue/gold/purple theme as the board and info bar, other board games keep
 * the black/white stone. */
function logMarkModel(match, seatIndex) {
  if (isUno(match)) return { cls: "uno-log-ic" };
  if (isCardGame(match)) return { cls: "dz-log-ic" };
  if (!isAeroplane(match)) {
    return { cls: `stone-ic sm ${seatStoneClass(match, seatIndex ?? 0)}` };
  }
  const colour = aeroColourOf(match, seatIndex);
  return { cls: "aero-dot", aeroColour: colour == null ? null : colour };
}

/* Aeroplane colour for a log seat: read view.players[].colour, never the seat index
 * (a two-player table is seat 0 pink / seat 1 gold, so seat-as-colour would paint the
 * second seat blue). Missing seat or colour returns null so callers keep a neutral
 * dot instead of guessing. */
export function aeroColourOf(match, seatIndex) {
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
export function seatCountOf(match, index) {
  if (!isCardGame(match)) return null;
  const counts = match.view && Array.isArray(match.view.counts) ? match.view.counts : [];
  const n = Number(counts[index]);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * 对局记录 → 可直接渲染的行模型（新的一手在前）。
 * 只读 `match.log`（`{seat, move, t, cards?}`，在线房间由 movesToLog 归一），
 * 不做任何网络/时间推断；`mark` 描述左侧色标，`cards` 为牌面 token。
 */
export function logModels(match, { limit = LOG_SHOW } = {}) {
  const log = Array.isArray(match && match.log) ? match.log : [];
  const take = Number.isInteger(limit) && limit >= 0 ? limit : LOG_SHOW;
  const recent = take > 0 ? log.slice(-take).reverse() : log.slice().reverse();
  const seats = Array.isArray(match && match.seats) ? match.seats : [];
  const practice = isPractice(match);
  const cardGame = isCardGame(match);
  return recent.map((entry, idx) => {
    const si = entry && typeof entry.seat === "number" ? entry.seat : null;
    const seat = si != null ? seats[si] : null;
    const who = seat
      ? seatDisplay(seat, si, practice, match.labels)
      : si != null
        ? seatColorName(seatLabelOf(match && match.labels, si))
        : "—";
    const rawMove = entry && entry.move != null ? String(entry.move) : "?";
    const row = {
      seat: si,
      who,
      latest: idx === 0,
      mark: logMarkModel(match, si),
      time: fmtClock(entry && entry.t),
      moved: rawMove,
      cards: null,
      text: null,
    };
    // UNO：独立的中文日志口径。线上 log 条目只有 {seat, move, t}，move 是规范形式，
    // 中文一律由 games/uno/logic.js 自己翻译；不经过 doudizhuParseCard /
    // doudizhuMoveText，否则 play/draw/end/challenge 会被误翻成「过」或原样英文。
    if (isUno(match)) {
      row.text = unoLogText(entry) || "?";
      return row;
    }
    // 牌类：出牌记录也渲染真实牌面（花牌/王只显示点数花色角标），叫分/过牌/认输仍用文字。
    // 服务端 log.cards 优先；旧记录/测试 fixture 若只有牌 ID 文本则就地解析。
    const rawCards = Array.isArray(entry && entry.cards) ? entry.cards.filter(Boolean) : [];
    const tokens =
      rawCards.length > 0
        ? rawCards
        : cardGame && rawMove !== "resign"
          ? rawMove.split(/[\s,，、]+/).filter(Boolean)
          : [];
    const parsed = tokens.map(doudizhuParseCard);
    if (parsed.length && parsed.every(Boolean)) {
      row.cards = tokens;
      return row;
    }
    row.text =
      cardGame && rawMove !== "resign"
        ? doudizhuMoveText(rawMove)
        : rawMove === "resign"
          ? "认输"
          : rawMove;
    row.text = row.text || "?";
    return row;
  });
}

/* ---------------- 时间格式 ---------------- */

function asDate(t) {
  if (t == null || t === "") return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtClock(t) {
  const d = asDate(t);
  if (!d) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/* ---------------- DOM ---------------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text); // 一律 textContent，杜绝 HTML 注入
  return n;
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
const retrySeatAvatar = new WeakMap();
/** Stable avatar nodes: once a src has decoded, never repaint the letter fallback
 * under it on a re-render. The browser cache supplies the bitmap immediately. */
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

function seatAvatarFallback(name, thinking, agent) {
  const fb = el(
    "span",
    "seat-avatar avatar-fallback" + (agent ? " agent-avatar" : "") + (thinking ? " wiggle" : "")
  );
  fb.setAttribute("aria-hidden", "true");
  fb.textContent = Array.from(String(name || "?").trim())[0] || "?";
  return fb;
}

export function seatAvatarEl(src, name, thinking, { agent = false } = {}) {
  const failedFallback = () => {
    const fallback = seatAvatarFallback(name, thinking, agent);
    retrySeatAvatar.set(fallback, () => {
      if (!avatarKnownFailed(src)) fallback.replaceWith(seatAvatarEl(src, name, thinking, { agent }));
    });
    return fallback;
  };
  if (avatarKnownFailed(src)) return failedFallback();
  const loaded = loadedAvatarSrcs.has(src);
  const av = document.createElement("img");
  av.className = "seat-avatar" + (agent ? " agent-avatar" : "") + (thinking ? " wiggle" : "");
  av.src = src;
  av.alt = "";
  // A src that already decoded is served from the memory cache: decoding it
  // eagerly avoids the lazy-load gap (and the blank circle) after a rebuild.
  av.loading = loaded ? "eager" : "lazy";
  av.decoding = "async";
  av.addEventListener("load", () => {
    loadedAvatarSrcs.add(src);
    failedAvatarSrcs.delete(src);
  }, { once: true });
  av.addEventListener("error", () => {
    loadedAvatarSrcs.delete(src);
    failedAvatarSrcs.set(src, Date.now() + AVATAR_FAIL_TTL_MS);
    if (!av.isConnected) return; // 已被重渲染换下：换新节点自己走占位分支
    av.replaceWith(failedFallback());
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

/** 本地对局页的头像口径（默认实现）：
 * - game_agent 座位（进阶对手/教练席）→ 插件自有 agent-avatar（默认 nori，可上传替换）；
 * - 宿主主 agent 座位 → 当前人设的自拍参考图（宿主下发 host_avatar）；
 *   宿主没配参考图时用名字首字占位，绝不借用 game_agent 的头像；
 * - 陪练/人类座位 → 名字首字占位，不冒充任何人设。 */
function localAvatarOf({ identity, three, cardGame }) {
  if (identity === "agent") return { src: getAgentAvatar(), agent: true };
  if (identity === "nori" && getHostAvatar()) return { src: getHostAvatar(), agent: true };
  if ((three || cardGame) && (identity === "human" || identity === "bot" || identity === "nori")) {
    return { fallback: true };
  }
  // 牌类两人局：宿主人设没配自拍参考图时也要有头像（首字占位），不留空槽。
  if (cardGame) return { fallback: true };
  return null;
}

/**
 * 构造一个绑定到具体宿主的渲染器。
 *
 * @param {object} opts
 *  - seatsHost / boardShell / logList / statusLine  必需（缺哪个就跳过哪块）
 *  - mateHost / boardMeta / boardSkeleton             可选
 *  - onPlace(place)                                   棋盘落子回调
 *  - delegateName()                                   代下/思考文案里的名字
 *  - avatars(ctx)                                     座位头像来源
 *  - kindLabelOf(ctx)                                 座位身份片
 *  - extraChipsOf(ctx)                                 额外状态片
 *  - seatsOverOf(match)                                Additional terminal signal for the seat strip only.
 *  - statusOf(match)                                  房间生命周期文案覆盖
 *  - bubbleOf(seatIndex)                              座位气泡（返回 null = 不挂）
 *  - onBoardReady(ctl) / boardOpts(match)             棋盘挂载后的接线与 update 参数
 *  - logLimit / emptyLogTextOf
 */
export function createMatchRender({
  seatsHost = null,
  mateHost = null,
  boardShell = null,
  boardMeta = null,
  boardSkeleton = null,
  logList = null,
  statusLine = null,
  onPlace = null,
  delegateName = getHostAgentName,
  // 座位身份归属（human/nori/agent/bot）。在线房间的 AI 座位是在线 agent，
  // 不是宿主主 agent，所以页面可以覆盖这一格。
  identityOf = null,
  avatars = localAvatarOf,
  kindLabelOf = null,
  extraChipsOf = null,
  seatsOverOf = null,
  statusOf = null,
  bubbleOf = null,
  onBoardReady = null,
  boardOpts = null,
  logLimit = LOG_SHOW,
  emptyLogTextOf = null,
  disposeBubbles = null,
  // 本地 2 座位旧局缺位时补「虚位以待」；在线房间的座位完全由服务端下发，
  // 不凭空补位（等待房的空椅子是服务端写的真实椅子）。
  ghostSeats = true,
} = {}) {
  let disposed = false;
  let moduleReady = null;
  let ctl = null;
  let busy = false;
  let lastSeatsKey = null;
  let lastLogKey = null;
  const nameOf = () => String((typeof delegateName === "function" ? delegateName() : delegateName) || "");

  /** Visible seat-strip inputs from the game view. Keeping the whole board view
   * here rebuilt every seat on each move even when the visible cards did not
   * change; include only the fields the seat renderer (and mode helpers) read. */
  function seatViewOf(match) {
    const v = match && match.view;
    if (!v || typeof v !== "object") return v == null ? v : null;
    return {
      turn: v.turn, toPlay: v.toPlay, current: v.current,
      winLine: v.winLine, full: v.full, over: v.over, phase: v.phase,
      counts: v.counts, delegated: v.delegated, kind: v.kind,
      // doudizhu seat roles: landlord decides 地主/农民/叫分中 on the seat cards.
      landlord: v.landlord,
      mode: v.mode, difficulty: v.difficulty, options: v.options, seats: v.seats,
      players: Array.isArray(v.players)
        ? v.players.map((p) => (p && typeof p === "object" ? [p.seat, p.colour, p.name] : p))
        : v.players,
    };
  }

  /** Visible content key for the seat strip: chat/log/version are not read by the
   * cards, so they must not force a re-render (a chat line or a transport resend
   * would otherwise rebuild every avatar). */
  function seatSignature(match) {
    if (!match) return "";
    const { chat, chatSeq, chatTruncated, log, logNext, logTruncated, version, ...visible } = match;
    // The delegate name appears in seat pills; a host-agent rename is visible churn.
    return JSON.stringify([{ ...visible, view: seatViewOf(match) }, nameOf()]);
  }

  /** Visible content key for the move log. Chat/version excluded for the same
   * reason; the caller can pass its own key when it has extra inputs (denied /
   * unsupported empty-state copy) that are not part of the match object. */
  function logSignature(match) {
    if (!match) return "";
    const { chat, chatSeq, chatTruncated, version, ...visible } = match;
    return JSON.stringify(visible);
  }

  function seatKindLabelOf(ctx) {
    if (typeof kindLabelOf === "function") return String(kindLabelOf(ctx) || "");
    const { match, seat, index, practice, three, cardGame } = ctx;
    return three || isCoachMatch(match)
      ? cardGame
        ? ""
        : seatIdentityLabel(match, seat, index, nameOf())
      : seatKindLabel(seat, practice, nameOf());
  }

  /* ---------------- 座位卡片 ---------------- */

  function seats(match, key = null) {
    if (!seatsHost || !match) return;
    const matchKey = key == null ? seatSignature(match) : String(key);
    // UI config can arrive after the first frame without changing the delegate name.
    const nextKey = avatars === localAvatarOf
      ? JSON.stringify([matchKey, getAgentAvatar(), getHostAvatar()])
      : matchKey;
    if (nextKey === lastSeatsKey) {
      for (const fallback of seatsHost.querySelectorAll(".seat-avatar.avatar-fallback")) {
        retrySeatAvatar.get(fallback)?.();
      }
      return;
    }
    lastSeatsKey = nextKey;
    const box = seatsHost;
    box.textContent = "";
    const list = Array.isArray(match.seats) ? match.seats : [];
    // Three-seat detection shares one rule with the lobby and the turn-seat helper
    // (shared/mode.js); this module keeps no local seat-count copy.
    const three = isThreeSeatMatch(match);
    // 四席（飞行棋四人局）单独一档：桌面四列、窄屏 2×2；三席（斗地主）CSS 原样保留。
    const four = list.length === 4;
    box.classList.toggle("seats-3", three && !four);
    box.classList.toggle("seats-4", four);
    const over = isOver(match) || !!seatsOverOf?.(match);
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

    for (const i of seatOrder(match)) {
      const seat = list[i];
      if (!seat) continue;
      const tile = el("div", "seat");
      if (!over && w && w.index === i) tile.classList.add("active");
      if (three) tile.classList.add("seat-compact");

      const identity = typeof identityOf === "function"
        ? identityOf({ match, seat, index: i })
        : seatIdentity(match, seat, i);
      const name = seatDisplay(seat, i, seatPractice(i), match.labels);
      const thinking = !over && !!(w && w.index === i);
      const isMine = typeof match.me === "number" && match.me === i;
      tile.dataset.seat = String(i);
      tile.dataset.identity = identity;

      // 头像口径见 localAvatarOf / 在线房间的 avatars 覆盖。
      const pic = typeof avatars === "function"
        ? avatars({ match, seat, index: i, identity, name, thinking, three, cardGame })
        : null;
      // 牌桌（斗地主三席 / UNO 两人局）：头像在左并带「剩余张数」角标
      // （公开信息），头像/身份/思考/气泡仍按座位一比一归属，绝不串台。
      if (three || cardGame) {
        const wrap = el("span", "seat-av-wrap");
        if (pic && pic.src) wrap.appendChild(seatAvatarEl(pic.src, name, thinking, { agent: !!pic.agent }));
        else if (pic && pic.fallback) wrap.appendChild(seatAvatarFallback(name, thinking, !!pic.agent));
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
      // 「你」只属于坐在这一席的人：本机 AI 代下时这张卡显示的是 AI（actingAi）。
      if (isMine && !seat.actingAi) idRow.appendChild(el("span", "pill you", "你"));
      // 三人桌：身份由名字承担（人设名/进阶对手名/陪练名），不再叠「陪练」小片；
      // 阵营片移到状态行，名字获得完整一行（375px 不挤成「阿…」）。
      // 教练/预设局同样按驱动判定：两席 coach 局的 agent 座位绝不能挂宿主名。
      const kindLabel = seatKindLabelOf({
        match, seat, index: i, identity, practice, seatPractice: seatPractice(i), three, cardGame,
      });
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
      // S3 代下 pill：只挂在本方（被委托的那一席）上。服务端只对本人席位下发
      // delegate 标记，若按「每个 human 座位」渲染，会把对手席也标成本方 AI 代下。
      if (!over && delegatedOf(match) && isMine) {
        chips.appendChild(chipsPill("pill accent delegate-pill", `${nameOf()}${delegateWord(match)}`));
      }
      if (thinking && !isMine) {
        if (seat.kind === "ai" || seat.kind === "bot") {
          const tp = el("span", "pill think");
          const who =
            (three
              ? seatIdentityLabel(match, seat, i, nameOf())
              : seatKindLabel(seat, seatPractice(i), nameOf())) || "思考中";
          const verb = cardGame ? cardThinkingVerb(match).replace(/…$/, "") : "思考中";
          tp.setAttribute("aria-label", `${who}${verb}`);
          tp.appendChild(document.createTextNode(verb));
          if (!cardGame) for (let k = 0; k < 3; k++) tp.appendChild(el("i", "tdot"));
          chips.appendChild(tp);
        } else if (!(seat.kind === "human" && !seat.joined)) {
          chips.appendChild(chipsPill("pill", "行棋中"));
        }
      }
      // 页面补充的状态片（在线等待房的「已准备/未准备」等）
      if (typeof extraChipsOf === "function") {
        for (const chip of extraChipsOf({ match, seat, index: i, identity, over, thinking, isMine }) || []) {
          if (!chip || !chip.text) continue;
          chips.appendChild(chipsPill(chip.cls || "pill", chip.text));
        }
      }
      main.appendChild(chips);
      tile.appendChild(main);

      // 人设/进阶对手座位都挂公共头像 + 各自的 say 气泡（per-seat 单例，
      // 座位每次重渲染时重新挂载，不重建、不打断计时）。
      // 牌类两人局的头像已进左上角头像槽（带张数角标），这里不能再挂一次。
      const bubbleFor = (idx) => (typeof bubbleOf === "function" ? bubbleOf(idx) : null);
      const tailAvatar = () => (pic && pic.src
        ? seatAvatarEl(pic.src, name, thinking, { agent: !!pic.agent })
        : seatAvatarFallback(name, thinking, identity === "agent" || !!(pic && pic.agent)));
      if (!three && !cardGame && identity === "nori") {
        tile.appendChild(tailAvatar());
        const bubble = bubbleFor(i);
        if (bubble) {
          bubble.classList.remove("bubble-top");
          tile.appendChild(bubble);
        }
      } else if (!three && !cardGame && identity === "agent") {
        tile.appendChild(tailAvatar());
        const bubble = bubbleFor(i);
        if (bubble) tile.appendChild(bubble);
      } else if (!three && !cardGame && practice && seat.kind !== "human") {
        // 陪练局：对手座位 say 气泡挂对手座位（独立单例）。
        const bubble = bubbleFor(i);
        if (bubble) tile.appendChild(bubble);
      } else if (!three && !cardGame && pic && (pic.src || pic.fallback)) {
        // 页面给了头像（有图，或明确的「首字占位」）就挂：在线房间的双方座位
        // 都会有人像/名字首字；本地对局页的人类座位没有头像来源，行为不变。
        tile.appendChild(tailAvatar());
      }

      // 牌桌（三人桌斗地主 / 两人局 UNO）：人设/对手 say 气泡都钉在各自座位卡上
      // （per-seat 单例），几何由 .seats-3 / .seats-card 收敛。
      if ((three || cardGame) && seat.kind !== "human") {
        const bubble = bubbleFor(i);
        if (bubble) {
          bubble.classList.add("bubble-top");
          tile.appendChild(bubble);
        }
      }

      box.appendChild(tile);
    }

    // 2 座位旧局保持原虚位补位；三人桌座位由服务端下发，不补。
    if (!three && ghostSeats) {
      for (let i = list.length; i < 2; i++) {
        box.appendChild(el("div", "seat ghost-seat", `${seatColorName(seatLabelOf(match.labels, i))}虚位以待`));
      }
    }
  }

  /* ---------------- 队友区（陪练局：人设是我方队友） ---------------- */

  function mate(match) {
    const zone = mateHost;
    if (!zone) return;
    const show = !!match && isCoachMatch(match);
    zone.classList.toggle("hidden", !show);
    if (!show) {
      const old = typeof bubbleOf === "function" ? bubbleOf(-1) : null;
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
    const persona = nameOf();

    // 教练/队友席是宿主主 agent：优先用当前人设的自拍参考图；宿主没配时
    // 用名字首字占位。绝不套 game_agent 的头像。
    const avWrap = el("span", "mate-avatar-wrap");
    const hostSrc = typeof avatars === "function"
      ? (avatars({ match, seat: null, index: -1, identity: "nori", name: persona, thinking: noriActing, mate: true }) || {}).src
      : null;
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
    const bubble = typeof bubbleOf === "function" ? bubbleOf(-1) : null;
    if (bubble) {
      bubble.classList.remove("bubble-top");
      avWrap.appendChild(bubble);
    }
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

  /* ---------------- 状态行 ---------------- */

  function status(match) {
    const line = statusLine;
    if (!line || !match) return;
    const override = typeof statusOf === "function" ? statusOf(match) : null;
    const info = override || statusInfo(match, { delegateName: nameOf });
    const aeroplane = isAeroplane(match);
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
    const draw = isDrawResult(match);
    line.classList.toggle("hidden", aeroDuplicate || (isOver(match) && participant && !draw));
  }

  /* ---------------- 对局记录 ---------------- */

  function log(match, key = null) {
    const list = logList;
    if (!list || !match) return;
    const nextKey = key == null ? logSignature(match) : String(key);
    if (nextKey === lastLogKey) return;
    lastLogKey = nextKey;
    list.textContent = "";
    const models = logModels(match, { limit: logLimit });
    if (!models.length) {
      const text = typeof emptyLogTextOf === "function" ? emptyLogTextOf(match) : emptyLogText(match);
      list.appendChild(el("li", "log-empty", text));
      return;
    }
    for (const row of models) {
      const li = el("li", "log-row" + (row.latest ? " latest" : ""));
      const mark = el("span", row.mark.cls);
      if (row.mark.aeroColour != null) {
        mark.style.background = aeroColourTheme[row.mark.aeroColour].mid;
        const label = `${aeroColourLabels[row.mark.aeroColour]}方`;
        mark.title = label;
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", label);
      }
      li.appendChild(mark);
      li.appendChild(el("span", "log-who", row.who));
      if (row.cards && row.cards.length) {
        const cards = el("span", "dz-log-cards");
        row.cards.forEach((token) => cards.appendChild(doudizhuCardChip(token)));
        li.appendChild(cards);
      } else {
        li.appendChild(el("span", "mv", row.text || "?"));
      }
      if (row.time) li.appendChild(el("time", "log-t", row.time));
      list.appendChild(li);
    }
  }

  /* ---------------- 棋盘外壳 ---------------- */

  function removeSkeleton() {
    if (boardSkeleton && boardSkeleton.parentElement) boardSkeleton.remove();
  }

  function ensureModule(match) {
    if (moduleReady) return moduleReady;
    if (!boardShell || disposed) return Promise.resolve(null);
    // 棋种专属信息条槽位（黑白棋计数/pass；五子棋保持 hidden，不加高页面）
    if (boardMeta) {
      boardMeta.textContent = "";
      boardMeta.className = "board-meta hidden";
    }
    const kind = /^[a-z][a-z0-9_]*$/.test(String(match.kind || "")) ? match.kind : "gomoku";
    // 棋种自己的样式表（牌桌等）只在真正挂棋盘时补，两个页面同一条路径：
    // 对局页静态引了两张牌桌 CSS，在线房间由这里按需注入，不多发请求。
    ensureGameSheets(kind);
    moduleReady = loadGameModule(kind)
      .then((mod) => {
        if (disposed) return null;
        removeSkeleton();
        if (mod && mod.default && typeof mod.default.mount === "function") {
          ctl = mod.default.mount(boardShell, { onPlace, meta: boardMeta });
          if (typeof onBoardReady === "function") onBoardReady(ctl, match);
        } else {
          boardShell.appendChild(el("p", "board-missing", "该游戏的棋盘组件尚未实现，观战与记录不受影响。"));
        }
        return ctl;
      })
      .catch(() => {
        if (disposed) return null;
        removeSkeleton();
        boardShell.appendChild(el("p", "board-missing", "棋盘加载失败，请刷新重试。"));
        return null;
      });
    return moduleReady;
  }

  /** 默认的棋盘 update 参数：与本地对局页原来的口径逐项一致。 */
  function defaultBoardOpts(match) {
    const canAct = typeof match.me === "number" && match.me >= 0 && !isOver(match) && !busy;
    return {
      // 代下中棋盘不归人手：人设接手本方回合，落子输入关闭（状态行有说明）
      canAct: canAct && !delegatedOf(match),
      busy,
      over: isOver(match),
      delegated: delegatedOf(match),
      hostName: nameOf(),
    };
  }

  function refresh(match) {
    if (disposed || !ctl || !match) return;
    const opts = typeof boardOpts === "function" ? boardOpts(match, { busy, name: nameOf() }) : defaultBoardOpts(match);
    ctl.update(match, opts || defaultBoardOpts(match));
  }

  /** 挂载（只挂一次）+ 用当前局面刷新。返回模块就绪的 Promise。 */
  function board(match) {
    if (!match) return Promise.resolve(null);
    return ensureModule(match).then(() => {
      if (!disposed) refresh(match);
      return ctl;
    });
  }

  function setBusy(next) {
    busy = !!next;
  }

  /** 清空棋盘宿主（缺参/失败态）：保留节点，内容换成人话。 */
  function missing(text) {
    if (!boardShell) return;
    ctl = null;
    moduleReady = null;
    boardShell.textContent = "";
    const box = el("div", "board-missing", text);
    boardShell.appendChild(box);
    return box;
  }

  function destroy() {
    disposed = true;
    try {
      if (ctl && typeof ctl.destroy === "function") ctl.destroy();
    } catch {
      /* 销毁失败不影响换房/离页 */
    }
    ctl = null;
    moduleReady = null;
    if (typeof disposeBubbles === "function") disposeBubbles();
  }

  return { seats, mate, status, log, board, refresh, setBusy, missing, destroy, isReady: () => !!ctl };
}

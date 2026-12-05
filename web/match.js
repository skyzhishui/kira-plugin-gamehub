/* match.js — 对局页：座位条 / canvas 棋盘 / 动作行 / 状态行 / 走子日志。
 *
 * - token：URL ?t= 优先，其次 sessionStorage["gamehub_match_<id>"]；都没有即观战
 * - 连接：MatchConnection（先 GET 快照再连 WS，退避心跳，hidden 暂停）
 * - 状态以服务端 MatchView 为唯一真相：本地不做乐观落子；409 → 重拉快照 + toast
 * - 所有服务端文本一律 textContent 渲染
 * - 座位卡片 / 棋盘外壳 / 状态行 / 对局记录由 shared/match-render.js 统一渲染
 *   （在线房间 online-hub.js 用的是同一个渲染器，所以两处布局与文案只有一份）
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
import { createChatPanel } from "./chat-panel.js?v=k24";
import {
  fetchUiConfig,
  isChatReadOnly,
  isExternalNotMirrored,
  noticeTargetFromConfig,
  chatStatusText,
  createSpeechBubbleFeed,
  CHAT_READ_ONLY_HINT,
} from "./shared/chat.js?v=k18";
import {
  createBubbleQueue,
  BUBBLE_MIN_SHOW_MS,
  BUBBLE_MAX_SHOW_MS,
} from "./shared/bubble-queue.js";
import {
  canDelegate,
  delegatedOf,
  delegateAction,
  restartPayload,
  restartLabel,
  seatLabelOf,
  levelOf,
  levelVisible,
  supportsLevels,
  LEVEL_VALUES,
  LEVEL_LABELS,
  LEVEL_HINTS,
  setPersonaName,
  setHostAgentName,
  getHostAgentName,
  setAgentAvatar,
  setHostAvatar,
} from "./shared/mode.js?v=k19";
import { GAME_NAMES } from "./shared/matches.js?v=k18";
import { focusKeyOf, restoreFocus } from "./shared/focus-keep.js";
import {
  createMatchRender,
  isDrawResult,
  isOver,
  isCardGame,
  delegateWord,
  waitingOnSeat,
} from "./shared/match-render.js?v=k23";
import "./shared/atmo.js?v=k1";

const $ = (id) => document.getElementById(id);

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
let resignArmed = false;
let resignTimer = 0;
let restartArmed = false;
let restartTimer = 0;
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

function canAct(match) {
  return !!(match && typeof match.me === "number" && match.me >= 0 && !isOver(match) && !busy);
}

/* ---------------- 渲染核心（shared/match-render.js） ---------------- */

const render = createMatchRender({
  seatsHost: $("seats"),
  mateHost: $("mate-zone"),
  boardShell: $("board-shell"),
  boardMeta: $("board-meta"),
  boardSkeleton: $("board-skel"),
  logList: $("log-list"),
  statusLine: $("status-line"),
  onPlace: (p) => place(p),
  // 座位气泡是本页的单例（speechFeed 驱动），渲染器只负责把它挂到座位上。
  bubbleOf: (seatIndex) => seatBubbleEl(seatIndex),
  delegateName: getHostAgentName,
  boardOpts: (match) => ({
    // 代下中棋盘不归人手：人设接手本方回合，落子输入关闭（状态行有说明）
    canAct: canAct(match) && !delegatedOf(match),
    busy,
    over: isOver(match),
    delegated: delegatedOf(match),
    // 模块状态行（如飞行棋「代下中」）用当前宿主名，不写死任何身份词。
    hostName: getHostAgentName(),
  }),
});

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

  render.seats(match);
  render.mate(match);
  speechFeed.applyMatch(match);
  render.status(match);
  showResultSticker(match);
  maybeConfetti(match);
  render.log(match);
  renderActions(match);

  if (first) document.title = `${gameName(match.kind)} · 游戏中心`;
  render.board(match);
}

function refreshBoard() {
  if (pageDisposed || !view) return;
  render.refresh(view);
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
  if (isDrawResult(match)) return;
  const rt = String((match.status && match.status.resultText) || "");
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

  // S4 restart button: the player sees 「重开一局」 (「再来一局」 after the game
  // ends); spectators see 「我也来一局」. Restarting a live game concedes it, so
  // the button uses the same in-page two-step confirmation as 认输.
  if (mine) {
    const arming = mine && !over && restartArmed;
    row.appendChild(actionBtn({
      label: arming ? "再点一次确认重开" : restartLabel({ spectator: !mine, over }),
      cls: arming ? "danger" : mine && !over ? "" : "primary",
      act: "restart",
      disabled: busy,
      onClick: newMatch,
    }));
  }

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
  // One actor per match: restarting a live game must concede first, otherwise
  // the server returns the existing match and the click looks ignored.
  // window.confirm is blocked in the host's sandboxed iframe (no allow-modals)
  // and silently returns false, so use the same in-page two-step confirmation as
  // 认输: the first click arms, a second one within 4s actually restarts.
  if (!over && mine) {
    if (!restartArmed) {
      restartArmed = true;
      renderActions(view);
      toast("再点一次确认重开：当前对局会判为认输", "info");
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => {
        restartTimer = 0;
        restartArmed = false;
        if (view) renderActions(view);
      }, 4000);
      return;
    }
    clearTimeout(restartTimer);
    restartTimer = 0;
    restartArmed = false;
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
    render.seats(view);
    render.mate(view);
    render.status(view);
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
  render.destroy();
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

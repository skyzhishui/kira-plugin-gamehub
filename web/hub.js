/* hub.js — 游戏中心大厅：游戏卡片 / 继续对局 / 开局 / 进行中棋局操作台。
 *
 * 服务端为唯一真相：/games 返回 { games: [...], current: MatchView | null,
 * active_matches: [...] }（旧后端缺字段时安全降级为空态）。
 * 开局成功：token 存 sessionStorage["gamehub_match_<id>"]，跳转 ./match.html?id=<id>。
 * 「进入操作」：GET /matches/{id}/control 拿 human token → sessionStorage →
 * 跳 match；不修改页面 identity、不迁移 actor、口令不进链接（shared/matches.js）。
 * 页面路径：/page/plugin/kira-plugin-gamehub/hub/（静态托管，相对路径全部相对本目录）。
 * 人设名可配置：/games 的 agent_name 决定 game_agent 渲染成什么名字（默认配置标识 nori）。
 */

import { api, readSessionToken, writeSessionToken, PLUGIN_ID } from "./shared/api.js?v=k18";
import { errorText } from "./shared/i18n.js";
import { toast } from "./shared/toast.js";
import { fetchIdentity, saveIdentity } from "./shared/chat.js?v=k18";
import { initOnlineHub } from "./online-hub.js?v=k75";
import {
  parseActiveMatches,
  isControllable,
  controlBlockedReason,
  sourceLabel,
  noticeSummary,
  turnSummary,
  playerKey,
  kindLabel,
  matchHref,
  enterControl,
  GAME_NAMES,
} from "./shared/matches.js?v=k18";
import {
  supportsModes,
  createMatchPayload,
  modeLabel,
  setPersonaName,
  setHostAgentName,
  getHostAgentName,
  personaNameText,
  practiceNameText,
  setAgentAvatar,
  levelHint,
  LEVEL_VALUES,
  LEVEL_LABELS,
  LEVEL_HINTS,
  normalizeLevel,
  isPractice,
  isThreeSeatMatch,
  lineupOf,
  lineupsOf,
  lineupHint,
  seatPresetsOf,
  normalizeLineup,
  noriSeatOf,
  turnSeatOf,
  seatDisplay,
  seatMarkClass,
  supportsLevels,
  modeHint,
  AGENT_AVATAR_URL,
} from "./shared/mode.js?v=k19";
import { cardCoverCandidates } from "./games/registry.js?v=k18";
import { onRadioKey, applyRadioState } from "./shared/radiogroup.js";
import "./shared/atmo.js?v=k1";

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text); // 一律 textContent，杜绝 HTML 注入
  return n;
}

function asDate(t) {
  if (t == null || t === "") return null;
  const d = t instanceof Date ? t : new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtRel(t) {
  const d = asDate(t);
  if (!d) return "";
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function gameName(g) {
  const zh = g && g.name && g.name.zh;
  return zh || (g && g.kind && GAME_NAMES[g.kind]) || (g && g.kind) || "未命名游戏";
}

function isOver(view) {
  if (!view) return false;
  const st = view.status || {};
  if (st.outcome != null && st.outcome !== "") return true;
  const v = view.view;
  // 终局信号按棋种取：五子棋 winLine/full；黑白棋 over；斗地主 phase=over
  return !!(v && (v.winLine || v.full || v.over || v.phase === "over"));
}

function setStatusChip(state) {
  const chip = $("hub-conn");
  const label = $("hub-conn-label");
  chip.className = `conn-chip ${state}`;
  label.textContent = state === "live" ? "已就绪" : state === "offline" ? "离线" : "加载中";
}

/* ---------------- 骨架 ---------------- */

function renderSkeleton() {
  const slot = $("continue-slot");
  slot.classList.remove("hidden");
  slot.textContent = "";
  const sk = el("div", "continue");
  const info = el("div", "continue-info");
  info.appendChild(el("div", "skel skel-bar w30"));
  info.appendChild(el("div", "skel skel-bar tall w50"));
  info.appendChild(el("div", "skel skel-bar w70"));
  sk.appendChild(info);
  sk.appendChild(el("div", "skel skel-bar w30"));
  slot.appendChild(sk);

  renderActiveSkeleton();

  const grid = $("games-grid");
  grid.textContent = "";
  for (let i = 0; i < 3; i++) {
    const card = el("div", "game-card");
    card.style.minHeight = "196px";
    card.appendChild(el("div", "skel skel-bar w30"));
    card.appendChild(el("div", "skel skel-bar tall w50"));
    card.appendChild(el("div", "skel skel-bar w90"));
    card.appendChild(el("div", "skel skel-bar w70"));
    grid.appendChild(card);
  }
}

function renderActiveSkeleton() {
  const slot = $("active-slot");
  slot.classList.remove("hidden");
  const list = $("am-list");
  list.textContent = "";
  for (let i = 0; i < 2; i++) {
    const sk = el("div", "am-card am-skel");
    sk.appendChild(el("div", "skel skel-bar w30"));
    sk.appendChild(el("div", "skel skel-bar tall w50"));
    sk.appendChild(el("div", "skel skel-bar w70"));
    list.appendChild(sk);
  }
}

/* ---------------- 渲染 ---------------- */

function render({ games, current, active_matches: rawActive } = {}) {
  setStatusChip("live");
  renderContinue(current);
  renderActiveMatches(rawActive, current);
  const grid = $("games-grid");
  grid.textContent = "";
  const list = Array.isArray(games) ? games : [];
  if (!list.length) {
    const empty = el("div", "empty");
    empty.appendChild(el("p", "big", "棋室还没有上架游戏"));
    empty.appendChild(el("p", null, `等${getHostAgentName()}把棋盘摆好，这里就会出现第一张卡片。`));
    grid.appendChild(empty);
    return;
  }
  const active = current && current.id && !isOver(current) ? current : null;
  list.forEach((g, i) => grid.appendChild(gameCard(g, i, active)));
  // 单局提示放最后：它 grid-column 横跨整行，插在卡片中间会把后面的卡片挤到下一行
  if (active) grid.appendChild(activeNote(active));
}

/** 目录里 ready=false 的棋种仍会出卡（服务端能力声明说了算），只是开局按钮
 * 置灰并标「准备中」。大厅不再额外塞路线图预告卡：没有实现的棋种
 * （如国际象棋）不进大厅，避免给出点不动的筹备入口。 */

/** 封面图候选链：目录式棋种优先取本游戏目录内的素材（games/<kind>/assets/card-<kind>.png|svg），
 * 再回落公共 assets/card-<kind>.png；全失败自动移除（不塌卡）。新增棋种素材放各自目录。 */
function coverImg(kind, alt, cls, onFail) {
  const list = cardCoverCandidates(kind);
  if (!list.length) return null;
  const img = document.createElement("img");
  img.className = cls;
  img.alt = alt;
  img.loading = "lazy";
  img.decoding = "async"; // 封面为 2MB 级插画：解码不阻塞大厅首屏
  let i = 0;
  img.src = list[i];
  img.addEventListener("error", () => {
    i += 1;
    if (i >= list.length) {
      img.remove();
      if (typeof onFail === "function") onFail();
      return;
    }
    img.src = list[i];
  });
  return img;
}

function renderError(err) {
  setStatusChip("offline");
  $("continue-slot").classList.add("hidden");
  $("active-slot").classList.add("hidden");
  const grid = $("games-grid");
  grid.textContent = "";
  const card = el("div", "game-card error-card");
  card.appendChild(el("p", "big", "棋室暂时打不开"));
  card.appendChild(el("p", null, errorText(err, "加载游戏列表失败")));
  const retry = el("button", "btn primary", "重试");
  retry.type = "button";
  retry.addEventListener("click", () => {
    renderSkeleton();
    init();
  });
  card.appendChild(retry);
  grid.appendChild(card);
}

function renderContinue(current) {
  const slot = $("continue-slot");
  slot.textContent = "";
  if (!current || !current.id) {
    slot.classList.add("hidden");
    return;
  }
  slot.classList.remove("hidden");
  const over = isOver(current);

  const card = el("section", "continue reveal");
  const info = el("div", "continue-info");

  const eyebrow = el("p", "continue-eyebrow");
  if (!over) eyebrow.appendChild(el("i", "live-dot"));
  eyebrow.appendChild(document.createTextNode(over ? "上局回顾" : "继续对局"));
  info.appendChild(eyebrow);

  info.appendChild(el("h2", null, gameName(current)));

  const meta = el("p", "continue-meta");
  const pairLabel = multiSeat(current) ? "同桌" : "对手";
  meta.appendChild(document.createTextNode(`${pairLabel}：${opponentName(current)} · ${turnText(current)}`));
  const log = Array.isArray(current.log) ? current.log : [];
  const lastT = log.length ? log[log.length - 1].t : null;
  const rel = fmtRel(lastT);
  if (rel) meta.appendChild(document.createTextNode(` · 更新于 ${rel}`));
  const hasToken = !!readSessionToken(current.id);
  if (!hasToken && !over) meta.appendChild(document.createTextNode(" · 将以观战进入"));
  info.appendChild(meta);

  card.appendChild(info);

  const go = el("a", "btn primary go", over ? "查看棋局" : "进入对局");
  go.href = `./match.html?id=${encodeURIComponent(current.id)}`;
  card.appendChild(go);
  slot.appendChild(card);
}

/** 同桌文案判定：声明了阵容或座位数 > 2 的对局都按「同桌」展示名单；
 * 两座位旧局保持原「对手」单名口径。 */
function multiSeat(match) {
  if (!match) return false;
  return isThreeSeatMatch(match);
}

function opponentName(match) {
  const seats = Array.isArray(match.seats) ? match.seats : [];
  const practice = isPractice(match);
  if (multiSeat(match)) {
    // 三人桌/预设局：同桌名单（名字已由服务端下发）
    const others = seats.filter((s, i) => s && i !== match.me);
    const names = others.map((s) => seatDisplay(s, seats.indexOf(s), practice, match.labels));
    return names.length ? names.join("、") : "同桌玩家";
  }
  if (typeof match.me === "number" && seats[1 - match.me]) {
    return seatDisplay(seats[1 - match.me], 1 - match.me, practice, match.labels);
  }
  const other = seats.find((s) => s && (s.kind === "ai" || s.kind === "bot"));
  if (other) return seatDisplay(other, seats.indexOf(other), practice, match.labels);
  return seats[0] ? seatDisplay(seats[0], 0, practice, match.labels) : "对手";
}

/* ---------------- 进行中的棋局（M8 统一操作台） ---------------- */

/** active_matches → 棋室全部进行中棋局。旧后端缺字段 → parseActiveMatches
 * 返回空数组 → 走清晰空态。玩家以「对局 ID+座位」为 key，名字仅作展示。 */
function renderActiveMatches(rawActive, current) {
  const slot = $("active-slot");
  const list = $("am-list");
  const count = $("am-count");
  slot.classList.remove("hidden");
  const matches = parseActiveMatches(rawActive);

  if (count) {
    count.textContent = matches.length ? `${matches.length} 局进行中` : "";
    count.classList.toggle("hidden", !matches.length);
  }

  list.textContent = "";
  if (!matches.length) {
    const empty = el("p", "am-empty", "棋室里现在没有进行中的棋局。");
    empty.appendChild(el("span", "am-empty-sub", "有人开局后，这里会列出全部对局：可观战，也可接管操作。"));
    list.appendChild(empty);
    return;
  }

  const myId = current && current.id ? String(current.id) : "";
  matches.forEach((m, i) => {
    const card = activeMatchCard(m, { mine: m.id === myId });
    card.style.animationDelay = `${i * 60}ms`;
    list.appendChild(card);
  });
}

/** 操作台座位身份小片：三人桌按驱动方（turn=人设本人、agent/bot=陪练），
 * 两座位棋类沿用原 kindLabel 语义（逐字段不变）。 */
function activeSeatLabel(p, m) {
  if (m && (m.lineup || m.coach || m.players.length > 2)) {
    if (p.human) return "";
    if (p.driver === "turn") return getHostAgentName();
    if (p.driver === "agent") return "对手";
    if (p.driver === "bot") return "陪练";
    return "";
  }
  return kindLabel(p.kind, m && m.practice);
}

function activeMatchCard(m, { mine = false } = {}) {
  const card = el("article", "am-card reveal");
  card.dataset.matchId = m.id; // 行 key = 对局 ID，绝不用名字

  const main = el("div", "am-main");

  const eyebrow = el("p", "am-eyebrow");
  eyebrow.appendChild(el("i", "live-dot"));
  eyebrow.appendChild(document.createTextNode(sourceLabel(m.source)));
  main.appendChild(eyebrow);

  const titleRow = el("div", "am-title-row");
  titleRow.appendChild(el("h3", "am-title", m.gameName));
  if (mine) titleRow.appendChild(el("span", "pill you", "我的对局"));
  main.appendChild(titleRow);

  const players = el("div", "am-players");
  m.players.forEach((p) => {
    const chip = el("span", "am-player");
    chip.dataset.key = playerKey(m.id, p); // 对局 ID + 座位号
    // 三人桌/预设局用座位序号（没有黑白子语义）；两座位棋类保持原棋子色标，
    // 牌类（UNO 两人局）改用牌形小标，绝不回落成五子棋黑白子。
    if (m.lineup || m.players.length > 2) chip.appendChild(el("i", "am-seat-ord", String((p.seat ?? 0) + 1)));
    else chip.appendChild(el("i", `${seatMarkClass(m, p.seat, `s${p.seat + 1}`)} sm`));
    chip.appendChild(el("span", "am-pname", p.name));
    const kl = activeSeatLabel(p, m);
    if (kl && kl !== p.name) chip.appendChild(el("span", "pill", kl));
    if (p.actor) {
      // 宿主会下发 actor（单管理员固定 admin）；同名玩家靠它对账
      chip.appendChild(el("span", "am-uid", p.actor));
    }
    players.appendChild(chip);
  });
  if (!m.players.length) players.appendChild(el("span", "am-player muted", "座位信息待同步"));
  main.appendChild(players);

  main.appendChild(el("p", "am-turn", turnSummary(m)));

  const ns = noticeSummary(m.notice);
  const noticeLine = el("p", "am-notice");
  noticeLine.appendChild(el("span", "am-notice-label", "通知"));
  noticeLine.appendChild(el("span", "am-notice-val", ns.ready ? ns.platform : "目标未就绪"));
  if (ns.statusText) {
    noticeLine.appendChild(
      el("span", `chip am-notice-status${ns.error ? " bad" : ""}`, ns.statusText)
    );
  }
  if (ns.error) noticeLine.appendChild(el("span", "am-notice-err", ns.error)); // 诊断原样透出（textContent）
  if (m.notice && m.notice.sessionId) noticeLine.title = `通知会话 ${m.notice.sessionId}`;
  main.appendChild(noticeLine);

  card.appendChild(main);

  const actions = el("div", "am-actions");
  const watch = el("a", "btn sm ghost", "观战");
  watch.href = matchHref(m.id);
  actions.appendChild(watch);

  const hasToken = !!readSessionToken(m.id);
  if (mine && hasToken && !m.status.over) {
    // 本人已持座位口令：直接进对局（token 早已在本页会话里）
    const go = el("a", "btn sm primary", "继续对局");
    go.href = matchHref(m.id);
    actions.appendChild(go);
  } else if (isControllable(m)) {
    // 宿主统一操盘：control 端点拿 human token → sessionStorage → 跳 match
    const ctl = el("button", "btn sm primary", "进入操作");
    ctl.type = "button";
    ctl.addEventListener("click", () => onControl(ctl, m.id));
    actions.appendChild(ctl);
  } else {
    const locked = el("button", "btn sm", controlBlockedReason(m));
    locked.type = "button";
    locked.disabled = true;
    actions.appendChild(locked);
  }
  card.appendChild(actions);
  return card;
}

/** 进入操作：在途禁用防重复点击；失败 toast + 恢复按钮（可重试），
 * 并静默刷新列表让终局等状态变化即时反映。 */
async function onControl(btn, matchId) {
  if (btn.disabled) return;
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "获取权限中…";
  try {
    await enterControl(matchId, {
      api,
      writeToken: writeSessionToken,
      navigate: (href) => {
        location.href = href;
      },
    });
    // 成功路径：页面即将跳转 match，无需恢复按钮
  } catch (err) {
    toast(errorText(err, "获取操作权限失败，请重试"), "error");
    btn.disabled = false;
    btn.textContent = prev;
    refreshGamesQuietly();
  }
}

async function refreshGamesQuietly() {
  try {
    const data = await api("/games");
    applyPersona(data);
    render(data);
  } catch {
    /* 静默：下一次进入/操作时自然刷新 */
  }
}

function turnText(match) {
  if (isOver(match)) {
    const rt = match.status && match.status.resultText;
    return rt || "已结束";
  }
  const practice = isPractice(match);
  // Current-turn seat shares turnSeatOf from shared/mode.js with the match page,
  // so the three-seat rule exists exactly once (UNO's view.current included there).
  const w = turnSeatOf(match) || unoSeatOf(match);
  const v = match.view;
  const wo = w ? w.index : null;
  const seat = w ? w.seat : null;
  if (match.me === wo) {
    if (isDoudizhu(match)) return String(v && v.phase) === "bid" ? "轮到你叫分" : "轮到你出牌";
    if (isCardGame(match)) return "轮到你出牌";
    return "轮到你";
  }
  if (seat) {
    const verb = isCardGame(match) ? cardThinkingVerb(match) : "思考中…";
    // 陪练局/教练阵容的座位不是宿主主 agent 本人（advanced 的 ai 座位也一样）
    const noriSeat = noriSeatOf(match);
    if (noriSeat != null && wo === noriSeat) return `${getHostAgentName()}${verb}`;
    return `${seatDisplay(seat, wo, practice, match.labels)} ${verb}`;
  }
  return "等待中";
}

/* 牌类棋种：大厅与对局页同一口径；叫分/地主农民仍只属于斗地主。 */
const CARD_KINDS = new Set(["doudizhu", "uno"]);

function isCardGame(match) {
  return CARD_KINDS.has(String((match && match.kind) || ""));
}

/** UNO 用 view.current 而不是 view.turn；等待席位缺失时用它兜底。 */
function unoSeatOf(match) {
  const v = match && match.view;
  const seats = Array.isArray(match && match.seats) ? match.seats : [];
  const cur = v && v.current != null ? Number(v.current) : NaN;
  return Number.isInteger(cur) && cur >= 0 && seats[cur] ? { index: cur, seat: seats[cur] } : null;
}

function isDoudizhu(match) {
  return String((match && match.kind) || "") === "doudizhu";
}

function cardThinkingVerb(match) {
  const phase = String((match && match.view && match.view.phase) || "");
  if (isDoudizhu(match)) return phase === "bid" ? "叫分中…" : "出牌中…";
  return phase === "challenge" ? "应手中…" : "出牌中…";
}

function gameCard(g, i, active) {
  const card = el("article", "game-card reveal");
  card.dataset.kind = g.kind;
  card.style.animationDelay = `${80 + i * 70}ms`;
  const ready = g.ready !== false;
  if (!ready) card.classList.add("not-ready");

  // 游戏封面插画（目录式棋种先取本游戏目录素材，再回落 assets/card-<kind>.png；
  // 缺失自动隐藏，不阻塞功能）。素材尚未生成时留一块柔和的牌面占位，
  // 不塌卡、不手画 SVG 冒充正式素材。
  // The empty state is only added once every candidate asset has failed (coverImg's
  // onFail): directory-based kinds often lack the first candidate, and flagging on
  // the first error event would paint the placeholder over a cover that then loads.
  const cover = el("div", "card-cover-wrap");
  const markEmpty = () => cover.classList.add("card-cover-empty");
  const coverEl = coverImg(g.kind, `${gameName(g)}封面插画`, "card-cover", markEmpty);
  if (coverEl) {
    cover.appendChild(coverEl);
  } else {
    markEmpty();
  }
  card.appendChild(cover);

  const top = el("div", "card-top");
  if (g.family) top.appendChild(el("span", "chip family", g.family));
  if (g.tempo != null && (typeof g.tempo === "string" || typeof g.tempo === "number")) {
    top.appendChild(el("span", "chip", g.tempo));
  }
  if (!ready) top.appendChild(el("span", "chip soon", "准备中"));
  card.appendChild(top);

  card.appendChild(el("h3", "game-name", gameName(g)));
  if (g.name && g.name.en && g.name.en !== gameName(g)) {
    card.appendChild(el("p", "game-en", g.name.en));
  }
  if (g.blurb) card.appendChild(el("p", "game-blurb", g.blurb));

  const meta = el("div", "meta-chips");
  const p = g.players || {};
  if (Number.isFinite(+p.min) && Number.isFinite(+p.max)) {
    const span = +p.min === +p.max ? `${+p.min} 人` : `${+p.min}–${+p.max} 人`;
    meta.appendChild(el("span", "chip", span));
  }
  if (g.has_bot) meta.appendChild(el("span", "chip", "陪练"));
  card.appendChild(meta);

  if (active) {
    // 单 actor 单局：已有未结束对局时，开局入口收敛到顶部「继续对局」卡，
    // 避免「进入对局」与「与人设对战」指向同一局造成重复入口。
    const actions = el("div", "card-actions");
    const same = active.kind === g.kind;
    const locked = el("button", "btn", same ? "对局进行中" : "先结束当前对局");
    locked.type = "button";
    locked.disabled = true;
    actions.appendChild(locked);
    card.appendChild(actions);
    return card;
  }

  // 座位预设（飞行棋等 2–4 人棋种）：目录声明 seat_presets → 人数/同桌阵容
  // 选择器 + 棋种公开选项（如起飞点数）；载荷只写 preset + players + options。
  // 预设本身就是开局入口，不依赖 supports_turn 的对手三选一。
  if (ready && hasSeatPresets(g)) {
    card.appendChild(presetBlock(g));
    return card;
  }

  if (supportsModes(g) && ready) {
    // 三人桌（斗地主等）：目录声明 lineups → 阵容 + 局数选择器；
    // 两座位棋类：对手三选一（人设本人 / 进阶对手 / 陪练）+ 三档等级。
    if (hasLineups(g)) {
      card.appendChild(lineupBlock(g));
      return card;
    }
    card.appendChild(modeBlock(g));
    return card;
  }

  const actions = el("div", "card-actions");
  const vsAi = el("button", "btn primary", `与${getHostAgentName()}对弈`);
  vsAi.type = "button";
  vsAi.disabled = !ready;
  vsAi.addEventListener("click", () => createMatch({ kind: g.kind, opponent: "ai" }, vsAi));
  actions.appendChild(vsAi);

  if (g.has_bot) {
    const vsBot = el("button", "btn", "与陪练对弈");
    vsBot.type = "button";
    vsBot.disabled = !ready;
    vsBot.addEventListener("click", () => createMatch({ kind: g.kind, opponent: "bot" }, vsBot));
    actions.appendChild(vsBot);
  }
  card.appendChild(actions);
  return card;
}

/* ---------------- S2 开局方式选择（回合棋种：人设本人 / 进阶对手 / 陪练 + 三档） ---------------- */

const MODE_STORE_KEY = "gamehub_hub_mode";

/** 选择器状态按游戏类型存本页会话：刷新后保持上次的对手与等级。
 * 旧版本存的是 { mode:"practice"|"nori", difficulty:"easy"|"advanced" }：
 * 这里按驱动兼容映射（advanced=进阶对手、easy=陪练）。 */
function readModeChoice(kind) {
  try {
    const all = JSON.parse(sessionStorage.getItem(MODE_STORE_KEY) || "{}");
    const raw = all && typeof all === "object" ? all[kind] : null;
    const legacy = String((raw && raw.mode) || "");
    let opponent = String((raw && raw.opponent) || "");
    if (opponent !== "nori" && opponent !== "agent" && opponent !== "bot") {
      if (legacy === "nori") opponent = "nori";
      else if (legacy === "practice") opponent = (raw && raw.difficulty) === "advanced" ? "agent" : "bot";
      else opponent = "nori";
    }
    return {
      opponent,
      level: normalizeLevel(raw && raw.level) || "intermediate",
    };
  } catch {
    return { opponent: "nori", level: "intermediate" };
  }
}

function writeModeChoice(kind, choice) {
  try {
    const all = JSON.parse(sessionStorage.getItem(MODE_STORE_KEY) || "{}");
    all[kind] = { opponent: choice.opponent, level: choice.level };
    sessionStorage.setItem(MODE_STORE_KEY, JSON.stringify(all));
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

/** 进阶对手口径：KiraAI 里进阶座位由同一个人设驱动，标签必须与「本人对战」
 * 区分开，所以带「（进阶）」后缀（文案只改这一处，其余沿用默认口径）。 */
function opponentLabel(m, agentName) {
  if (m === "agent") return `与${agentName}对战（进阶）`;
  return modeLabel(m, agentName);
}

function modeBlock(g) {
  const kind = g.kind;
  const choice = readModeChoice(kind);
  // agent_name 就是 game_agent 人设名（默认配置标识 "nori"，渲染名由配置/服务端决定）
  const agentName = personaNameText(g && g.agent_name);
  const practiceName = practiceNameText(g && g.practice_name);

  const block = el("div", "mode-block");

  const modeSeg = el("div", "seg mode-seg");
  modeSeg.setAttribute("role", "group");
  modeSeg.setAttribute("aria-label", "对战方式");
  const modeBtns = {};
  for (const m of ["nori", "agent", "bot"]) {
    const b = el("button", "seg-opt", opponentLabel(m, agentName));
    b.type = "button";
    b.dataset.opponent = m;
    b.addEventListener("click", () => {
      choice.opponent = m;
      writeModeChoice(kind, choice);
      sync();
    });
    modeBtns[m] = b;
    modeSeg.appendChild(b);
  }
  block.appendChild(modeSeg);

  // 三档等级：目录声明 supports_levels 的棋种才摆（国际象棋自动纳入）；
  // 再按对手类型收敛：陪练按规则走子，不显示。
  const levelOk = supportsLevels(g);
  const levelSeg = el("div", "seg level-seg");
  levelSeg.setAttribute("role", "group");
  levelSeg.setAttribute("aria-label", "对手等级");
  const levelBtns = {};
  for (const lv of LEVEL_VALUES) {
    const b = el("button", "seg-opt", LEVEL_LABELS[lv]);
    b.type = "button";
    b.dataset.level = lv;
    b.title = LEVEL_HINTS[lv];
    b.addEventListener("click", () => {
      choice.level = lv;
      writeModeChoice(kind, choice);
      sync();
    });
    levelBtns[lv] = b;
    levelSeg.appendChild(b);
  }
  if (levelOk) block.appendChild(levelSeg);

  const hint = el("p", "mode-hint");
  block.appendChild(hint);

  const actions = el("div", "card-actions");
  const start = el("button", "btn primary mode-start", "开始对局");
  start.type = "button";
  start.addEventListener("click", () => {
    if (choice.opponent === "nori") {
      createMatch({ kind, mode: "nori", ...(levelOk ? { level: choice.level } : {}) }, start);
    } else if (choice.opponent === "agent") {
      createMatch(
        { kind, mode: "practice", difficulty: "advanced", ...(levelOk ? { level: choice.level } : {}) },
        start,
      );
    } else {
      createMatch({ kind, mode: "practice", difficulty: "easy" }, start);
    }
  });
  actions.appendChild(start);
  block.appendChild(actions);

  function sync() {
    for (const m of ["nori", "agent", "bot"]) {
      const on = choice.opponent === m;
      modeBtns[m].classList.toggle("on", on);
      modeBtns[m].setAttribute("aria-pressed", String(on));
    }
    const showLevel = levelOk && choice.opponent !== "bot";
    levelSeg.classList.toggle("hidden", !showLevel);
    for (const lv of LEVEL_VALUES) {
      const on = showLevel && choice.level === lv;
      levelBtns[lv].classList.toggle("on", on);
      levelBtns[lv].setAttribute("aria-pressed", String(on));
    }
    hint.textContent = !levelOk
      ? modeHint(choice.opponent, null, practiceName)
      : showLevel
        ? levelHint(choice.level, choice.opponent === "nori" ? getHostAgentName() : agentName)
        : levelHint("beginner", practiceName);
  }
  sync();
  return block;
}

/** 目录项是否声明了阵容（三人桌）：lineups 非空数组才算；两座位棋类不会写该字段。 */
function hasLineups(g) {
  return Array.isArray(g && g.lineups) && g.lineups.length > 0;
}

/** 目录项是否声明了座位预设（飞行棋等 2–4 人棋种）。旧目录不写该字段。 */
function hasSeatPresets(g) {
  return seatPresetsOf(g).length > 0;
}

/** 目录选项 → [{value,label}]：只认后端声明，脏值/重复丢弃；不在这里补默认值
 * （局数 hands 的旧回落仍由 handsChoices 负责）。 */
function optionChoices(opt) {
  const raw = Array.isArray(opt && opt.choices) ? opt.choices : [];
  const out = [];
  for (const item of raw) {
    const rawValue = item && typeof item === "object" ? item.value : item;
    if (typeof rawValue !== "string" && typeof rawValue !== "number") continue;
    const value = String(rawValue).trim();
    if (!value || out.some((x) => x.value === value)) continue;
    const label = String((item && typeof item === "object" && item.label) || "").trim() || value;
    out.push({ value, label });
  }
  return out;
}

/** 座位预设开局（飞行棋）：人数/同桌阵容单选 + 棋种公开选项（起飞点数）。
 * 载荷只写 { players, mode_options:{preset}, options }——座位驱动与角色由服务端
 * 按预设派生，前端不重复推导；旧目录没有 seat_presets，自然不会调用这里。 */
function presetBlock(g) {
  const kind = g.kind;
  const agentName = personaNameText(g && g.agent_name);
  const presets = seatPresetsOf(g, agentName);
  let selected = presets.find((p) => p.default)
    ?? presets.find((p) => p.preset.players === (g.players && g.players.default))
    ?? presets[0];
  const names = {
    human: "你",
    turn: getHostAgentName(),
    agent: personaNameText(g && g.agent_name),
    bot: practiceNameText(g && g.practice_name),
  };
  const roster = (entry) => (entry.preset.seat_drivers || []).map((d) => names[d] || d).join(" + ");

  const block = el("div", "mode-block lineup-block preset-block");

  const list = el("div", "lineup-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "人数与同桌阵容");
  const options = presets.map((p) => ({ value: p.preset.id }));
  const btns = {};
  presets.forEach((entry) => {
    const b = el("button", "lineup-opt");
    b.type = "button";
    b.dataset.preset = entry.preset.id;
    b.setAttribute("role", "radio");
    b.tabIndex = -1;
    const label = entry.label && entry.label !== entry.preset.id ? entry.label : roster(entry);
    b.appendChild(el("span", "lineup-label", `${entry.preset.players} 人 · ${label}`));
    b.appendChild(el("span", "lineup-dot"));
    b.addEventListener("click", () => {
      selected = entry;
      sync();
    });
    b.addEventListener("keydown", (ev) => onRadioKey(ev, options, selected.preset.id, (next) => {
      selected = presets.find((p) => p.preset.id === next) || selected;
      sync();
      btns[next]?.focus({ preventScroll: true });
    }));
    btns[entry.preset.id] = b;
    list.appendChild(b);
  });
  block.appendChild(list);

  // 棋种公开选项：默认值以目录声明为准，缺席取第一项。
  const chosen = {};
  for (const opt of Array.isArray(g.options) ? g.options : []) {
    if (!opt || typeof opt.key !== "string") continue;
    const choices = optionChoices(opt);
    if (!choices.length) continue;
    chosen[opt.key] = String(opt.default ?? choices[0].value);
    if (!choices.some((c) => c.value === chosen[opt.key])) chosen[opt.key] = choices[0].value;
    const row = el("div", "hands-row");
    row.appendChild(el("span", "hands-label", opt.label || opt.key));
    const select = el("select", "option-select");
    select.dataset.option = opt.key;
    select.setAttribute("aria-label", opt.label || opt.key);
    for (const choice of choices) {
      const option = el("option", "", choice.label);
      option.value = choice.value;
      select.appendChild(option);
    }
    select.value = chosen[opt.key];
    select.addEventListener("change", () => {
      chosen[opt.key] = select.value;
    });
    row.appendChild(select);
    block.appendChild(row);
  }

  const hint = el("p", "mode-hint");
  block.appendChild(hint);

  const actions = el("div", "card-actions");
  const start = el("button", "btn primary mode-start", "开始对局");
  start.type = "button";
  start.addEventListener("click", () => createMatch({ kind, preset: selected.preset, options: chosen }, start));
  actions.appendChild(start);
  block.appendChild(actions);

  function sync() {
    applyRadioState(options.map((o) => o.value), selected.preset.id, btns);
    hint.textContent = `${selected.preset.players} 人同桌：${roster(selected)}`;
  }
  sync();
  return block;
}

const LINEUP_STORE_KEY = "gamehub_hub_lineup";

function readLineupChoice(kind) {
  try {
    const all = JSON.parse(sessionStorage.getItem(LINEUP_STORE_KEY) || "{}");
    const raw = all && typeof all === "object" ? all[kind] : null;
    return {
      lineup: normalizeLineup(raw && raw.lineup) || "nori_agent",
      hands: ["1", "3", "6"].includes(String(raw && raw.hands)) ? String(raw.hands) : "1",
    };
  } catch {
    return { lineup: "nori_agent", hands: "1" };
  }
}

function writeLineupChoice(kind, choice) {
  try {
    const all = JSON.parse(sessionStorage.getItem(LINEUP_STORE_KEY) || "{}");
    all[kind] = { lineup: choice.lineup, hands: choice.hands };
    sessionStorage.setItem(LINEUP_STORE_KEY, JSON.stringify(all));
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

/** 局数选项：后端 choices 可能是 [1,3,6]，也可能是 [{value,label}]（当前模块
 * 用后者，label 如「1 局」）。两种都读，非法值丢弃；全缺回落 1/3/6。 */
function handsChoices(g) {
  const opt = Array.isArray(g && g.options) ? g.options.find((o) => o && o.key === "hands") : null;
  const raw = opt && Array.isArray(opt.choices) ? opt.choices : [];
  const out = [];
  for (const item of raw) {
    const value = String(item && typeof item === "object" ? item.value : item).trim();
    if (!/^[1-9][0-9]*$/.test(value) || out.some((x) => x.value === value)) continue;
    const label = String((item && typeof item === "object" && item.label) || "").trim() || `${value} 局`;
    out.push({ value, label });
  }
  if (out.length) return out;
  return ["1", "3", "6"].map((value) => ({ value, label: `${value} 局` }));
}

function lineupBlock(g) {
  const kind = g.kind;
  const choice = readLineupChoice(kind);
  const agentName = personaNameText(g && g.agent_name);
  const options = lineupsOf(g, agentName);
  if (!options.some((o) => o.value === choice.lineup)) choice.lineup = options[0].value;

  const block = el("div", "mode-block lineup-block");

  // Lineups: stacked one per row (the labels are long enough to overflow narrow cards).
  // Single-select semantics plus arrow/Home/End navigation and a roving tabindex
  // (native radio behaviour); otherwise the radiogroup/radio roles would promise an
  // interaction that does not exist.
  const list = el("div", "lineup-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "对局阵容");
  const btns = {};
  options.forEach((opt) => {
    const b = el("button", "lineup-opt");
    b.type = "button";
    b.dataset.lineup = opt.value;
    b.setAttribute("role", "radio");
    b.tabIndex = -1;
    b.appendChild(el("span", "lineup-label", opt.label));
    b.appendChild(el("span", "lineup-dot"));
    b.addEventListener("click", () => {
      choice.lineup = opt.value;
      writeLineupChoice(kind, choice);
      sync();
    });
    b.addEventListener("keydown", (ev) => onRadioKey(ev, options, b.dataset.lineup, (next) => {
      choice.lineup = next;
      writeLineupChoice(kind, choice);
      sync();
      const target = btns[next];
      if (target) {
        target.focus({ preventScroll: true });
      }
    }));
    btns[opt.value] = b;
    list.appendChild(b);
  });
  block.appendChild(list);

  const hint = el("p", "mode-hint");
  block.appendChild(hint);

  // 局数：只在该游戏声明了 options（hands）时渲染
  const handChoices = handsChoices(g);
  if (!handChoices.some((h) => h.value === choice.hands)) choice.hands = handChoices[0].value;
  let syncHands = null;
  if (handChoices.length > 1) {
    const row = el("div", "hands-row");
    row.appendChild(el("span", "hands-label", "局数"));
    const seg = el("div", "seg hands-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "局数");
    const handBtns = {};
    handChoices.forEach((h) => {
      const b = el("button", "seg-opt");
      b.type = "button";
      b.dataset.hands = h.value;
      b.textContent = h.label;
      b.addEventListener("click", () => {
        choice.hands = h.value;
        writeLineupChoice(kind, choice);
        sync();
      });
      handBtns[h.value] = b;
      seg.appendChild(b);
    });
    row.appendChild(seg);
    block.appendChild(row);

    const actions = el("div", "card-actions");
    const start = el("button", "btn primary mode-start", "开始对局");
    start.type = "button";
    start.addEventListener("click", () =>
      createMatch({ kind, lineup: choice.lineup, hands: choice.hands }, start)
    );
    actions.appendChild(start);
    block.appendChild(actions);

    syncHands = () => {
      handChoices.forEach((h) => {
        const on = choice.hands === h.value;
        handBtns[h.value].classList.toggle("on", on);
        handBtns[h.value].setAttribute("aria-pressed", String(on));
      });
    };
    syncHands();
  } else {
    const actions = el("div", "card-actions");
    const start = el("button", "btn primary mode-start", "开始对局");
    start.type = "button";
    start.addEventListener("click", () => createMatch({ kind, lineup: choice.lineup }, start));
    actions.appendChild(start);
    block.appendChild(actions);
  }

  function sync() {
    applyRadioState(options.map((o) => o.value), choice.lineup, btns);
    hint.textContent = lineupHint(choice.lineup, agentName);
    if (typeof syncHands === "function") syncHands();
  }
  sync();
  return block;
}

function activeNote(active) {
  const note = el("p", "grid-note", `同一时间只进行一局：当前「${gameName(active)}」还没结束，想换游戏请先在对局页认输或下完。`);
  return note;
}

/* ---------------- 开局 ---------------- */

async function createMatch({ kind, mode, difficulty, level, opponent = "ai", lineup, hands, preset, options }, btn) {
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "开局中…";
  try {
    const body = createMatchPayload(kind, { mode, difficulty, level, opponent, lineup, hands, preset, options });
    const data = await api("/matches", { method: "POST", body });
    const m = data && data.match;
    if (!m || !m.id) throw new Error("开局响应缺少对局信息");
    if (data.existing) toast("你已有一局未结束，已为你打开该局", "ok");
    writeSessionToken(m.id, data.token || "");
    location.href = `./match.html?id=${encodeURIComponent(m.id)}`;
  } catch (err) {
    toast(errorText(err, "开局失败，请稍后再试"), "error");
    btn.disabled = false;
    btn.textContent = prev;
  }
}

/* ---------------- 人设名（服务端 agent_name） ---------------- */

/** /games 顶层 agent_name 决定人设的渲染名；目录项也带一份，顶层优先。
 * 横幅里的「对坐一局」默认对手是宿主 AI（行动通知回合驱动），所以用
 * /games 的 host_agent_name（启动时与 /ui-config 一起取齐后再渲染），
 * 两者都没有才显示中性占位。 */
function applyPersona(data) {
  const name = data && (data.agent_name || (Array.isArray(data.games) && data.games[0] && data.games[0].agent_name));
  setPersonaName(name);
  if (data && data.host_agent_name) setHostAgentName(data.host_agent_name);
  const hero = $("hero-agent");
  if (hero) hero.textContent = getHostAgentName();
}

/* ---------------- 对手头像（插件自有 agent-avatar，可上传/恢复默认） ----------------
 * 地址由 /ui-config 的 agent_avatar 下发：默认是随插件分发的
 * ./assets/agent-avatar.png；WebUI 上传后变成
 * /api/plugin/kira-plugin-gamehub/agent-avatar?v=<mtime>。
 * 上传流程：文件 → data URL → POST /agent-avatar {"data": ...}；
 * 恢复默认：POST /agent-avatar {"reset": true}。素材文件本身不改。 */

const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
const AVATAR_MIMES = ["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"];

function avatarErr(msg) {
  const p = $("avatar-err");
  if (!p) return;
  p.textContent = msg || "";
  p.classList.toggle("hidden", !msg);
}

/** 预览图与共享状态同步（缓存戳由后端 URL 带着走，这里补一次时间戳兜底）。 */
function applyAvatar(url, { bust = false } = {}) {
  const src = setAgentAvatar(url);
  const img = $("avatar-preview");
  if (img) {
    img.src = bust && !src.includes("?") ? `${src}?v=${Date.now()}` : src;
    img.hidden = false;
  }
  return src;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadAvatar(file) {
  if (!file) return;
  if (!AVATAR_MIMES.includes(String(file.type || "").toLowerCase())) {
    avatarErr("只支持 PNG / JPG / WebP / GIF 图片。");
    return;
  }
  if (file.size > AVATAR_MAX_BYTES) {
    avatarErr("头像文件过大（上限 4MB）。");
    return;
  }
  avatarErr("");
  const btn = $("avatar-file");
  if (btn) btn.disabled = true;
  try {
    const data = await readFileAsDataUrl(file);
    const res = await api("/agent-avatar", { method: "POST", body: { data }, timeoutMs: 30000 });
    applyAvatar((res && res.agent_avatar) || "", { bust: true });
    toast("头像已更新", "ok");
  } catch (err) {
    avatarErr(errorText(err, "头像上传失败，请稍后再试"));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function resetAvatar() {
  avatarErr("");
  const btn = $("avatar-reset");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/agent-avatar", { method: "POST", body: { reset: true } });
    applyAvatar((res && res.agent_avatar) || AGENT_AVATAR_URL, { bust: true });
    toast("已恢复默认头像", "ok");
  } catch (err) {
    avatarErr(errorText(err, "恢复默认头像失败，请稍后再试"));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindAvatar() {
  const input = $("avatar-file");
  if (input) {
    input.addEventListener("change", () => {
      const file = input.files && input.files[0];
      input.value = ""; // 允许重复选同一文件
      uploadAvatar(file);
    });
  }
  const reset = $("avatar-reset");
  if (reset) reset.addEventListener("click", resetAvatar);
}

/* ---------------- 启动 ---------------- */

/** 宿主/agent 身份必须先到齐再渲染：卡片的模式文案、阵容标签、横幅都在
 * 打印宿主名字，晚到的身份会让界面永久停在兜底名「AI」。
 * 两个接口并行取，取齐后一次性上屏。 */
async function init() {
  const [cfgRes, gamesRes] = await Promise.allSettled([api("/ui-config"), api("/games")]);
  const cfg = cfgRes.status === "fulfilled" ? cfgRes.value : null;
  if (!cfg) console.warn("ui-config 拉取失败（头像沿用默认素材）", cfgRes.reason);

  if (gamesRes.status !== "fulfilled") {
    renderError(gamesRes.reason);
    toast(errorText(gamesRes.reason, "加载游戏列表失败"), "error");
    return;
  }
  const data = gamesRes.value || {};
  // /ui-config 先落身份（同源、值一致），/games 随后覆盖并把横幅同步好。
  if (cfg) {
    if (cfg.agent_name) setPersonaName(cfg.agent_name);
    if (cfg.host_agent_name) setHostAgentName(cfg.host_agent_name);
  }
  applyPersona(data);
  render(data);
  applyAvatar((cfg && cfg.agent_avatar) || AGENT_AVATAR_URL);
}

window.addEventListener("unhandledrejection", (e) => {
  const reason = e && e.reason;
  toast(errorText(reason, "出现了一个小问题，请重试"), "error");
});

if (!window.location.pathname.includes(`/page/plugin/${PLUGIN_ID}`)) {
  // 直接以文件方式打开（非宿主路由）时给出提示，但功能照常尝试
  console.warn("游戏中心建议通过宿主页面路由访问：/page/plugin/kira-plugin-gamehub/hub/");
}

renderSkeleton();
init();
bindIdentity();
bindAvatar();
initOnlineHub();
loadIdentity();

/* ---------------- 玩家身份（hero 右侧折叠卡 · 只有显示名） ----------------
 * KiraAI 是单管理员 WebUI：插件身份只有 identity.json 里的一个 name，
 * 没有 user_id、没有会话切换。表单只提交昵称。 */

let identity = null;

function idErr(id, msg) {
  const p = $(id);
  if (!p) return;
  p.textContent = msg || "";
  p.classList.toggle("hidden", !msg);
}

async function loadIdentity() {
  const label = $("identity-label");
  try {
    identity = await fetchIdentity();
  } catch {
    label.textContent = "玩家身份不可用";
    $("identity-meta").textContent = "身份信息读取失败，稍后展开重试。";
    return;
  }
  renderIdentity();
}

function renderIdentity() {
  const d = identity;
  if (!d) return;
  const name = d.effective_name || d.name || "玩家";
  $("identity-label").textContent = `玩家身份 · ${name}`;

  const meta = $("identity-meta");
  meta.textContent = "";
  const row = (k, v) => {
    const line = document.createElement("div");
    line.appendChild(document.createTextNode(`${k}：`));
    const b = document.createElement("b");
    b.textContent = v;
    line.appendChild(b);
    meta.appendChild(line);
  };
  row("棋桌昵称", name);

  $("identity-nick").value = d.name || "";
}

async function saveIdentityForm() {
  if (!identity) return;
  const nick = $("identity-nick").value.trim();
  if (!nick) {
    idErr("identity-nick-err", "昵称不能为空。");
    return;
  }
  if (nick.length > 40) {
    idErr("identity-nick-err", "昵称最长 40 个字。");
    return;
  }
  idErr("identity-nick-err", "");

  const btn = $("identity-save");
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "保存中…";
  try {
    identity = await saveIdentity({ name: nick });
    renderIdentity();
    toast("身份已保存", "ok");
    // 后端已把座位名改绑到新身份，刷新大厅让「继续对局」等文案同步
    try {
      const data = await api("/games");
      applyPersona(data);
      render(data);
    } catch {
      /* 大厅刷新失败不影响保存结果 */
    }
  } catch (err) {
    toast(errorText(err, "保存失败，请稍后再试"), "error");
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

function bindIdentity() {
  if (!$("identity-save")) return;
  $("identity-save").addEventListener("click", saveIdentityForm);
  $("identity-nick").addEventListener("input", () => idErr("identity-nick-err", ""));
}

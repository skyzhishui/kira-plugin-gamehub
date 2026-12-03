/* games/uno/table.js — UNO 牌桌（目录式页面模块的 DOM 层）。
 *
 * 设计口径：
 * - 座位卡（头像/身份/思考/气泡）由 match.js 统一渲染，本模块只负责牌桌本身：
 *   顶牌与弃牌、当前颜色、我的手牌、抽/不出/挑战/接受 + 万能牌选色。
 * - 点牌只生成本地选中态；能不能出、要不要选色完全读 view.legal
 *   （logic.selectionMoveOf），前端零规则。
 * - 万能牌（W / WD4）选中后先展开四色选择，选完才拼成 play W R。
 * - 所有文案 textContent 渲染（零 HTML 注入面）；牌面插画缺失时退回 CSS 符号。
 * - 出牌落桌：由「顶牌换了」这一权威差值触发一次短动效（play-anim.js），
 *   动效期间手牌不可点；减少动效 / 无 WAAPI 时直接走瞬时路径。
 */

import { centerOf, flyInto } from "./play-anim.js?v=1";
import {
  COLOR_LABELS,
  COLOR_ORDER,
  canActNow,
  canPlayCard,
  challengeOf,
  challengePrompt,
  colorsFor,
  countOf,
  currentSeat,
  discardFan,
  drawnOf,
  fitOf,
  isSpectator,
  lastMoveText,
  legalOf,
  myTurnOf,
  needText,
  outcomeText,
  parseCard,
  phaseOf,
  seatNameOf,
  selectionMoveOf,
  sortHand,
  symbolOf,
  topColor,
  topOf,
  youOf,
} from "./logic.js?v=2";

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

function clear(node) {
  if (node) node.textContent = "";
}

/** 写 CSS 自定义属性。测试用的 FakeEl 没有 style.setProperty，回退成下标赋值。 */
function setStyleVars(node, vars) {
  const style = node && node.style;
  if (!style) return;
  Object.keys(vars).forEach((name) => {
    const value = String(vars[name]);
    if (typeof style.setProperty === "function") style.setProperty(name, value);
    else style[name] = value;
  });
}

/** 扇形排布参数：--i/--n 给层叠与动画错峰，--rot/--lift 让两端轻微下沉形成弧线。 */
function fanVars(index, count, { rot = 5, lift = 6 } = {}) {
  const n = Math.max(1, Math.trunc(Number(count) || 1));
  const i = Math.max(0, Math.trunc(Number(index) || 0));
  const mid = (n - 1) / 2;
  const t = mid > 0 ? (i - mid) / mid : 0; // -1 … 1
  return {
    "--i": i,
    "--n": n,
    "--rot": `${(t * rot).toFixed(2)}deg`,
    "--lift": `${(Math.abs(t) * lift).toFixed(2)}px`,
  };
}

/** 装饰贴纸：纯展示，不参与信息层级；图挂了就自删，不留破图。 */
function stickerImg(cls, src, alt = "") {
  const node = document.createElement("img");
  node.className = cls;
  node.src = src;
  node.alt = alt;
  node.setAttribute("aria-hidden", "true");
  node.setAttribute("draggable", "false");
  node.addEventListener("error", () => {
    if (node && typeof node.remove === "function") node.remove();
  });
  return node;
}

/** 出牌事件：只认权威差值（导出供定向测试使用）。
 * 牌面相同的两家可以先后打出同色同点的牌（牌堆里有重复牌），所以「同 id 同色」不能
 * 直接当成重复帧：弃牌堆长度增加同样说明发生了新的出牌。重复帧签名相同，不重播；
 * 重连后的首帧没有上一帧可比值，调用方据此跳过动效。 */
export function playEventOf(prev, next) {
  if (!prev || !next) return null;
  if (phaseOf(prev) === "over") return null;
  const before = topOf(prev);
  const after = topOf(next);
  if (!before || !after) return null;
  const pileSize = (view) => (Array.isArray(view.discardTop) ? view.discardTop.length : null);
  const grew = pileSize(prev) !== null && pileSize(next) !== null && pileSize(next) > pileSize(prev);
  const changed = before.card.id !== after.card.id || before.color !== after.color;
  if (!changed && !grew) return null;
  const counts = Array.isArray(next.counts) ? next.counts.join(",") : "";
  return {
    card: after.card,
    actor: Number.isInteger(prev.current) ? prev.current : null,
    sig: `${after.card.id}|${after.color || ""}|${counts}|${pileSize(next) ?? ""}`,
  };
}

const COLOR_CLASS = { R: "c-red", Y: "c-yellow", G: "c-green", B: "c-blue" };

/** 功能牌的 CSS 兜底字形（正式位图落地前先看得懂）。 */
function glyphOf(symbol) {
  switch (symbol) {
    case "skip": return "⊘";
    case "reverse": return "⇄";
    case "draw2": return "+2";
    case "wild": return "★";
    case "wild4": return "+4";
    default: return "?";
  }
}

/** 角标文字：数字牌用数字；功能牌用 S/R/+2；万能牌用 ★/+4。 */
function cornerText(c) {
  if (c.kind === "number") return c.rank;
  if (c.kind === "skip") return "S";
  if (c.kind === "reverse") return "R";
  if (c.kind === "draw2") return "+2";
  return c.kind === "wild4" ? "+4" : "★";
}

/** 一张牌（button=true 为可点牌）。tint 覆盖万能牌的有效颜色。 */
function cardNode(card, { mini = false, button = false, onClick = null, tint = "", label = false } = {}) {
  const c = parseCard(card);
  const node = document.createElement(button ? "button" : "span");
  const colorClass = COLOR_CLASS[tint || (c && c.color)] || "";
  node.className = `uno-card${mini ? " mini" : ""}${c && c.isWild ? " wild" : ""}${colorClass ? ` ${colorClass}` : ""}`;
  if (button) {
    node.type = "button";
    node.dataset.card = c ? c.id : String(card);
    if (onClick) node.addEventListener("click", onClick);
  }
  if (!c) {
    node.appendChild(el("span", "uno-face", "?"));
    return node;
  }
  // 双角标：左上/右下（右下旋转 180° 由 CSS 负责），迷你牌同样保留
  const corner = el("span", "uno-corner");
  corner.appendChild(el("b", "uno-rank", cornerText(c)));
  node.appendChild(corner);
  const foot = el("span", "uno-corner bottom");
  foot.appendChild(el("b", "uno-rank", cornerText(c)));
  node.appendChild(foot);

  const face = el("span", "uno-face");
  if (c.kind === "number") {
    face.appendChild(el("span", "uno-num", c.rank));
  } else {
    const symbol = symbolOf(c);
    // 中央符号：正式位图未落地前先用 CSS 字形；位图加载失败也不留破图。
    face.appendChild(el("span", `uno-glyph glyph-${symbol}`, glyphOf(symbol)));
    if (symbol) {
      const img = document.createElement("img");
      img.className = "uno-symbol";
      img.src = `./games/uno/assets/symbol-${symbol}.png`;
      img.alt = "";
      img.setAttribute("aria-hidden", "true");
      img.addEventListener("load", () => {
        if (node.classList) node.classList.add("has-symbol");
      });
      img.addEventListener("error", () => {
        if (typeof img.remove === "function") img.remove();
      });
      face.appendChild(img);
    }
  }
  node.appendChild(face);

  if (c.isWild) {
    // 万能牌四色轮：一眼看出它是万能牌，不依赖位图
    const wheel = el("span", "uno-wheel");
    COLOR_ORDER.forEach((key) => wheel.appendChild(el("i", `uno-wheel-dot ${COLOR_CLASS[key]}`)));
    node.appendChild(wheel);
  }
  if (label) node.appendChild(el("span", "uno-card-label", c.label));
  node.title = c.label;
  node.setAttribute("aria-label", c.label);
  return node;
}

function cardBack(mini = false) {
  const node = el("span", `uno-card back${mini ? " mini" : ""}`);
  node.setAttribute("aria-hidden", "true");
  return node;
}

/** 供对局记录等页面级位置复用的牌面节点（默认迷你尺寸）。 */
export function cardChip(card, { mini = true, tint = "" } = {}) {
  return cardNode(card, { mini, tint });
}

/** 当前有效颜色的圆形色标（Wild 选色后立即可见）。 */
function colorBadge(color) {
  const node = el("span", `uno-color${color ? ` ${COLOR_CLASS[color]}` : " none"}`);
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", color ? `当前颜色 ${COLOR_LABELS[color]}` : "当前颜色未知");
  node.appendChild(el("i", "uno-color-dot"));
  node.appendChild(el("span", "uno-color-name", color ? COLOR_LABELS[color] : "—"));
  return node;
}

export function mountTable(host, { onPlace } = {}) {
  if (!host) return { update() {}, destroy() {} };
  // 只移除本模块上一次挂载的牌桌；保留 #board-skel / #sticker-slot 等页面槽位。
  [...host.children].forEach((child) => {
    if (child && child.classList && child.classList.contains("uno-table")) child.remove();
  });
  host.classList.add("uno-shell");

  const root = el("div", "uno-table");
  root.dataset.kind = "uno";

  /* 顶部纸带：方向 / 阶段 / 回合 / 各席张数 */
  const header = el("div", "uno-header");
  const banner = el("div", "uno-banner");
  const dirEl = el("span", "uno-pill uno-dir", "顺时针");
  const phaseEl = el("span", "uno-pill uno-phase", "");
  // 当前回合：本端只看得到「轮到我 / 等谁」，座位芯片另有高亮。
  const turnEl = el("span", "uno-pill uno-turn", "");
  banner.appendChild(dirEl);
  banner.appendChild(phaseEl);
  banner.appendChild(turnEl);
  const playersEl = el("div", "uno-players");
  header.appendChild(banner);
  header.appendChild(playersEl);
  header.appendChild(stickerImg("uno-header-paw", "./games/uno/assets/sticker-paw.png"));
  root.appendChild(header);

  /* 桌面主体：左侧抽牌堆 + 中央弃牌堆 */
  const felt = el("div", "uno-felt");
  const tableArea = el("div", "uno-table-area");
  const colorSlot = el("div", "uno-color-slot");
  const pileRow = el("div", "uno-piles");
  const stockEl = el("div", "uno-stock");
  const discardEl = el("div", "uno-discard");
  pileRow.appendChild(stockEl);
  pileRow.appendChild(discardEl);
  const topEl = el("div", "uno-top");
  tableArea.appendChild(colorSlot);
  tableArea.appendChild(pileRow);
  tableArea.appendChild(topEl);
  felt.appendChild(tableArea);

  const needEl = el("p", "uno-need", "");
  felt.appendChild(needEl);
  // 最近一手：服务端 view.lastMove 已是公开中文，直接显示（移动端日志在下方折外）
  const lastEl = el("p", "uno-last hidden", "");
  felt.appendChild(lastEl);

  // 出牌/弃牌记录：用服务端给出的最近若干张公开弃牌（有顺序、有有效颜色），
  // 随 version 更新；不是只在日志里才看得到。
  const recentWrap = el("div", "uno-recent hidden");
  const recentLabel = el("span", "uno-recent-label", "弃牌记录");
  const recentRow = el("div", "uno-recent-row");
  recentWrap.appendChild(recentLabel);
  recentWrap.appendChild(recentRow);
  felt.appendChild(recentWrap);

  const challengeEl = el("div", "uno-challenge hidden");
  felt.appendChild(challengeEl);

  const drawnEl = el("div", "uno-drawn hidden");
  felt.appendChild(drawnEl);

  felt.appendChild(stickerImg("uno-sticker uno-sticker-paw", "./games/uno/assets/sticker-paw.png"));
  felt.appendChild(stickerImg("uno-sticker uno-sticker-sparkle", "./games/uno/assets/sticker-sparkle.png"));

  const overBox = el("div", "uno-over hidden");
  felt.appendChild(overBox);
  root.appendChild(felt);

  /* 我方区域：手牌 + 操作 */
  const meBox = el("div", "uno-me");
  const meHead = el("div", "uno-me-head");
  const meName = el("span", "uno-me-name", "我");
  const selEl = el("span", "uno-sel", "点牌选中");
  meHead.appendChild(meName);
  meHead.appendChild(selEl);
  meBox.appendChild(meHead);

  const handEl = el("div", "uno-hand");
  meBox.appendChild(handEl);

  const actions = el("div", "uno-actions");
  const row = el("div", "uno-actions-row");
  const drawBtn = el("button", "btn uno-draw", "抽一张");
  drawBtn.type = "button";
  const endBtn = el("button", "btn uno-end", "不出");
  endBtn.type = "button";
  const challengeBtn = el("button", "btn primary uno-challenge-btn", "挑战 +4");
  challengeBtn.type = "button";
  const passBtn = el("button", "btn uno-accept", "接受 +4");
  passBtn.type = "button";
  const playBtn = el("button", "btn primary uno-play", "出牌");
  playBtn.type = "button";
  row.appendChild(drawBtn);
  row.appendChild(endBtn);
  row.appendChild(challengeBtn);
  row.appendChild(passBtn);
  row.appendChild(playBtn);
  const waitEl = el("p", "uno-wait hidden", "");
  actions.appendChild(row);
  actions.appendChild(waitEl);
  meBox.appendChild(actions);

  /* 万能牌选色：选中后才展开，四色 + 取消 */
  const picker = el("div", "uno-picker hidden");
  const pickerHint = el("span", "uno-picker-hint", "选一个颜色");
  picker.appendChild(pickerHint);
  const pickerRow = el("div", "uno-picker-row");
  picker.appendChild(pickerRow);
  const pickerCancel = el("button", "btn ghost uno-picker-cancel", "取消");
  pickerCancel.type = "button";
  picker.appendChild(pickerCancel);
  meBox.appendChild(picker);
  root.appendChild(meBox);

  host.appendChild(root);

  /* ---------------- 本地状态 ---------------- */
  let current = null;
  let opts = { canAct: false, busy: false, over: false, delegated: false, hostName: "" };
  let you = null;
  let hand = [];
  let selected = "";
  let pickedColor = "";
  let cardButtons = new Map();
  let drawnBtn = null;
  let lastSig = "";
  let lastHandSize = -1;
  let lastPhase = "";
  // 出牌动效：上一帧的顶牌签名 + 由动效短暂锁住的手牌（避免落桌前又点下一张）。
  let lastPlaySig = null;
  let settling = 0;
  let lastVersion = null;

  const currentView = () => (current && current.view ? current.view : null);

  function interactive() {
    const view = currentView();
    if (!view || opts.busy || opts.over || settling > 0) return false;
    return canActNow(view, { canAct: opts.canAct, busy: opts.busy, over: opts.over, you });
  }

  function submit(move) {
    if (!move || typeof onPlace !== "function" || !interactive()) return;
    onPlace({ move });
  }

  function selectedCard() {
    return selected ? parseCard(selected) : null;
  }

  function clearSelection() {
    selected = "";
    pickedColor = "";
  }

  /* ---------------- 渲染 ---------------- */

  /** 座位顺序从自己开始环绕：同一局两端结构对称，只有座号在镜像。 */
  function seatOrder(players) {
    const out = [];
    const n = Math.max(0, Math.trunc(Number(players) || 0));
    for (let i = 0; i < n; i += 1) out.push(you == null ? i : (you + i) % n);
    return out;
  }

  function renderHeader(view) {
    dirEl.textContent = Number(view.direction) === -1 ? "逆时针" : "顺时针";
    const phase = phaseOf(view);
    phaseEl.textContent = phase === "challenge" ? "+4 待回应" : phase === "over" ? "已结束" : "出牌中";
    phaseEl.dataset.phase = phase;

    // 当前回合：明确写出「轮到你 / 等待对方」，不靠颜色猜。
    const seatNow = currentSeat(view);
    if (phase === "over") {
      turnEl.textContent = "本局结束";
      turnEl.dataset.mine = "0";
    } else if (you != null && seatNow === you) {
      turnEl.textContent = opts.delegated ? "AI 代打中" : "轮到你";
      turnEl.dataset.mine = "1";
    } else {
      turnEl.textContent = seatNow == null ? "等待对方" : `等待 ${seatNameOf(current, seatNow)}`;
      turnEl.dataset.mine = "0";
    }
    turnEl.classList.toggle("is-mine", turnEl.dataset.mine === "1");
    turnEl.classList.toggle("hidden", phase === "over" && opts.over);

    const seats = Array.isArray(current && current.seats) ? current.seats : [];
    const players = Math.max(seats.length, Number(view.players) || 0);
    clear(playersEl);
    for (const seat of seatOrder(players)) {
      const chip = el("span", "uno-player");
      chip.dataset.seat = String(seat);
      if (seat === you) chip.classList.add("mine");
      else if (you != null && players === 2) chip.classList.add("rival");
      if (phase !== "over" && seatNow === seat) chip.classList.add("active");
      chip.appendChild(el("i", "uno-player-dot"));
      chip.appendChild(document.createTextNode(seatNameOf(current, seat)));
      if (seat === you) chip.appendChild(el("span", "uno-player-you", "你"));
      else if (players === 2) chip.appendChild(el("span", "uno-player-rival", "对手"));
      const count = countOf(view, seat);
      chip.appendChild(el("span", "uno-player-count", count == null ? "—" : `${count} 张`));
      if (phase !== "over" && seatNow === seat) {
        chip.setAttribute("aria-current", "true");
        chip.appendChild(el("span", "uno-player-turn", seat === you ? "轮到你" : "出牌中"));
      }
      playersEl.appendChild(chip);
    }
  }

  function renderStock(view) {
    clear(stockEl);
    const act = interactive();
    const canDraw = act && legalOf(view).includes("draw");
    // 抽牌堆：牌背叠三张（纯视觉），可抽时整块可点——和「抽一张」按钮同一条动作
    const stack = document.createElement(canDraw ? "button" : "span");
    stack.className = "uno-stock-stack";
    if (canDraw) {
      stack.type = "button";
      stack.setAttribute("aria-label", "抽一张");
      stack.addEventListener("click", () => submit("draw"));
    }
    for (let i = 2; i >= 0; i -= 1) {
      const back = cardBack(true);
      back.classList.add("uno-stock-card");
      setStyleVars(back, { "--i": i });
      stack.appendChild(back);
    }
    stockEl.appendChild(stack);
    stockEl.appendChild(el("span", "uno-stock-label", canDraw ? "抽一张" : "牌堆"));
    stockEl.classList.toggle("can-draw", canDraw);
  }

  function renderTable(view) {
    clear(colorSlot);
    clear(discardEl);
    clear(topEl);
    renderStock(view);

    const top = topOf(view);
    colorSlot.appendChild(colorBadge(topColor(view)));

    // 最近几张公开牌（最早在前），最后一张就是顶牌
    const fan = discardFan(view, 4);
    fan.forEach((item, i) => {
      const node = cardNode(item.card, { mini: true, tint: item.color });
      node.classList.add("uno-discard-card");
      if (i === fan.length - 1) node.classList.add("is-top");
      setStyleVars(node, fanVars(i, fan.length, { rot: 4, lift: 3 }));
      discardEl.appendChild(node);
    });
    if (!fan.length && top) {
      const node = cardNode(top.card, { mini: true, tint: top.color });
      node.classList.add("uno-discard-card", "is-top");
      discardEl.appendChild(node);
    }

    if (top) {
      topEl.dataset.color = top.color || "";
      const text = top.card.isWild && top.color ? `${top.card.label} → ${COLOR_LABELS[top.color]}` : top.card.label;
      topEl.appendChild(el("span", "uno-top-text", text));
    } else {
      topEl.dataset.color = "";
      topEl.appendChild(el("span", "uno-top-text", "等第一张牌"));
    }
  }

  function renderNeed(view) {
    // 挑战阶段整句已由挑战条承担（避免同一句在桌面出现两次）
    const text = phaseOf(view) === "challenge" ? "" : needText(view, current, you, { delegated: opts.delegated });
    needEl.textContent = text;
    needEl.classList.toggle("hidden", !text);
  }

  function renderLast(view) {
    const text = phaseOf(view) === "over" ? "" : lastMoveText(view);
    lastEl.textContent = text ? `最近：${text}` : "";
    lastEl.classList.toggle("hidden", !text || opts.over);
  }

  /** 可见的弃牌记录：按服务端顺序列最近 6 张公开弃牌（最新在右）。 */
  function renderRecent(view) {
    const fan = discardFan(view, 6);
    const show = fan.length > 1 && phaseOf(view) !== "over" && !opts.over;
    recentWrap.classList.toggle("hidden", !show);
    clear(recentRow);
    if (!show) return;
    const latest = fan[fan.length - 1];
    recentLabel.textContent = latest ? `弃牌记录 · 最新 ${latest.card.label}` : "弃牌记录";
    fan.forEach((item, i) => {
      const node = cardNode(item.card, { mini: true, tint: item.color });
      node.classList.add("uno-recent-card");
      if (i === fan.length - 1) node.classList.add("is-top");
      node.dataset.index = String(i);
      node.title = item.color ? `${item.card.label} · ${COLOR_LABELS[item.color]}` : item.card.label;
      recentRow.appendChild(node);
    });
  }

  function renderChallenge(view) {
    clear(challengeEl);
    const c = challengeOf(view);
    const show = phaseOf(view) === "challenge" && !!c && !opts.over;
    challengeEl.classList.toggle("hidden", !show);
    if (!show) return;
    const card = cardNode(c.card, { mini: true, tint: c.prevColor });
    card.classList.add("uno-challenge-card");
    challengeEl.appendChild(card);
    challengeEl.appendChild(el("span", "uno-challenge-text", challengePrompt(view, current, you)));
  }

  function renderDrawn(view) {
    clear(drawnEl);
    drawnBtn = null;
    const drawn = drawnOf(view, you);
    const show = !!drawn && !opts.over;
    drawnEl.classList.toggle("hidden", !show);
    if (!show) return;
    const canPlay = interactive() && canPlayCard(view, drawn.card.id);
    const node = cardNode(drawn.card, {
      mini: false,
      button: canPlay,
      onClick: () => {
        if (!interactive() || !canPlayCard(currentView(), drawn.card.id)) return;
        selected = selected === drawn.card.id ? "" : drawn.card.id;
        pickedColor = "";
        syncSelection();
        renderPicker(currentView());
      },
    });
    node.classList.add("uno-drawn-card");
    node.disabled = !canPlay;
    node.classList.toggle("playable", canPlay);
    drawnBtn = node;
    drawnEl.appendChild(el("span", "uno-drawn-label", "刚抽到"));
    drawnEl.appendChild(node);
    drawnEl.appendChild(el("span", "uno-drawn-name", drawn.card.label));
    drawnEl.appendChild(el("span", "uno-drawn-hint", canPlay ? "可以出这张，也可以不出" : "这张不能出，点「不出」"));
  }

  function renderOver(view) {
    const over = phaseOf(view) === "over" || opts.over;
    overBox.classList.toggle("hidden", !over);
    needEl.classList.toggle("hidden", over || !needEl.textContent);
    if (over) lastEl.classList.add("hidden");
    root.classList.toggle("overlaid", over);
    if (!over) {
      clear(overBox);
      return;
    }
    clear(overBox);
    overBox.appendChild(stickerImg("uno-over-sparkle", "./games/uno/assets/sticker-sparkle.png"));
    const info = outcomeText(view, current);
    overBox.appendChild(el("p", "uno-over-title", info.title || "本局结束"));
    if (info.note) overBox.appendChild(el("p", "uno-over-note", info.note));
  }

  function renderHand(view) {
    clear(handEl);
    cardButtons = new Map();
    if (!hand.length) {
      lastHandSize = 0;
      root.dataset.fit = "lg";
      const text = isSpectator(view, current) ? "观战中，看不到手牌" : "等待发牌…";
      handEl.appendChild(el("p", "uno-hand-empty", text));
      return;
    }
    const playable = interactive();
    const sorted = sortHand(hand);
    const dealing = lastHandSize < 0 || sorted.length > lastHandSize;
    lastHandSize = sorted.length;
    root.dataset.fit = fitOf(sorted.length);

    const handRow = el("div", "uno-hand-row");
    if (dealing) handRow.classList.add("dealing");
    sorted.forEach((card, index) => {
      const c = parseCard(card);
      const id = c ? c.id : String(card);
      const allowed = playable && canPlayCard(view, id);
      const node = cardNode(card, {
        button: true,
        onClick: () => {
          if (!interactive() || !canPlayCard(currentView(), id)) return;
          selected = selected === id ? "" : id;
          pickedColor = "";
          syncSelection();
          renderPicker(currentView());
        },
      });
      node.disabled = !allowed;
      node.classList.toggle("playable", allowed);
      setStyleVars(node, fanVars(index, sorted.length, { rot: 5, lift: 6 }));
      // A face can appear more than once (for example two R5s): keep every
      // button under its card ID so selection sync and animation unlock touch
      // all copies instead of letting the last node overwrite the first.
      const nodes = cardButtons.get(id);
      if (nodes) nodes.push(node);
      else cardButtons.set(id, [node]);
      handRow.appendChild(node);
    });
    handEl.appendChild(handRow);
  }

  function syncSelection() {
    const view = currentView();
    const card = selectedCard();
    cardButtons.forEach((nodes, id) => {
      const on = selected === id;
      nodes.forEach((node) => {
        node.classList.toggle("selected", on);
        node.setAttribute("aria-pressed", String(on));
      });
    });
    if (drawnBtn) {
      const on = selected === drawnBtn.dataset.card;
      drawnBtn.classList.toggle("selected", on);
      drawnBtn.setAttribute("aria-pressed", String(on));
    }
    selEl.textContent = selected ? `已选 ${card ? card.label : selected}` : "点牌选中";
    playBtn.disabled = !view || !selectionMoveOf(view, selected, pickedColor);
    root.dataset.selected = selected;
  }

  function renderPicker(view) {
    const card = selectedCard();
    const needColor = !!card && card.isWild && !!selected && interactive();
    const colors = needColor ? colorsFor(view, card) : [];
    const show = needColor && colors.length > 0;
    picker.classList.toggle("hidden", !show);
    clear(pickerRow);
    if (!show) {
      pickedColor = "";
      return;
    }
    pickerHint.textContent = `给 ${card.label} 选一个颜色`;
    colors.forEach((key) => {
      const node = el("button", `uno-color-btn ${COLOR_CLASS[key]}${pickedColor === key ? " on" : ""}`, COLOR_LABELS[key]);
      node.type = "button";
      node.dataset.color = key;
      node.setAttribute("aria-pressed", String(pickedColor === key));
      node.addEventListener("click", () => {
        pickedColor = key;
        renderPicker(currentView());
        syncSelection();
      });
      pickerRow.appendChild(node);
    });
  }

  function renderActions(view) {
    const phase = phaseOf(view);
    const spectator = isSpectator(view, current);
    const act = interactive();
    const legal = act ? legalOf(view) : [];

    const showDraw = legal.includes("draw");
    const showEnd = legal.includes("end");
    const showChallenge = phase === "challenge" && legal.includes("challenge");
    const showPass = phase === "challenge" && legal.includes("pass");
    const showPlay = phase === "play" && legal.some((m) => m.startsWith("play "));

    drawBtn.classList.toggle("hidden", !showDraw);
    endBtn.classList.toggle("hidden", !showEnd);
    challengeBtn.classList.toggle("hidden", !showChallenge);
    passBtn.classList.toggle("hidden", !showPass);
    playBtn.classList.toggle("hidden", !showPlay);
    row.classList.toggle("hidden", !(showDraw || showEnd || showChallenge || showPass || showPlay));

    const challenge = challengeOf(view);
    if (spectator) waitEl.textContent = "观战中";
    else if (phase === "over") waitEl.textContent = "本局结束";
    else if (opts.delegated && myTurnOf(view, you)) waitEl.textContent = `${opts.hostName || "AI"}正在替你出牌…`;
    else if (phase === "challenge" && challenge && challenge.by !== you) {
      waitEl.textContent = challengePrompt(view, current, you);
    } else if (opts.busy) waitEl.textContent = "正在提交…";
    else if (act && legal.length && showPlay) waitEl.textContent = selected ? "" : "点一张亮起的牌，或抽一张";
    else waitEl.textContent = "";
    waitEl.classList.toggle("hidden", !waitEl.textContent);
  }

  /* ---------------- 出牌落桌动效 ---------------- */

  /** 来源点：自己出的牌取刚才那张手牌/刚抽到的牌的位置，对手出的牌取座位卡。
   * 必须在重建 DOM 之前调用（牌节点马上会被清掉）。 */
  function sourcePoint(actor, card, asYou) {
    if (typeof felt.getBoundingClientRect !== "function") return null;
    if (actor != null && actor === asYou) {
      const id = card ? String(card.id) : "";
      const nodes = id && cardButtons.get(id);
      const node = (nodes && nodes[0]) || drawnBtn || handEl;
      return centerOf(node);
    }
    const chip = actor != null && typeof playersEl.querySelector === "function"
      ? playersEl.querySelector(`.uno-player[data-seat="${actor}"]`)
      : null;
    return centerOf(chip) || centerOf(felt);
  }

  /** 把刚落桌的顶牌从来源飞过去；动效期间手牌不可点，结束再解锁。
   * 已由调用方写好 lastPlaySig：这里只负责画，不负责判定要不要画。 */
  function animatePlay(fromPoint) {
    if (typeof discardEl.querySelector !== "function") return;
    const topCard = discardEl.querySelector(".uno-discard-card.is-top");
    const anim = flyInto(topCard, fromPoint || felt);
    if (!anim) return;
    settling += 1;
    root.dataset.settling = "1";
    cardButtons.forEach((nodes) => {
      nodes.forEach((node) => { node.disabled = true; });
    });
    if (drawnBtn) drawnBtn.disabled = true;
    // 动效期间按钮也不要在视觉上「可点」：点击本来就会被 interactive() 拦住，
    // 这里同步禁用态，避免用户以为没反应。
    [drawBtn, endBtn, challengeBtn, passBtn, playBtn].forEach((b) => { if (b) b.disabled = true; });
    const release = () => {
      if (released) return;
      released = true;
      settling = Math.max(0, settling - 1);
      if (!settling) {
        root.dataset.settling = "";
        const now = currentView();
        // 只把牌重新点亮，不重建手牌节点：重建会丢掉键盘焦点。
        if (now) {
          const playable = interactive();
          cardButtons.forEach((nodes, id) => {
            const allowed = playable && canPlayCard(now, id);
            nodes.forEach((node) => {
              node.disabled = !allowed;
              node.classList.toggle("playable", allowed);
            });
          });
          const drawnNow = drawnOf(now, you);
          if (drawnBtn && drawnNow) drawnBtn.disabled = !(playable && canPlayCard(now, drawnNow.card.id));
          // 这些按钮平时只切换显隐、不设 disabled；动效时临时禁用，收尾必须还原，
          // 否则「抽一张/不出/挑战」会一直灰着（点击本身还有 interactive() 兜底）。
          [drawBtn, endBtn, challengeBtn, passBtn].forEach((b) => { if (b) b.disabled = false; });
          renderActions(now);
          syncSelection();
        }
      }
    };
    let released = false;
    // 结束以「动画完成」为准，但要有一道兜底：无头/后台标签页里 WAAPI 的
    // finished 可能被节流，210ms 后必须解锁，绝不把手牌永久锁死。
    if (typeof anim.finished === "object" && anim.finished && typeof anim.finished.then === "function") {
      anim.finished.then(release, release);
    }
    if (typeof setTimeout === "function") setTimeout(release, 210); else release();
  }

  /* ---------------- 生命周期 ---------------- */

  function update(match, nextOpts = {}) {
    if (!match || !match.view) return;
    const next = {
      canAct: !!nextOpts.canAct,
      busy: !!nextOpts.busy,
      over: !!nextOpts.over,
      delegated: !!nextOpts.delegated,
      hostName: nextOpts.hostName || "",
    };
    const sig = JSON.stringify({
      view: match.view,
      seats: (Array.isArray(match.seats) ? match.seats : []).map((s) => [s && s.kind, s && s.name]),
      opts: next,
    });
    if (sig === lastSig) {
      current = match;
      return;
    }
    lastSig = sig;
    const prevView = currentView();
    const prevYou = you;
    // 清空/重建 DOM 之前先量来源：自己出的那张牌/抽到的牌此刻还在手牌里。
    const playEvent = playEventOf(prevView, match.view);
    // 版本必须正好 +1 才算「新鲜」的一手：断线重连/跳帧（差 2 以上）不补播旧动作。
    const nextVersion = Number.isInteger(match.version) ? match.version : null;
    const freshFrame = nextVersion == null || lastVersion == null || nextVersion === lastVersion + 1;
    const runAnim = !!playEvent && freshFrame && playEvent.sig !== lastPlaySig;
    // 无论播不播，都记下这一手的签名：断线/跳帧后的同一手不会再补播。
    if (playEvent) lastPlaySig = playEvent.sig;
    if (nextVersion != null) lastVersion = nextVersion;
    const fromPoint = runAnim ? sourcePoint(playEvent.actor, playEvent.card, prevYou) : null;
    current = match;
    opts = next;
    const view = match.view;
    you = youOf(view, match);
    hand = Array.isArray(view.hand) ? view.hand.filter((c) => parseCard(c)) : [];

    // 手牌/抽牌变化后不残留死选中；阶段一变（出牌→挑战等）一律清空
    const drawn = drawnOf(view, you);
    const alive =
      hand.some((c) => String(c).toUpperCase() === selected) ||
      (!!drawn && drawn.card.id === selected);
    if (!selected || !alive) clearSelection();
    if (prevYou !== you) clearSelection();
    if (phaseOf(view) !== lastPhase) {
      clearSelection();
      lastPhase = phaseOf(view);
    }
    if (!interactive()) clearSelection();

    root.dataset.phase = phaseOf(view);
    root.dataset.you = you == null ? "" : String(you);
    root.dataset.current = String(view.current != null ? view.current : "");
    root.dataset.handCount = String(hand.length);
    root.dataset.players = String(Math.max(Number(view.players) || 0, Array.isArray(match.seats) ? match.seats.length : 0));
    root.dataset.canAct = interactive() ? "1" : "0";
    root.dataset.busy = opts.busy ? "1" : "0";
    root.dataset.color = topColor(view) || "";
    root.dataset.selected = "";
    root.classList.toggle("spectator", you == null);
    root.classList.toggle("is-over", phaseOf(view) === "over" || opts.over);

    meName.textContent = you == null ? "观战" : seatNameOf(match, you);

    renderHeader(view);
    renderTable(view);
    renderNeed(view);
    renderLast(view);
    renderRecent(view);
    renderChallenge(view);
    renderDrawn(view);
    renderOver(view);
    renderHand(view);
    renderPicker(view);
    renderActions(view);
    syncSelection();
    if (runAnim) animatePlay(fromPoint);
  }

  drawBtn.addEventListener("click", () => submit("draw"));
  endBtn.addEventListener("click", () => submit("end"));
  challengeBtn.addEventListener("click", () => submit("challenge"));
  passBtn.addEventListener("click", () => submit("pass"));
  playBtn.addEventListener("click", () => {
    const move = selectionMoveOf(currentView(), selected, pickedColor);
    if (move) submit(move);
  });
  pickerCancel.addEventListener("click", () => {
    clearSelection();
    renderPicker(currentView());
    syncSelection();
  });

  function destroy() {
    host.classList.remove("uno-shell");
    [...host.children].forEach((child) => {
      if (child && child.classList && child.classList.contains("uno-table")) child.remove();
    });
    current = null;
    clearSelection();
    cardButtons = new Map();
    drawnBtn = null;
    lastSig = "";
    lastHandSize = -1;
    lastPhase = "";
    lastPlaySig = null;
    settling = 0;
    lastVersion = null;
  }

  return { update, destroy };
}

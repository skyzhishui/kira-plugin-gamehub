/* games/uno/logic.js — UNO 页面纯逻辑（Node 可直测，零浏览器依赖）。
 *
 * 原则：前端零规则。能不能出、能不能抽、挑战成不成立全部由服务端裁决；
 * 本文件只做「读牌面 / 认合法动作 / 把规范 move 说成人话」：
 * - 合法动作唯一来源是 view.legal（服务端 legal_moves），这里只做归一化，
 *   绝不自己推导「这张牌应该能出」。
 * - 牌 ID 与服务端一致：R5 / Y0 / G9 / B3 为数字牌；RS / RR / RD2 为功能牌
 *   （S=Skip、R=Reverse、D2=+2）；W 为万能牌，WD4 为万能 +4。
 * - 落库 move 只写规范形式：play R5 / play W R / draw / end / challenge / pass。
 *   本文件只在展示层把 move 翻成中文，不改变提交格式。
 */

/* ---------------- 颜色与牌面 ---------------- */

export const COLOR_ORDER = ["R", "Y", "G", "B"];
export const COLOR_LABELS = { R: "红", Y: "黄", G: "绿", B: "蓝" };
export const COLOR_NAMES = { R: "红色", Y: "黄色", G: "绿色", B: "蓝色" };

const COLOR_ALIAS = {
  R: "R", RED: "R", 红: "R", 红色: "R",
  Y: "Y", YELLOW: "Y", 黄: "Y", 黄色: "Y",
  G: "G", GREEN: "G", 绿: "G", 绿色: "G",
  B: "B", BLUE: "B", 蓝: "B", 蓝色: "B",
};

const ACTION_TEXT = {
  skip: "禁止",
  reverse: "反转",
  draw2: "+2",
  wild: "万能牌",
  wild4: "万能 +4",
};

/** 颜色代码 → 中文；脏值原样返回空串（不猜颜色）。 */
export function colorName(color) {
  const key = COLOR_ALIAS[String(color == null ? "" : color).trim().toUpperCase()];
  return key ? COLOR_LABELS[key] : "";
}

/** 解析一张牌 ID。非法输入返回 null（调用方跳过，绝不猜）。
 * 传入已解析的牌对象（含 id）时原样复用，方便内部传递。 */
export function parseCard(card) {
  const parsed = card && typeof card === "object" && typeof card.id === "string";
  const id = parsed ? card.id : String(card == null ? "" : card).trim().toUpperCase();
  const m = /^([RYGB])([0-9]|S|R|D2)$/.exec(id);
  if (!m && id !== "W" && id !== "WD4") return null;
  if (parsed) return card;
  if (id === "W") {
    return { id, color: "", kind: "wild", rank: "", symbol: "wild", label: ACTION_TEXT.wild, isWild: true };
  }
  if (id === "WD4") {
    return { id, color: "", kind: "wild4", rank: "", symbol: "wild4", label: ACTION_TEXT.wild4, isWild: true };
  }
  const color = m[1];
  const face = m[2];
  const prefix = COLOR_LABELS[color];
  if (face === "S") return { id, color, kind: "skip", rank: "S", symbol: "skip", label: `${prefix} ${ACTION_TEXT.skip}`, isWild: false };
  if (face === "R") return { id, color, kind: "reverse", rank: "R", symbol: "reverse", label: `${prefix} ${ACTION_TEXT.reverse}`, isWild: false };
  if (face === "D2") return { id, color, kind: "draw2", rank: "D2", symbol: "draw2", label: `${prefix} ${ACTION_TEXT.draw2}`, isWild: false };
  return { id, color, kind: "number", rank: face, symbol: "", label: `${prefix} ${face}`, isWild: false };
}

/** 牌面短标签：红 5 / 蓝 禁止 / 万能 +4。脏值原样返回安全文本。 */
export function cardLabel(card) {
  const c = parseCard(card);
  return c ? c.label : String(card == null ? "" : card);
}

/** 功能牌/Wild 的共享符号槽名（素材未落地时返回空串，走 CSS 兜底）。 */
export function symbolOf(card) {
  const c = parseCard(card);
  return c ? c.symbol : "";
}

export function isWildCard(card) {
  const c = parseCard(card);
  return !!(c && c.isWild);
}

/** 手牌排序：按颜色 R→Y→G→B，同色先数字 0–9 再功能牌，最后 Wild/WD4。
 * 返回新数组，不改入参。 */
const KIND_ORDER = { number: 0, skip: 1, reverse: 2, draw2: 3, wild: 4, wild4: 5 };

export function sortHand(cards) {
  return (Array.isArray(cards) ? cards : [])
    .map((raw) => ({ raw, card: parseCard(raw) }))
    .filter((x) => x.card)
    .sort((a, b) => {
      const ca = a.card;
      const cb = b.card;
      const ia = ca.isWild ? 4 : COLOR_ORDER.indexOf(ca.color);
      const ib = cb.isWild ? 4 : COLOR_ORDER.indexOf(cb.color);
      if (ia !== ib) return ia - ib;
      const ka = ca.isWild ? 0 : Number(ca.rank);
      const kb = cb.isWild ? 0 : Number(cb.rank);
      if (Number.isFinite(ka) && Number.isFinite(kb) && ka !== kb) return ka - kb;
      const ok = (KIND_ORDER[ca.kind] ?? 9) - (KIND_ORDER[cb.kind] ?? 9);
      if (ok) return ok;
      return String(ca.id).localeCompare(String(cb.id));
    })
    .map((x) => x.raw);
}

/** 手牌叠压档位：牌越少越舒展、越多越紧（纯展示，不影响规则）。
 * xl ≤8 / lg ≤12 / sm ≤18 / xs ≤24 / xxs 25+（极端长局，只露 7px）。 */
export function fitOf(count) {
  const n = Math.max(0, Math.trunc(Number(count) || 0));
  if (n >= 25) return "xxs";
  if (n >= 19) return "xs";
  if (n >= 13) return "sm";
  if (n >= 9) return "lg";
  return "xl";
}

/* ---------------- 视角 / 回合 ---------------- */

/** 本人座位（0 起；null=观战）。view.you 显式给出即定案。 */
export function youOf(view, match) {
  if (view && Object.prototype.hasOwnProperty.call(view, "you")) {
    if (view.you == null || view.you === "") return null;
    const n = Number(view.you);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  const me = match && match.me;
  return Number.isInteger(me) && me >= 0 ? me : null;
}

export function isSpectator(view, match) {
  return youOf(view, match) == null;
}

/** 是否轮到我：view.myTurn 优先（服务端唯一真相）。 */
export function myTurnOf(view, you = null) {
  if (!view || typeof view !== "object") return false;
  if (typeof view.myTurn === "boolean") return view.myTurn;
  const me = Number.isInteger(you) ? you : youOf(view, null);
  if (me == null) return false;
  return Number(view.current) === me;
}

/** 阶段：play / challenge / over（其它值一律视为空，不猜）。 */
export function phaseOf(view) {
  const p = String((view && view.phase) || "").trim().toLowerCase();
  return p === "play" || p === "challenge" || p === "over" ? p : "";
}

export function currentSeat(view) {
  const n = Number(view && view.current);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 座位名：优先 seats[index].name，缺失时给「玩家 N」，不写死身份。 */
export function seatNameOf(match, seat) {
  const seats = match && Array.isArray(match.seats) ? match.seats : [];
  const s = seats[seat];
  const name = s && s.name != null ? String(s.name).trim() : "";
  if (name) return name;
  return Number.isInteger(seat) && seat >= 0 ? `玩家 ${seat + 1}` : "玩家";
}

/* ---------------- 桌面公开信息 ---------------- */

/** 当前顶牌（含有效颜色）。缺失返回 null。 */
export function topOf(view) {
  const top = view && view.top;
  if (!top || typeof top !== "object") return null;
  const card = parseCard(top.card);
  if (!card) return null;
  const color = COLOR_ALIAS[String(top.color || "").trim().toUpperCase()] || "";
  return { card, color: card.isWild ? color : color || card.color };
}

/** 顶牌的有效颜色（Wild 用服务端下发的选定色）。 */
export function topColor(view) {
  const t = topOf(view);
  return t ? t.color : "";
}

/** 最近 n 张公开牌（含有效颜色），最早在前。 */
export function discardFan(view, limit = 4) {
  const raw = view && Array.isArray(view.discardTop) ? view.discardTop : [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const card = parseCard(item.card);
    if (!card) continue;
    const color = COLOR_ALIAS[String(item.color || "").trim().toUpperCase()] || (card.isWild ? "" : card.color);
    out.push({ card, color });
  }
  const n = Math.max(1, Math.trunc(Number(limit) || 1));
  return out.slice(-n);
}

/** 各席持有张数（公开）；缺失为 null，不猜。 */
export function countOf(view, seat) {
  const counts = view && Array.isArray(view.counts) ? view.counts : [];
  const n = Number(counts[seat]);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 我抽到、尚未处理的牌；只在 viewer 是抽牌者时给出。 */
export function drawnOf(view, you) {
  const d = view && view.drawn;
  if (!d || typeof d !== "object") return null;
  if (!Number.isInteger(you) || Number(d.seat) !== you) return null;
  const card = parseCard(d.card);
  return card ? { seat: Number(d.seat), card } : null;
}

/** 挑战公开状态（谁挑战谁 / 哪张 +4 / 原有效颜色）。 */
export function challengeOf(view) {
  const c = view && view.challenge;
  if (!c || typeof c !== "object") return null;
  const card = parseCard(c.card);
  const by = Number(c.by);
  const of = Number(c.of);
  const prevColor = COLOR_ALIAS[String(c.prevColor || "").trim().toUpperCase()] || "";
  if (!card || card.kind !== "wild4" || !Number.isInteger(by) || !Number.isInteger(of)) return null;
  return { by, of, card, prevColor };
}

export function winnerSeat(view) {
  const raw = view && view.winner;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/* ---------------- 合法动作（服务端唯一来源） ---------------- */

/** 归一化 view.legal：只保留非空字符串，最多 64 条（服务端上限内）。 */
export function legalOf(view) {
  const raw = view && Array.isArray(view.legal) ? view.legal : [];
  const out = [];
  for (const item of raw) {
    const move = String(item == null ? "" : item).trim();
    if (move) out.push(move);
    if (out.length >= 64) break;
  }
  return out;
}

export function hasLegal(view, move) {
  const t = String(move == null ? "" : move).trim();
  return !!t && legalOf(view).includes(t);
}

/** 可出牌映射：牌 ID → 该牌在 legal 里可选的颜色（Wild 才有；普通牌为空数组）。
 * 只有 legal 明确给出 play <牌> 的牌才在里面。 */
export function playableMap(view) {
  const map = new Map();
  for (const move of legalOf(view)) {
    const parsed = parseMove(move);
    if (!parsed || parsed.verb !== "play" || !parsed.card) continue;
    const card = parseCard(parsed.card);
    if (!card) continue;
    const list = map.get(card.id) || [];
    if (parsed.color && !list.includes(parsed.color)) list.push(parsed.color);
    map.set(card.id, list);
  }
  return map;
}

/** 一张牌当前可选的颜色（Wild 需要选色；普通牌返回空数组）。
 * card 可以是牌 ID 字符串，也可以是 parseCard 的结果对象。 */
export function colorsFor(view, card) {
  const c = typeof card === "object" && card ? parseCard(card.id) : parseCard(card);
  if (!c) return [];
  const map = playableMap(view);
  const list = map.get(c.id);
  return Array.isArray(list) ? list.slice() : [];
}

export function canPlayCard(view, card) {
  const c = typeof card === "object" && card ? parseCard(card.id) : parseCard(card);
  if (!c) return false;
  const map = playableMap(view);
  if (!map.has(c.id)) return false;
  if (!c.isWild) return true;
  return (map.get(c.id) || []).length > 0;
}

/** 规范 move：普通牌 play R5；Wild 需带颜色 play W R。 */
export function moveForCard(card, color = "") {
  const c = parseCard(card);
  if (!c) return "";
  if (c.isWild) {
    const key = COLOR_ALIAS[String(color == null ? "" : color).trim().toUpperCase()] || "";
    return key ? `play ${c.id} ${key}` : `play ${c.id}`;
  }
  return `play ${c.id}`;
}

/* ---------------- move 解析与人话 ---------------- */

const VERB_ALIAS = {
  抽牌: "draw", 摸牌: "draw", 抽一张: "draw",
  不出: "end", 过: "end", 结束: "end",
  挑战: "challenge",
  不挑战: "pass", 接受: "pass",
  认输: "resign",
};

const PLAIN_VERBS = new Set(["draw", "end", "challenge", "pass", "resign"]);

/** 解析 move（宽容大小写/中英别名，仅用于展示；落库只写规范形式）。 */
export function parseMove(move) {
  const raw = String(move == null ? "" : move).trim();
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, " ");
  const lower = compact.toLowerCase();

  if (VERB_ALIAS[compact]) return { verb: VERB_ALIAS[compact], card: "", color: "", raw };
  if (PLAIN_VERBS.has(lower)) return { verb: lower, card: "", color: "", raw };

  const m = /^(?:play|出)\s+(\S+)(?:\s+(\S+))?$/i.exec(compact);
  if (!m) {
    const bare = parseCard(compact);
    if (bare) return { verb: "play", card: bare.id, color: "", raw };
    return null;
  }
  const card = parseCard(m[1]);
  if (!card) return null;
  const color = m[2] ? COLOR_ALIAS[String(m[2]).trim().toUpperCase()] || "" : "";
  return { verb: "play", card: card.id, color, raw };
}

/** 规范 move → 中文短句（日志/播报共用，不改变提交格式）。 */
export function moveText(move) {
  const parsed = parseMove(move);
  if (!parsed) return String(move == null ? "" : move).trim();
  switch (parsed.verb) {
    case "play": {
      const card = parseCard(parsed.card);
      if (!card) return parsed.raw;
      const color = parsed.color ? COLOR_LABELS[parsed.color] : "";
      if (card.isWild && color) return `出 ${card.label} · 改${color}`;
      return `出 ${card.label}`;
    }
    case "draw": return "抽一张";
    case "end": return "不出";
    case "challenge": return "挑战 +4";
    case "pass": return "接受 +4";
    case "resign": return "认输";
    default: return parsed.raw;
  }
}

/** 对局记录一行的人话。
 *
 * 线上 log 条目只有 `{seat, move, t}`，`move` 是规范形式（play R5 / draw /
 * end / challenge / pass / resign），**没有** `text` 也没有 `cards`。所以这里
 * 只按 `move` 自己翻译，不读其它字段——避免以后真出现 `text` 时两份文案悄悄
 * 分叉，也避免把非公开字段当成公开文案渲染。
 * 认不出的 move 返回空串，由调用方显示占位符，绝不把英文协议原样抛给玩家。 */
export function logTextOf(entry) {
  if (!entry || typeof entry !== "object") return "";
  const raw = String(entry.move == null ? "" : entry.move).trim();
  if (!raw) return "";
  return parseMove(raw) ? moveText(raw) : "";
}

/** 最近一手：`view.lastMove` 是服务端给的公开中文，直接显示；
 * 仅为兼容早期只下发规范 move 的帧，才就地翻一次。 */
export function lastMoveText(view) {
  const raw = String((view && view.lastMove) || "").trim();
  if (!raw) return "";
  return parseMove(raw) ? moveText(raw) : raw;
}

/* ---------------- 局面文案 ---------------- */

export function challengePrompt(view, match, you) {
  const c = challengeOf(view);
  if (!c) return "";
  const shooter = seatNameOf(match, c.of);
  if (c.by === you) return `${shooter}打出 ${c.card.label}，要挑战吗？`;
  return `等待 ${seatNameOf(match, c.by)} 决定是否挑战…`;
}

/** 桌面提示行：只陈述公开事实与「轮到谁」，不评价牌运。 */
export function needText(view, match, you) {
  const phase = phaseOf(view);
  if (phase === "over") return "本局结束";
  if (phase === "challenge") return challengePrompt(view, match, you) || "等待回应 +4";
  const drawn = drawnOf(view, you);
  if (drawn) return "抽到了可以出的牌，出掉它或者不出";
  const top = topOf(view);
  const topText = top ? `${top.card.label}${top.color ? `（${COLOR_LABELS[top.color]}）` : ""}` : "";
  const mine = myTurnOf(view, you);
  if (mine) {
    if (!legalOf(view).length) return "等待服务端确认可出动作…";
    return topText ? `轮到你出牌 · 顶牌 ${topText}` : "轮到你出牌";
  }
  const seat = currentSeat(view);
  const who = seat == null ? "对手" : seatNameOf(match, seat);
  return topText ? `等待 ${who} 出牌 · 顶牌 ${topText}` : `等待 ${who} 出牌`;
}

/** 操作行是否可用（本人回合 + 未忙 + 未终局 + 有操作权 + 服务端给了动作）。 */
export function canActNow(view, { canAct = false, busy = false, over = false, you = null } = {}) {
  if (over || busy || !canAct) return false;
  if (phaseOf(view) === "over") return false;
  if (!myTurnOf(view, you)) return false;
  return legalOf(view).length > 0;
}

/** 「出牌」是否可提交：选中牌在 legal 里，Wild 还必须选了颜色。 */
export function selectionMoveOf(view, card, color = "") {
  const c = parseCard(card);
  if (!c) return "";
  const legal = legalOf(view);
  if (!legal.length) return "";
  if (!c.isWild) {
    const move = `play ${c.id}`;
    return legal.includes(move) ? move : "";
  }
  const key = COLOR_ALIAS[String(color == null ? "" : color).trim().toUpperCase()] || "";
  if (!key) return "";
  const move = `play ${c.id} ${key}`;
  return legal.includes(move) ? move : "";
}

/** 终局面板文案：胜者座位与说明。 */
export function outcomeText(view, match) {
  if (phaseOf(view) !== "over") return { title: "", note: "" };
  const winner = winnerSeat(view);
  if (winner == null) return { title: "平局", note: "牌堆已空，没人能再出牌。" };
  return { title: `${seatNameOf(match, winner)} 出完手牌`, note: "本局结束。" };
}

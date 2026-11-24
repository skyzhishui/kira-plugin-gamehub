/* games/chess/logic.js — 国际象棋纯逻辑（零 DOM，Node 可直测）。
 *
 * 边界：本文件**不实现国际象棋规则**。合法着法、将军、终局、胜负的唯一来源
 * 是服务端 view（engine/games/chess）：前端只做坐标命名、UCI 字符串拆分、
 * 展示文案与命中判断，绝不自行推算走法（见 docs/dev/frontend.md §4）。
 *
 * 视图契约（docs/plans/gamehub-g3-chess.md §3.2）：
 *   view = {
 *     board: "rnbqkbnr…" 共 64 字符（FEN 展开顺序：index 0 = a8，行 0 在最上，
 *            大写白 / 小写黑 / "." 空）,
 *     turn: "w" | "b", castling: "KQkq" 子集, ep: 索引或 null,
 *     fen: str, plies: int, moveNumber: int, halfmove: int,
 *     last?: { from, to, uci, san },        // 未走过时键不存在
 *     check: bool, checkSquare: 索引或 null,
 *     legal: ["e2e4", "e1g1", "e7e8q", …],  // UCI，服务端唯一来源
 *     captured: { w, b }, material: { w, b },
 *     result?: { winner: "w"|"b"|"draw", text },  // 未终局时键不存在
 *     over: bool,
 *     you: "w" | "b" | null,                // 观战为 null
 *   }
 *
 * 坐标：x = 列 0..7（a–h），y = 行 0..7（0 为第 8 横线，白方在底部）。
 *       index = y * 8 + x，与 FEN 顺序完全一致，无需任何行变换。
 */

export const FILES = "abcdefgh";
export const SIZE = 8;
export const PROMO_ORDER = ["q", "r", "b", "n"];
export const PROMO_NAMES = { q: "后", r: "车", b: "象", n: "马" };
export const PIECE_NAMES = { p: "兵", n: "马", b: "象", r: "车", q: "后", k: "王" };
export const PIECE_RE = /[prnbqkPRNBQK]/;
export const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/* ---------------- 坐标 ---------------- */

/** 索引 → 棋格名（a8=0 … h1=63）；越界返回空串。 */
export function squareName(index) {
  const i = Math.trunc(Number(index));
  if (!Number.isFinite(i) || i < 0 || i > 63) return "";
  return `${FILES[i & 7]}${8 - (i >> 3)}`;
}

/** 棋格名 → 索引；非法/越界返回 -1。 */
export function squareIndex(name) {
  const m = /^([a-h])([1-8])$/i.exec(String(name == null ? "" : name).trim());
  if (!m) return -1;
  return (8 - Number(m[2])) * SIZE + FILES.indexOf(m[1].toLowerCase());
}

/** 索引 → 画布点（x=列 0..7，y=行 0..7，行 0 在第 8 横线）；越界返回 null。 */
export function pointOf(index) {
  const i = Math.trunc(Number(index));
  if (!Number.isFinite(i) || i < 0 || i > 63) return null;
  return { x: i & 7, y: i >> 3 };
}

/* ---------------- 棋盘 / 棋子（只读 view.board） ---------------- */

/** view.board（64 字符）→ 64 项字符数组；缺失/脏值安全补 "."。不解释走法。 */
export function boardChars(board) {
  const src = String(board == null ? "" : board);
  const out = new Array(64).fill(".");
  for (let i = 0; i < 64; i += 1) {
    const ch = src[i] || ".";
    out[i] = PIECE_RE.test(ch) ? ch : ".";
  }
  return out;
}

/** 棋格上的棋子：{ code:"wq", color:"w"|"b", type:"q" } 或 null。 */
export function pieceAt(boardOrChars, index) {
  const chars = Array.isArray(boardOrChars) ? boardOrChars : boardChars(boardOrChars);
  const ch = chars[index];
  if (!ch || !PIECE_RE.test(ch)) return null;
  const color = ch === ch.toUpperCase() ? "w" : "b";
  return { code: `${color}${ch.toLowerCase()}`, color, type: ch.toLowerCase() };
}

/* ---------------- 服务端合法着法（UCI 字符串） ---------------- */

/** view.legal → [{uci, from, to, promo, fromName, toName}]；非法项丢弃，绝不补规则。 */
export function legalMoves(view) {
  const src = view && Array.isArray(view.legal) ? view.legal : [];
  const out = [];
  const seen = new Set();
  for (const raw of src) {
    const uci = String(raw == null ? "" : raw).trim().toLowerCase();
    if (!UCI_RE.test(uci) || seen.has(uci)) continue;
    const from = squareIndex(uci.slice(0, 2));
    const to = squareIndex(uci.slice(2, 4));
    if (from < 0 || to < 0) continue;
    seen.add(uci);
    out.push({
      uci,
      from,
      to,
      promo: uci.length === 5 ? uci[4] : "",
      fromName: uci.slice(0, 2),
      toName: uci.slice(2, 4),
    });
  }
  return out;
}

/** 从某格出发的合法着法（用于「选中棋子」的落点提示）。 */
export function movesFrom(view, fromIndex) {
  const from = Math.trunc(Number(fromIndex));
  return legalMoves(view).filter((m) => m.from === from);
}

/** 两格之间的合法着法（升变时同一 from→to 会有多个后缀）。 */
export function movesBetween(view, fromIndex, toIndex) {
  const from = Math.trunc(Number(fromIndex));
  const to = Math.trunc(Number(toIndex));
  return legalMoves(view).filter((m) => m.from === from && m.to === to);
}

/** 升变后缀（只取服务端 legal 里真实存在的项，按 q/r/b/n 固定顺序）。 */
export function promoSuffixes(view, fromIndex, toIndex) {
  const found = new Set(movesBetween(view, fromIndex, toIndex).map((m) => m.promo));
  return PROMO_ORDER.filter((p) => found.has(p));
}

/** 两格是否构成升变（同一 from→to 出现升变后缀）。 */
export function isPromotion(view, fromIndex, toIndex) {
  return promoSuffixes(view, fromIndex, toIndex).length > 0;
}

/** 拼 UCI 动作字符串（前端只拼字符串，不判合法性）。 */
export function moveName(fromIndex, toIndex, promoSuffix = "") {
  const from = squareName(fromIndex);
  const to = squareName(toIndex);
  if (!from || !to) return "";
  const p = String(promoSuffix || "").toLowerCase();
  return `${from}${to}${PROMO_ORDER.includes(p) ? p : ""}`;
}

/* ---------------- 视角 / 闸门 ---------------- */

/** 我的执色："w" | "b" | ""（观战/未知）。view.you 显式 null 即定案。 */
export function youOf(view, match) {
  if (view && Object.prototype.hasOwnProperty.call(view, "you") && view.you !== undefined) {
    const v = String(view.you == null ? "" : view.you).toLowerCase();
    return v === "w" || v === "b" ? v : "";
  }
  const me = match && typeof match.me === "number" ? match.me : -1;
  return me === 0 ? "w" : me === 1 ? "b" : "";
}

/** 是否本方回合（只读 view.turn / view.you，不推算）。 */
export function isMyTurn(view, you) {
  return !!you && String(view && view.turn) === you;
}

/** 棋盘整体是否接交互：本方回合 + 有合法着法 + 未终局 + 未在途。 */
export function isPlayable(view, { you, canAct, busy, over } = {}) {
  if (!view || over || view.over) return false;
  if (!isMyTurn(view, you)) return false;
  if (!canAct || busy) return false;
  return legalMoves(view).length > 0;
}

/** 服务端 last → {from, to}（缺失/脏值返回 null）。 */
export function lastMoveSquares(view) {
  const last = view && view.last;
  if (!last || typeof last !== "object") return null;
  const from = Number(last.from);
  const to = Number(last.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from > 63 || to > 63) {
    return null;
  }
  return { from, to };
}

/** 被将的王所在格索引；未被将返回 -1（只读 view.checkSquare）。 */
export function checkSquareIndex(view) {
  const raw = view && view.checkSquare;
  if (raw == null || raw === "") return -1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 63 ? n : -1;
}

/* ---------------- 文案（用户可见，不出现技术词） ---------------- */

/** 易位权 → 紧凑中文（"易位 白短/白长/黑短"）；无易位返回 "暂不能易位"。 */
export function castlingText(view) {
  const rights = String((view && view.castling) || "");
  const names = [];
  if (rights.includes("K")) names.push("白短");
  if (rights.includes("Q")) names.push("白长");
  if (rights.includes("k")) names.push("黑短");
  if (rights.includes("q")) names.push("黑长");
  return names.length ? `易位 ${names.join("/")}` : "暂不能易位";
}

/** 子力差文案：站在我的视角；观战按白方视角（白多/黑多）。 */
export function materialText(view, you) {
  const m = view && view.material && typeof view.material === "object" ? view.material : null;
  if (!m) return "";
  const w = Number.isFinite(+m.w) ? Math.trunc(+m.w) : 0;
  const b = Number.isFinite(+m.b) ? Math.trunc(+m.b) : 0;
  if (w === b) return "子力持平";
  if (you === "w" || you === "b") {
    const diff = you === "w" ? w - b : b - w;
    return diff > 0 ? `子力 +${diff}` : `子力 ${diff}`;
  }
  return w > b ? `白方多 ${w - b} 子` : `黑方多 ${b - w} 子`;
}

/** 终局结果文案（只读 view.result / view.over）。 */
export function resultText(view) {
  const result = view && view.result && typeof view.result === "object" ? view.result : null;
  if (!result) return view && view.over ? "对局结束" : "";
  const who = result.winner === "w" ? "白方胜" : result.winner === "b" ? "黑方胜" : "和棋";
  const how = result.text ? String(result.text) : "";
  return how ? `${who} · ${how}` : who;
}

/**
 * #board-meta 两行文案（固定高度：状态切换不推移棋盘）。
 * 第一行：执色 / 行棋方 / 回合数 / 子力差；第二行：将军 + 最后一手 + 易位权。
 */
export function metaText(view, you) {
  const over = !!(view && view.over);
  const turn = String((view && view.turn) || "");
  const round = Math.max(1, Math.trunc(Number(view && view.moveNumber) || 1));
  const parts = [];
  if (!over && view && view.check) parts.push("将军");
  const last = view && view.last;
  if (last && typeof last === "object") {
    const san = String(last.san || "").trim();
    const uci = String(last.uci || "").trim();
    const label = san || uci;
    if (label) parts.push(`最后 ${label}`);
  }
  if (!over) {
    const castling = castlingText(view);
    if (castling) parts.push(castling);
  }
  if (over) parts.push(resultText(view));
  return {
    youText: you === "w" ? "你执白" : you === "b" ? "你执黑" : "观战",
    turnText: over ? "对局结束" : turn === "w" ? "白方行棋" : turn === "b" ? "黑方行棋" : "等待开局",
    roundText: `第 ${round} 回合`,
    materialText: materialText(view, you),
    note: parts.join(" · ") || "开局，白方先行",
    check: !!(view && view.check),
    over,
  };
}

/** 读屏标签：盘面事实（执色/行棋方/合法着法数/被将/最后一手）。 */
export function boardAriaLabel(view, you) {
  const side = you === "w" ? "你执白" : you === "b" ? "你执黑" : "观战";
  const over = !!(view && view.over);
  const turn = String((view && view.turn) || "");
  const turnText = over ? "对局结束" : turn === "w" ? "轮到白方" : turn === "b" ? "轮到黑方" : "等待开局";
  const legal = legalMoves(view).length;
  const last = view && view.last && typeof view.last === "object"
    ? String(view.last.san || view.last.uci || "").trim()
    : "";
  const check = !over && view && view.check ? "，被将军" : "";
  const lastText = last ? `，最后一手 ${last}` : "";
  return `国际象棋棋盘，8×8，${side}，${turnText}，可走 ${legal} 步${check}${lastText}。方向键移动光标，回车选子或走子。`;
}

/* tests/chess.test.js — 国际象棋前端纯逻辑定向单测（node:test，零依赖、零 DOM）。
 *
 * 覆盖：
 * 1) 坐标：index 0 = a8、行 0 在最上、白方在底部；名字↔索引往返；
 * 2) view.board（FEN 顺序 64 字符）→ 棋子读取；脏值安全补空；
 * 3) view.legal（UCI 数组）→ 合法着法/落点/升变后缀，非法项丢弃，不补规则；
 * 4) 视角/闸门/终局；meta 两行文案（执色/行棋方/回合/子力/将军/易位/最后一手）；
 * 5) registry 目录式登记与封面候选；模块契约（kind/moveHint/mount）；
 * 6) 座位执色标签（国际象棋 seat 0=白方，读 labels）；
 * 7) 大厅流程：目录 supports_turn → 模式选择，封面走本游戏目录。
 *
 * Run: cd web && node --test
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  FILES,
  PIECE_NAMES,
  PROMO_ORDER,
  boardAriaLabel,
  boardChars,
  castlingText,
  checkSquareIndex,
  isMyTurn,
  isPlayable,
  isPromotion,
  lastMoveSquares,
  legalMoves,
  materialText,
  metaText,
  moveName,
  movesBetween,
  movesFrom,
  pieceAt,
  pointOf,
  promoSuffixes,
  resultText,
  squareIndex,
  squareName,
  youOf,
} from "../games/chess/logic.js";
import chess from "../games/chess/index.js";
import { ChessBoard } from "../games/chess/board.js";
import {
  DIR_MODULES,
  cardCoverCandidates,
  gameAssetPath,
  loadGameModule,
  moduleUrls,
} from "../games/registry.js";
import { seatDisplay, seatLabelOf, supportsLevels, supportsModes } from "../shared/mode.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OPEN_BOARD = "rnbqkbnrpppppppp" + ".".repeat(32) + "PPPPPPPPRNBQKBNR";
const OPEN_LEGAL = [
  "a2a3", "a2a4", "b2b3", "b2b4", "c2c3", "c2c4", "d2d3", "d2d4",
  "e2e3", "e2e4", "f2f3", "f2f4", "g2g3", "g2g4", "h2h3", "h2h4",
  "b1a3", "b1c3", "g1f3", "g1h3",
];

function openView(over = {}) {
  return {
    board: OPEN_BOARD,
    turn: "w",
    castling: "KQkq",
    ep: null,
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    plies: 0,
    moveNumber: 1,
    halfmove: 0,
    check: false,
    checkSquare: null,
    legal: OPEN_LEGAL,
    captured: { w: "", b: "" },
    material: { w: 39, b: 39 },
    over: false,
    you: "w",
    ...over,
  };
}

/* ---------------- 坐标 / 棋盘 ---------------- */

test("坐标：index 0=a8，行 0 在最上，h1=63；名字与索引往返一致", () => {
  assert.equal(FILES, "abcdefgh");
  assert.equal(squareName(0), "a8");
  assert.equal(squareName(7), "h8");
  assert.equal(squareName(8), "a7");
  assert.equal(squareName(36), "e4");
  assert.equal(squareName(52), "e2");
  assert.equal(squareName(63), "h1");
  assert.equal(squareIndex("a8"), 0);
  assert.equal(squareIndex("e4"), 36);
  assert.equal(squareIndex("h1"), 63);
  assert.equal(squareIndex("i9"), -1);
  assert.equal(squareIndex(""), -1);
  for (let i = 0; i < 64; i += 1) {
    assert.equal(squareIndex(squareName(i)), i, `往返失败: ${i}`);
  }
  assert.deepEqual(pointOf(0), { x: 0, y: 0 });
  assert.deepEqual(pointOf(36), { x: 4, y: 4 });
  assert.equal(pointOf(64), null);
});

test("棋盘读取：FEN 顺序 64 字符；脏值/缺字符补空，不解释规则", () => {
  const chars = boardChars(OPEN_BOARD);
  assert.equal(chars.length, 64);
  assert.equal(chars[0], "r");
  assert.equal(chars[4], "k");
  assert.equal(chars[60], "K");
  assert.equal(chars[56], "R");
  assert.equal(chars[63], "R");
  assert.equal(chars[36], ".");
  assert.deepEqual(pieceAt(OPEN_BOARD, 0), { code: "br", color: "b", type: "r" });
  assert.deepEqual(pieceAt(OPEN_BOARD, 60), { code: "wk", color: "w", type: "k" });
  assert.equal(pieceAt(OPEN_BOARD, 36), null);
  const dirty = boardChars("xxQ" + "!".repeat(70));
  assert.equal(dirty[2], "Q");
  assert.equal(dirty[3], ".");
  assert.equal(dirty.length, 64);
  // 白子大写、黑子小写；类型集合与素材文件一致
  assert.deepEqual(Object.keys(PIECE_NAMES).sort(), ["b", "k", "n", "p", "q", "r"]);
});

/* ---------------- 合法着法（唯一来源：view.legal） ---------------- */

test("legal 归一：UCI 解析、去重、非法项丢弃；升变后缀只取服务端确有的项", () => {
  const moves = legalMoves({ legal: ["e2e4", "E2E4", "e7e8q", "e7e8k", "zzzz", "e2e9", "e2e4"] });
  assert.deepEqual(moves.map((m) => m.uci), ["e2e4", "e7e8q"]);
  assert.deepEqual(moves[0], { uci: "e2e4", from: 52, to: 36, promo: "", fromName: "e2", toName: "e4" });
  assert.deepEqual(legalMoves({ legal: "nope" }), []);
  assert.equal(movesFrom({ legal: OPEN_LEGAL }, 52).length, 2, "e2 兵可走 e3/e4");
  assert.equal(movesBetween({ legal: OPEN_LEGAL }, 52, 36).length, 1);
  const promoView = { legal: ["a7a8n", "a7a8q", "a7a8r", "a7a8b", "a1a2"] };
  assert.equal(isPromotion(promoView, 8, 0), true);
  assert.deepEqual(promoSuffixes(promoView, 8, 0), ["q", "r", "b", "n"], "固定 q/r/b/n 顺序");
  assert.deepEqual(promoSuffixes({ legal: ["e7e8q"] }, 12, 4), ["q"]);
  assert.equal(moveName(52, 36), "e2e4");
  assert.equal(moveName(12, 4, "q"), "e7e8q");
  assert.equal(moveName(12, 4, "k"), "e7e8", "非法后缀不带出");
  assert.deepEqual(PROMO_ORDER, ["q", "r", "b", "n"]);
});

/* ---------------- 视角 / 闸门 ---------------- */

test("视角：view.you 优先（null=观战，定案不被座位号翻案）；缺字段回退座位", () => {
  assert.equal(youOf(openView(), { me: 0 }), "w");
  assert.equal(youOf(openView({ you: "b" }), { me: 0 }), "b", "显式 you 优先");
  assert.equal(youOf(openView({ you: null }), { me: 0 }), "", "观战不被 me 翻案");
  assert.equal(youOf({}, { me: 1 }), "b");
  assert.equal(youOf({}, {}), "");
  assert.equal(isMyTurn(openView(), "w"), true);
  assert.equal(isMyTurn(openView(), "b"), false);
});

test("落子闸门：本方回合 + 有合法着法 + 未终局 + 未在途；观战/终局不可走", () => {
  assert.equal(isPlayable(openView(), { you: "w", canAct: true, busy: false, over: false }), true);
  assert.equal(isPlayable(openView(), { you: "w", canAct: true, busy: true, over: false }), false);
  assert.equal(isPlayable(openView({ turn: "b" }), { you: "w", canAct: true }), false);
  assert.equal(isPlayable(openView(), { you: "", canAct: true }), false);
  assert.equal(isPlayable(openView({ over: true, legal: [] }), { you: "w", canAct: true }), false);
  assert.equal(isPlayable(openView({ legal: [] }), { you: "w", canAct: true }), false);
});

/* ---------------- 文案 ---------------- */

test("最后一手 / 被将格：只读 view.last 与 view.checkSquare", () => {
  assert.deepEqual(lastMoveSquares({ last: { from: 52, to: 36, uci: "e2e4", san: "e4" } }), { from: 52, to: 36 });
  assert.equal(lastMoveSquares({}), null);
  assert.equal(lastMoveSquares({ last: { from: -1, to: 3 } }), null);
  assert.equal(checkSquareIndex({ checkSquare: 60 }), 60);
  assert.equal(checkSquareIndex({ checkSquare: null }), -1);
  assert.equal(checkSquareIndex({}), -1);
});

test("易位权/子力差：中文文案，观战按白方视角", () => {
  assert.equal(castlingText({ castling: "KQkq" }), "易位 白短/白长/黑短/黑长");
  assert.equal(castlingText({ castling: "Kq" }), "易位 白短/黑长");
  assert.equal(castlingText({ castling: "" }), "暂不能易位");
  assert.equal(materialText({ material: { w: 39, b: 39 } }, "w"), "子力持平");
  assert.equal(materialText({ material: { w: 41, b: 39 } }, "w"), "子力 +2");
  assert.equal(materialText({ material: { w: 37, b: 39 } }, "w"), "子力 -2");
  assert.equal(materialText({ material: { w: 41, b: 39 } }, ""), "白方多 2 子");
  assert.equal(materialText({ material: { w: 37, b: 40 } }, ""), "黑方多 3 子");
});

test("结果文案：winner + 中文原因；仅 over 无 result 时给「对局结束」", () => {
  assert.equal(resultText({ over: true, result: { winner: "w", text: "将死" } }), "白方胜 · 将死");
  assert.equal(resultText({ over: true, result: { winner: "b", text: "将死" } }), "黑方胜 · 将死");
  assert.equal(resultText({ over: true, result: { winner: "draw", text: "逼和" } }), "和棋 · 逼和");
  assert.equal(resultText({ over: true }), "对局结束");
  assert.equal(resultText({}), "");
});

test("信息条：两行固定内容（执色/行棋方/回合/子力 + 将军/最后一手/易位）", () => {
  const info = metaText(openView(), "w");
  assert.equal(info.youText, "你执白");
  assert.equal(info.turnText, "白方行棋");
  assert.equal(info.roundText, "第 1 回合");
  assert.equal(info.materialText, "子力持平");
  assert.match(info.note, /易位/);
  assert.equal(info.check, false);

  const check = metaText(
    openView({
      check: true,
      checkSquare: 60,
      last: { from: 12, to: 12, uci: "e7e2", san: "Re2+" },
      material: { w: 0, b: 5 },
      moveNumber: 30,
    }),
    "w"
  );
  assert.equal(check.check, true);
  assert.match(check.note, /将军/);
  assert.match(check.note, /最后 Re2\+/);
  assert.equal(check.materialText, "子力 -5");
  assert.equal(check.roundText, "第 30 回合");

  const over = metaText(
    openView({ over: true, legal: [], check: true, result: { winner: "b", text: "将死" } }),
    "w"
  );
  assert.equal(over.over, true);
  assert.equal(over.turnText, "对局结束");
  assert.match(over.note, /黑方胜 · 将死/);
  assert.equal(metaText(openView({ you: null }), "").youText, "观战");
});

test("读屏标签：执色/行棋方/合法步数/被将/最后一手，不含内部字段", () => {
  const label = boardAriaLabel(openView(), "w");
  assert.match(label, /国际象棋棋盘/);
  assert.match(label, /你执白/);
  assert.match(label, /轮到白方/);
  assert.match(label, /可走 20 步/);
  assert.match(label, /方向键移动光标/);
  const check = boardAriaLabel(openView({ check: true, last: { from: 52, to: 36, san: "e4" } }), "");
  assert.match(check, /观战/);
  assert.match(check, /被将军/);
  assert.match(check, /最后一手 e4/);
  assert.doesNotMatch(check, /history/);
});

/* ---------------- 注册表 / 模块契约 ---------------- */

test("模块契约：目录式模块与五子棋/黑白棋同形（kind/moveHint/mount）", () => {
  assert.equal(chess.kind, "chess");
  assert.equal(typeof chess.mount, "function");
  assert.ok(chess.moveHint.includes("e2e4"));
  assert.ok(chess.moveHint.includes("e7e8q"), "提示里保留文本升变写法");
  assert.doesNotMatch(chess.moveHint, /AI|artificial|bot/i);
});

test("registry：chess 走目录模块，封面读 games/chess/assets/card-chess.png", async () => {
  assert.ok(DIR_MODULES.has("chess"));
  assert.equal(moduleUrls("chess")[0], new URL("../games/chess/index.js", import.meta.url).href);
  assert.equal(cardCoverCandidates("chess")[0], "./games/chess/assets/card-chess.png?v=c1");
  assert.equal(gameAssetPath("chess", "wk.png"), "./games/chess/assets/wk.png");
  const mod = await loadGameModule("chess");
  assert.equal(mod.default.kind, "chess");
});

test("大厅流程：目录声明 supports_turn 时 chess 出模式选择，封面走本游戏目录", () => {
  assert.equal(supportsModes({ kind: "chess", supports_turn: true }), true, "chess 目录支持回合驱动");
  assert.deepEqual(cardCoverCandidates("chess"), [
    "./games/chess/assets/card-chess.png?v=c1",
    "./games/chess/assets/card-chess.svg?v=c1",
    "./assets/card-chess.png",
  ]);
});

/* ---------------- 座位执色标签 ---------------- */

test("座位执色：国际象棋 seat 0=白方；labels 缺失才回落传统棋色", () => {
  assert.equal(seatLabelOf(["白方", "黑方"], 0), "白方");
  assert.equal(seatLabelOf(["白方", "黑方"], 1), "黑方");
  assert.equal(seatLabelOf([], 0), "黑方");
  assert.equal(seatLabelOf([], 1), "白方");
  assert.equal(seatLabelOf([], 2), "座位 3");
  // 名字缺席时才用 labels；服务端真实名字仍然优先
  assert.equal(seatDisplay({ kind: "human", name: "" }, 0, false, ["白方", "黑方"]), "白方");
  assert.equal(seatDisplay({ kind: "human", name: "" }, 0, false, ["黑", "白"]), "黑方");
  assert.equal(seatDisplay({ kind: "human", name: "" }, 1, false, ["黑", "白"]), "白方");
  assert.equal(seatDisplay({ kind: "human", name: "阿空" }, 0, false, ["白方", "黑方"]), "阿空");
  assert.equal(seatDisplay({ kind: "bot", name: "" }, 1, true, ["白方", "黑方"]), "陪练");
});

/* ---------------- 能力数据路径（§6.3） ---------------- */

test("等级行数据路径：读 MatchView.supports_levels；旧后端按 kind 保守回落", () => {
  assert.equal(supportsLevels({ kind: "chess", supports_levels: true }), true);
  assert.equal(supportsLevels({ kind: "chess", supports_levels: false }), false);
  assert.equal(supportsLevels({ kind: "doudizhu", supports_levels: false }), false);
  assert.equal(supportsLevels({ kind: "gomoku" }), true, "旧后端缺字段仍显示三档");
  assert.equal(supportsLevels({ kind: "reversi" }), true);
  assert.equal(supportsLevels({ kind: "doudizhu" }), false);
  assert.equal(supportsLevels(null), false);
});

test("match.js 不再写死棋色/种类：等级读 supports_levels，座位读 match.labels", (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // This source contract reads the PR5 match UI; the PR3 minimal compat stack
  // intentionally omits shared/match-render.js. The final stack runs it.
  if (!fs.existsSync(path.resolve(root, "shared/match-render.js"))) {
    t.skip("shared/match-render.js is not part of this PR stack");
    return;
  }
  const src = fs.readFileSync(path.resolve(root, "match.js"), "utf8");
  assert.match(src, /supportsLevels\(match\)/, "等级行走能力声明");
  assert.doesNotMatch(src, /LEVEL_KINDS\.has\(String\(match\.kind/, "不得再按 kind 硬编码");
  assert.match(src, /seatLabelOf\(match\.labels/, "座位执色读本局 labels");
  assert.doesNotMatch(src, /match\.me === 0 \? "黑方" : "白方"/, "不得写死 seat0=黑方");
});

/* ---------------- Keyboard: modifier keys and no-cursor Enter ---------------- */

function fakeBoard(over = {}) {
  return {
    _promo: null,
    typed: "",
    cursor: null,
    selected: null,
    view: openView({ last: { from: 52, to: 36, uci: "e2e4", san: "e4" } }),
    _raf: 0,
    activated: null,
    aria: 0,
    renders: 0,
    _interactive() { return true; },
    _activate(index) { this.activated = index; },
    _setTyped(value) { this.typed = value; },
    _syncData() {},
    _syncAria() { this.aria += 1; },
    _render() { this.renders += 1; },
    _clearSelection() { this.selected = null; this.typed = ""; },
    ...over,
  };
}

function keyEvent(key, mods = {}) {
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...mods,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

function press(board, event) {
  ChessBoard.prototype._onKey.call(board, event);
  return event;
}

test("键盘：Ctrl/Cmd/Alt 组合键不拦截浏览器快捷键，也不写入棋步", () => {
  for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    const board = fakeBoard();
    for (const key of ["c", "f", "a", "ArrowLeft"]) {
      const e = press(board, keyEvent(key, mods));
      assert.equal(e.defaultPrevented, false, `${Object.keys(mods)[0]}+${key} 不应 preventDefault`);
      assert.equal(board.typed, "", "组合键不进入 e2e4 缓冲区");
      assert.equal(board.activated, null, "组合键不落子");
    }
  }
  // Plain text input still works without modifiers.
  const plain = fakeBoard();
  const e = press(plain, keyEvent("e"));
  assert.equal(e.defaultPrevented, true);
  assert.equal(plain.typed, "e");
});

test("键盘：无可见光标时 Enter 只放置光标，不提交隐藏落点", () => {
  const board = fakeBoard();
  const e = press(board, keyEvent("Enter"));
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(board.cursor, { x: 4, y: 4 }, "光标落在最后一手落点 e4");
  assert.equal(board.activated, null, "本次按键不调用 _activate");
  assert.equal(board.aria, 1, "同步读屏光标位置");
  assert.equal(board.renders, 1, "重绘虚线光标");

  const noLast = fakeBoard({ view: openView() });
  press(noLast, keyEvent(" "));
  assert.deepEqual(noLast.cursor, { x: 3, y: 3 }, "没有最后一手时用方向键同样的默认格");
  assert.equal(noLast.activated, null);

  // An existing cursor keeps the original activation behavior.
  const withCursor = fakeBoard({ cursor: { x: 1, y: 2 } });
  press(withCursor, keyEvent("Enter"));
  assert.equal(withCursor.activated, 17);
});

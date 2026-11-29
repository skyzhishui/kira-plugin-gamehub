/* seat-mark.test.js — 座位身份小标与牌类座位卡的显示契约（node:test，零依赖）。
 *
 * 两件事：
 * 1) 身份小标按棋种分流：牌类（UNO/斗地主）用牌形小标，五子棋/黑白棋/
 *    国际象棋保持黑白子，飞行棋保持色标；
 * 2) 牌类座位卡与斗地主同一显示模式：头像在左 + 剩余张数角标——两人局
 *    UNO 也必须有张数，绝不能退回纯色小标。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { seatMarkClass } from "../shared/mode.js";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 座位卡片渲染核心已抽到 shared/match-render.js（本地对局与在线房间共用）。
const matchSrc = fs.readFileSync(path.resolve(WEB_ROOT, "shared/match-render.js"), "utf8");

/** 取 [startMarker, endMarker) 之间的源码片段（endMarker 必须出现在其后）。 */
function sliceBetween(src, startMarker, endMarker) {
  const i = src.indexOf(startMarker);
  assert.ok(i >= 0, `缺少 ${startMarker}`);
  const j = src.indexOf(endMarker, i);
  assert.ok(j > i, `缺少 ${endMarker}`);
  return src.slice(i, j);
}

test("UNO 两人局座位用牌形小标，不回落成五子棋黑白子", () => {
  const uno = { kind: "uno", labels: ["1号位", "2号位"] };
  assert.equal(seatMarkClass(uno, 0), "card-ic");
  assert.equal(seatMarkClass(uno, 1), "card-ic");
});

test("斗地主座位同样用牌形小标", () => {
  assert.equal(seatMarkClass({ kind: "doudizhu" }, 0), "card-ic");
  assert.equal(seatMarkClass({ kind: "doudizhu" }, 2), "card-ic");
});

test("五子棋/黑白棋/国际象棋保持黑白子，飞行棋保持色标", () => {
  assert.equal(seatMarkClass({ kind: "gomoku", labels: ["黑方", "白方"] }, 0), "stone-ic s1");
  assert.equal(seatMarkClass({ kind: "reversi", labels: ["黑方", "白方"] }, 1), "stone-ic s2");
  assert.equal(seatMarkClass({ kind: "chess", labels: ["白方", "黑方"] }, 0), "stone-ic s2");
  assert.equal(seatMarkClass({ kind: "aeroplane", labels: ["粉", "蓝"] }, 1), "stone-ic c-blue");
});

test("未知/缺省棋种保留旧兜底（按座位序号黑白）", () => {
  assert.equal(seatMarkClass({}, 0), "stone-ic s1");
  assert.equal(seatMarkClass(null, 1), "stone-ic s2");
});

test("牌类座位卡：两人局 UNO 与斗地主同款头像 + 剩余张数角标", () => {
  const seats = sliceBetween(matchSrc, "function seats(match) {", "function status(match) {");
  // 头像槽 + 张数角标必须对牌类两人局同样生效（不只三人桌）。
  assert.match(seats, /if \(three \|\| cardGame\) \{\s*\n\s*const wrap = el\("span", "seat-av-wrap"\)/);
  assert.match(seats, /const count = seatCountOf\(match, i\)/, "必须取公开张数");
  assert.match(seats, /dz-count-badge/, "张数用角标压在头像上");
  assert.match(seats, /seats-card/, "两人局牌类需要独立的座位卡类名");
  // 牌类两人局的头像已进头像槽，尾部不得再挂第二张头像。
  assert.match(seats, /if \(!three && !cardGame && identity === "nori"\)/);
});

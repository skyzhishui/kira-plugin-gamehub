/* seat-mark.test.js — 玩家名身份小标按棋种分流（node:test，零依赖）。
 *
 * 回归：UNO 两人局没有三席头像分支，曾直接套 seatStoneClass 回落成五子棋的
 * 黑白子。牌类座位必须用牌形小标；五子棋/黑白棋/国际象棋/飞行棋保持原色标。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { seatMarkClass } from "../shared/mode.js";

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

/* tests/cardtable-fit-motion.test.js — 牌桌「填满槽位 + 出牌动效」的定向单测。
 *
 * 这里只测纯逻辑与 CSS 契约（真实浏览器几何/动效由
 * tests/chrome-cardtable-fit.mjs、tests/chrome-cardtable-motion.mjs 覆盖）：
 * 1) UNO：顶牌没换（抽牌/不出/重复帧）不产事件；换牌才产事件，并带上出牌座位；
 *    同一手重复渲染的事件签名一致，调用方因此不会重播；
 * 2) 斗地主：桌面这一手没变（过牌/重复帧）不产签名变化；换手才变；
 * 3) CSS：牌桌不再自带内滚动，且有「桌面填满槽位 / 容器高度分档」规则。
 *
 * Run: cd web && node --test tests/cardtable-fit-motion.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const { playEventOf } = await import("../games/uno/table.js");
const { trickSigOf } = await import("../games/doudizhu/table.js");

const unoView = (over = {}) => ({
  players: 2, current: 0, direction: 1, phase: "play",
  top: { card: "G7", color: "G" },
  discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }],
  counts: [8, 7], hand: [], drawn: null, legal: [], myTurn: true, you: 0,
  challenge: null, pendingDraw: 0, winner: null, lastMove: null,
  ...over,
});

const dzView = (over = {}) => ({
  phase: "play", handNo: 1, turn: 0, trick: null, recent: [],
  counts: [17, 17, 17], hand: [], moves: [], ...over,
});

/* ---------------- UNO 差值 ---------------- */

test("UNO：首帧（没有上一帧）不产生出牌事件", () => {
  assert.equal(playEventOf(null, unoView()), null);
  assert.equal(playEventOf(undefined, unoView()), null);
});

test("UNO：顶牌没换（抽牌 / 不出 / 同一帧重复推送）不产生事件", () => {
  const a = unoView();
  const b = unoView({ counts: [9, 7], lastMove: "第 1 席抽 1 张" });
  assert.equal(playEventOf(a, b), null, "抽牌不该播落桌动效");
  assert.equal(playEventOf(a, unoView()), null, "同一帧重复推送不该重播");
});

test("UNO：顶牌换了才产生事件，座位取「上一帧轮到的人」，签名稳定", () => {
  const prev = unoView({ current: 1 });
  const next = unoView({
    current: 0, top: { card: "Y9", color: "Y" }, counts: [8, 6],
    discardTop: [{ card: "R5", color: "R" }, { card: "G7", color: "G" }, { card: "Y9", color: "Y" }],
  });
  const first = playEventOf(prev, next);
  assert.ok(first, "换牌必须有事件");
  assert.equal(first.actor, 1, "出牌人是上一帧的当前座位");
  assert.equal(first.card.id, "Y9");
  const again = playEventOf(prev, next);
  assert.equal(again.sig, first.sig, "同一手重复渲染签名一致 → 调用方不重播");
});

test("UNO：终局后不再产生出牌事件", () => {
  const prev = unoView({ phase: "over" });
  const next = unoView({ top: { card: "Y9", color: "Y" } });
  assert.equal(playEventOf(prev, next), null);
});

/* ---------------- 斗地主差值 ---------------- */

test("斗地主：桌面这一手没变 → 签名不变（过牌 / 重复帧不重播）", () => {
  const trick = { seat: 1, cards: ["S5", "H6"], name: "对 5", n: 2 };
  const a = dzView({ trick });
  const b = dzView({ trick, recent: [{ seat: 2, cards: [], name: "过" }] });
  assert.equal(trickSigOf(a), trickSigOf(b), "过牌不该改变桌面签名");
  assert.equal(trickSigOf(dzView()), "", "空桌面没有签名");
});

test("斗地主：换手（座位/牌/局号任一变化）→ 签名变化", () => {
  const a = dzView({ trick: { seat: 1, cards: ["S5", "H6"], name: "对 5", n: 2 } });
  const b = dzView({ trick: { seat: 2, cards: ["S7", "H7"], name: "对 7", n: 2 } });
  const c = dzView({ handNo: 2, trick: { seat: 1, cards: ["S5", "H6"], name: "对 5", n: 2 } });
  assert.notEqual(trickSigOf(a), trickSigOf(b));
  assert.notEqual(trickSigOf(a), trickSigOf(c), "换局后同牌面也要算新的一手");
});

/* ---------------- CSS 契约 ---------------- */

test("UNO 牌桌：不再内滚（overflow hidden），桌面有填满槽位与分档规则", () => {
  const css = read("games/uno/table.css");
  const tableRule = css.slice(css.indexOf(".uno-table {"), css.indexOf(".uno-table::before"));
  assert.match(tableRule, /overflow:\s*hidden/, "牌桌必须 overflow:hidden（不内滚）");
  assert.doesNotMatch(tableRule, /overflow-y:\s*auto/, "不再用 overflow-y:auto");
  assert.doesNotMatch(tableRule, /scrollbar-width/, "不再声明内滚动条样式");
  assert.match(css, /\.board-shell\.uno-shell\s*\{[^}]*container-type:\s*size/, "桌面槽位要做高度容器");
  assert.match(css, /@container \(max-height: 620px\)/, "900px 级高度分档");
  assert.match(css, /@container \(max-height: 470px\)/, "800px 级高度分档");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, "减少动效必须被尊重");
});

test("斗地主牌桌：桌面填满槽位，槽位高度分档，手牌不被裁", () => {
  const css = read("games/doudizhu/table.css");
  assert.match(css, /\.board-shell\.dz-shell\s*\{[^}]*container-type:\s*size/, "桌面槽位要做高度容器");
  assert.match(css, /\.board-shell\.dz-shell \.dz-table\s*\{[^}]*overflow:\s*hidden/, "牌桌自己不滚");
  assert.match(css, /\.board-shell\.dz-shell \.dz-felt\s*\{[^}]*flex:\s*1 1 auto/, "毡面吸收剩余高度");
  assert.match(css, /@container \(max-height: 620px\)/, "900px 级高度分档");
  assert.match(css, /@container \(max-height: 470px\)/, "800px 级高度分档");
});

test("出牌动效：两个牌桌共用 120–220ms 的短动效并尊重减少动效", async () => {
  for (const rel of ["games/uno/play-anim.js", "games/doudizhu/play-anim.js"]) {
    const src = read(rel);
    const duration = Number(src.match(/const DURATION = (\d+);/)?.[1]);
    assert.ok(duration >= 120 && duration <= 220, `${rel}: DURATION=${duration} 不在 120–220ms`);
    assert.match(src, /prefers-reduced-motion:\s*reduce/, `${rel}: 必须检查 prefers-reduced-motion`);
    assert.match(src, /transform:/, `${rel}: 只用 transform/opacity，不触发布局`);
  }
});
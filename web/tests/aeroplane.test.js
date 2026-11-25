/* aeroplane.test.js — 飞行棋前端纯逻辑 + 座位预设载荷（node:test，零依赖）。
 *
 * 覆盖四块：
 * 1) 目录 seat_presets：身份校验 / 默认项 / {host} 与搭档称呼渲染；开局载荷统一
 *    { kind, players, mode_options:{preset}, options }（不重复推导 seat_drivers）；
 * 2) 2 席驱动全席对齐（含 human）与旧两项数组兼容；coach 预设可代下；
 *    重开从 view.takeoff 恢复公开规则选项；
 * 3) 棋盘几何：52 格环道、起飞/跑道/飞线/旋转；
 * 4) 阶段门控（roll/choose/busy/over/delegated）与战报文案；注册表分发与封面。
 *
 * Run: cd web && node --test
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  LOOP_CELLS,
  actionsOf,
  cell,
  choiceTag,
  flyLine,
  hangar,
  positions,
  rollGroups,
  rotate,
  rotationOf,
  statusText,
} from "../games/aeroplane/logic.js";
import {
  createMatchPayload,
  delegateAction,
  isCoachMatch,
  restartPayload,
  seatDriverOf,
  seatPresetsOf,
  setHostAgentName,
  seatStoneClass,
  stoneClass,
} from "../shared/mode.js";
import { GAME_NAMES } from "../shared/matches.js";
import { cardCoverCandidates, loadGameModule } from "../games/registry.js";

setHostAgentName("阿岚");

const presets = [
  { id: "duel_turn", label: "与{host}对战", players: 2, seat_drivers: ["human", "turn"], nori_seat: 1, nori_role: "player" },
  { id: "duel_agent", label: "{host}支招 · 搭档上桌", players: 2, seat_drivers: ["human", "agent"], nori_seat: null, nori_role: "coach" },
  { id: "trio", label: "三人同桌", players: 3, seat_drivers: ["human", "turn", "agent"], nori_seat: 1, nori_role: "player" },
  { id: "four", label: "四人同桌", players: 4, seat_drivers: ["human", "turn", "agent", "bot"], nori_seat: 1, nori_role: "player", default: true },
];

test("catalog supplies preset identity, seat drivers, and default without a game whitelist", () => {
  const choices = seatPresetsOf(
    { seat_presets: [...presets, { id: "bad", players: 4, seat_drivers: ["human"] }, { id: " ", players: 2, seat_drivers: ["human", "turn"] }] },
    "nori",
  );
  assert.deepEqual(choices.map((p) => p.preset.id), ["duel_turn", "duel_agent", "trio", "four"]);
  assert.match(choices[0].label, /阿岚/);
  assert.match(choices[1].label, /阿岚支招/);
  assert.equal(choices.find((p) => p.default).preset.id, "four");
  assert.deepEqual(seatPresetsOf({}, "nori"), [], "旧目录没有 seat_presets 时返回空数组");

  const payload = createMatchPayload("aeroplane", { preset: choices[3].preset, options: { takeoff: "56" } });
  assert.deepEqual(payload, { kind: "aeroplane", players: 4, options: { takeoff: "56" }, mode_options: { preset: "four" } });
  assert.deepEqual(
    createMatchPayload("aeroplane", { preset: choices[2].preset }),
    { kind: "aeroplane", players: 3, mode_options: { preset: "trio" } },
    "人数由预设计划补齐；没有任何公开选项时不写 options",
  );
});

test("two-seat aligned drivers cover every seat and legacy non-human arrays still read", () => {
  for (const schema of [undefined, 2]) {
    const match = { mode_options: { schema, seat_drivers: ["human", "turn"] } };
    assert.equal(seatDriverOf(match, 0), "human");
    assert.equal(seatDriverOf(match, 1), "turn");
  }
  const coachSeats = { mode_options: { schema: 2, seat_drivers: ["human", "agent"] } };
  assert.equal(seatDriverOf(coachSeats, 1), "agent");
  const legacy = { mode_options: { seat_drivers: ["turn", "agent"] } };
  assert.equal(seatDriverOf(legacy, 1), "turn");
  assert.equal(seatDriverOf(legacy, 2), "agent");

  const { seat_drivers, nori_seat, nori_role } = presets[1];
  const coach = {
    kind: "aeroplane",
    seats: [{ kind: "human" }, { kind: "ai" }],
    mode_options: { schema: 2, preset: "duel_agent", seat_drivers, nori_seat, nori_role, delegation: true },
    options: { takeoff: "6" },
    view: { takeoff: [5, 6] },
  };
  assert.equal(isCoachMatch(coach), true);
  assert.equal(seatDriverOf(coach, 1), "agent");
  const expected = { kind: "aeroplane", players: 2, options: { takeoff: "56" }, mode_options: { preset: "duel_agent" } };
  assert.deepEqual(restartPayload(coach), expected, "重开沿用 preset 与 view.takeoff（观战同样可读）");
  assert.deepEqual(
    restartPayload({ ...coach, options: { takeoff: "56" }, view: { takeoff: [6] } }),
    { ...expected, options: { takeoff: "6" } },
    "view.takeoff 是公开真相：以它为准恢复起飞点数",
  );
  assert.deepEqual(delegateAction(true), { type: "delegate", delegated: true });
});

test("geometry: all 52 distinct loop squares; starts, runway, fly lines and rotation agree", () => {
  assert.equal(new Set(LOOP_CELLS.map((p) => p.join())).size, 52);
  for (let c = 0; c < 4; c++) {
    assert.deepEqual(cell(c, 0), rotate([5, 14], c));
    assert.deepEqual(cell(c, 1), rotate([6, 14], c));
    assert.deepEqual(cell(c, 52), rotate([7, 14], c));
    assert.deepEqual(cell(c, 53), rotate([7, 13], c));
    assert.deepEqual(cell(c, 58), rotate([7, 8], c));
    assert.deepEqual(cell(c, 59), rotate([6, 8], c));
    assert.deepEqual(flyLine(c), [[6, 5], [8, 5]].map((p) => rotate(p, c)));
    assert.deepEqual(rotate(hangar(c), rotationOf({ colours: [0, c], you: 1 })), [2, 12]);
  }
  const layout = positions({
    colours: [0, 2],
    you: 1,
    players: [{ seat: 1, colour: 2, planes: [{ n: 1, progress: 0 }, { n: 2, progress: 0 }, { n: 3, progress: 59 }] }],
  });
  assert.equal(layout.pieces[0].r, .29);
  assert.notDeepEqual(layout.pieces[0].p, layout.pieces[1].p);
  assert.equal(layout.done.length, 1);
});

test("phase/seat/busy/delegation gate actions; tags and reports follow public events", () => {
  const match = { me: 0, view: { you: 0, toMove: 0, phase: "roll" } };
  const ready = { canAct: true };
  assert.equal(actionsOf(match, ready).rolling, true);
  for (const flag of ["busy", "over", "delegated"]) assert.equal(actionsOf(match, { ...ready, [flag]: true }).rolling, false);
  assert.equal(actionsOf({ ...match, me: null }, ready).rolling, false);
  assert.equal(actionsOf({ ...match, view: { ...match.view, toMove: 1 } }, ready).rolling, false);
  const action = { move: "move 1", jump: 4, fly: 32, captures: [{ seat: 1 }], home: true, bounce: true };
  Object.assign(match.view, {
    phase: "choose",
    roll: 6,
    choices: [action],
    events: [{ k: "roll", seat: 0, value: 6 }, { k: "move", plane: 1, to: 59 }, { k: "fly" }],
  });
  assert.deepEqual(actionsOf(match, ready), { rolling: false, choices: [action] });
  assert.match(statusText(match), /掷出 6.*1 个合法动作/);
  assert.equal(choiceTag(action), "跳·飞·撞·到家·反弹");
  assert.equal(choiceTag({ ...action, sentBack: true }), "回机场");
  assert.deepEqual(rollGroups(match), [{ seat: 0, lines: ["你掷出 6", "1 号到家 · 飞棋"] }]);
});

test("registry dispatches the aeroplane directory, cover and display name", async () => {
  assert.match(cardCoverCandidates("aeroplane")[0], /games\/aeroplane\/assets\/card-aeroplane\.png\?v=a2$/);
  assert.equal((await loadGameModule("aeroplane")).default.kind, "aeroplane");
  assert.equal(GAME_NAMES.aeroplane, "飞行棋");
});

test("座位色标按棋色名取专用色（粉/蓝/金/紫），黑白棋色与兜底保持不变", () => {
  assert.deepEqual(
    ["粉", "蓝", "金", "紫"].map((_, i) => stoneClass(["粉", "蓝", "金", "紫"], i)),
    ["c-pink", "c-blue", "c-gold", "c-violet"],
  );
  assert.equal(stoneClass(["粉", "金"], 1), "c-gold", "双人非连续色按 label 取色，不看 seat 序号");
  assert.equal(stoneClass(["黑方", "白方"], 0), "s1", "国际象棋黑方不变");
  assert.equal(stoneClass(["黑方", "白方"], 1), "s2", "国际象棋白方不变");
  assert.equal(stoneClass([], 0), "s1", "缺 label 仍按旧兜底");
  assert.equal(stoneClass(["马", "车"], 1, "s9"), "s9", "未知色名走调用方兜底");
});

test("座位色标入口：飞行棋按 view.players[].colour 取色，labels 缺失或旧文案都不影响", () => {
  const aero = { kind: "aeroplane", view: { players: [{ colour: 3 }, { colour: 0 }, { colour: 2 }, { colour: 1 }] } };
  assert.deepEqual([0, 1, 2, 3].map((i) => seatStoneClass(aero, i)), ["c-violet", "c-pink", "c-gold", "c-blue"]);
  assert.equal(
    seatStoneClass({ kind: "aeroplane", labels: ["墨", "朱"], view: { players: [{ colour: 0 }, { colour: 2 }] } }, 1),
    "c-gold",
    "旧 label 不覆盖棋色索引",
  );
  assert.equal(seatStoneClass({ kind: "chess", labels: ["黑方", "白方"], view: { players: [] } }, 1), "s2", "国际象棋仍按黑白");
  assert.equal(seatStoneClass({}, 0), "s1", "无 match 时保留旧兜底");
});

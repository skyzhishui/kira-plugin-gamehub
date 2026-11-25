import assert from "node:assert/strict";
import test from "node:test";
import { HOME, cell } from "../games/aeroplane/logic.js";
import { addedEvents, animateDie, animatePiece, planeMotion } from "../games/aeroplane/motion.js";

const roll = { k: "roll", seat: 0, value: 5 };
const launch = { k: "launch", seat: 0, plane: 1 };
const view = { colours: [0, 2], you: 0 };
const plane = (progress, r = .4, seat = 0) => ({
  seat, n: 1, p: cell(view.colours[seat], progress), r, colour: view.colours[seat],
});

test("only unseen events animate when a turn rolls into prev", () => {
  const before = { turn: 1, events: [roll] };
  assert.deepEqual(addedEvents(null, before), []);
  assert.deepEqual(addedEvents(before, before), []);
  assert.deepEqual(addedEvents(before, { turn: 1, events: [roll, launch] }), [launch]);
  assert.deepEqual(addedEvents(before, { turn: 2, prev: { events: [roll, launch] }, events: [roll] }), [launch, roll]);
});

test("movement follows the track and server-reported jumps and shortcuts", () => {
  const steps = [
    { k: "move", seat: 0, plane: 1, from: 16, to: 18 },
    { k: "jump", seat: 0, plane: 1, to: 20 },
    { k: "fly", seat: 0, plane: 1, to: 32 },
  ];
  const motion = planeMotion([plane(16)], [plane(32)], steps, view);
  assert.deepEqual(motion.get("0:1").points, [16, 17, 18, 20, 32].map((p) => cell(0, p)));
});

test("bounce, capture and launch end at the authoritative positions", () => {
  const move = { k: "move", seat: 0, plane: 1, from: 56, to: 57, bounce: true };
  const before = [plane(56), plane(20, .4, 1)];
  const after = [plane(57), plane(-1, .52, 1)];
  const motion = planeMotion(before, after, [move], view);
  assert.deepEqual(motion.get("0:1").points, [56, 57, 58, HOME, 58, 57].map((p) => cell(0, p)));
  assert.deepEqual(motion.get("1:1").points, [before[1].p, after[1].p]);
  assert.deepEqual(planeMotion([plane(-1, .52)], [plane(0)], [launch], view).get("0:1").points, [cell(0, -1), cell(0, 0)]);
  assert.equal(planeMotion(after, after, [], view).size, 0);
});

test("piece animation starts at the old location and resolves at the rendered destination", () => {
  const target = plane(0);
  const [motion] = planeMotion([plane(-1, .52)], [target], [launch], view).values();
  const calls = [];
  const node = { style: {}, animate: (...args) => calls.push(args) };
  animatePiece(node, target, motion);
  assert.notEqual(calls[0][0][0].transform, calls[0][0].at(-1).transform);
  assert.equal(calls[0][0].at(-1).transform, "translate(0px, 0px) scale(1)");
  animateDie(node, true);
  animateDie(node, false);
  assert.equal(calls[1][1].iterations, Infinity);
  assert.equal(calls[2][0].at(-1).transform, "none");
});

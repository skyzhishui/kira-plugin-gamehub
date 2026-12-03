import { HOME, cell, rotate, rotationOf } from "./logic.js?v=3";

const planeId = ({ seat, n }) => `${seat}:${n}`;

/* A finished turn moves its event list into prev; its existing events are not new. */
export function addedEvents(before, after) {
  if (!before || after.turn < before.turn) return [];
  const seen = before.events?.length ?? 0;
  if (after.turn === before.turn) return (after.events ?? []).slice(seen);
  if (after.turn === before.turn + 1) {
    return [...(after.prev?.events ?? []).slice(seen), ...(after.events ?? [])];
  }
  return [...(after.prev?.events ?? []), ...(after.events ?? [])];
}

export function planeMotion(before, after, events, view) {
  const earlier = new Map(before.map((p) => [planeId(p), p]));
  const turn = rotationOf(view);
  return new Map(after.flatMap((p) => {
    const key = planeId(p), from = earlier.get(key);
    if (!from || (from.p[0] === p.p[0] && from.p[1] === p.p[1] && from.r === p.r)) return [];
    const steps = events.filter((e) => e.seat === p.seat && e.plane === p.n);
    const captured = events.some((e) => e.k === "capture" && e.victims?.some((v) => v.seat === p.seat && v.planes.includes(p.n)));
    const at = (progress) => rotate(cell(p.colour, progress, p.n), turn);
    const route = [from.p];
    // Follow the confirmed track, then the reported jump/shortcut. For batched
    // snapshots with several moves by this plane, show just the end-to-end change.
    const moves = steps.filter((e) => ["move", "launch", "sentBack"].includes(e.k));
    if (!captured && moves.length === 1 && moves[0].k === "move") {
      const move = moves[0];
      if (Number.isInteger(move.from) && Number.isInteger(move.to) && move.from >= 0 && move.to <= HOME) {
        const end = move.bounce ? HOME : move.to;
        for (let i = move.from + 1; i <= end; i++) route.push(at(i));
        if (move.bounce) for (let i = HOME - 1; i >= move.to; i--) route.push(at(i));
      }
      for (const e of steps) if (e.k === "jump" || e.k === "fly") route.push(at(e.to));
    }
    route.push(p.p);
    const points = route.filter(([x, y], i) => !i || x !== route[i - 1][0] || y !== route[i - 1][1]);
    return [[key, { from, points: points.length === 1 ? [from.p, p.p] : points }]];
  }));
}

export function allowMotion() {
  return !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function animatePiece(node, piece, motion) {
  if (!motion) return;
  const { points, from } = motion;
  const [x, y] = piece.p;
  const frames = points.map(([px, py], i) => {
    const scale = i === 0 ? from.r / piece.r : 1;
    return { transform: `translate(${px - x}px, ${py - y}px) scale(${scale})` };
  });
  node.animate?.(frames, {
    duration: Math.min(520, 210 + 42 * (points.length - 2)),
    easing: points.length > 2 ? "linear" : "cubic-bezier(.2,.65,.3,1)",
  });
}

export function animateDie(node, pending) {
  node.style.transformOrigin = "7px 7px";
  node.animate?.(pending ? [
    { transform: "rotate(-13deg) scale(.94)" },
    { transform: "rotate(15deg) scale(1.07)" },
  ] : [
    { transform: "translateY(-.35px) rotate(-28deg) scale(.82)" },
    { transform: "translateY(-.16px) rotate(15deg) scale(1.14)", offset: .64 },
    { transform: "rotate(-5deg) scale(.97)", offset: .84 },
    { transform: "none" },
  ], pending ? { duration: 115, iterations: Infinity, direction: "alternate", easing: "ease-in-out" }
    : { duration: 310, easing: "ease-out" });
}

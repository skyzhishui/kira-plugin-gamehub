/* 15×15 lattice, ported from rain-go packages/engine/src/games/aeroplane-board.ts. */
export const LOOP = 52;
export const HOME = 59;
export const COLOURS = [0, 1, 2, 3];
/* 棋色口径与引擎 COLOUR_ZH 同一套：0 粉 / 1 蓝 / 2 金 / 3 紫。 */
export const COLOUR_LABELS = ["粉", "蓝", "金", "紫"];
/* 棋盘与信息条共用的棋色主题：hi→mid→lo 做棋子渐变，ink 是数字/机头用色，
 * outline 是数字描边，line 是棋子深描边，soft 是机场底盘的浅色块，
 * ch 用来派生跑道与底格的低透明度薄染。 */
export const COLOUR_THEME = [
  { ch: "240 80 140", hi: "#ffc6dc", mid: "#f04b8f", lo: "#bd1f5c", soft: "#f9d7e4", ink: "#ffffff", outline: "#8f1246", line: "#9d1249" },
  { ch: "47 143 232", hi: "#a8dcff", mid: "#2f8fe8", lo: "#12579b", soft: "#d6ebfd", ink: "#ffffff", outline: "#0b4278", line: "#0c4a86" },
  { ch: "240 169 30", hi: "#ffe6a1", mid: "#f0a91e", lo: "#a86900", soft: "#fcf1d4", ink: "#3a2800", outline: "#fff6dd", line: "#8a5300" },
  { ch: "138 92 240", hi: "#dcc6ff", mid: "#8a5cf0", lo: "#552aa8", soft: "#e9dcfb", ink: "#ffffff", outline: "#3d1a80", line: "#4a1f9e" },
];
/* 同格多架飞机时按四角散开。0.22 仍是格子内偏移，但比旧版 0.17 在 320px
 * 棋盘上多留约 2px 间隙；真正的精确选择仍以编号按钮/键盘为准（见 stackedChoices）。 */
export const OFFSETS = [[-.22, -.22], [.22, .22], [.22, -.22], [-.22, .22]];
export function rotate([x, y], turns) {
  for (let i = 0; i < ((turns % 4) + 4) % 4; i++) [x, y] = [14 - y, x];
  return [x, y];
}
const SEGMENT = [
  ...Array.from({ length: 6 }, (_, i) => [6, 14 - i]),
  ...Array.from({ length: 6 }, (_, i) => [5 - i, 8]), [0, 7],
];
export const LOOP_CELLS = COLOURS.flatMap((k) => SEGMENT.map((p) => rotate(p, k)));
export const squareColour = (g) => (g + 1) % 4;
export const hangar = (c) => rotate([2, 12], c);
export const HANGAR_HALF = 2.35;
export const hangarSpot = (c, n) => rotate([2 + (n % 2 ? -1.05 : 1.05), 12 + (n <= 2 ? -1.05 : 1.05)], c);
export const startCell = (c) => rotate([5, 14], c);
export const columnCell = (c, step) => rotate([7, 14 - step], c);
export const doneCell = (c) => rotate([6, 8], c);
export function cell(c, progress, plane = 1) {
  if (progress < 0) return hangarSpot(c, plane);
  if (progress === 0) return startCell(c);
  if (progress <= LOOP) return LOOP_CELLS[(13 * c + progress - 1) % LOOP];
  return progress < HOME ? columnCell(c, progress - LOOP) : doneCell(c);
}
export const flyLine = (c) => [cell(c, 20), cell(c, 32)];
export const rotationOf = (v) => -(v.colours[v.you ?? 0] ?? 0);
export function playerName(match, seat) {
  const v = match.view;
  return seat === v.you ? "你" : match.seats?.[seat]?.name || v.players?.[seat]?.label || `座位 ${seat + 1}`;
}

export function actionsOf(match, { canAct = false, busy = false, over = false, delegated = false } = {}) {
  const v = match?.view;
  const mine = Number.isInteger(match?.me) && match.me >= 0 && match.me === v?.you && v.you === v.toMove;
  const allow = mine && canAct && !busy && !over && !delegated;
  return {
    rolling: allow && v.phase === "roll",
    choices: allow && v.phase === "choose" ? (v.choices ?? []) : [],
  };
}
export function choiceTag(c) {
  if (c.sentBack) return "回机场";
  return [c.jump != null && "跳", c.fly != null && "飞", c.captures?.length && "撞", c.home && "到家", c.bounce && "反弹"].filter(Boolean).join("·");
}
export function choiceLabel(c) {
  const tag = choiceTag(c);
  return `${c.plane} 号${c.kind === "launch" && !c.sentBack ? "起飞" : "飞机"}${tag ? ` · ${tag}` : ""}`;
}
export function statusText(match, { over, delegated, hostName } = {}) {
  const v = match.view;
  if (over || v.phase === "over") return "对局结束";
  const mine = Number.isInteger(match.me) && match.me === v.you && v.you === v.toMove;
  if (mine && delegated) return `${hostName || "主助手"}代下中…`;
  const who = playerName(match, v.toMove);
  if (v.phase === "choose") {
    const pick = v.sixes === 3 ? " · 选一架飞机回机场" : " · 选飞机";
    return `${mine ? "" : who}掷出 ${v.roll}${mine ? `${pick}（${v.choices?.length ?? 0} 个合法动作）` : " · 选飞机"}`;
  }
  if (v.sixes > 0) return `${mine ? "" : who}掷出 6 · 再掷一次`;
  const prevPass = v.prev?.events?.find((e) => e.k === "pass");
  return `${mine ? "到你掷骰" : `等${who}掷骰`}${prevPass && v.roll != null ? ` · ${playerName(match, prevPass.seat)}掷 ${v.roll} 没法走` : ""}`;
}
export function rollGroups(match) {
  const v = match.view;
  const groups = [];
  for (const e of [...(v.prev?.events ?? []), ...(v.events ?? [])]) {
    if (e.k === "roll" || !groups.length) groups.push({ seat: e.seat, lines: [] });
    const { lines } = groups[groups.length - 1];
    switch (e.k) {
      case "roll": lines.push(`${playerName(match, e.seat)}掷出 ${e.value}`); break;
      case "launch": lines.push(`${e.plane} 号起飞`); break;
      case "move": lines.push(`${e.plane} 号${e.to === HOME ? "到家" : e.bounce ? "反弹" : e.to > LOOP && e.from <= LOOP ? "进跑道" : "前进"}`); break;
      case "jump": case "fly": {
        const tag = e.k === "jump" ? "跳子" : "飞棋";
        if (lines.length) lines[lines.length - 1] += ` · ${tag}`;
        else lines.push(tag);
        break;
      }
      case "capture": lines.push(`撞回${(e.victims ?? []).map((x) => `${playerName(match, x.seat)} ${x.planes.join("、")} 号`).join("、")}`); break;
      case "sentBack": lines.push(`三个 6 · ${e.plane} 号回机场`); break;
      case "pass": lines.push(e.again ? "没法走 · 再掷" : "没有飞机能动"); break;
    }
  }
  return groups;
}

export function positions(v) {
  const T = (p) => rotate(p, rotationOf(v));
  const pieces = [], done = [], stacks = new Map();
  for (const { seat, colour, planes } of v.players) {
    let nDone = 0;
    for (const { n, progress } of planes) {
      const p = T(cell(colour, progress, n));
      const piece = { seat, colour, n, p, base: p, r: progress < 0 ? .52 : .4, stackSize: 1, stackKey: null };
      if (progress === HOME) {
        const offset = OFFSETS[nDone++ % 4];
        done.push({ ...piece, p: p.map((x, i) => x + offset[i] * 1.1), r: .17 });
      } else {
        pieces.push(piece);
        if (progress < 0) continue;
        const key = `${colour}|${p.join(",")}`;
        if (!stacks.has(key)) stacks.set(key, []);
        stacks.get(key).push(piece);
      }
    }
  }
  for (const [key, group] of stacks) if (group.length > 1) {
    group.forEach((pc, i) => {
      pc.stackSize = group.length;
      pc.stackKey = key;
      pc.stackIndex = i;
      pc.p = pc.p.map((x, j) => x + OFFSETS[i % 4][j]);
      pc.r = .29;
    });
  }
  return { pieces, done };
}

/* 可选的叠机：返回当前选择里落在同一格的多架飞机（按棋色+格子聚合）。
 * UI 用它给出「同格 N 架，请用编号按钮精确选择」的明确路径；
 * 棋盘仍然是最近命中，编号按钮与键盘才是精确选择。 */
export function stackedChoices(v, choices) {
  if (!Array.isArray(choices) || !choices.length) return { max: 0, moves: new Set() };
  const byPlane = new Map(positions(v).pieces.filter((p) => p.seat === v.toMove).map((p) => [p.n, p]));
  const stacks = new Map();
  const moves = new Set();
  for (const c of choices) {
    const pc = byPlane.get(c.plane);
    if (!pc || pc.stackSize < 2) continue;
    moves.add(c.move);
    stacks.set(pc.stackKey, (stacks.get(pc.stackKey) ?? 0) + 1);
  }
  return { max: stacks.size ? Math.max(...stacks.values()) : 0, moves };
}

/* SVG adaptation of rain-go apps/web/src/games/aeroplane/index.tsx. */
import {
  COLOURS, COLOUR_THEME, LOOP_CELLS, HANGAR_HALF, cell, choiceTag, columnCell, flyLine, hangar,
  hangarSpot, playerName, positions, rollGroups, rotate, rotationOf, squareColour, startCell,
} from "./logic.js?v=3";
import { addedEvents, allowMotion, animateDie, animatePiece, planeMotion } from "./motion.js?v=2";

const NS = "http://www.w3.org/2000/svg";
const ACCENT = "#a8433f";
const LINE = "rgb(20 20 20 / 0.42)";
/* 棋盘底图（1:1，800×800）：只做装饰，交互与坐标仍由 SVG 几何决定。
 * 相对页面路径解析（match.html / board.html 都在 web 根），不依赖模块地址。 */
const ART_URL = "./games/aeroplane/assets/board-aeroplane.png";
/* 底图色彩较满：格子用同色系的浅色块压住底图，让环道/跑道先被读到。
 * 棋色口径改为鲜明的 粉 / 蓝 / 金 / 紫（与引擎 COLOUR_ZH、信息条同一套）：
 * 棋子用高饱和渐变打底，加白色外圈 + 深色描边脱离浅冰蓝/粉/奶白/淡紫底图；
 * 数字再压一圈反色描边，浅色与深色主题下都读得清。 */
const TONES = COLOUR_THEME.map(({ soft, ch }) => [soft, `rgb(${ch} / 0.42)`, soft]);
const START_TINTS = COLOUR_THEME.map(({ lo }) => lo);
const HANGAR = COLOUR_THEME.map(({ soft }) => soft);
const GRADIENTS = COLOUR_THEME.map(({ hi, mid, lo }) => [hi, mid, lo]);
/* 手绘俯视飞机剪影（机头、后掠翼、平尾都在；1×1 归一化，按棋子半径缩放）。
 * 机身留出足够宽度，1–4 号数字压在中段也不会越出剪影。 */
const PLANE_PATH = "M0 -0.52 C0.07 -0.52 0.11 -0.46 0.11 -0.36 L0.14 -0.02 L0.49 0.1 L0.49 0.17 L0.16 0.2 L0.14 0.32 L0.24 0.36 L0.24 0.44 L0.1 0.43 L0.05 0.52 Q0 0.55 -0.05 0.52 L-0.1 0.43 L-0.24 0.44 L-0.24 0.36 L-0.14 0.32 L-0.16 0.2 L-0.49 0.17 L-0.49 0.1 L-0.14 -0.02 L-0.11 -0.36 C-0.11 -0.46 -0.07 -0.52 0 -0.52 Z";
const PIPS = [[], [[0, 0]], [[-1, -1], [1, 1]], [[-1, -1], [0, 0], [1, 1]],
  [[-1, -1], [1, -1], [-1, 1], [1, 1]], [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]],
  [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]]];
const CORNERS = [[-.7, 8.5], [-.7, -.7], [8.5, -.7], [8.5, 8.5]];
let nextBoard = 0;

/* 叠机编号徽标：同格多架可选时，在格子上方扇形铺开数字呼出标记。
 * 徽标本身也是点击目标，给手指一个不依赖 9px 机身间距的精确入口；
 * 编号按钮与键盘仍是另一条等价路径。 */
function stackBadgeSpot(pc) {
  const angle = (-90 + (pc.stackIndex - (pc.stackSize - 1) / 2) * 58) * Math.PI / 180;
  return [pc.base[0] + Math.cos(angle) * 1.18, pc.base[1] + Math.sin(angle) * 1.18];
}

function node(parent, tag, attrs = {}, value) {
  const n = document.createElementNS(NS, tag);
  for (const [key, val] of Object.entries(attrs)) if (val != null) n.setAttribute(key, String(val));
  if (value != null) n.textContent = value;
  if (parent) parent.appendChild(n);
  return n;
}
const circle = (parent, [cx, cy], r, attrs) => node(parent, "circle", { cx, cy, r, ...attrs });
const rect = (parent, [cx, cy], size, rx, attrs) => node(parent, "rect", { x: cx - size / 2, y: cy - size / 2, width: size, height: size, rx, ...attrs });
const text = (parent, [x, y], value, attrs) => node(parent, "text", { x, y, "text-anchor": "middle", "dominant-baseline": "middle", ...attrs }, value);
const shorten = (s, max) => Array.from(s).length > max ? Array.from(s).slice(0, max - 1).join("") + "…" : s;
/* 起飞格与航线上的小飞机：落在深色起飞圆盘上用白机头；直接压在底图航线上时
 * 用棋色描边 + 白圈，避免浅冰蓝/奶白底图吃掉白色轮廓。 */
const glyph = (p, a, b, size, c, onArt = false) => {
  const theme = COLOUR_THEME[c];
  const attrs = {
    d: PLANE_PATH,
    transform: `translate(${a.join(" ")}) rotate(${Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI + 90}) scale(${size})`,
    fill: onArt ? theme.line : "#ffffff",
    "fill-opacity": onArt ? .92 : .96,
  };
  if (onArt) Object.assign(attrs, { stroke: "#ffffffe6", "stroke-width": .12, "paint-order": "stroke", "stroke-linejoin": "round" });
  return node(p, "path", attrs);
};

function square(parent, p, c, column = false, opacity = 1) {
  const [fill, stroke, faint] = TONES[c];
  const g = node(parent, "g", { opacity, "data-aero-cell": column ? "runway" : "loop" });
  rect(g, p, column ? .756 : .84, .16, { fill: column ? faint : fill, stroke, "stroke-width": .03 });
  if (c === 1) circle(g, p, .075, { fill: "#ffffffbf" });
  if (c === 3) circle(g, p, .22, { fill: "none", stroke: `rgb(${COLOUR_THEME[3].ch} / 0.55)`, "stroke-width": .05 });
}

export function makeBoard(host, submit) {
  const id = `aero-${++nextBoard}`;
  const svg = node(host, "svg", {
    viewBox: "-.7 -.7 15.4 15.4", role: "img", "aria-label": "飞行棋棋盘", class: "aero-board",
  });
  svg.style.cssText = "display:block;width:100%;height:100%;min-width:0;touch-action:manipulation;user-select:none;font-family:serif";
  const defs = node(svg, "defs");
  GRADIENTS.forEach((stops, i) => {
    const g = node(defs, "radialGradient", { id: `${id}-${i}`, cx: "35%", cy: "30%", r: "80%" });
    stops.forEach((colour, j) => node(g, "stop", { offset: [0, .6, 1][j], "stop-color": colour }));
  });
  const shadow = node(defs, "filter", { id: `${id}-shadow`, x: "-50%", y: "-50%", width: "200%", height: "200%" });
  node(shadow, "feDropShadow", { dx: 0, dy: .05, stdDeviation: .05, "flood-opacity": .24 });
  // 圆角裁切只作用于底图：方形 PNG 的四个角跟随页面圆角，避免变成硬边方块。
  const frame = node(defs, "clipPath", { id: `${id}-frame` });
  node(frame, "rect", { x: -.7, y: -.7, width: 15.4, height: 15.4, rx: .55 });
  // 浅色兜底板：底图加载失败时棋盘仍有可读底色；加载成功后完全被底图覆盖。
  rect(node(svg, "g", { "aria-hidden": "true" }), [7, 7], 15.4, .55, { fill: "#e9f2fb" });
  node(svg, "image", {
    href: ART_URL, x: -.7, y: -.7, width: 15.4, height: 15.4,
    preserveAspectRatio: "xMidYMid meet", "pointer-events": "none",
    "clip-path": `url(#${id}-frame)`, "aria-hidden": "true", class: "aero-art",
  });
  // 极淡的雾面：压低底图花色，让可交互的环道/跑道与棋子先被读到。
  const frost = node(svg, "g", { "aria-hidden": "true", class: "aero-frost" });
  rect(frost, [7, 7], 15.4, .55, { fill: "#f2f9ff", opacity: .18, "pointer-events": "none" });
  const backdrop = node(svg, "g"), dieLayer = node(svg, "g");
  const pieceLayer = node(svg, "g", { filter: `url(#${id}-shadow)` });
  const overlayLayer = node(svg, "g");
  const pieceNodes = new Map();
  let state, overlayState, dieFace, die, shaking = false, shakeTimer;
  let targets = [], fallback, prevView = null, currentPieces = [], prevPieces = [];
  function locate(event) {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    let distance = .8, move;
    for (const { at, move: action } of targets) {
      const d = Math.hypot(p.x - at[0], p.y - at[1]);
      if (d < distance) { distance = d; move = action; }
    }
    if (!move && fallback && Math.abs(p.x - fallback.at[0]) <= HANGAR_HALF && Math.abs(p.y - fallback.at[1]) <= HANGAR_HALF) move = fallback.move;
    return move;
  }
  svg.addEventListener("click", (e) => { const move = locate(e); if (move) submit(move); });
  svg.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") svg.style.cursor = locate(e) ? "pointer" : ""; });
  svg.addEventListener("pointerleave", () => { svg.style.cursor = ""; });

  /* 棋子结构：anchor(只写最终坐标) → flight(动效层) → inner(基础缩放与飞机画)。
   * 动画只碰 flight，anchor 与 inner 互不覆盖；WAAPI 的 translate 用的是 SVG 用户单位。 */
  function paintPlane(inner, colour, r, n) {
    const theme = COLOUR_THEME[colour] ?? COLOUR_THEME[0];
    inner.setAttribute("transform", `scale(${r * 1.95})`);
    inner.replaceChildren();
    // 白色外描边先把飞机剪影从浅色底图上「剪」出来，再压棋色渐变与深色边。
    node(inner, "path", { d: PLANE_PATH, fill: "#ffffff", stroke: "#ffffff", "stroke-width": .085, "stroke-linejoin": "round" });
    node(inner, "path", { d: PLANE_PATH, fill: `url(#${id}-${colour})`, stroke: theme.line, "stroke-width": .03, "stroke-linejoin": "round" });
    if (n != null) text(inner, [0, .06], n, {
      fill: theme.ink, "font-size": .46, "font-weight": 700,
      stroke: theme.outline, "stroke-opacity": .92, "stroke-width": .05, "paint-order": "stroke",
    });
  }

  function makePiece(key) {
    const anchor = node(pieceLayer, "g", { "data-aero-plane": key });
    const flight = node(anchor, "g", { "data-aero-flight": "" });
    flight.style.transformOrigin = "0 0";
    return { anchor, flight, inner: node(flight, "g"), sig: "" };
  }

  function placePiece(key, pc) {
    let entry = pieceNodes.get(key);
    if (!entry) { entry = makePiece(key); pieceNodes.set(key, entry); }
    const n = pc.done ? null : pc.n;
    entry.anchor.setAttribute("transform", `translate(${pc.p[0]} ${pc.p[1]})`);
    const sig = `${pc.colour}|${pc.r}|${n}`;
    if (entry.sig !== sig) { entry.sig = sig; paintPlane(entry.inner, pc.colour, pc.r, n); }
    return entry;
  }

  function updatePieces(pieces, events, v) {
    // 只给真正换位的棋子起动画；busy/同位置刷新不重建飞机层，也不会掐断在飞的动画。
    const motion = allowMotion() && prevView ? planeMotion(prevPieces, pieces, events, v) : null;
    const seen = new Set();
    for (const pc of pieces) {
      const key = `${pc.seat}:${pc.n}`;
      seen.add(key);
      const entry = placePiece(key, pc);
      const m = motion?.get(key);
      if (m) {
        entry.flight.getAnimations?.().forEach((a) => a.cancel());
        animatePiece(entry.flight, pc, m);
      }
    }
    for (const [key, entry] of [...pieceNodes]) if (!seen.has(key)) { entry.anchor.remove(); pieceNodes.delete(key); }
    prevPieces = pieces;
  }

  function ghost(parent, at, r, colour, n) {
    const g = node(parent, "g", { transform: `translate(${at[0]} ${at[1]})`, opacity: .38 });
    paintPlane(node(g, "g"), colour, r, n);
  }

  function renderOverlay(v, choices, T) {
    overlayLayer.replaceChildren();
    const colour = v.colours[v.toMove];
    const pieceOf = (seat, n) => currentPieces.find((p) => p.seat === seat && p.n === n);
    for (const c of choices) {
      const pc = pieceOf(v.toMove, c.plane);
      if (pc) {
        circle(overlayLayer, pc.p, pc.r + .12, {
          fill: "#a8433f1a", stroke: ACCENT, "stroke-width": .055, "data-choice": c.move,
          ...(pc.stackSize > 1 ? { "data-choice-stack": pc.stackSize } : {}),
        });
        if (pc.stackSize > 1) {
          const at = stackBadgeSpot(pc);
          node(overlayLayer, "line", {
            x1: pc.p[0], y1: pc.p[1], x2: at[0], y2: at[1],
            stroke: ACCENT, "stroke-width": .035, "stroke-dasharray": ".08 .07", "data-choice-leader": c.move,
          });
          circle(overlayLayer, at, .34, {
            fill: "#fffffff2", stroke: ACCENT, "stroke-width": .05, "data-choice-badge": c.move,
          });
          text(overlayLayer, at, c.plane, { fill: "#8f2c29", "font-size": .38, "font-weight": 700, "data-choice-badge-label": c.move });
        }
      }
    }
    const last = v.last && (pieceOf(v.last.seat, v.last.plane)
      ?? currentPieces.find((p) => p.done && p.seat === v.last.seat && p.n === v.last.plane));
    if (last) circle(overlayLayer, last.p, last.r + .12, { fill: "none", stroke: COLOUR_THEME[last.colour].line, "stroke-width": .04, "data-last-plane": last.n });
    for (const c of choices) {
      const at = T(cell(colour, c.to, c.plane));
      if (!c.captures?.length) ghost(overlayLayer, at, .36, colour, c.plane);
      circle(overlayLayer, at, .44, { fill: "none", stroke: ACCENT, "stroke-width": .045, "stroke-dasharray": ".1 .08", "data-ghost": c.move });
      const tag = choiceTag(c);
      if (tag) text(overlayLayer, [at[0], Math.max(.05, at[1] - .62)], tag, { fill: ACCENT, "font-size": .34, stroke: "#ffffffd9", "stroke-width": .08, "paint-order": "stroke" });
    }
  }

  function ensureDie(v) {
    if (die) return die;
    die = node(dieLayer, "g", { "data-aero-die": v.roll ?? "", "data-rolling": "false" });
    return die;
  }

  function drawFace(v, rolling) {
    ensureDie(v);
    die.setAttribute("data-aero-die", v.roll ?? "");
    die.setAttribute("data-rolling", String(!!rolling));
    die.replaceChildren();
    rect(die, [7, 7], 1.12, .22, { fill: "#fffffff2", stroke: rolling ? ACCENT : "#fff", "stroke-width": rolling ? .06 : .035, filter: `url(#${id}-shadow)` });
    if (v.roll) (PIPS[v.roll] ?? []).forEach(([dx, dy]) => circle(die, [7 + dx * .29, 7 + dy * .29], .09, { fill: v.roll === 1 ? ACCENT : "#111" }));
    else text(die, [7, 7.02], "掷", { fill: "#454545", "font-size": .42 });
  }

  function stopShake() {
    if (!shaking) return;
    shaking = false;
    clearTimeout(shakeTimer);
    die?.getAnimations?.().forEach((a) => a.cancel());
  }

  function updateDie(v, rolling, pendingRoll, events) {
    ensureDie(v);
    const sig = `${v.roll ?? ""}|${rolling ? 1 : 0}`;
    if (events.some((e) => e.k === "roll")) {
      // 真实点数已确认：停掉本地翻滚，显示真点数并落定。
      stopShake();
      dieFace = sig;
      drawFace(v, rolling);
      die.getAnimations?.().forEach((a) => a.cancel());
      if (allowMotion()) animateDie(die, false);
      return;
    }
    if (pendingRoll) {
      if (dieFace == null) { dieFace = sig; drawFace(v, rolling); }
      if (!shaking) {
        shaking = true;
        if (allowMotion()) {
          animateDie(die, true);
          shakeTimer = setTimeout(stopShake, 8000);
        }
      }
      return;
    }
    stopShake();
    if (dieFace !== sig) { dieFace = sig; drawFace(v, rolling); }
  }

  function renderBackdrop(match, v, T, turn) {
    backdrop.replaceChildren();
    // 底图已是整块棋盘：不再铺近不透明灰底，只保留极淡的内描边把棋桌收进画面。
    rect(backdrop, [7, 7], 15, .55, { fill: "none", stroke: "#ffffff40", "stroke-width": .025 });
    const groups = rollGroups(match);
    for (const c of COLOURS) {
      const at = T(hangar(c)), seat = v.colours.indexOf(c), active = seat >= 0;
      const current = active && seat === v.toMove && v.phase !== "over";
      const name = active ? playerName(match, seat) : "";
      rect(backdrop, at, HANGAR_HALF * 2, .7, {
        fill: active ? HANGAR[c] : "#ffffff1a",
        stroke: current ? ACCENT : active ? `rgb(${COLOUR_THEME[c].ch} / 0.55)` : "#ffffffcc",
        "stroke-width": current ? .06 : .04, "stroke-dasharray": active ? null : ".18 .14", "data-hangar": c,
      });
      if (active) {
        for (const n of [1, 2, 3, 4]) circle(backdrop, T(hangarSpot(c, n)), .6, { fill: "#ffffff33", stroke: LINE, "stroke-width": .02 });
        // 停机坪角标永远是玩家名；掷骰/走子战况放到信息条的「最近战报」，
        // 不再用「你掷出 4」之类的事件文案顶替四席的名字。
        text(backdrop, at, shorten(name || "", 10), {
          fill: current ? "#1a1a1a" : "#494949", "font-size": .44, stroke: "#ffffff99", "stroke-width": .06,
          "paint-order": "stroke", "data-hangar-label": c,
        });
      }
      const start = T(startCell(c));
      const g = node(backdrop, "g", { opacity: active ? 1 : .45 });
      circle(g, start, .4, { fill: START_TINTS[c], stroke: "#ffffffb3", "stroke-width": .03 });
      glyph(g, start, T(cell(c, 1)), .5, c);
    }
    LOOP_CELLS.forEach((p, i) => square(backdrop, T(p), squareColour(i)));
    for (const c of COLOURS) {
      const active = v.colours.includes(c);
      for (let step = 1; step <= 6; step++) square(backdrop, T(columnCell(c, step)), c, true, active ? 1 : .5);
      const [a, b] = flyLine(c).map(T);
      const g = node(backdrop, "g", { opacity: active ? 1 : .35 });
      node(g, "line", { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: LINE, "stroke-width": .045, "stroke-dasharray": ".12 .1", "stroke-linecap": "round" });
      glyph(g, a, b, .46, c, true);
    }
    const corner = [1, 3, 2, 0].find((q) => !v.colours.includes((q - turn + 4) % 4));
    if (corner != null) {
      const [x, y] = CORNERS[corner];
      const lines = groups.slice(-2).reverse().flatMap(({ lines }, i) => lines.map((line) => ({ line, recent: i === 0 })));
      lines.slice(0, 6).forEach(({ line, recent }, i) => text(backdrop, [x + .45, y + 1.1 + i * .63], shorten(line, 11), {
        "text-anchor": "start", "font-size": .48, fill: recent ? "#1a1a1a" : "#555",
        stroke: "#ffffffd9", "stroke-width": .14, "paint-order": "stroke",
      }));
    }
  }

  return {
    update(match, { rolling = false, choices = [], pendingRoll = false } = {}) {
      const v = match.view;
      const turn = rotationOf(v), T = (p) => rotate(p, turn);
      const events = addedEvents(prevView, v);
      const viewKey = JSON.stringify([v, match.seats]);
      if (viewKey !== state) {
        state = viewKey;
        svg.setAttribute("data-rotation", String((turn + 4) % 4));
        svg.style.cursor = "";
        renderBackdrop(match, v, T, turn);
        const { pieces, done } = positions(v);
        currentPieces = [...pieces, ...done.map((pc) => ({ ...pc, done: true }))];
        updatePieces(currentPieces, events, v);
        prevView = v;
      }
      const colour = v.colours[v.toMove];
      targets = rolling ? [{ at: [7, 7], move: "roll" }] : [];
      fallback = null;
      for (const c of choices) {
        const pc = currentPieces.find((p) => p.seat === v.toMove && p.n === c.plane);
        if (pc) {
          targets.push({ at: pc.p, move: c.move });
          if (pc.stackSize > 1) targets.push({ at: stackBadgeSpot(pc), move: c.move });
        }
        targets.push({ at: T(cell(colour, c.to, c.plane)), move: c.move });
      }
      const launch = choices.find((c) => c.kind === "launch");
      if (launch) fallback = { at: T(hangar(colour)), move: launch.move };
      const overlayKey = JSON.stringify([v, choices]);
      if (overlayKey !== overlayState) {
        overlayState = overlayKey;
        renderOverlay(v, choices, T);
      }
      updateDie(v, rolling, pendingRoll, events);
    },
    destroy() {
      stopShake();
      clearTimeout(shakeTimer);
      for (const entry of pieceNodes.values()) entry.flight.getAnimations?.().forEach((a) => a.cancel());
      die?.getAnimations?.().forEach((a) => a.cancel());
      svg.remove();
    },
  };
}

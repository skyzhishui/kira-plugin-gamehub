/* games/chess/board.js — 国际象棋 canvas 棋盘（诺里主题 · 8×8 玻璃盘）。
 *
 * 纪律沿用 games/reversi/board.js（shared/board.js 同源）：
 * - devicePixelRatio 正确缩放；ResizeObserver 驱动重绘；绘制空间 = 画布内容盒
 * - 合法落点完全来自服务端 view.legal（UCI 字符串）；本文件不实现任何规则，
 *   不推算将军/易位/升变，只按服务端给的两格拼动作字符串
 * - 交互：先点己方棋子（有合法着法的格子才可选中），再点落点；升变弹选择器
 *   （默认后，q/r/b/n 只取服务端确有的后缀），也可在棋盘上直接键入 e7e8n
 * - 键盘：方向键移动光标，回车/空格选子或走子，Esc 取消；面板打开时焦点在
 *   选项上，左右键切换，回车确认，Esc 关闭并把焦点还给棋盘
 * - 最后一手描边、被将的王呼吸高亮、选中格与落点提示；动效只在 canvas 内，
 *   prefers-reduced-motion 全部退化为静态绘制
 * - 棋子图来自 assets/{w,b}{p,n,b,r,q,k}.png；图未就绪时用文字棋子占位，
 *   加载完成自动重绘（不改变布局、不阻塞交互）
 *
 * 可测性接缝（只读 DOM 属性，不承载状态机）：canvas.dataset 暴露
 * kind/turn/plies/legal/legalCount/you/over/canPlay/selected/targets/last/
 * check/checkSquare/promo/typed/geom。
 */

import {
  PROMO_NAMES,
  PROMO_ORDER,
  PIECE_NAMES,
  boardAriaLabel,
  boardChars,
  checkSquareIndex,
  isPlayable,
  lastMoveSquares,
  legalMoves,
  moveName,
  movesBetween,
  movesFrom,
  pieceAt,
  pointOf,
  promoSuffixes,
  squareName,
} from "./logic.js";

const MOVE_MS = 190;
const TAU = Math.PI * 2;
const GLYPHS = {
  w: { p: "♙", n: "♘", b: "♗", r: "♖", q: "♕", k: "♔" },
  b: { p: "♟", n: "♞", b: "♝", r: "♜", q: "♛", k: "♚" },
};

function cssVar(canvas, name, fallback) {
  // 主题变量定义在 :root / html[data-theme]。首次 mount 或换席后重建时
  // canvas 可能还没插入 DOM，getComputedStyle(canvas) 读不到继承变量，
  // 会回退到浅色，看起来像“换席位换皮肤”。始终从 documentElement 读。
  try {
    const doc = (canvas && canvas.ownerDocument) || (typeof document === "undefined" ? null : document);
    if (doc) {
      const v = getComputedStyle(doc.documentElement).getPropertyValue(name).trim();
      if (v) return v;
    }
  } catch { /* detached / 无 DOM 环境：走 fallback */ }
  try {
    return getComputedStyle(canvas).getPropertyValue(name).trim() || fallback;
  } catch {
    return fallback;
  }
}

function motionReduced() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

export class ChessBoard {
  /** host: 容器元素（棋盘取其短边）；onPlace({x, y, move})；onTip(text) */
  constructor(host, { onPlace, onTip } = {}) {
    this.host = host;
    this.onPlace = typeof onPlace === "function" ? onPlace : () => {};
    this.onTip = typeof onTip === "function" ? onTip : () => {};
    this.canvas = document.createElement("canvas");
    this.canvas.className = "board-canvas ch-board";
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute(
      "aria-keyshortcuts",
      "ArrowUp ArrowDown ArrowLeft ArrowRight Enter Space Escape"
    );
    this.canvas.setAttribute("aria-label", "国际象棋棋盘");
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");

    this.view = null;
    this.opts = { canPlay: false, you: "", over: false };
    this.moves = [];
    this.selected = null;
    this.typed = "";
    this.side = 0;
    this.dpr = 1;
    this.geom = null;
    this.hover = null;
    this.cursor = null;
    this._anim = null; // { t0, from, to, code }
    this._raf = 0;
    this.destroyed = false;
    this._reduced = motionReduced();
    this._imgs = new Map();
    this._imgsReady = 0;
    this._promo = null; // { from, to, suffixes, panel, buttons, defaultIndex }

    this._step = this._step.bind(this);
    this._onMove = this._onMove.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._onDown = this._onDown.bind(this);
    this._onClick = this._onClick.bind(this);
    this._onKey = this._onKey.bind(this);

    this._ro = new ResizeObserver(() => this._fit());
    this._ro.observe(host);

    this.canvas.addEventListener("pointermove", this._onMove);
    this.canvas.addEventListener("pointerleave", this._onLeave);
    this.canvas.addEventListener("pointerdown", this._onDown);
    this.canvas.addEventListener("click", this._onClick);
    this.canvas.addEventListener("keydown", this._onKey);

    this._preloadPieces();
    // 首次尺寸测量放到下一帧：构造时宿主可能尚未布局（clientWidth=0 会让棋盘不出现）
    this._fitPending = requestAnimationFrame(() => {
      this._fitPending = 0;
      this._fit();
    });

    try {
      this._mq = window.matchMedia("(prefers-reduced-motion: reduce)");
      this._mqHandler = () => {
        this._reduced = this._mq.matches;
        if (this._reduced) {
          this._anim = null;
          this.canvas.dataset.animating = "0";
          if (this._raf) cancelAnimationFrame(this._raf);
          this._raf = 0;
        }
        this._render(performance.now());
        if (this._needsFrames(performance.now())) this._ensureLoop();
      };
      if (typeof this._mq.addEventListener === "function") {
        this._mq.addEventListener("change", this._mqHandler);
      } else if (typeof this._mq.addListener === "function") {
        this._mq.addListener(this._mqHandler);
      }
    } catch {
      this._mq = null;
    }
  }

  /** 棋子图：加载完成自动重绘；缺失时用文字棋子兜底（不阻塞布局）。 */
  _assetUrl(code) {
    try {
      return new URL(`./assets/${code}.png`, import.meta.url).href;
    } catch {
      return "";
    }
  }

  _preloadPieces() {
    const Img = globalThis.Image;
    if (typeof Img !== "function") return;
    for (const color of ["w", "b"]) {
      for (const type of Object.keys(PIECE_NAMES)) {
        const code = `${color}${type}`;
        const img = new Img();
        img.decoding = "async";
        img.addEventListener("load", () => {
          this._imgsReady += 1;
          if (!this.destroyed) {
            this._render(performance.now());
            this._syncData();
          }
        });
        img.addEventListener("error", () => {
          this._imgs.set(code, null);
          if (!this.destroyed) this._render(performance.now());
        });
        img.src = this._assetUrl(code);
        this._imgs.set(code, img);
      }
    }
  }

  _img(code) {
    const img = this._imgs.get(code);
    return img && img.complete && img.naturalWidth > 0 ? img : null;
  }

  /** 更新视图；opts: { canPlay, you("w"|"b"|""), over } */
  update(view, opts = {}) {
    const prev = this.view;
    const first = !prev;
    const prevPlies = Math.max(0, Math.trunc(Number(prev && prev.plies) || 0));
    this.view = view || null;
    this.opts = { ...this.opts, ...opts };
    this.moves = legalMoves(this.view);
    const pliesNow = Math.max(0, Math.trunc(Number(this.view && this.view.plies) || 0));

    // 新一手：清掉选择与键入缓冲，并给移动中的棋子一段短滑移
    // （首帧/断线重连的既有局面不做入场动画，避免整盘棋子「飞」一次）
    if (!first && this.view && pliesNow > prevPlies) {
      this.selected = null;
      this._setTyped("");
      const last = lastMoveSquares(this.view);
      const piece = last ? pieceAt(this.view.board, last.to) : null;
      if (last && piece && !this._reduced) {
        this._anim = { t0: performance.now(), from: last.from, to: last.to, code: piece.code };
      } else {
        this._anim = null;
      }
    } else if (prevPlies !== pliesNow) {
      this._anim = null;
    }
    // 服务端新局面里不再有「从选中格出发」的着法 → 选择失效
    if (this.selected != null && !movesFrom(this.view, this.selected).length) {
      this.selected = null;
      this._setTyped("");
    }
    if (this._promo && (this.opts.over || (this.view && this.view.over) || !this.opts.canPlay)) {
      this._closePromo({ restoreFocus: this._promo.panel.contains(document.activeElement) });
    }

    this.canvas.dataset.animating = this._anim ? "1" : "0";
    this.canvas.style.cursor = this._interactive() ? "pointer" : "default";
    this._syncAria();
    this._syncData();
    this._render(performance.now());
    if (this._needsFrames(performance.now())) this._ensureLoop();
    else if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
  }

  destroy() {
    this.destroyed = true;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    if (this._fitPending) cancelAnimationFrame(this._fitPending);
    this._fitPending = 0;
    this._closePromo({ restoreFocus: false });
    try {
      this._ro.disconnect();
    } catch {
      /* ignore */
    }
    try {
      if (this._mq) {
        if (typeof this._mq.removeEventListener === "function") {
          this._mq.removeEventListener("change", this._mqHandler);
        } else if (typeof this._mq.removeListener === "function") {
          this._mq.removeListener(this._mqHandler);
        }
      }
    } catch {
      /* ignore */
    }
    this.canvas.removeEventListener("pointermove", this._onMove);
    this.canvas.removeEventListener("pointerleave", this._onLeave);
    this.canvas.removeEventListener("pointerdown", this._onDown);
    this.canvas.removeEventListener("click", this._onClick);
    this.canvas.removeEventListener("keydown", this._onKey);
    this.canvas.remove();
  }

  // ------------------------------------------------------------ 布局

  _fit() {
    if (this.destroyed) return;
    const rect = this.host.getBoundingClientRect();
    const avail = Math.max(0, Math.floor(Math.min(rect.width || 0, rect.height || 0, 880)));
    if (avail < 80) return;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    this.dpr = dpr;
    this.canvas.style.width = `${avail}px`;
    this.canvas.style.height = `${avail}px`;
    const side = Math.max(80, Math.floor(this.canvas.clientWidth || avail));
    this.side = side;
    if (this.canvas.width !== Math.round(side * dpr) || this.canvas.height !== Math.round(side * dpr)) {
      this.canvas.width = Math.round(side * dpr);
      this.canvas.height = Math.round(side * dpr);
    }
    this._computeGeom();
    this._syncData();
    this._render(performance.now());
  }

  _computeGeom() {
    const side = this.side || 0;
    if (!side) {
      this.geom = null;
      return;
    }
    // 边距留给坐标标注；窄屏（320）也保证格子够点
    const pad = Math.max(12, Math.round(side * 0.052));
    const cell = (side - pad * 2) / 8;
    this.geom = { pad, cell, x0: pad, y0: pad, side };
  }

  // ------------------------------------------------------------ 动画循环

  _ensureLoop() {
    if (this._raf || this.destroyed || this._reduced) return;
    this._raf = requestAnimationFrame(this._step);
  }

  _step(now) {
    this._raf = 0;
    if (this.destroyed) return;
    if (this._anim && now - this._anim.t0 > MOVE_MS + 60) {
      this._anim = null;
      this.canvas.dataset.animating = "0";
    }
    this._render(now);
    if (this._needsFrames(now)) this._raf = requestAnimationFrame(this._step);
  }

  _needsFrames(now) {
    if (this.destroyed || this._reduced) return false;
    if (this._anim) return true;
    // 本方回合的落点轻微呼吸；对手回合/观战/终局静态，省电
    return this._interactive() && this.moves.length > 0;
  }

  // ------------------------------------------------------------ 交互状态

  _interactive() {
    return isPlayable(this.view, {
      you: this.opts.you,
      canAct: this.opts.canPlay,
      busy: false,
      over: this.opts.over,
    });
  }

  _pointFromEvent(e) {
    const rect = this.canvas.getBoundingClientRect();
    const cw = this.canvas.clientWidth || rect.width;
    const ch = this.canvas.clientHeight || rect.height;
    if (!cw || !ch) return null;
    const px = (e.clientX - rect.left - this.canvas.clientLeft) * (this.side / cw);
    const py = (e.clientY - rect.top - this.canvas.clientTop) * (this.side / ch);
    return this._pointAt(px, py);
  }

  _pointAt(px, py) {
    const g = this.geom;
    if (!g) return null;
    const x = Math.floor((px - g.x0) / g.cell);
    const y = Math.floor((py - g.y0) / g.cell);
    if (x < 0 || y < 0 || x >= 8 || y >= 8) return null;
    return { x, y, index: y * 8 + x };
  }

  _setHover(p) {
    const next = p && p.index >= 0 ? p : null;
    const key = next ? `${next.x},${next.y}` : "";
    if (key === (this._hoverKey || "")) return;
    this._hoverKey = key;
    this.hover = next;
    if (!this._raf) this._render(performance.now());
  }

  _onMove(e) {
    if (e.pointerType === "touch") return;
    if (!this._interactive()) {
      this._setHover(null);
      return;
    }
    this._setHover(this._pointFromEvent(e));
  }

  _onLeave() {
    this._setHover(null);
  }

  _onDown(e) {
    if (this._promo) return;
    // 鼠标/触屏操作后收起键盘光标：虚线框只属于键盘路径，避免看起来像选中态
    this.cursor = null;
    if (e.pointerType === "touch") this._setHover(this._pointFromEvent(e));
  }

  _onClick(e) {
    if (this._promo) {
      // 触屏 pointerup 打开面板后，同一手势还会合成一次 click：这个 click 不能
      // 当成「点棋盘取消」。只在面板稳定后，点棋盘才是取消。
      if (performance.now() - (this._promoOpenedAt || 0) < 400) return;
      // 点棋盘（面板以外）等同取消：与常见棋类应用一致，不误把点击转成走子
      this._closePromo({ restoreFocus: true });
      return;
    }
    const p = this._pointFromEvent(e);
    if (!p) return;
    this._activate(p.index);
  }

  /** 点/回车同一入口：选子 → 走子（升变先选棋子）。 */
  _activate(index) {
    if (!this._interactive()) return;
    // 连点去重交给 match.js 的 busy 闸门（提交后 canAct=false）：这里不再按时间丢弃，
    // 否则升变刚选完、服务端下一帧到达前，正常的下一步也会被误吞。
    const i = Math.trunc(Number(index));
    if (!Number.isInteger(i) || i < 0 || i > 63) return;

    if (this.selected != null) {
      const options = movesBetween(this.view, this.selected, i);
      if (options.length) {
        this._commitOptions(options);
        return;
      }
      if (movesFrom(this.view, i).length) {
        this._select(i);
        return;
      }
      this._clearSelection();
      return;
    }
    if (movesFrom(this.view, i).length) this._select(i);
  }

  _select(index) {
    this.selected = index;
    this._setTyped("");
    this._syncAria();
    this._syncData();
    if (!this._raf) this._render(performance.now());
  }

  _clearSelection() {
    this.selected = null;
    this._setTyped("");
    this._syncAria();
    this._syncData();
    if (!this._raf) this._render(performance.now());
  }

  _commitOptions(options) {
    const from = options[0].from;
    const to = options[0].to;
    if (options.length === 1 && !options[0].promo) {
      this._submit(options[0].uci, to);
      return;
    }
    const suffixes = promoSuffixes(this.view, from, to);
    if (suffixes.length <= 1) {
      // 只有一个后缀（或服务端未给后缀）时直接走，不弹无意义的选择面板
      this._submit(suffixes.length === 1 ? moveName(from, to, suffixes[0]) : options[0].uci, to);
      return;
    }
    this._openPromo(from, to, suffixes);
  }

  _submit(uci, toIndex) {
    const p = pointOf(toIndex);
    if (!p) return;
    this.selected = null;
    this._setTyped("");
    // 键盘路径沿用光标（留在落点，方便连续输入）；鼠标路径由 _onDown 清空光标
    if (this.cursor) this.cursor = p;
    this._syncAria();
    this._syncData();
    if (!this._raf) this._render(performance.now());
    this.onPlace({ x: p.x, y: p.y, move: uci });
  }

  /** 键入缓冲（服务端合法着法的文本形式）；变化时同步信息条提示。 */
  _setTyped(value) {
    const next = String(value || "").slice(0, 5);
    const changed = next !== this.typed;
    this.typed = next;
    if (changed) this.onTip(next ? `输入中 ${next}（回车走子，Esc 取消）` : "");
  }

  // ------------------------------------------------------------ 升变选择器

  _openPromo(from, to, suffixes) {
    if (this._promo || !this.host || typeof this.host.getBoundingClientRect !== "function") return;
    const color = String((this.view && this.view.turn) || "").toLowerCase();
    const list = suffixes.length ? suffixes : PROMO_ORDER.slice(0, 1);
    const panel = document.createElement("div");
    panel.className = "ch-promo";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "选择升变棋子");
    panel.setAttribute("aria-modal", "false");
    panel.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this._closePromo({ restoreFocus: true });
    });

    const title = document.createElement("p");
    title.className = "ch-promo-title";
    title.textContent = "兵到底线，升变成";
    panel.appendChild(title);

    const row = document.createElement("div");
    row.className = "ch-promo-row";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "升变棋子");
    const buttons = [];
    list.forEach((suffix, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ch-promo-btn${i === 0 ? " on" : ""}`;
      btn.dataset.promo = suffix;
      btn.setAttribute("aria-pressed", String(i === 0));
      btn.setAttribute("aria-label", `升变为${PROMO_NAMES[suffix]}`);
      const pic = this._img(`${color}${suffix}`);
      if (pic) {
        const im = document.createElement("img");
        im.className = "ch-promo-pic";
        im.src = pic.src;
        im.alt = "";
        btn.appendChild(im);
      } else {
        const glyph = document.createElement("span");
        glyph.className = "ch-promo-glyph";
        glyph.textContent = (GLYPHS[color] || GLYPHS.w)[suffix] || "";
        btn.appendChild(glyph);
      }
      const name = document.createElement("span");
      name.className = "ch-promo-name";
      name.textContent = PROMO_NAMES[suffix] || suffix.toUpperCase();
      btn.appendChild(name);
      btn.addEventListener("click", () => this._choosePromo(suffix));
      btn.addEventListener("keydown", (e) => this._onPromoKey(e));
      row.appendChild(btn);
      buttons.push(btn);
    });
    panel.appendChild(row);

    const textForm = document.createElement("form");
    textForm.className = "ch-promo-text";
    const label = document.createElement("label");
    label.className = "ch-promo-label";
    label.textContent = "或直接输入";
    const input = document.createElement("input");
    input.className = "ch-promo-input";
    input.type = "text";
    input.maxLength = 5;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = moveName(from, to, list[0]) || "e7e8q";
    input.setAttribute("aria-label", "直接输入带升变后缀的走法");
    label.appendChild(input);
    textForm.appendChild(label);
    const send = document.createElement("button");
    send.type = "submit";
    send.className = "ch-promo-send";
    send.textContent = "走这步";
    textForm.appendChild(send);
    textForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const value = String(input.value || "").trim().toLowerCase();
      const typed = legalMoves(this.view).find((m) => m.uci === value);
      if (typed && typed.from === from && typed.to === to) {
        this._closePromo({ restoreFocus: true });
        this._submit(typed.uci, typed.to);
      } else {
        input.setAttribute("aria-invalid", "true");
        input.focus();
      }
    });
    panel.appendChild(textForm);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ch-promo-cancel";
    cancel.textContent = "取消";
    cancel.addEventListener("click", () => this._closePromo({ restoreFocus: true }));
    panel.appendChild(cancel);

    this.host.appendChild(panel);
    this._promoOpenedAt = performance.now();
    this._promo = { from, to, suffixes: list, panel, buttons, input, defaultIndex: 0 };
    this._positionPromo(to);
    this._syncData();
    // 默认高亮「后」并接管焦点：键盘用户回车即升后
    try {
      buttons[0].focus({ preventScroll: true });
    } catch {
      /* 旧内核忽略 */
    }
  }

  _positionPromo(toIndex) {
    const g = this.geom;
    const host = this.host;
    if (!g || !this._promo || !host) return;
    const p = pointOf(toIndex);
    if (!p) return;
    const cr = this.canvas.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    let px = cr.left - hr.left + g.x0 + (p.x + 0.5) * g.cell;
    let py = cr.top - hr.top + g.y0 + (p.y + 0.5) * g.cell;
    const panel = this._promo.panel;
    const pw = panel.offsetWidth || 250;
    const ph = panel.offsetHeight || 132;
    const hw = host.clientWidth || 320;
    const hh = host.clientHeight || 320;
    px = Math.min(hw - pw / 2 - 8, Math.max(pw / 2 + 8, px));
    py = Math.min(hh - ph / 2 - 8, Math.max(ph / 2 + 8, py));
    panel.style.left = `${Math.round(px)}px`;
    panel.style.top = `${Math.round(py)}px`;
  }

  _onPromoKey(e) {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      const buttons = this._promo ? this._promo.buttons : [];
      if (!buttons.length) return;
      const at = buttons.indexOf(document.activeElement);
      const delta = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      let next = at;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = buttons.length - 1;
      else next = (Math.max(0, at) + delta + buttons.length) % buttons.length;
      try {
        buttons[next].focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      return;
    }
  }

  _choosePromo(suffix) {
    if (!this._promo) return;
    const { from, to } = this._promo;
    const uci = moveName(from, to, suffix);
    this._closePromo({ restoreFocus: true });
    this._submit(uci, to);
  }

  _closePromo({ restoreFocus = false } = {}) {
    const promo = this._promo;
    if (!promo) return;
    this._promo = null;
    try {
      promo.panel.remove();
    } catch {
      /* ignore */
    }
    this._syncData();
    if (restoreFocus) {
      try {
        this.canvas.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------ 键盘

  _onKey(e) {
    if (this._promo) return; // 面板内按键由面板处理
    const key = e.key;
    if (key === "Escape") {
      if (this.selected != null || this.typed) {
        e.preventDefault();
        this._clearSelection();
      }
      return;
    }
    if (!this._interactive()) return;
    // Leave modifier-key combos to the browser (copy/find/back, etc.);
    // plain e2e4 text input still works.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const slot = this.typed.length;
    const coordinateKey = slot < 4 && (slot % 2 === 0 ? /^[a-h]$/i : /^[1-8]$/).test(key);
    const promotionKey = /^[a-h][1-8][a-h][1-8]$/.test(this.typed) && /^[qrbn]$/i.test(key);
    if (coordinateKey || promotionKey) {
      e.preventDefault();
      const next = `${this.typed}${key.toLowerCase()}`;
      this._setTyped(next);
      this._syncData();
      return;
    }
    if (key === "Backspace") {
      e.preventDefault();
      this._setTyped(this.typed.slice(0, -1));
      this._syncData();
      return;
    }
    if (key === "Enter" || key === " ") {
      e.preventDefault();
      if (this.typed) {
        const typed = this.typed;
        const exact = legalMoves(this.view).filter((m) => m.uci === typed);
        if (exact.length === 1) {
          this._submit(exact[0].uci, exact[0].to);
          return;
        }
        const pair = exact.length > 1 ? exact : legalMoves(this.view).filter(
          (m) => `${m.fromName}${m.toName}` === typed
        );
        if (pair.length) {
          this._commitOptions(pair);
          return;
        }
        this._setTyped("");
        this._syncData();
        return;
      }
      if (this.cursor) this._activate(this.cursor.y * 8 + this.cursor.x);
      else {
        // With no visible keyboard cursor, place it where the arrow keys would
        // and redraw; this keypress must not submit a move, so a mouse-selected
        // piece can never be committed through an invisible last-move square.
        const last = lastMoveSquares(this.view);
        const p = last ? pointOf(last.to) : null;
        this.cursor = p || { x: 3, y: 3 };
        this._syncAria();
        if (!this._raf) this._render(performance.now());
      }
      return;
    }
    const arrows = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
    if (!arrows.includes(key)) return;
    e.preventDefault();
    if (!this.cursor) {
      const last = lastMoveSquares(this.view);
      const p = last ? pointOf(last.to) : null;
      this.cursor = p || { x: 3, y: 3 };
    }
    const c = { ...this.cursor };
    if (key === "ArrowUp") c.y -= 1;
    else if (key === "ArrowDown") c.y += 1;
    else if (key === "ArrowLeft") c.x -= 1;
    else c.x += 1;
    c.x = Math.min(7, Math.max(0, c.x));
    c.y = Math.min(7, Math.max(0, c.y));
    this.cursor = c;
    this._syncAria();
    if (!this._raf) this._render(performance.now());
  }

  // ------------------------------------------------------------ 可测性 / 读屏

  _syncData() {
    const d = this.canvas.dataset;
    const view = this.view;
    const g = this.geom;
    const selected = this.selected;
    const targets = selected != null ? movesFrom(view, selected).map((m) => m.to) : [];
    const last = lastMoveSquares(view);
    d.kind = "chess";
    d.turn = String((view && view.turn) || "");
    d.plies = String(Math.max(0, Math.trunc(Number(view && view.plies) || 0)));
    d.legal = this.moves.map((m) => m.uci).join(",");
    d.legalCount = String(this.moves.length);
    d.you = this.opts.you === "w" || this.opts.you === "b" ? this.opts.you : "";
    d.over = this.opts.over || (view && view.over) ? "1" : "0";
    d.canPlay = this._interactive() ? "1" : "0";
    d.selected = selected != null ? String(selected) : "";
    d.targets = [...new Set(targets)].sort((a, b) => a - b).join(",");
    d.last = last ? `${squareName(last.from)}${squareName(last.to)}` : "";
    d.check = view && view.check ? "1" : "0";
    d.checkSquare = checkSquareIndex(view) >= 0 ? String(checkSquareIndex(view)) : "";
    d.promo = this._promo ? this._promo.suffixes.join("") : "";
    d.typed = this.typed;
    d.assets = String(this._imgsReady);
    d.geom = g ? `${g.x0.toFixed(2)},${g.y0.toFixed(2)},${g.cell.toFixed(2)}` : "";
  }

  _syncAria() {
    const base = boardAriaLabel(this.view, this.opts.you);
    const bits = [];
    if (this.selected != null) bits.push(`已选中 ${squareName(this.selected)}`);
    if (this.cursor) bits.push(`光标 ${squareName(this.cursor.y * 8 + this.cursor.x)}`);
    if (this.typed) bits.push(`输入 ${this.typed}`);
    this.canvas.setAttribute("aria-label", bits.length ? `${bits.join("，")}。${base}` : base);
  }

  // ------------------------------------------------------------ 绘制

  _render(now) {
    if (this.destroyed || !this.ctx) return;
    if (!this.geom) this._computeGeom();
    const g = this.geom;
    if (!g || this.side < 80) return;
    const { ctx, side, dpr } = this;
    const { cell } = g;
    const x0 = g.x0;
    const y0 = g.y0;
    const reduced = this._reduced;
    const view = this.view;
    const chars = view ? boardChars(view.board) : null;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, side, side);

    const light = cssVar(this.canvas, "--ch-light", "#f2f9ff");
    const dark = cssVar(this.canvas, "--ch-dark", "#a3cbe9");
    const coord = cssVar(this.canvas, "--ch-coord", "rgb(46, 84, 120)");
    const lastCol = cssVar(this.canvas, "--ch-last", "rgba(226,168,246,.6)");
    const checkCol = cssVar(this.canvas, "--ch-check", "rgba(245,127,143,.7)");
    const selectCol = cssVar(this.canvas, "--ch-select", "rgba(93,185,245,.45)");
    const pink = cssVar(this.canvas, "--pink", "#e2a8f6");
    const pinkDeep = cssVar(this.canvas, "--pink-deep", "#c87eee");

    // 1) 盘面：浅/深格交替；右上角 a8 为浅格（标准棋盘）
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const light2 = (x + y) % 2 === 0;
        ctx.fillStyle = light2 ? light : dark;
        ctx.fillRect(x0 + x * cell, y0 + y * cell, cell + 0.4, cell + 0.4);
      }
    }

    // 2) 最后一手：起止格铺一层透明粉 + 落点描边
    const last = lastMoveSquares(view);
    if (last) {
      for (const idx of [last.from, last.to]) {
        const p = pointOf(idx);
        if (!p) continue;
        ctx.fillStyle = lastCol;
        ctx.fillRect(x0 + p.x * cell, y0 + p.y * cell, cell, cell);
      }
      const p = pointOf(last.to);
      if (p) {
        ctx.save();
        ctx.strokeStyle = pinkDeep;
        ctx.globalAlpha = reduced ? 0.85 : 0.7 + 0.15 * Math.sin(now / 520);
        ctx.lineWidth = Math.max(1.5, cell * 0.05);
        ctx.strokeRect(x0 + p.x * cell + 2, y0 + p.y * cell + 2, cell - 4, cell - 4);
        ctx.restore();
      }
    }

    // 3) 被将的王：红色呼吸晕圈（只读 view.checkSquare）
    const checkIdx = checkSquareIndex(view);
    if (checkIdx >= 0) {
      const p = pointOf(checkIdx);
      if (p) {
        const cx = x0 + (p.x + 0.5) * cell;
        const cy = y0 + (p.y + 0.5) * cell;
        const phase = reduced ? 0.7 : 0.6 + 0.4 * Math.sin(now / 320);
        const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, cell * 0.72);
        glow.addColorStop(0, checkCol);
        glow.addColorStop(1, "rgba(245,127,143,0)");
        ctx.fillStyle = glow;
        ctx.globalAlpha = 0.35 + 0.35 * phase;
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.72, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.save();
        ctx.strokeStyle = checkCol;
        ctx.lineWidth = Math.max(1.5, cell * 0.05);
        roundRect(ctx, x0 + p.x * cell + 3, y0 + p.y * cell + 3, cell - 6, cell - 6, cell * 0.16);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 4) 选中格 + 可落点：空点小圆、有子点描环（只读 legal）
    const interactive = this._interactive();
    if (this.selected != null) {
      const p = pointOf(this.selected);
      if (p) {
        ctx.fillStyle = selectCol;
        ctx.fillRect(x0 + p.x * cell, y0 + p.y * cell, cell, cell);
        ctx.save();
        ctx.strokeStyle = pinkDeep;
        ctx.lineWidth = Math.max(1.6, cell * 0.055);
        roundRect(ctx, x0 + p.x * cell + 2.5, y0 + p.y * cell + 2.5, cell - 5, cell - 5, cell * 0.14);
        ctx.stroke();
        ctx.restore();
      }
    }
    if (interactive) {
      const targets = new Map();
      for (const m of movesFrom(view, this.selected != null ? this.selected : -1)) {
        targets.set(m.to, m.promo);
      }
      const phase = reduced ? 0.7 : 0.62 + 0.18 * Math.sin(now / 560);
      for (const [idx] of targets) {
        const p = pointOf(idx);
        if (!p) continue;
        const cx = x0 + (p.x + 0.5) * cell;
        const cy = y0 + (p.y + 0.5) * cell;
        const occupied = chars && chars[idx] !== ".";
        if (occupied) {
          ctx.save();
          ctx.strokeStyle = pinkDeep;
          ctx.globalAlpha = phase;
          ctx.lineWidth = Math.max(2, cell * 0.07);
          ctx.beginPath();
          ctx.arc(cx, cy, cell * 0.4, 0, TAU);
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.fillStyle = pinkDeep;
          ctx.globalAlpha = phase;
          ctx.beginPath();
          ctx.arc(cx, cy, Math.max(2.2, cell * 0.105), 0, TAU);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
    }

    // 5) 棋子（含移动滑移；被移动的棋子先画在插值位置）
    const anim = this._anim;
    if (chars) {
      for (let i = 0; i < 64; i += 1) {
        if (chars[i] === ".") continue;
        if (anim && i === anim.to) continue; // 该子在动画里单独画
        const p = pointOf(i);
        if (!p) continue;
        const cx = x0 + (p.x + 0.5) * cell;
        const cy = y0 + (p.y + 0.5) * cell;
        this._drawPiece(chars[i], cx, cy, cell, 1);
      }
      if (anim && !reduced) {
        const t = Math.min(1, Math.max(0, (now - anim.t0) / MOVE_MS));
        const e = easeOutCubic(t);
        const from = pointOf(anim.from);
        const to = pointOf(anim.to);
        if (from && to) {
          const fx = x0 + (from.x + 0.5) * cell;
          const fy = y0 + (from.y + 0.5) * cell;
          const tx = x0 + (to.x + 0.5) * cell;
          const ty = y0 + (to.y + 0.5) * cell;
          const lift = -Math.sin(Math.PI * e) * cell * 0.09;
          // code = "wq" → FEN 字符 "Q"；"bq" → "q"
          const ch = anim.code[0] === "w" ? anim.code[1].toUpperCase() : anim.code[1];
          this._drawPiece(ch, fx + (tx - fx) * e, fy + (ty - fy) * e + lift, cell, 0.92 + 0.08 * Math.sin(Math.PI * e));
        }
      }
    }

    // 6) 坐标：列 a–h 在底、行 8–1 在左（行 8 在顶部）
    if (cell >= 24) {
      const fontSize = Math.max(9, Math.round(cell * 0.22));
      ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = coord;
      for (let i = 0; i < 8; i += 1) {
        ctx.fillText(String(8 - i), x0 / 2, y0 + (i + 0.5) * cell);
        ctx.fillText(String.fromCharCode(97 + i), x0 + (i + 0.5) * cell, y0 + 8 * cell + g.pad / 2);
      }
    }

    // 7) 悬停：柔光只描合法落点，避免暗示不存在的走法
    if (interactive && this.hover) {
      const isTarget = movesFrom(view, this.selected != null ? this.selected : -1).some(
        (m) => m.to === this.hover.index
      );
      if (isTarget) {
        const { x, y } = this.hover;
        ctx.save();
        ctx.fillStyle = "rgba(255,255,255,.18)";
        roundRect(ctx, x0 + x * cell + 2, y0 + y * cell + 2, cell - 4, cell - 4, cell * 0.14);
        ctx.fill();
        ctx.restore();
      }
    }

    // 8) 键盘光标：虚线方框（蓝→粉的轻微渐变，与主题一致）
    if (document.activeElement === this.canvas && this.cursor) {
      const { x, y } = this.cursor;
      ctx.save();
      ctx.strokeStyle = pink;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([4, 3]);
      roundRect(ctx, x0 + x * cell + 3, y0 + y * cell + 3, cell - 6, cell - 6, cell * 0.16);
      ctx.stroke();
      ctx.restore();
    }

    // 9) 面板位置跟随尺寸变化（窗口缩放/旋转时仍贴着落点）
    if (this._promo) this._positionPromo(this._promo.to);
  }

  /** 一枚棋子：优先用素材图；图未就绪时画文字棋子（不闪烁布局）。 */
  _drawPiece(ch, cx, cy, cell, alpha = 1) {
    const ctx = this.ctx;
    const color = ch === ch.toUpperCase() ? "w" : "b";
    const type = ch.toLowerCase();
    const size = cell * 0.94;
    ctx.save();
    ctx.globalAlpha = alpha;
    // 柔和投影：浅色格上的白子也能看清轮廓
    ctx.fillStyle = "rgba(30,50,80,.14)";
    ctx.beginPath();
    ctx.ellipse(cx, cy + size * 0.3, size * 0.28, size * 0.075, 0, 0, TAU);
    ctx.fill();
    const img = this._img(`${color}${type}`);
    if (img) {
      ctx.drawImage(img, cx - size / 2, cy - size / 2, size, size);
    } else {
      ctx.font = `${Math.round(size * 0.82)}px "PingFang SC", "Songti SC", "Noto Serif", serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = color === "w" ? "#eaf7ff" : "#c14fd6";
      ctx.strokeStyle = color === "w" ? "rgba(60,110,150,.85)" : "rgba(70,20,90,.85)";
      ctx.lineWidth = Math.max(1, cell * 0.03);
      ctx.strokeText((GLYPHS[color] || GLYPHS.w)[type] || "", cx, cy + size * 0.02);
      ctx.fillText((GLYPHS[color] || GLYPHS.w)[type] || "", cx, cy + size * 0.02);
    }
    ctx.restore();
  }
}

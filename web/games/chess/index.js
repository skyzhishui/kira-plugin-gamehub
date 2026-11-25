/* games/chess/index.js — 国际象棋页面模块（目录式模块：web/games/chess/）。
 *
 * 模块契约与 games/reversi/index.js 相同（games/registry.js 动态加载）：
 *   default { kind, moveHint, mount(host, { onPlace, meta }) → { update(match, opts), destroy() } }
 *
 * 规则零实现：棋盘/合法着法/将军/终局/胜负全部读服务端 view（engine/games/chess），
 * 前端只做坐标命名、把两格拼成 UCI 动作字符串、渲染与提示。
 * 用户可见文案不出现技术词；对手身份由 match.js 按模式渲染。
 */

import { ChessBoard } from "./board.js?v=2";
import { metaText, youOf } from "./logic.js";

export * from "./logic.js";

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

/**
 * 信息条：#board-meta（两行固定高度）——第一行执色/行棋方/回合/子力，
 * 第二行将军/最后一手/易位权（键入走法时临时显示输入缓冲）。
 * 高度恒定，状态切换不推移棋盘。
 */
function buildMeta(slot) {
  if (!slot) return { update() {}, setTip() {}, destroy() {} };

  slot.className = "board-meta ch-meta";
  slot.classList.remove("hidden");
  slot.textContent = "";

  const row = el("div", "ch-counts");
  const youEl = el("span", "ch-you", "观战");
  row.appendChild(youEl);

  const turnEl = el("span", "ch-turn", "白方行棋");
  row.appendChild(turnEl);

  const roundEl = el("span", "ch-round", "第 1 回合");
  row.appendChild(roundEl);

  const matEl = el("span", "ch-material", "");
  row.appendChild(matEl);
  slot.appendChild(row);

  const noteEl = el("div", "ch-note");
  noteEl.setAttribute("role", "status");
  noteEl.setAttribute("aria-live", "polite");
  slot.appendChild(noteEl);

  let info = null;
  let tip = "";
  const paintNote = () => {
    const text = tip || (info ? info.note : "");
    if (noteEl.textContent !== text) noteEl.textContent = text;
    noteEl.classList.toggle("typing", !!tip);
    noteEl.classList.toggle("check", !tip && !!(info && info.check));
    noteEl.classList.toggle("over", !tip && !!(info && info.over));
    slot.dataset.typing = tip ? "1" : "0";
  };

  return {
    update(view, you) {
      info = metaText(view, you);
      youEl.textContent = info.youText;
      youEl.classList.toggle("spectate", !(you === "w" || you === "b"));
      turnEl.textContent = info.turnText;
      turnEl.classList.toggle("over", info.over);
      roundEl.textContent = info.roundText;
      matEl.textContent = info.materialText;
      paintNote();
      slot.dataset.you = you === "w" || you === "b" ? you : "";
      slot.dataset.turn = String((view && view.turn) || "");
      slot.dataset.round = String(Math.max(1, Math.trunc(Number(view && view.moveNumber) || 1)));
      slot.dataset.over = info.over ? "1" : "0";
      slot.dataset.check = info.check ? "1" : "0";
    },
    setTip(text) {
      tip = String(text || "");
      paintNote();
    },
    destroy() {
      slot.textContent = "";
      slot.className = "board-meta hidden";
    },
  };
}

export default {
  kind: "chess",
  moveHint: "点棋子再看落点（如 e2e4、e1g1）；兵到底线会弹出升变选择，也可直接输入 e7e8q。",

  mount(host, { onPlace, meta } = {}) {
    let strip = null;
    const board = new ChessBoard(host, {
      onPlace: (p) => {
        if (typeof onPlace !== "function") return;
        onPlace({ x: p.x, y: p.y, move: p.move });
      },
      onTip: (text) => {
        if (strip) strip.setTip(text);
      },
    });
    strip = buildMeta(meta);

    return {
      /** match: MatchView；opts: { canAct, busy, over }（与其他棋种一致） */
      update(match, { canAct, busy, over } = {}) {
        const view = match && match.view;
        if (!view) return;
        const you = youOf(view, match);
        const ended = !!over || !!view.over;
        board.update(view, {
          canPlay: !!(canAct && !busy && !ended),
          you,
          over: ended,
        });
        strip.update(view, you);
      },
      destroy() {
        board.destroy();
        strip.destroy();
      },
    };
  },
};

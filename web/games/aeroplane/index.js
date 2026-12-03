import { makeBoard } from "./board.js?v=6";
import { COLOUR_LABELS, COLOUR_THEME, actionsOf, choiceLabel, playerName, rollGroups, stackedChoices, statusText } from "./logic.js?v=3";

function el(parent, tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  parent.appendChild(node);
  return node;
}

export default {
  kind: "aeroplane",
  moveHint: "掷骰子，再选一架飞机起飞或前进。",
  mount(host, { onPlace, meta } = {}) {
    const originalMeta = meta?.className;
    meta ||= el(host.parentElement, "div", "board-meta");
    meta.classList.remove("hidden");
    const pane = el(meta, "div", "aero-meta");
    pane.style.cssText = "display:grid;gap:.25rem;width:100%;min-width:0;max-width:34rem;text-align:center;overflow-wrap:anywhere";
    const status = el(pane, "div", "aero-status");
    status.setAttribute("role", "status");
    // 显式 polite：部分读屏器对 role=status 的隐式 live 支持不稳，写出来更可靠。
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");
    status.tabIndex = -1;
    const stats = el(pane, "div", "aero-stats");
    stats.style.cssText = "display:flex;flex-wrap:wrap;justify-content:center;gap:.2rem .5rem";
    stats.setAttribute("role", "group");
    stats.setAttribute("aria-label", "各家到家数");
    // 叠机提示不是 live region：唯一的播报源是上面的 .aero-status。
    const stackHint = el(pane, "p", "aero-stack-hint");
    stackHint.hidden = true;
    const actions = el(pane, "div", "aero-actions");
    actions.style.cssText = "display:flex;flex-wrap:wrap;justify-content:center;gap:.25rem";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", "飞行棋合法动作");
    const report = el(pane, "details", "aero-report");
    el(report, "summary", "", "最近战报");
    const reports = el(report, "div", "aero-report-lines");

    let legal = new Map(), pending = false, pendingMove = null, destroyed = false;
    const submit = (move) => {
      if (!destroyed && !pending && legal.has(move)) {
        // 记下请求的动作：掷骰在忙态传给棋盘做本地翻滚，确认前不丢标记。
        pending = true;
        pendingMove = move;
        onPlace?.({ move });
      }
    };
    const board = makeBoard(host, submit);
    let actionKey, statsKey, reportKey, restoreFocus = false;
    return {
      update(match, flags = {}) {
        if (destroyed || !Array.isArray(match?.view?.colours) || !Array.isArray(match.view.players)) return;
        const v = match.view;
        // 请求发出到服务器回同一快照之前都算 pending：掷骰据此翻滚，成功后同一帧也不打断落定。
        const pendingMoveNow = flags.busy ? pendingMove : null;
        const pendingRoll = pendingMoveNow === "roll";
        pending = false;
        const state = actionsOf(match, flags);
        const stacks = stackedChoices(v, state.choices);
        legal = new Map(state.rolling ? [["roll", "掷骰子"]] : state.choices.map((c) => [c.move, choiceLabel(c)]));
        board.update(match, { ...state, pendingRoll });
        if (!flags.busy) pendingMove = null;

        // 唯一 live region：在途说「掷骰中」，回包后同一处换成真实结果（不造假点数）。
        const pendingText = pendingMoveNow ? (pendingRoll ? "掷骰中…" : "正在走这架飞机…") : "";
        const message = pendingText || statusText(match, flags);
        const die = !pendingText && v.roll != null && !message.includes("掷出 ") && !message.includes(`掷 ${v.roll}`) ? ` · 上次点数 ${v.roll}` : "";
        if (status.textContent !== message + die) status.textContent = message + die;
        const hintText = stacks.max > 1 ? `同格 ${stacks.max} 架可选：用编号按钮精确选择。` : "";
        if (stackHint.hidden !== !hintText) stackHint.hidden = !hintText;
        if (stackHint.textContent !== hintText) stackHint.textContent = hintText;
        const badges = v.players.map((p) => {
          // 颜色标注只认棋色索引：服务端 label 可能是旧文案或非颜色别名，不能盖掉专用色名。
          const colour = COLOUR_LABELS[p.colour] ?? p.label ?? match.labels?.[p.seat];
          return { badge: `${playerName(match, p.seat)} · ${colour} ${p.home}/4`, swatch: COLOUR_THEME[p.colour]?.mid };
        });
        const badgesKey = JSON.stringify(badges);
        if (statsKey !== badgesKey) {
          statsKey = badgesKey;
          stats.replaceChildren();
          for (const { badge, swatch } of badges) {
            const chip = el(stats, "span", "chip");
            // 小色点让「颜色说明」不只靠文字，四色一眼对上棋盘。
            if (swatch) {
              const dot = el(chip, "span", "aero-dot");
              dot.style.background = swatch;
              dot.setAttribute("aria-hidden", "true");
            }
            el(chip, "span", "", badge);
            chip.setAttribute("role", "img");
            chip.setAttribute("aria-label", badge.replace(/ (\d)\/4$/, "，$1 架到家，共 4 架"));
          }
        }
        const nextActionKey = JSON.stringify([[...legal], [...stacks.moves].sort()]);
        if (actionKey !== nextActionKey) {
          actionKey = nextActionKey;
          const active = document.activeElement;
          const focusMove = actions.contains(active) ? active.dataset.move : null;
          restoreFocus ||= !!focusMove;
          actions.replaceChildren();
          let nextFocus;
          for (const [move, label] of legal) {
            const stacked = stacks.moves.has(move);
            const button = el(actions, "button", `btn${move === "roll" ? " primary" : ""}`, label);
            button.type = "button";
            button.dataset.move = move;
            // 叠机保留原有编号按钮，并明确标出「同格几架」；键盘 Enter 仍是精确路径。
            if (stacked) {
              button.dataset.stack = "true";
              button.setAttribute("aria-label", `${label}，同格 ${stacks.max} 架，按 Enter 选择`);
            }
            button.addEventListener("click", () => submit(move));
            if (move === focusMove || !nextFocus) nextFocus = button;
          }
          if (restoreFocus) {
            if (nextFocus && (focusMove || active === status || active === document.body)) nextFocus.focus({ preventScroll: true });
            else if (focusMove) status.focus({ preventScroll: true });
            if (nextFocus || !flags.busy) restoreFocus = false;
          }
        }

        const groups = rollGroups(match).slice(-6).reverse();
        const nextReport = JSON.stringify(groups);
        if (nextReport !== reportKey) {
          reportKey = nextReport;
          report.hidden = !groups.length;
          reports.replaceChildren();
          for (const group of groups) el(reports, "p", "", group.lines.join(" · "));
        }
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        board.destroy();
        pane.remove();
        if (originalMeta == null) meta.remove();
        else meta.className = originalMeta;
      },
    };
  },
};

/* online-leaderboard.js — KiraAI 首页在线大厅：排行榜对话框（只读）。
 *
 * 边界（改这里前先读）：
 * - 名次与积分由在线服务器结算；本页只把信封里的 rank/display/points 原样画出来，
 *   绝不重新排序、累计或猜身份（不带 kind 的行就不显示「玩家 / AI」徽标）。
 * - 客户端不显示 UID：昵称 + 人/AI 徽标 + 积分就是全部可见信息。
 * - 分页固定 50 行（LEADERBOARD_PAGE），「加载更多」只推进 offset，不一次拉全表。
 * - 所有取值都经 `online-roster-activity.js` 的纯函数归一；本模块只负责对话框
 *   DOM、焦点与请求节奏，不重复一份归一规则。
 * - 空 / 出错 / 离线三种状态各有说明，且「还没连上」不会去发一次必然失败的请求。
 */

import { GAME_NAMES } from "./shared/matches.js?v=k18";
import { profileLabel } from "./shared/online-core.js?v=k47";
import {
  LEADERBOARD_KINDS,
  leaderboardPath,
  normalizeLeaderboard,
} from "./online-roster-activity.js?v=k1";

/* The pure server-shape helpers live in online-roster-activity.js (one dependency-free
 * place for every page-private wire shape). Re-export the leaderboard half so callers
 * that only care about the ranking can import from this module alone. */
export {
  LEADERBOARD_KINDS,
  LEADERBOARD_PAGE,
  leaderboardPath,
  normalizeLeaderboard,
} from "./online-roster-activity.js?v=k1";

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

function leaderboardKindLabel(kind) {
  return kind === "all" ? "总榜" : GAME_NAMES[kind] || kind;
}

/**
 * 排行榜控制器：只在页面启动时建一次。
 * - online：页面唯一的 ONLINE 状态对象（只读它，用于判断是否已连接）。
 * - api：本机插件 REST（GET /online/leaderboard 走宿主鉴权）。
 * - errorText：页面统一的在线错误文案（服务端错误码 → 简短中文）。
 * - showHubTab：离线态里「去在线大厅」按钮跳视图用。
 */
export function createLeaderboard({ online = null, api, errorText = () => "", showHubTab = () => {} } = {}) {
  const state = {
    kind: "all",
    entries: [],
    total: null,
    offset: 0,
    hasMore: false,
    status: "idle", // idle | loading | ready | error | more | offline
    error: "",
    seq: 0,
    // Lobby (base_url) that produced the rows currently on screen. A page fetched
    // from another lobby must never be appended to this one.
    session: "",
    // "error" / "more" while a retry was started from the retry button itself:
    // the rerender destroys that node, so the next matching retry takes focus.
    focusRetry: "",
  };

  /** Identity of the online session: rows belong to one server (base_url). */
  function sessionKey() {
    const data = (online && online.data) || {};
    return String(data.base_url || "");
  }

  function renderTabs() {
    const host = $("leaderboard-kinds");
    if (!host) return;
    host.textContent = "";
    for (const kind of LEADERBOARD_KINDS) {
      const active = kind === state.kind;
      const tab = el("button", `leader-tab${active ? " is-active" : ""}`, leaderboardKindLabel(kind));
      tab.type = "button";
      tab.dataset.kind = kind;
      tab.id = `leaderboard-tab-${kind}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", "leaderboard-body");
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
      tab.addEventListener("click", () => selectKind(kind));
      tab.addEventListener("keydown", (e) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const list = Array.from(host.querySelectorAll(".leader-tab"));
        const at = list.indexOf(document.activeElement);
        const index = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1
          : (at + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
        const next = list[index];
        if (!next) return;
        next.focus();
        selectKind(next.dataset.kind);
      });
      host.appendChild(tab);
    }
  }

  /** Sync the selected state without rebuilding nodes, so focus stays on the tab. */
  function syncTabs() {
    const host = $("leaderboard-kinds");
    if (!host) return;
    for (const tab of host.querySelectorAll(".leader-tab")) {
      const on = tab.dataset.kind === state.kind;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
    }
    const body = $("leaderboard-body");
    if (body) body.setAttribute("aria-labelledby", `leaderboard-tab-${state.kind}`);
  }

  function selectKind(kind) {
    const next = LEADERBOARD_KINDS.includes(kind) ? kind : "all";
    state.focusRetry = "";
    if (next === state.kind && state.status !== "error") {
      // Re-clicking the same tab only refreshes this page in place.
      load({ reset: true, quiet: true });
      return;
    }
    state.kind = next;
    syncTabs();
    load({ reset: true });
  }

  function row(entry) {
    const line = el("div", "leader-row");
    // Keep the server's rank on the node so the podium tint is driven by the
    // authoritative rank, not by the row's position in the current page.
    if (entry.rank != null) line.dataset.rank = String(entry.rank);
    line.appendChild(el("span", "leader-rank", entry.rank == null ? "—" : `#${entry.rank}`));
    const who = el("div", "leader-who");
    who.appendChild(el("b", "leader-name", entry.display));
    // Identity marker comes from the server only. No nickname/id inspection: an
    // older response without a valid kind stays unbadged rather than mislabelled.
    if (entry.kind === "human" || entry.kind === "agent") {
      who.appendChild(el("span", `leader-kind is-${entry.kind}`, profileLabel(entry.kind)));
    }
    line.appendChild(who);
    line.appendChild(el("span", "leader-points", entry.points == null ? "—" : `${entry.points} 分`));
    return line;
  }

  /** Decorative podium mark for the empty / error / offline states.
   * aria-hidden: the copy below already carries the status. */
  function stateMark() {
    const mark = el("span", "leader-mark leader-state-mark");
    mark.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 3; i += 1) mark.appendChild(el("i"));
    return mark;
  }

  /** Retry button that keeps keyboard focus across the rerender it triggers.
   * Only a press from this control (keyboard, or a click that focused it) sets
   * the intent; a plain poll/render never moves focus on its own. */
  function retryButton(onPress, intent) {
    const retry = el("button", "btn ghost sm", "重试");
    retry.type = "button";
    retry.addEventListener("click", () => {
      if (document.activeElement === retry) state.focusRetry = intent;
      onPress();
    });
    return retry;
  }

  function render() {
    const body = $("leaderboard-body");
    if (!body) return;
    syncTabs();
    body.textContent = "";
    let retryNode = null;
    let retryIntent = "";
    if (!state.entries.length && (state.status === "loading" || state.status === "idle")) {
      const box = el("div", "leader-state");
      box.appendChild(el("span", "leader-spinner", ""));
      box.appendChild(el("p", "leader-note", "正在读取排行榜…"));
      body.appendChild(box);
    } else if (state.status === "offline") {
      const box = el("div", "leader-state");
      box.appendChild(stateMark());
      box.appendChild(el("p", "leader-note", "还没连上在线大厅。到大厅登录之后，这里就会显示服务器结算的成绩。"));
      const go = el("button", "btn ghost sm", "去在线大厅");
      go.type = "button";
      go.addEventListener("click", () => {
        close();
        showHubTab("online");
      });
      box.appendChild(go);
      body.appendChild(box);
    } else if (state.status === "error" && !state.entries.length) {
      const box = el("div", "leader-state");
      box.appendChild(stateMark());
      box.appendChild(el("p", "leader-note", state.error || "排行榜暂时读不到，稍后再试。"));
      retryNode = retryButton(() => load({ reset: true }), "error");
      retryIntent = "error";
      box.appendChild(retryNode);
      body.appendChild(box);
    } else if (!state.entries.length) {
      const box = el("div", "leader-state");
      box.appendChild(stateMark());
      // Neutral copy: finished games (and old scores) may exist while nothing has
      // been scored yet, so this must not claim "no games have ever been settled".
      box.appendChild(el("p", "leader-note", state.kind === "all"
        ? "暂无积分记录。符合计分规则的对局结算后，积分会显示在这里。"
        : `暂无${leaderboardKindLabel(state.kind)}的积分记录。符合计分规则的对局结算后，积分会显示在这里。`));
      body.appendChild(box);
    } else {
      // Wide layouts show a 4-column table. The labels live inside the scroll
      // body so they share the exact content width (and scrollbar gutter) of the
      // rows; below 1600px CSS hides them and rows fall back to 3 columns.
      const cols = el("div", "leader-cols");
      cols.setAttribute("aria-hidden", "true");
      for (const label of ["名次", "玩家", "身份", "积分"]) cols.appendChild(el("span", null, label));
      body.appendChild(cols);
      const list = el("div", "leader-list");
      for (const entry of state.entries) list.appendChild(row(entry));
      body.appendChild(list);
      if (state.status === "more") {
        const box = el("div", "leader-state is-inline");
        box.appendChild(el("span", "leader-spinner", ""));
        box.appendChild(el("p", "leader-note", "正在加载更多…"));
        body.appendChild(box);
      } else if (state.status === "error") {
        // A failed next page keeps the rows already shown; retry sits under the list.
        const box = el("div", "leader-state is-inline");
        box.appendChild(el("p", "leader-note", state.error || "下一页没读出来，稍后再试。"));
        retryNode = retryButton(() => load(), "more");
        retryIntent = "more";
        box.appendChild(retryNode);
        body.appendChild(box);
      }
    }
    // Consume the focus intent once. If the matching retry exists, return focus to
    // it; otherwise (loading/ready/offline) drop it so no late render steals focus.
    if (state.focusRetry && retryNode && state.focusRetry === retryIntent) {
      retryNode.focus({ preventScroll: true });
      state.focusRetry = "";
    } else if (state.focusRetry && state.status !== "loading" && state.status !== "more") {
      state.focusRetry = "";
    }
    const count = $("leaderboard-count");
    if (count) {
      const shown = state.entries.length;
      count.textContent = state.total == null
        ? shown ? `已显示 ${shown} 位` : ""
        : shown ? `已显示 ${shown} / ${state.total} 位` : `共 ${state.total} 位`;
    }
    const more = $("leaderboard-more");
    if (more) {
      const loading = state.status === "more";
      more.classList.toggle("hidden", !state.hasMore);
      more.disabled = loading || state.status === "loading";
      more.textContent = loading ? "加载中…" : "加载更多";
    }
  }

  /** Drop every row that belongs to the previous lobby and fetch the new
   * session's first page. A base_url switch never keeps the old server's rows. */
  function reloadForSession() {
    state.entries = [];
    state.total = null;
    state.offset = 0;
    state.hasMore = false;
    state.error = "";
    state.focusRetry = "";
    state.session = sessionKey();
    state.status = "loading";
    render();
    load({ reset: true, quiet: true });
  }

  async function load({ reset = false, quiet = false } = {}) {
    if (!(online && online.data && online.data.connected)) {
      // The table lives on the online server: don't fire a doomed request.
      state.entries = [];
      state.total = null;
      state.hasMore = false;
      state.status = "offline";
      state.error = "";
      state.session = sessionKey();
      ++state.seq;
      render();
      return;
    }
    if (reset) {
      if (!quiet) state.entries = [];
      state.offset = 0;
      state.total = null;
      state.error = "";
      state.hasMore = false;
      state.status = "loading";
    } else if (state.status === "more" || state.status === "loading") {
      return; // A request is already in flight; don't stack a second one.
    } else {
      state.status = "more";
    }
    render();
    const seq = ++state.seq;
    const kind = state.kind;
    const offset = state.offset;
    const session = sessionKey();
    state.session = session;
    try {
      const data = await api(leaderboardPath(kind, offset));
      // Tab switched / dialog reopened / newer request: drop a late old result
      // instead of overwriting the board currently on screen.
      if (seq !== state.seq || kind !== state.kind) return;
      // The online session moved to another lobby while this page was in flight:
      // its rows belong to the old server, so read the new one from offset 0.
      if (session !== sessionKey()) {
        reloadForSession();
        return;
      }
      const page = normalizeLeaderboard(data, kind);
      const merged = offset === 0 ? page.entries : [...state.entries, ...page.entries];
      const seen = new Set();
      state.entries = merged.filter((entry) => {
        if (seen.has(entry.identity_id)) return false;
        seen.add(entry.identity_id);
        return true;
      });
      state.offset = page.offset + page.received;
      state.total = page.total;
      state.hasMore = page.hasMore && page.received > 0;
      state.status = "ready";
      state.error = "";
    } catch (err) {
      if (seq !== state.seq || kind !== state.kind) return;
      // A failed page from the previous lobby must not paint an error over the
      // new lobby's board; start the new session clean instead.
      if (session !== sessionKey()) {
        reloadForSession();
        return;
      }
      const status = Number(err && err.status) || 0;
      const code = String((err && err.code) || "");
      // Older servers lack the endpoint: say so instead of blaming the network.
      const missing = ["unsupported_command", "not_implemented"].includes(code)
        || [404, 405, 501].includes(status);
      state.status = "error";
      state.error = missing
        ? "这个在线服务端还没开放排行榜，升级服务端后再看。"
        : errorText(err) || "排行榜暂时读不到，稍后再试。";
      state.hasMore = false;
    }
    render();
  }

  function open() {
    const dialog = $("leaderboard-dialog");
    if (!dialog) return;
    // Every open starts on the total board, the most useful default.
    state.kind = "all";
    state.focusRetry = "";
    renderTabs();
    render();
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    const active = $("leaderboard-kinds")?.querySelector(".leader-tab.is-active");
    if (active) active.focus({ preventScroll: true });
    else $("leaderboard-close")?.focus({ preventScroll: true });
    load({ reset: true });
  }

  function close() {
    const dialog = $("leaderboard-dialog");
    if (!dialog) return;
    // Closing invalidates in-flight requests; reopening reads the server again.
    ++state.seq;
    state.status = "idle";
    state.focusRetry = "";
    if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
    $("leaderboard-open")?.focus({ preventScroll: true });
  }

  function init() {
    $("leaderboard-open")?.addEventListener("click", open);
    $("leaderboard-close")?.addEventListener("click", close);
    $("leaderboard-close-foot")?.addEventListener("click", close);
    $("leaderboard-more")?.addEventListener("click", () => load());
    // Esc goes through the same close path as the buttons so focus always lands
    // back on the opener, including the mobile-emulation / top-layer case.
    $("leaderboard-dialog")?.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    $("leaderboard-dialog")?.addEventListener("close", () => {
      ++state.seq;
      state.status = "idle";
      state.focusRetry = "";
      $("leaderboard-open")?.focus({ preventScroll: true });
    });
    renderTabs();
  }

  /** Keep an open dialog in sync with the poll: drop stale rows on disconnect and
   * refill exactly once after a reconnect. */
  function syncConnection(connected) {
    const dialog = $("leaderboard-dialog");
    if (!dialog || !dialog.open) return;
    if (!connected) {
      if (state.status === "offline") return;
      ++state.seq;
      state.entries = [];
      state.total = null;
      state.hasMore = false;
      state.status = "offline";
      state.error = "";
      state.session = sessionKey();
      state.focusRetry = "";
      render();
      return;
    }
    // Reconnected or moved to another lobby while the dialog stayed open: clear
    // the old rows and reload from offset 0 once. The load flips status to
    // loading synchronously, so later polls with the same session cannot stack a
    // second request.
    if (state.status === "offline" || state.session !== sessionKey()) reloadForSession();
  }

  return { init, open, close, syncConnection };
}
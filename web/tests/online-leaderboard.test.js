/* online-leaderboard.test.js — leaderboard: server ranks/points, paging, races.
 *
 * Proxy contract: GET /online/leaderboard?kind=all|<game>&limit=50&offset=N
 * Standard envelope data = {kind, entries:[{rank,identity_id,display,points}],
 * total, limit, offset}.
 *
 * 页面只做三件事：原样画服务端的名次/积分、按 tab 重新取、按 offset 追加下一页。
 * KiraAI 侧控制器是 createLeaderboard(...) 工厂（内部状态不外露），所以这里按
 * 真实 DOM + api 调用黑盒驱动，不复制一份状态机。锁定：
 * 1) 路径与信封归一（坏行不编名次、不本地排序或累计）；
 * 2) 上一个 tab 的迟到响应永远被丢弃；
 * 3) 「加载更多」只推进服务端分页，且不重复身份；
 * 4) 线上按钮紧跟在线 tab；空 / 错误 / 离线三态、键盘语义与连接同步都在。
 *
 * Run: cd web && node --test tests/online-leaderboard.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LEADERBOARD_KINDS,
  LEADERBOARD_PAGE,
  leaderboardPath,
  normalizeLeaderboard,
} from "../online-roster-activity.js";
import { createLeaderboard } from "../online-leaderboard.js";
import { API_BASE } from "../shared/api.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
const rosterSource = readFileSync(new URL("../online-roster-activity.js", import.meta.url), "utf8");
const leaderboardSource = readFileSync(new URL("../online-leaderboard.js", import.meta.url), "utf8");

const entry = (rank, uid, display, points, kind) => ({
  rank, identity_id: uid, display, points, ...(kind ? { kind } : {}),
});
const page = (kind, entries, { total = entries.length, offset = 0 } = {}) => ({
  kind, entries, total, limit: LEADERBOARD_PAGE, offset,
});
const err503 = () => Object.assign(new Error("请求失败（HTTP 503）"), { status: 503 });

/* ---------------- Pure helpers ---------------- */

test("leaderboardPath: one fixed 50-row page, unknown kinds fall back, offset >= 0 only", () => {
  assert.equal(leaderboardPath("all", 0), "/online/leaderboard?kind=all&limit=50&offset=0");
  assert.equal(leaderboardPath("gomoku", 50), "/online/leaderboard?kind=gomoku&limit=50&offset=50");
  assert.equal(leaderboardPath("mahjong", -10), "/online/leaderboard?kind=all&limit=50&offset=0");
  assert.equal(leaderboardPath("uno", 12.7), "/online/leaderboard?kind=uno&limit=50&offset=0");
  for (const kind of ["all", "gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]) {
    assert.match(leaderboardPath(kind), new RegExp(`kind=${kind}(&|$)`));
  }
});

test("the shared api helper prefixes API_BASE, so the final URL is the backend route", () => {
  // createLeaderboard calls api(leaderboardPath(...)); api() prepends API_BASE, so
  // this concatenation must equal the documented backend route exactly.
  assert.equal(API_BASE, "/api/plugin/kira-plugin-gamehub");
  assert.equal(
    `${API_BASE}${leaderboardPath("all", 0)}`,
    "/api/plugin/kira-plugin-gamehub/online/leaderboard?kind=all&limit=50&offset=0",
  );
  // The frontend never asks for a bigger page than the proxy allows (1..50).
  assert.equal(LEADERBOARD_PAGE, 50);
  for (const kind of ["gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]) {
    assert.match(`${API_BASE}${leaderboardPath(kind, 50)}`, /\/online\/leaderboard\?kind=[a-z]+&limit=50&offset=50$/);
  }
});

test("normalizeLeaderboard: server rank/points only, malformed rows skipped", () => {
  const data = page("gomoku", [
    entry(1, "id_a", "小林", 12, "human"),
    entry(2, "id_b", "诺里", 9.5, "agent"),
    { rank: 3, identity_id: "id_c", display: "缺积分", kind: "human" },
    { rank: "4", identity_id: "id_d", display: "坏名次", points: 3, kind: "human" },
    { rank: 5, identity_id: "", display: "没身份", points: 3, kind: "human" },
    entry(6, "id_e", "", 3, "human"),
  ], { total: 120, offset: 0 });
  const parsed = normalizeLeaderboard(data, "gomoku");
  assert.equal(parsed.kind, "gomoku");
  // Missing points / string rank / missing id / empty display are skipped:
  // rank and points come only from complete server values.
  assert.deepEqual(parsed.entries, [
    { rank: 1, identity_id: "id_a", display: "小林", points: 12, kind: "human" },
    { rank: 2, identity_id: "id_b", display: "诺里", points: 9.5, kind: "agent" },
  ]);
  assert.equal(parsed.total, 120);
  assert.equal(parsed.offset, 0);
  assert.equal(parsed.limit, LEADERBOARD_PAGE);
  assert.equal(parsed.hasMore, true);
});

test("normalizeLeaderboard: kind survives only as a validated human/agent marker", () => {
  // A valid marker is kept verbatim; anything else (older response, typo, number,
  // missing) becomes null so the row shows no badge instead of guessing.
  const rows = [
    entry(1, "id_a", "小林", 12, "human"),
    entry(2, "id_b", "诺里", 9.5, "agent"),
    entry(3, "id_c", "旧响应", 8),
    entry(4, "id_d", "大写", 7, "HUMAN"),
    entry(5, "id_e", "数字", 6, 1),
    entry(6, "id_f", "别的角色", 5, "spectator"),
  ];
  const parsed = normalizeLeaderboard(page("all", rows), "all");
  assert.deepEqual(parsed.entries.map((row) => row.kind), ["human", "agent", null, null, null, null]);
  // The marker never rewrites other server fields.
  assert.deepEqual(parsed.entries.map((row) => row.rank), [1, 2, 3, 4, 5, 6]);
});

test("normalizeLeaderboard: without total, only a full page allows more", () => {
  const full = Array.from({ length: LEADERBOARD_PAGE }, (_, i) => entry(i + 1, `id_${i}`, `P${i}`, i));
  const short = full.slice(0, 10);
  const noTotal = (entries) => ({ kind: "all", entries, offset: 0 });
  assert.equal(normalizeLeaderboard(noTotal(full), "all").hasMore, true);
  assert.equal(normalizeLeaderboard(noTotal(short), "all").hasMore, false);
});

test("七个板块：总榜在前，其后是六个棋种", () => {
  assert.deepEqual([...LEADERBOARD_KINDS], ["all", "gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]);
});

/* ---------------- Minimal DOM ---------------- */

function makeNode(tag = "div", doc = null) {
  const names = new Set();
  const node = {
    tagName: String(tag).toUpperCase(),
    id: "",
    open: false,
    value: "",
    disabled: false,
    tabIndex: 0,
    title: "",
    dataset: {},
    children: [],
    attrs: {},
    handlers: new Map(),
    isConnected: true,
    style: {},
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    getAttribute(name) { return node.attrs[name] ?? null; },
    removeAttribute(name) { delete node.attrs[name]; },
    addEventListener(type, fn) { node.handlers.set(type, fn); },
    removeEventListener(type) { node.handlers.delete(type); },
    fire(type, payload = {}) { return node.handlers.get(type)?.(payload); },
    focus() {
      node.focused = true;
      if (doc) doc.activeElement = node;
    },
    closest() { return null; },
    querySelector(selector) {
      if (!selector.startsWith(".")) return null;
      const classes = selector.slice(1).split(".");
      return findDescendant(node, (n) => classes.every((name) => n.classList.contains(name)));
    },
    querySelectorAll(selector) {
      if (selector !== ".leader-tab") return [];
      return collect(node, (n) => n.classList.contains("leader-tab"));
    },
  };
  node.classList = {
    add: (...list) => list.forEach((name) => names.add(name)),
    remove: (...list) => list.forEach((name) => names.delete(name)),
    toggle: (name, force) => {
      const on = force === undefined ? !names.has(name) : !!force;
      if (on) names.add(name); else names.delete(name);
      return on;
    },
    contains: (name) => names.has(name),
  };
  Object.defineProperty(node, "className", {
    get: () => [...names].join(" "),
    set: (value) => {
      names.clear();
      String(value || "").split(/\s+/).filter(Boolean).forEach((name) => names.add(name));
    },
  });
  Object.defineProperty(node, "textContent", {
    get: () => node._text || "",
    set: (value) => { node._text = String(value == null ? "" : value); if (node._text === "") node.children = []; },
  });
  return node;
}

function findDescendant(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const hit = findDescendant(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function collect(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (predicate(child)) out.push(child);
    collect(child, predicate, out);
  }
  return out;
}

const byClass = (root, name) => (root.classList && root.classList.contains(name) ? root
  : findDescendant(root, (n) => !!n.classList && n.classList.contains(name)));

/** Visible text of a node tree (textContent on each node plus children). */
const nodeText = (node) => (node._text || "") + (node.children || []).map(nodeText).join("");

function harness() {
  const byId = new Map();
  for (const id of ["leaderboard-kinds", "leaderboard-body", "leaderboard-count", "leaderboard-more",
    "leaderboard-dialog", "leaderboard-open", "leaderboard-close", "leaderboard-close-foot"]) {
    const node = makeNode("div");
    node.id = id;
    byId.set(id, node);
  }
  const calls = [];
  const document = {
    hidden: false,
    activeElement: null,
    createElement: (tag) => makeNode(tag, document),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  // createLeaderboard 读的是运行环境的 document（真实 ES 模块，不是 vm 沙箱）。
  globalThis.document = document;
  const online = {
    data: {
      configured: true, connected: true, writable: true,
      base_url: "https://lobby.example",
      profiles: { human: null, agent: null },
      lobby: { roster: [], rooms: [] },
    },
  };
  const board = createLeaderboard({
    online,
    api: (path) => new Promise((resolve, reject) => calls.push({ path, resolve, reject })),
    errorText: () => "排行榜暂时读不到，稍后再试。",
    showHubTab: () => {},
  });
  board.init();
  const kindsHost = () => byId.get("leaderboard-kinds");
  return {
    board,
    byId,
    byIdMap: byId,
    calls,
    document,
    online,
    body: () => byId.get("leaderboard-body"),
    more: () => byId.get("leaderboard-more"),
    count: () => byId.get("leaderboard-count"),
    /** The dialog has to look open; the fake node has no showModal/close. */
    dialog() { const node = byId.get("leaderboard-dialog"); node.open = true; return node; },
    open() { this.dialog(); board.open(); },
    tab(kind) {
      return kindsHost().children.find((node) => node.dataset.kind === kind) || null;
    },
    rows() {
      const list = byClass(byId.get("leaderboard-body"), "leader-list");
      return list ? list.children : [];
    },
    rowName(row) { return row.children[1].children[0].textContent; },
    /** The retry button currently rendered inside the leaderboard body. */
    retry() {
      return findDescendant(byId.get("leaderboard-body"), (n) => n.tagName === "BUTTON");
    },
  };
}

const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

/* ---------------- Page state and races ---------------- */

test("Tab race: a late response for the previous tab never overwrites the current one", async () => {
  const h = harness();
  h.open();
  h.tab("gomoku").fire("click");
  h.tab("chess").fire("click");
  assert.equal(h.calls.length, 3, "总榜 + 两个切换请求");
  assert.match(h.calls[1].path, /kind=gomoku/);
  assert.match(h.calls[2].path, /kind=chess/);

  // The newer chess response arrives first, the older all/gomoku ones lag behind.
  h.calls[2].resolve(page("chess", [entry(1, "id_c", "棋手", 6)], { total: 1 }));
  await flush();
  h.calls[0].resolve(page("all", [entry(1, "id_x", "旧总榜", 9)], { total: 1 }));
  h.calls[1].resolve(page("gomoku", [entry(1, "id_g", "旧榜", 5)], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["棋手"]);
  assert.equal(h.tab("chess").classList.contains("is-active"), true);
  assert.equal(h.tab("all").classList.contains("is-active"), false);
});

test("Load more: offset advances, rows append without duplicates, last page hides it", async () => {
  const h = harness();
  h.open();
  assert.match(h.calls[0].path, /kind=all&limit=50&offset=0/);
  const first = Array.from({ length: 50 }, (_, i) => entry(i + 1, `id_${i}`, `P${i}`, 100 - i));
  h.calls[0].resolve(page("all", first, { total: 120 }));
  await flush();
  assert.equal(h.rows().length, 50);
  assert.equal(h.more().classList.contains("hidden"), false);
  assert.equal(h.count().textContent, "已显示 50 / 120 位");

  h.more().fire("click");
  assert.match(h.calls[1].path, /offset=50/);
  // A duplicated identity within a page keeps one row, not two.
  const second = Array.from({ length: 50 }, (_, i) => entry(i + 51, `id_${i + 50}`, `P${i + 50}`, 50 - i));
  h.calls[1].resolve(page("all", [first[0], ...second.slice(0, 49)], { total: 120, offset: 50 }));
  await flush();
  assert.equal(h.rows().length, 99);
  assert.equal(new Set(h.rows().map((row) => h.rowName(row))).size, 99);

  h.more().fire("click");
  // The offset follows the rows the server actually returned (50 + 50 = 100).
  assert.match(h.calls[2].path, /offset=100/);
  h.calls[2].resolve(page("all", Array.from({ length: 20 }, (_, i) => entry(i + 101, `id_${i + 100}`, `P${i + 100}`, 5)), { total: 120, offset: 100 }));
  await flush();
  assert.equal(h.rows().length, 119);
  assert.equal(h.more().classList.contains("hidden"), true, "最后一页收起「加载更多」");
});

test("A failed first page shows an error and retries from offset 0", async () => {
  const h = harness();
  h.open();
  h.calls[0].reject(err503());
  await flush();
  const retry = h.retry();
  assert.ok(retry, "错误态要有重试按钮");
  assert.match(nodeText(h.body()), /排行榜暂时读不到/);
  h.retry().fire("click");
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].path, /offset=0/);
});

test("An empty board says there are no scores yet, not that no game was played", async () => {
  const h = harness();
  h.open();
  h.calls[0].resolve(page("all", [], { total: 0 }));
  await flush();
  assert.equal(h.rows().length, 0);
  assert.match(nodeText(h.body()), /暂无积分记录/);
  // Old finished games (or zero-point resigns) can exist, so the copy must not
  // claim no game has ever been settled.
  assert.doesNotMatch(nodeText(h.body()), /还没有结算过的对局/);
});

test("Rows show the nickname plus 玩家/AI marker in server order and never any identity_id text", async () => {
  const h = harness();
  const uid = "id_ABCDEFGHIJKLMNOPQRSTUV";
  h.open();
  // Server order (rank 2 first) must be preserved: no client-side sorting.
  h.calls[0].resolve(page("all", [
    entry(2, "id_agentxyz", "诺里", 9, "agent"),
    entry(1, uid, "小林", 12, "human"),
  ], { total: 2 }));
  await flush();
  const rows = h.rows();
  assert.deepEqual(rows.map((row) => h.rowName(row)), ["诺里", "小林"], "按服务端顺序画，不本地排行");

  const human = rows[1];
  const humanText = nodeText(human);
  assert.ok(humanText.includes("小林"));
  assert.ok(humanText.includes("玩家"), "human rows carry the 玩家 marker");
  assert.ok(humanText.includes("12 分"), "points are drawn as server value");
  assert.ok(!humanText.includes(uid), "no visible identity_id");
  assert.ok(!humanText.includes(uid.slice(-4)), "not even the UID tail");
  assert.doesNotMatch(humanText, /\(|\)/, "no parenthesised id remains");

  const agent = rows[0];
  assert.ok(nodeText(agent).includes("AI"), "agent rows carry the AI marker");
  assert.ok(!nodeText(agent).includes("id_agentxyz"));
  const badge = agent.children[1].children.find((n) => n.classList.contains("leader-kind"));
  assert.ok(badge && badge.classList.contains("is-agent"));
});

test("A row without a valid kind shows no marker at all (older response safe)", async () => {
  const h = harness();
  h.open();
  h.calls[0].resolve(page("all", [
    entry(1, "id_1", "旧响应", 5),
    entry(2, "id_2", "大写", 4, "HUMAN"),
    entry(3, "id_3", "别的角色", 3, "spectator"),
  ], { total: 3 }));
  await flush();
  for (const row of h.rows()) {
    const badge = row.children[1].children.find((n) => n.classList.contains("leader-kind"));
    assert.equal(badge, undefined, "kind 不合法就不加徽标");
    assert.ok(!nodeText(row).includes("玩家"));
    assert.ok(!nodeText(row).includes("AI"));
  }
});

/* ---------------- Focus and connection ---------------- */

test("An initial error render never steals focus from the tabs/opener", async () => {
  const h = harness();
  h.open();
  const tab = h.document.createElement("button");
  tab.id = "leaderboard-tab-all";
  h.document.activeElement = tab;
  h.calls[0].reject(err503());
  await flush();
  const retry = h.retry();
  assert.ok(retry, "error state has a retry button");
  assert.equal(h.document.activeElement, tab, "initial error must not move focus");
  assert.notEqual(retry.focused, true);
});

test("Keyboard retry returns focus to the newly rendered retry button", async () => {
  const h = harness();
  h.open();
  h.calls[0].reject(err503());
  await flush();
  const first = h.retry();
  assert.ok(first);
  // Simulate keyboard activation: the button holds focus when it is pressed.
  first.focus();
  assert.equal(h.document.activeElement, first);
  first.fire("click");

  // Loading rerender destroyed the old node; the next error render rebuilds one.
  assert.equal(h.calls.length, 2);
  h.calls[1].reject(err503());
  await flush();
  const second = h.retry();
  assert.ok(second);
  assert.notEqual(second, first, "a new retry node was rendered");
  assert.equal(h.document.activeElement, second, "focus follows the rebuilt retry");
  assert.equal(second.focused, true);
});

test("A retry pressed without focus does not move focus later", async () => {
  const h = harness();
  h.open();
  h.calls[0].reject(err503());
  await flush();
  const first = h.retry();
  h.document.activeElement = null;
  first.fire("click");
  h.calls[1].reject(err503());
  await flush();
  const second = h.retry();
  assert.notEqual(second, first);
  assert.notEqual(second.focused, true, "the rebuilt retry is not auto-focused");
  assert.notEqual(h.document.activeElement, second, "no focus intent was recorded from an unfocused press");
});

test("Retry focus intent is dropped on success and on tab switch", async () => {
  const h = harness();
  h.open();
  h.calls[0].reject(err503());
  await flush();
  const first = h.retry();
  first.focus();
  first.fire("click");
  h.calls[1].resolve(page("all", [entry(1, "id_a", "小林", 10, "human")], { total: 1 }));
  await flush();
  assert.equal(h.retry(), null, "no retry exists after success");
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["小林"]);

  // A tab switch also discards a pending intent: the next error render must not
  // auto-focus its retry.
  h.tab("gomoku").fire("click");
  h.calls[2].reject(err503());
  await flush();
  const second = h.retry();
  assert.ok(second);
  assert.notEqual(second.focused, true, "success cleared the focus intent");
});

test("Reconnect while the dialog is open reloads once from offset 0, without stale rows", async () => {
  const h = harness();
  h.open();
  h.calls[0].resolve(page("all", [entry(1, "id_a", "旧行", 9, "human")], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["旧行"]);

  // Poll sees the socket drop: stale rows are dropped immediately.
  h.online.data.connected = false;
  h.board.syncConnection(false);
  assert.equal(h.rows().length, 0, "stale rows must be cleared");
  assert.match(nodeText(h.body()), /还没连上在线大厅/);

  // Reconnect: one quiet reload from offset 0.
  h.online.data.connected = true;
  h.board.syncConnection(true);
  assert.equal(h.calls.length, 2, "reconnect triggers exactly one request");
  assert.match(h.calls[1].path, /kind=all&limit=50&offset=0/);

  // More polls while it is in flight must not stack another request.
  h.board.syncConnection(true);
  h.board.syncConnection(true);
  assert.equal(h.calls.length, 2, "no request stacking while the reload is in flight");

  h.calls[1].resolve(page("all", [entry(1, "id_b", "新行", 8, "agent")], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["新行"]);
});

/* ---------------- Session (lobby) switches ---------------- */

test("Session switch in flight: the previous lobby's page never lands, one fresh request", async () => {
  const h = harness();
  h.open();
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0].path, /kind=all&limit=50&offset=0/);

  // The poll reports another lobby while the first page is still in flight.
  h.online.data.base_url = "https://lobby-b.example";
  h.board.syncConnection(true);
  assert.equal(h.calls.length, 2, "the new session issues exactly one page request");
  assert.match(h.calls[1].path, /kind=all&limit=50&offset=0/);
  // Nothing from the old lobby is on screen while the new page loads.
  assert.equal(h.rows().length, 0);

  // The late page from lobby A is discarded, not appended to lobby B.
  h.calls[0].resolve(page("all", [entry(1, "id_a", "旧大厅", 99, "human")], { total: 1 }));
  await flush();
  assert.equal(h.rows().length, 0, "rows from the previous lobby must not land");
  assert.doesNotMatch(nodeText(h.body()), /旧大厅/);
  assert.equal(h.calls.length, 2, "the discarded page must not trigger a third request");

  h.calls[1].resolve(page("all", [entry(1, "id_b", "新大厅", 8, "human")], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["新大厅"]);
});

test("Connected→connected lobby switch clears rows and reloads exactly once", async () => {
  const h = harness();
  h.open();
  h.calls[0].resolve(page("all", [entry(1, "id_a", "旧行", 9, "human")], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["旧行"]);

  h.online.data.base_url = "https://lobby-b.example";
  h.board.syncConnection(true);
  assert.equal(h.rows().length, 0, "the old lobby's rows are dropped immediately");
  assert.equal(h.calls.length, 2, "one reload for the new session");
  assert.match(h.calls[1].path, /kind=all&limit=50&offset=0/);

  // Further polls with the same session must not stack another request.
  h.board.syncConnection(true);
  h.board.syncConnection(true);
  assert.equal(h.calls.length, 2, "no request stacking while the reload is in flight");

  h.calls[1].resolve(page("all", [entry(1, "id_b", "新行", 8, "agent")], { total: 1 }));
  await flush();
  assert.deepEqual(h.rows().map((row) => h.rowName(row)), ["新行"]);
  h.board.syncConnection(true);
  assert.equal(h.calls.length, 2, "same session after load stays quiet");
});

/* ---------------- Static structure ---------------- */

test("Entry button follows the online tab; dialog has total plus six boards, load more, close", () => {
  const nav = html.indexOf('<nav class="hub-tabs"');
  const tablist = html.indexOf('<div class="hub-tablist"');
  const onlineTab = html.indexOf('id="tab-online"');
  const leaderboard = html.indexOf('id="leaderboard-open"');
  assert.ok(nav > 0 && tablist > nav && onlineTab > tablist && leaderboard > onlineTab,
    "按钮要在「在线大厅」之后");
  assert.match(html, /id="leaderboard-open"[^>]*aria-haspopup="dialog"[^>]*aria-controls="leaderboard-dialog"/);
  assert.match(html, /<dialog id="leaderboard-dialog"/);
  assert.match(html, /id="leaderboard-kinds"[^>]*role="tablist"/);
  assert.match(html, /id="leaderboard-body"[^>]*aria-live="polite"/);
  assert.match(html, /id="leaderboard-more"/);
  assert.match(html, /id="leaderboard-close"/);
  // Total board plus six games: labels are generated from data, all seven exist.
  assert.match(rosterSource, /LEADERBOARD_KINDS/);
  assert.match(leaderboardSource, /kind === "all" \? "总榜"/);
  assert.match(css, /\.leader-tab\b/);
  assert.match(css, /\.leader-row\b/);
});

test("Marker styling reuses the roster chip language and rows stay width-bounded", () => {
  assert.match(css, /\.leader-kind \{[^}]*border-radius:\s*999px/, "same pill shape as the roster role chip");
  assert.match(css, /\.leader-kind\.is-agent \{[^}]*--pink/, "agent marker uses the pink family");
  assert.match(css, /\.leader-kind\.is-human \{[^}]*--sky/, "human marker uses the sky family");
  assert.match(css, /html\.dark \.leader-kind\.is-agent/, "dark theme covers the agent marker");
  // No stale UID styles: the marker is short, so the nickname keeps the ellipsis.
  assert.doesNotMatch(css, /\.leader-uid\b/, "the removed UID element must not leave CSS behind");
  assert.match(css, /\.leader-name \{[^}]*text-overflow:\s*ellipsis/, "the nickname may truncate");
  assert.match(css, /\.leader-kind \{[^}]*flex:\s*none/, "the marker never squeezes");
  assert.match(css, /\.leader-points \{[^}]*flex:\s*none/, "points keep their own column");
});
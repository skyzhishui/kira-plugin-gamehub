/* screenshot-observation.test.js — frozen public screenshot page.
 *
 * Locks the contract lane C drives from the backend: window.renderObservation
 * accepts one allowlisted public observation, the shared renderer is wired for a
 * read-only spectator frame, and a terminal resultText is shown in full. The
 * real board markup is covered by the browser capture check.
 *
 * Run: cd web && node --test tests/screenshot-observation.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDrawResult, isOver } from "../shared/match-render.js";

// screenshot.js registers window.renderObservation and keeps renderer
// construction inside the call, so importing it needs only an empty window.
globalThis.window = globalThis.window || {};
const {
  captionOf,
  observationOver,
  spectatorAvatar,
  spectatorKindLabel,
  spectatorMatch,
} = await import("../screenshot.js");

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("terminal snapshot: structured outcome or resultText both count as over", () => {
  assert.equal(observationOver({ outcome: { winners: [0] }, resultText: "" }), true);
  assert.equal(observationOver({ outcome: { winners: [] }, resultText: "" }), true);
  // resign/forfeit have no winners: resultText is the only terminal signal.
  assert.equal(observationOver({ outcome: null, resultText: "resign" }), true);
  assert.equal(observationOver({ resultText: "已结束" }), true);
  assert.equal(observationOver({ outcome: null, resultText: null }), false);
  assert.equal(observationOver({ outcome: null, resultText: "" }), false);
  assert.equal(observationOver({}), false);
  assert.equal(observationOver(null), false);
});

test("terminal chess metadata receives over without mutating the live view or inventing a result", async () => {
  const { metaText } = await import("../games/chess/logic.js");
  const input = { kind: "chess", view: { turn: "w", over: false }, status: { resultText: "认输", outcome: null } };
  const frozen = spectatorMatch(input);
  assert.equal(metaText(frozen.view, "").turnText, "对局结束");
  assert.equal(frozen.status.outcome, null);
  assert.equal(frozen.view.result, undefined);
  assert.equal(input.view.over, false);
  assert.equal(metaText(input.view, "").turnText, "白方行棋");
});

test("public seat drivers are bridged to schema-2 mode_options without mutation", () => {
  const input = {
    id: "match-1",
    kind: "gomoku",
    version: 4,
    seats: [
      { name: "小林", kind: "human", joined: true, driver: "human" },
      { name: "在线 AI", kind: "ai", joined: true, driver: "agent" },
    ],
    mode_options: { schema: 2 },
    status: { waitingOn: [1], outcome: null, resultText: null },
    me: null,
  };
  const view = spectatorMatch(input);
  assert.deepEqual(view.mode_options.seat_drivers, ["human", "agent"]);
  assert.equal(view.mode_options.schema, 2);
  assert.equal(view.me, null);
  assert.equal(view.status.waitingOn.length, 1, "live turn is kept");
  assert.equal(input.mode_options.seat_drivers, undefined, "input stays untouched");
  assert.equal(input.status.waitingOn.length, 1);

  const fromList = spectatorMatch({
    seats: [{ kind: "human" }, { kind: "ai" }],
    mode_options: { schema: 2, seat_drivers: ["human", "agent"] },
  });
  assert.deepEqual(fromList.mode_options.seat_drivers, ["human", "agent"]);

  // Legacy ai seats must not fall back to the local host persona.
  const legacyAi = spectatorMatch({
    seats: [{ kind: "human" }, { kind: "ai" }, { kind: "bot" }],
    mode_options: {},
  });
  assert.deepEqual(legacyAi.mode_options.seat_drivers, ["human", "agent", "bot"]);
});

test("terminal frame clears the turn marker and keeps the full result text", () => {
  const view = spectatorMatch({
    id: "match-1",
    kind: "gomoku",
    version: 7,
    seats: [{ kind: "human" }, { kind: "ai" }],
    mode_options: { schema: 2, seat_drivers: ["human", "agent"] },
    status: { waitingOn: [1], outcome: null, resultText: "黑方认输，白方胜" },
  });
  assert.deepEqual(view.status.waitingOn, []);
  const caption = captionOf(view);
  assert.ok(caption.startsWith("match-1 · 观战视角 · 版本 7"), caption);
  assert.ok(caption.endsWith("黑方认输，白方胜"), caption);

  const long = "积分 +48 · -24 · -24；地主春天并打出两枚炸弹，结算分数已按基础分翻倍";
  assert.ok(captionOf({ id: "m", version: 9, status: { resultText: long } }).endsWith(long));
  assert.ok(captionOf({ id: "m", version: 9, status: { outcome: { winners: [1], text: "将死" } } }).endsWith("将死"));
  assert.ok(captionOf({ id: "m", version: 9, status: { outcome: { winners: [] }, resultText: "" } }).endsWith("已结束"));
  assert.doesNotMatch(captionOf({ id: "m", version: 9, status: {} }), /已结束|观战中/);
});

test("reason-only online terminal renders seats without an active ring or thinking pill", async (t) => {
  function element() {
    const node = {
      children: [], className: "", dataset: {}, style: {},
      set textContent(value) { this.children = []; this.text = value; },
      appendChild(child) { this.children.push(child); },
      setAttribute() {},
      addEventListener() {},
      getContext: () => null,
      remove() {},
      classList: {
        add(name) { this.toggle(name, true); },
        toggle(name, enabled) {
          const classes = new Set(node.className.split(/\s+/).filter(Boolean));
          if (enabled) classes.add(name);
          else classes.delete(name);
          node.className = [...classes].join(" ");
        },
      },
    };
    return node;
  }
  const nodes = new Map(["capture", "caption", "seats", "board-shell", "board-meta"].map((id) => [id, element()]));
  const globals = {
    document: {
      createElement: element,
      createTextNode: element,
      getElementById: (id) => nodes.get(id),
      images: [],
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: queueMicrotask,
  };
  Object.assign(globalThis, globals);
  window.matchMedia = () => ({ matches: true });
  t.after(() => {
    for (const name of Object.keys(globals)) delete globalThis[name];
    delete window.matchMedia;
  });

  const input = {
    id: "room-terminal",
    kind: "gomoku",
    version: 7,
    seats: [
      { kind: "human", name: "玩家1", joined: true, driver: "human" },
      { kind: "ai", name: "在线 AI", joined: true, driver: "agent" },
    ],
    view: { size: 15, toPlay: 2 },
    status: { waitingOn: [], outcome: null, resultText: "对局结束 · 认输" },
  };
  const byClass = (node, name) => [
    ...(node.className.split(/\s+/).includes(name) ? [node] : []),
    ...node.children.flatMap((child) => byClass(child, name)),
  ];
  const host = nodes.get("seats");
  await window.renderObservation({ ...input, status: { ...input.status, resultText: null } });
  assert.deepEqual(byClass(host, "active").map((seat) => seat.dataset.seat), ["1"]);
  assert.equal(byClass(host, "think").length, 1);
  assert.equal(byClass(host, "wiggle").length, 1);

  await window.renderObservation(input);
  assert.equal(byClass(host, "seat").length, 2);
  for (const marker of ["active", "think", "wiggle"]) {
    assert.equal(byClass(host, marker).length, 0, marker);
  }
  assert.equal(nodes.get("caption").text, "room-terminal · 观战视角 · 版本 7 · 对局结束 · 认输");
  const view = spectatorMatch(input);
  assert.equal(view.status.outcome, null);
  assert.equal(isDrawResult(view), false);
  assert.equal(isOver(view), false, "the live terminal predicate is unchanged");
});

test("spectator seats use a first-character placeholder and no identity pill", () => {
  assert.deepEqual(spectatorAvatar({ identity: "agent" }), { fallback: true });
  assert.equal(spectatorKindLabel({ seat: { kind: "ai" }, index: 1 }), "");
});

test("screenshot.js wires the shared renderer read-only", () => {
  const src = read("screenshot.js");
  assert.match(src, /createMatchRender\(/);
  assert.match(src, /isCardGame\(view\)/);
  assert.match(src, /activeRender\.seats\(view\)/);
  assert.match(src, /activeRender\.board\(view\)/);
  assert.match(src, /avatars: spectatorAvatar/);
  assert.match(src, /kindLabelOf: spectatorKindLabel/);
  assert.match(src, /canAct: false/, "board input stays closed");
  assert.match(src, /delegateName: \(\) => ""/, "no host persona name is printed");
  assert.match(src, /import \{ createMatchRender, isCardGame \} from "\.\/shared\/match-render\.js\?v=k\d+"/);

  // No session, transport, storage, chat or action module may enter this page.
  for (const forbidden of [
    /\.\/shared\/api\.js/, /\.\/shared\/chat\.js/, /\.\/shared\/online/, /online-hub\.js/,
    /chat-panel\.js/, /\bfetch\s*\(/, /localStorage|sessionStorage/, /new WebSocket/,
    /addEventListener\s*\(/,
  ]) {
    assert.doesNotMatch(src, forbidden);
  }
});

test("screenshot.html exposes the fixed capture interface with versioned assets", () => {
  const html = read("screenshot.html");
  for (const id of ["capture", "caption", "seats", "board-shell", "board-meta"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  const script = html.match(/<script\b[^>]*src="([^"]+)"/)?.[1] || "";
  assert.match(script, /\.\/screenshot\.js\?v=k\d+$/);
  const app = html.match(/<link\b[^>]*href="\.\/app\.css\?v=([^"]+)"/)?.[1];
  assert.ok(app, "app.css needs a cache token");
  const cards = ["doudizhu/table.css", "uno/table.css"].map((rel) => {
    const m = html.match(new RegExp(`href="\\./games/${rel.replace(/\./g, "\\.")}\\?v=([^"]+)"`));
    assert.ok(m, `${rel} must be linked with a cache token`);
    return m[1];
  });
  assert.equal(cards.length, 2);

  const matchHtml = read("match.html");
  const matchApp = matchHtml.match(/href="\.\/app\.css\?v=([^"]+)"/)?.[1];
  assert.equal(app, matchApp, "screenshot and match page share the app.css revision");
  for (const rel of ["doudizhu/table.css", "uno/table.css"]) {
    const inMatch = matchHtml.match(new RegExp(`href="\\./games/${rel.replace(/\./g, "\\.")}\\?v=([^"]+)"`))?.[1];
    const inShot = html.match(new RegExp(`href="\\./games/${rel.replace(/\./g, "\\.")}\\?v=([^"]+)"`))?.[1];
    assert.equal(inShot, inMatch, `${rel} revision must match the match page`);
  }
});

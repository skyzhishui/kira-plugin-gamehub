/* Focused Chrome smoke test: real lobby/match DOM, mock API and local static files. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";

const chrome = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"]
  .find((path) => path && existsSync(path));
assert.ok(chrome, "Set CHROME to the Chrome/Chromium executable");
const api = "/api/plugin/kira-plugin-gamehub";
const page = "/page/plugin/kira-plugin-gamehub/hub";
const players = [{ seat: 0, name: "First" }, { seat: 1, name: "Second" }];
const chessLabels = ["白方", "黑方"];
const activeMatches = [
  { id: "chess", kind: "chess", labels: chessLabels, players },
  { id: "gomoku", kind: "gomoku", labels: ["黑", "白"], players },
  { id: "cached", kind: "chess", players },
  { id: "lineup", kind: "doudizhu", players: [...players, { seat: 2 }],
    labels: ["甲", "乙", "丙"], mode_options: { lineup: "nori_agent" } },
];
const server = createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    if (pathname.startsWith(`${api}/`)) {
      const endpoint = pathname.slice(api.length);
      const match = /^\/matches\/(chess|legacy)$/.exec(endpoint);
      let data = {};
      if (endpoint === "/games") data = { games: [], active_matches: activeMatches };
      else if (endpoint === "/identity") data = { name: "Tester" };
      else if (match) {
        const id = match[1];
        const kind = id === "legacy" ? "reversi" : id;
        data = { match: {
          id, kind, me: 0, version: 1, log: [], status: {},
          labels: kind === "chess" ? chessLabels : ["白", "黑"],
          seats: [{ kind: "human", joined: true }, ...(id === "legacy" ? [] : [{ kind: "ai", name: "Rival" }])],
          view: kind === "chess"
            ? { you: "w", turn: "w", board: ".".repeat(64), legal: ["a7a8q", "a7a8r", "a7a8b", "a7a8n"] }
            : { toPlay: 1, cells: Array(64).fill(0) },
        } };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data }));
      return;
    }
    if (!pathname.startsWith(`${page}/`)) throw new Error("not found");
    const file = new URL(`../${pathname.slice(page.length + 1) || "index.html"}`, import.meta.url);
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" }[extname(file.pathname)];
    if (type) res.setHeader("content-type", type);
    const probe = probes[pathname.slice(page.length + 1)];
    if (!probe) { res.end(await readFile(file)); return; }
    let html = await readFile(file, "utf8");
    const theme = searchParams.get("theme");
    if (theme === "light" || theme === "dark") {
      // Seed the host preference before the real app's theme script runs.
      html = html.replace("<head>", `<head><script>localStorage.setItem('theme', '${theme}')</script>`);
    }
    res.end(html.replace("</body>", `${probe}</body>`));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

// Probe actual rendered elements rather than matching source strings.
const result = (name, expr) => `<script>(()=>{const t=setInterval(()=>{try{const value=(${expr})();if(value==null)return;clearInterval(t);document.body.dataset.${name}=JSON.stringify(value)}catch{}},20)})()</script>`;
const render = async (url, profile, width) => {
  const { stdout } = await promisify(execFile)(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${profile}`, `--window-size=${width},1000`, "--virtual-time-budget=3000", "--dump-dom", url,
  ], { timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  const value = /data-observed="([^"]*)"/.exec(stdout)?.[1];
  assert.ok(value, `no rendered result for ${url}`);
  return JSON.parse(value.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
};

const probes = {
  "index.html": result("observed", `() => {
    const rows = [...document.querySelectorAll('.am-card[data-match-id]')];
    if (!rows.length) return null;
    return rows.map(row => [row.dataset.matchId, [...row.querySelectorAll('.stone-ic, .am-seat-ord')].map(
      mark => mark.classList.contains('am-seat-ord') ? mark.textContent : [...mark.classList].find(c => /^s[12]$/.test(c)))]);
  }`),
  "match.html": result("observed", `() => {
    const meta = document.querySelector('.ch-meta, .rv-meta');
    const state = document.querySelector('#status-line');
    if (!meta || !state) return null;
    const board = document.querySelector('canvas.ch-board, canvas.rv-board');
    return { status: state.textContent, width: meta.getBoundingClientRect().width,
      cap: getComputedStyle(meta).maxWidth, height: meta.getBoundingClientRect().height,
      dark: document.documentElement.classList.contains('dark'),
      coordColor: board ? getComputedStyle(board).getPropertyValue('--ch-coord').trim() : '',
      ghost: document.querySelector('.ghost-seat')?.textContent || '', name: document.querySelector('.seat-name')?.textContent || '' };
  }`),
};

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}${page}`;
const dir = await mkdtemp(join(tmpdir(), "kira-chess-chrome-"));
try {
  assert.deepEqual(await render(`${base}/index.html`, join(dir, "lobby"), 1280), [
    ["chess", ["s2", "s1"]], ["gomoku", ["s1", "s2"]], ["cached", ["s1", "s2"]], ["lineup", ["1", "2", "3"]],
  ]);
  for (const [width, cap] of [[1280, 760], [1920, 880]]) {
    for (const [theme, coordColor] of [["light", "rgb(46, 84, 120)"], ["dark", "rgb(214, 230, 248)"]]) {
      const row = await render(`${base}/match.html?id=chess&t=test&theme=${theme}`, join(dir, `${width}-${theme}`), width);
      assert.match(row.status, /轮到你走棋/);
      assert.match(row.cap, new RegExp(`${cap}px`));
      assert.ok(row.width > 560 && row.width <= cap + 1, JSON.stringify(row));
      assert.equal(row.height, 40);
      assert.equal(row.dark, theme === "dark", `${width} ${theme}: theme follows localStorage`);
      assert.equal(row.coordColor, coordColor);
      assert.equal(row.name, "白方");
    }
  }
  const legacy = await render(`${base}/match.html?id=legacy&t=test`, join(dir, "legacy"), 1920);
  assert.equal(legacy.ghost, "黑方虚位以待");
  assert.equal(legacy.name, "白方");
  assert.match(legacy.cap, /560px/);
  assert.equal(legacy.height, 42);
  console.log("Kira Chrome: lobby labels, chess turn copy, desktop widths, themes, and legacy Reversi seat passed");
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}

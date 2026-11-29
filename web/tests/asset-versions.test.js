/* asset-versions.test.js — 缓存失效契约（改 app.css / hub.js / match.js 时同步提升引用版本号）。
 *
 * 与 module-cache.test.js 分工：那边守模块图共用同一 k 版本；这里守
 * 1) app.css 的两页引用都有 ?v= 且一致；
 * 2) 入口脚本两页一致、无无版本引用；
 * 3) games/registry.js 的目录模块版本足以绕过旧缓存（本次 aeroplane ≥6）；
 * 4) 飞行棋模块图共用同一 logic 版本，避免加载第二份过期实例。
 *
 * Run: cd web && node --test tests/asset-versions.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

function pageRefs(html) {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*href="([^"]+)"/g)) out.push(m[1]);
  for (const m of html.matchAll(/<script\b[^>]*src="([^"]+)"/g)) out.push(m[1]);
  return out;
}
const refsOf = (html, file) => pageRefs(html).filter((href) => href.split("?")[0].replace(/^\.\.?\//, "").endsWith(file));
const versionOf = (href) => href.match(/\?v=([^&"']+)/)?.[1] ?? null;

test("app.css：两页引用都有版本号且一致", () => {
  const versions = new Set();
  for (const page of ["index.html", "match.html"]) {
    const refs = refsOf(read(page), "app.css");
    assert.equal(refs.length, 1, `${page} 必须恰好引用一次 app.css`);
    const version = versionOf(refs[0]);
    assert.ok(version, `${page} 的 app.css 缺少 ?v=，浏览器会继续用旧缓存`);
    versions.add(version);
  }
  assert.equal(versions.size, 1, `app.css 两页版本不一致：${[...versions].join(", ")}`);
});

test("入口脚本：两页都有版本号且同步", () => {
  const hub = refsOf(read("index.html"), "hub.js");
  const match = refsOf(read("match.html"), "match.js");
  assert.equal(hub.length, 1);
  assert.equal(match.length, 1);
  const hubVersion = versionOf(hub[0]);
  const matchVersion = versionOf(match[0]);
  assert.ok(hubVersion, "hub.js 缺少 ?v=");
  assert.ok(matchVersion, "match.js 缺少 ?v=");
  assert.equal(hubVersion, matchVersion, `hub.js=${hubVersion} 与 match.js=${matchVersion} 必须同步提升`);
});

test("games/registry.js：目录模块版本足以绕过旧缓存", () => {
  const src = read("games/registry.js");
  const aeroplane = Number(src.match(/k === "aeroplane"\) urls\[0\] \+= "\?v=(\d+)"/)?.[1]);
  const chess = Number(src.match(/k === "chess"\) urls\[0\] \+= "\?v=(\d+)"/)?.[1]);
  assert.ok(aeroplane >= 6, `aeroplane 模块版本应 ≥6（当前 ${aeroplane}），否则旧 board/index 仍被缓存`);
  assert.ok(chess >= 2, `chess 模块版本应 ≥2（当前 ${chess}）`);
});

test("飞行棋模块图共用同一 logic 版本，且入口引用带版本", () => {
  const versionFrom = (rel, file) => {
    const m = read(rel).match(new RegExp(`${file}\\?v=([^"']+)`));
    assert.ok(m, `${rel} 未给 ${file} 加 ?v=`);
    return m[1];
  };
  const versions = [
    versionFrom("games/aeroplane/index.js", "logic.js"),
    versionFrom("games/aeroplane/board.js", "logic.js"),
    versionFrom("games/aeroplane/motion.js", "logic.js"),
    versionFrom("shared/match-render.js", "../games/aeroplane/logic.js"),
  ];
  assert.equal(new Set(versions).size, 1, `logic.js 版本不一致：${versions.join(", ")}`);
  assert.ok(Number(versions[0]) >= 3, `logic.js 版本应 ≥3（当前 ${versions[0]}）`);
  assert.ok(versionFrom("games/aeroplane/index.js", "board.js"), "index.js → board.js 需要 ?v=");
  assert.ok(versionFrom("games/aeroplane/board.js", "motion.js"), "board.js → motion.js 需要 ?v=");
});

test("UNO 模块图：入口、牌桌、共享牌面解析均绕过旧缓存", () => {
  const registry = read("games/registry.js");
  const indexVersion = Number(registry.match(/k === "uno"\) urls\[0\] \+= "\?v=(\d+)"/)?.[1]);
  assert.ok(indexVersion >= 2, "UNO 入口必须绕过旧 index.js 缓存");
  assert.match(read("games/uno/index.js"), /from "\.\/table\.js\?v=\d+"/);
  const tableLogic = read("games/uno/table.js").match(/from "\.\/logic\.js(\?v=\d+)"/)?.[1];
  assert.ok(tableLogic, "UNO 牌桌必须使用版本化的 logic.js");
  const indexLogic = read("games/uno/index.js").match(/from "\.\/logic\.js(\?v=\d+)"/)?.[1];
  assert.equal(indexLogic, tableLogic, "UNO 入口与牌桌必须使用同一个 UNO logic.js");
  const matchLogic = read("shared/match-render.js").match(/from "\.\.\/games\/uno\/logic\.js(\?v=\d+)"/)?.[1];
  assert.equal(matchLogic, tableLogic, "对局记录与牌桌必须使用同一个 UNO logic.js");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("entry pages load fresh online, chat, API and spectator module URLs", () => {
  const edges = {
    "index.html": ["./hub.js"],
    "match.html": ["./match.js"],
    "screenshot.html": ["./screenshot.js"],
    "hub.js": ["./shared/api.js", "./shared/chat.js", "./online-hub.js", "./games/registry.js"],
    "match.js": ["./chat-panel.js", "./shared/api.js", "./shared/chat.js", "./shared/spectator.js", "./shared/match-render.js"],
    "screenshot.js": ["./shared/match-render.js"],
    "chat-panel.js": ["./shared/api.js", "./shared/spectator.js"],
    "shared/api.js": ["./spectator.js"],
    "shared/chat.js": ["./api.js"],
    "shared/match-render.js": ["./mode.js", "../games/registry.js", "../games/doudizhu/table.js"],
    "online-room.js": ["./shared/online-core.js", "./shared/kira-media.js", "./lobby-media.js", "./shared/match-render.js"],
    "online-hub.js": [
      "./shared/api.js", "./shared/online-core.js",
      // 棋盘模块改由共享渲染核心统一挂载：registry 的入口在 shared/match-render.js。
      "./shared/match-render.js", "./chat-panel.js", "./online-room.js", "./chat-live.js",
      "./online-link-control.js",
    ],
    "shared/online-core.js": ["./online.js", "./online.js", "./online.js"],
  };
  const minimumRevisions = new Map([
    ["index.html → ./hub.js", 79],
    ["screenshot.html → ./screenshot.js", 2],
    // Only the screenshot entry uses the new seat option. It can load a newer
    // renderer URL without invalidating the compatible live-page graph.
    ["screenshot.js → ./shared/match-render.js", 25],
    ["hub.js → ./online-hub.js", 79],
    ["online-hub.js → ./shared/online-core.js", 47],
    // The allow-http preference write and the two-step forget helper live in the
    // link-control module: bump it whenever it changes so the page never pairs
    // new markup with an old control.
    ["online-hub.js → ./online-link-control.js", 10],
    ["online-hub.js → ./chat-panel.js", 27],
    ["online-hub.js → ./online-room.js", 20],
    ["online-hub.js → ./chat-live.js", 6],
    ["online-hub.js → ./shared/match-render.js", 24],
    ["online-room.js → ./shared/match-render.js", 24],
    ["online-room.js → ./shared/online-core.js", 47],
    // kira-media 是插件自己的附件层（§1 起），与共享 k18 组分开计版本。
    ["online-room.js → ./shared/kira-media.js", 3],
    ["online-room.js → ./lobby-media.js", 47],
    ["shared/match-render.js → ../games/doudizhu/table.js", 17],
    ["shared/match-render.js → ../games/registry.js", 17],
    ["shared/match-render.js → ./mode.js", 18],
    ["shared/online-core.js → ./online.js", 47],
    ["match.html → ./match.js", 79],
    // Both importers must bypass the pre-k21 media-only WS replay behavior.
    ["match.js → ./chat-panel.js", 27],
    // The rendered core moved to shared/match-render.js: match.js must bypass any
    // pre-k19 copy of it, and the module graph must keep one mode.js instance.
    ["match.js → ./shared/match-render.js", 24],
    // The registry itself gained a revision: every page that imports it must
    // bypass the pre-k17 copy, or old module URLs (uno?v=3 / doudizhu?v=k16)
    // keep loading from the browser cache after an upgrade.
    ["hub.js → ./games/registry.js", 17],
    ["match.js → ./games/registry.js", 17],
    ["online-hub.js → ./games/registry.js", 17],
  ]);
  const revisions = new Map();

  for (const [parent, children] of Object.entries(edges)) {
    const source = readFileSync(new URL(`../${parent}`, import.meta.url), "utf8");
    const specifierPattern = parent.endsWith(".html")
      ? /<script\s+type=["']module["']\s+src=["']([^"']+)["']/g
      : /\bfrom\s+["']([^"']+)["']/g;
    const specifiers = Array.from(source.matchAll(specifierPattern), ([, specifier]) => specifier);

    for (const child of new Set(children)) {
      const edge = `${parent} → ${child}`;
      const matches = specifiers.filter((specifier) => specifier.split("?")[0] === child);
      assert.equal(matches.length, children.filter((path) => path === child).length, edge);
      const version = matches[0].match(/\?v=k(\d+)$/)?.[1];
      const minimum = minimumRevisions.get(edge) ?? 5;
      assert.ok(Number(version) >= minimum, `${edge} must bypass cached unversioned and pre-k${minimum} modules`);
      if (!revisions.has(minimum)) revisions.set(minimum, version);
      assert.ok(matches.every((specifier) => specifier === `${child}?v=k${revisions.get(minimum)}`), edge);
    }
  }
});

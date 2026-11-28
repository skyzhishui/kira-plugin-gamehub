import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("both entry pages load fresh online, chat, API and spectator module URLs", () => {
  const edges = {
    "index.html": ["./hub.js"],
    "match.html": ["./match.js"],
    "hub.js": ["./shared/api.js", "./shared/chat.js", "./online-hub.js", "./games/registry.js"],
    "match.js": ["./chat-panel.js", "./shared/api.js", "./shared/chat.js", "./shared/spectator.js"],
    "chat-panel.js": ["./shared/api.js", "./shared/spectator.js"],
    "shared/api.js": ["./spectator.js"],
    "shared/chat.js": ["./api.js"],
    "online-hub.js": ["./shared/api.js", "./shared/online-core.js", "./games/registry.js"],
    "shared/online-core.js": ["./online.js", "./online.js"],
  };
  const minimumRevisions = new Map([
    ["index.html → ./hub.js", 34],
    ["hub.js → ./online-hub.js", 34],
    ["online-hub.js → ./shared/online-core.js", 18],
    ["shared/online-core.js → ./online.js", 18],
    ["match.html → ./match.js", 34],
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

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("both entry pages load the same fresh API and spectator module URLs", () => {
  const edges = {
    "index.html": ["./hub.js"],
    "match.html": ["./match.js"],
    "hub.js": ["./shared/api.js"],
    "match.js": ["./chat-panel.js", "./shared/api.js", "./shared/spectator.js"],
    "chat-panel.js": ["./shared/api.js", "./shared/spectator.js"],
    "shared/api.js": ["./spectator.js"],
  };
  let revision;

  for (const [parent, children] of Object.entries(edges)) {
    const source = readFileSync(new URL(`../${parent}`, import.meta.url), "utf8");
    const specifierPattern = parent.endsWith(".html")
      ? /<script\s+type=["']module["']\s+src=["']([^"']+)["']/g
      : /\bfrom\s+["']([^"']+)["']/g;
    const specifiers = Array.from(source.matchAll(specifierPattern), ([, specifier]) => specifier);

    for (const child of children) {
      const edge = `${parent} → ${child}`;
      const matches = specifiers.filter((specifier) => specifier.split("?")[0] === child);
      assert.equal(matches.length, 1, edge);
      const version = matches[0].match(/\?v=k(\d+)$/)?.[1];
      assert.ok(Number(version) > 3, `${edge} must bypass cached unversioned/k2/k3 modules`);
      revision ??= version;
      assert.equal(matches[0], `${child}?v=k${revision}`, edge);
    }
  }
});

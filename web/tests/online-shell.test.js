import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("令牌输入框：type=password 且在线模块不写浏览器存储", () => {
  assert.match(read("index.html"), /<input\b(?=[^>]*\bid="online-token")(?=[^>]*\btype="password")[^>]*>/);
  for (const file of ["online-hub.js", "shared/online-core.js", "shared/online.js"]) {
    assert.doesNotMatch(read(file), /\b(?:localStorage|sessionStorage)\s*\.\s*setItem\b/, file);
  }
});

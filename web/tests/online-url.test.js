import assert from "node:assert/strict";
import test from "node:test";
import { errorCopyKira, errorCopyNori, normalizeServerUrl } from "../shared/online.js";

test("development HTTP requires a literal loopback address before URL normalization", () => {
  for (const input of [
    "http://localhost:8081", "http://0.0.0.0", "http://127.0.0.2",
    "http://127.1", "http://2130706433", "http://0x7f000001", "http://0177.0.0.1",
    "http://127.0.0.1.", "http://%31%32%37.0.0.1", "http://[0:0:0:0:0:0:0:1]",
    "http://[::ffff:127.0.0.1]", "http:/127.0.0.1", "http://127.0.0.1\t/",
  ]) {
    assert.deepEqual(normalizeServerUrl(input), { url: "", error: "online_insecure_url" }, input);
  }
  assert.deepEqual(normalizeServerUrl("http://127.0.0.1:0"), { url: "", error: "online_bad_url" });
  for (const errorCopy of [errorCopyNori, errorCopyKira]) {
    const copy = errorCopy("online_insecure_url");
    assert.match(copy, /显式开启本机调试.*127\.0\.0\.1.*\[::1\]/);
    assert.doesNotMatch(copy, /localhost|0\.0\.0\.0/);
  }
});

test("literal loopback shorthand and HTTPS keep their normalized origins", () => {
  for (const [input, url] of [
    ["127.0.0.1:8081", "http://127.0.0.1:8081"],
    ["[::1]:8081/", "http://[::1]:8081"],
    ["http://127.0.0.1:80/?token=discarded#discarded", "http://127.0.0.1"],
    ["http://[::1]:8081", "http://[::1]:8081"],
    ["https://127.1:8443/", "https://127.0.0.1:8443"],
    ["localhost:8081", "https://localhost:8081"],
    ["lobby.example.com:8443", "https://lobby.example.com:8443"],
  ]) {
    assert.deepEqual(normalizeServerUrl(input), { url, error: "" }, input);
  }
});

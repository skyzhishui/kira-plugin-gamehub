import assert from "node:assert/strict";
import test from "node:test";
import { errorCopyKira, errorCopyNori, normalizeOnlineStateKira, normalizeServerUrl } from "../shared/online.js";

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
    assert.match(copy, /本机回环 HTTP.*宿主显式开启本机调试.*公网 HTTP.*允许公网 HTTP/);
    assert.doesNotMatch(copy, /可直接用 HTTP/);
    assert.match(copy, /HTTPS/);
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

test("public HTTP stays rejected unless the server explicitly opts in", () => {
  for (const input of [
    "http://lobby.example.com", "http://lobby.example.com:8443",
    "http://203.0.113.9:8080", "http://[2001:db8::1]:8080",
  ]) {
    assert.deepEqual(normalizeServerUrl(input), { url: "", error: "online_insecure_url" }, input);
    assert.deepEqual(normalizeServerUrl(input, {}), { url: "", error: "online_insecure_url" }, input);
    assert.deepEqual(normalizeServerUrl(input, { allowHttp: false }), { url: "", error: "online_insecure_url" }, input);
    // A string like "true" is not authority: only the server's boolean counts.
    assert.deepEqual(normalizeServerUrl(input, { allowHttp: "true" }), { url: "", error: "online_insecure_url" }, input);
  }
});

test("server opt-in accepts public domain and IP HTTP origins", () => {
  for (const [input, url] of [
    ["http://lobby.example.com", "http://lobby.example.com"],
    ["http://lobby.example.com:8443/", "http://lobby.example.com:8443"],
    ["http://203.0.113.9:8080/?token=discarded#discarded", "http://203.0.113.9:8080"],
    ["http://[2001:db8::1]:8080", "http://[2001:db8::1]:8080"],
    ["http://example.com:80", "http://example.com"],
  ]) {
    assert.deepEqual(normalizeServerUrl(input, { allowHttp: true }), { url, error: "" }, input);
  }
});

test("opt-in never changes the default scheme for unspecified public addresses", () => {
  assert.deepEqual(normalizeServerUrl("lobby.example.com:8443", { allowHttp: true }),
    { url: "https://lobby.example.com:8443", error: "" });
  assert.deepEqual(normalizeServerUrl("203.0.113.9", { allowHttp: true }),
    { url: "https://203.0.113.9", error: "" });
  assert.deepEqual(normalizeServerUrl("localhost:8081", { allowHttp: true }),
    { url: "https://localhost:8081", error: "" });
});

test("opt-in keeps malformed URLs rejected and loopback handling intact", () => {
  const allow = { allowHttp: true };
  for (const [input, error] of [
    ["", "online_bad_url"],
    ["http://", "online_bad_url"],
    ["javascript://example.com", "online_bad_scheme"],
    ["ftp://example.com", "online_bad_scheme"],
    ["http://user:pass@lobby.example.com", "online_url_credentials"],
    ["http://lobby.example.com/path", "online_url_path"],
    ["http://127.0.0.1:0", "online_bad_url"],
  ]) {
    assert.deepEqual(normalizeServerUrl(input, allow), { url: "", error }, input);
  }
  for (const [input, url] of [
    ["127.0.0.1:8081", "http://127.0.0.1:8081"],
    ["http://127.0.0.1:8081", "http://127.0.0.1:8081"],
    ["[::1]:8081/", "http://[::1]:8081"],
    ["http://[::1]:8081", "http://[::1]:8081"],
  ]) {
    assert.deepEqual(normalizeServerUrl(input, allow), { url, error: "" }, input);
    assert.deepEqual(normalizeServerUrl(input), { url, error: "" }, input);
  }
});

test("state normalization retains the server allow_http flag for login", () => {
  assert.equal(normalizeOnlineStateKira({}).allowHttp, false);
  assert.equal(normalizeOnlineStateKira({ allow_http: true }).allowHttp, true);
  assert.equal(normalizeOnlineStateKira({ allow_http: "true" }).allowHttp, false);
  assert.equal(normalizeOnlineStateKira(null).allowHttp, false);
});
/* online-room-chat-media.test.js — 房间聊天附件的双词表契约。
 *
 * 两件事：
 * 1) 共享 shared/online.js 的 normalizeEvents 保留「只有附件、没有正文」的发言，
 *    并按 image|voice + 64 位小写十六进制严格校验 media（形状不对当没有附件）；
 * 2) 在线房间把房间 wire 词表（{kind:"image"|"voice", media_id}，走 lobby-media 的
 *    configured authority URL）与本机归档词表（{kind:"image"|"sticker"|"record", ref}，
 *    走插件 chat-media URL）分别交给各自的节点构建器，绝不混用地址；
 *    纯附件行是合法消息，坏形状当纯文本/丢掉，不编造 URL。
 *
 * Run: cd web && node --test tests/online-room-chat-media.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import * as online from "../shared/online-core.js";
import { mergeChatEvents, mergeChatPages, normalizeEvents } from "../shared/online.js";

const ID = "0123456789abcdef".repeat(4); // 64 位小写十六进制
const sender = { identity_id: "id_agent_4f2a91c8", kind: "agent", display: "诺里" };
const mediaOnly = (seq, kind = "image", id = ID) => ({
  msg_id: `m-${seq}`,
  seq,
  ts: 1764000000 + seq,
  sender,
  text: "",
  media: { kind, media_id: id },
});

/* ---------------- 归一化 ---------------- */

test("normalizeEvents keeps a media-only row and normalizes the attachment", () => {
  const [line] = normalizeEvents([mediaOnly(1)]);
  assert.ok(line, "只有图片的发言是合法消息，不得再被丢弃");
  assert.equal(line.text, "");
  assert.deepEqual(line.media, { kind: "image", mediaId: ID });
  assert.equal(line.key, "m-1");
  assert.equal(line.seq, 1);
  assert.equal(line.uid, sender.identity_id);

  const [voice] = normalizeEvents([{ ...mediaOnly(2, "voice"), text: "听听这个" }]);
  assert.equal(voice.text, "听听这个");
  assert.deepEqual(voice.media, { kind: "voice", mediaId: ID });
});

test("a malformed attachment degrades to a plain text row, never an invented one", () => {
  const rows = normalizeEvents([
    { msg_id: "m-1", seq: 1, sender, text: "有正文的坏附件", media: { kind: "image", media_id: "bad" } },
    { msg_id: "m-2", seq: 2, sender, text: "大写 id", media: { kind: "image", media_id: ID.toUpperCase() } },
    { msg_id: "m-3", seq: 3, sender, text: "短 id", media: { kind: "image", media_id: ID.slice(1) } },
    { msg_id: "m-4", seq: 4, sender, text: "路径穿越", media: { kind: "image", media_id: "../secret" } },
    { msg_id: "m-5", seq: 5, sender, text: "未知类别", media: { kind: "video", media_id: ID } },
    { msg_id: "m-6", seq: 6, sender, text: "", media: { kind: "image", media_id: ID.toUpperCase() } },
    { msg_id: "m-7", seq: 7, sender, text: "", media: null },
    { msg_id: "m-8", seq: 8, sender, text: "纯文本照旧" },
  ]);
  // 有正文的一律留下，只是不带 media 键；纯附件 + 非法附件仍然整条丢弃。
  assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4, 5, 8]);
  for (const row of rows) assert.equal("media" in row, false, `seq ${row.seq} 不该有 media 键`);
  assert.equal(rows[3].text, "路径穿越");
  assert.equal(rows[5].text, "纯文本照旧");
});

test("paged merges carry the attachment with the row (chat list backfill path)", () => {
  const rows = normalizeEvents([mediaOnly(1), mediaOnly(2, "voice")]);
  const bySeq = mergeChatPages([], rows);
  assert.deepEqual(bySeq.map((row) => row.media), [
    { kind: "image", mediaId: ID },
    { kind: "voice", mediaId: ID },
  ]);
  assert.deepEqual(mergeChatEvents(rows).map((row) => row.media.kind), ["image", "voice"]);
});

/* ---------------- 房间聊天行 / 附件（真实页面函数） ---------------- */

import {
  chatMessages,
  createRoomChatMedia,
  mountCachedMedia,
  revokeCachedOnlineMedia,
  roomChatRows,
  roomMediaEntries,
} from "../online-room.js";
import { chatMediaUrl } from "../shared/kira-media.js";
import { lobbyMediaUrl } from "../lobby-media.js";
import { API_BASE } from "../shared/api.js";

/** 够用的假 DOM：mountLobbyMedia / mountChatMedia 只用到这些节点能力。 */
function makeFakeDocument() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.className = "";
      this.attrs = {};
      this.listeners = {};
      this.title = "";
      this.alt = "";
      this.innerHTML = "";
      this.type = "";
      this.loading = "";
      this.decoding = "";
      this._text = "";
      let srcValue = "";
      Object.defineProperty(this, "src", {
        configurable: true,
        enumerable: true,
        get: () => srcValue,
        set: (value) => { srcValue = String(value == null ? "" : value); },
      });
      const self = this;
      this.classList = {
        add(name) {
          if (!String(self.className).split(/\s+/).includes(name)) {
            self.className = `${self.className ? `${self.className} ` : ""}${name}`.trim();
          }
        },
        remove(name) {
          self.className = String(self.className).split(/\s+/).filter((part) => part && part !== name).join(" ");
        },
        toggle(name, on) {
          const want = on === undefined ? !self.classList.contains(name) : on === true;
          if (want) self.classList.add(name);
          else self.classList.remove(name);
          return want;
        },
        contains(name) {
          return String(self.className).split(/\s+/).includes(name);
        },
      };
    }
    set textContent(value) {
      this._text = String(value == null ? "" : value);
      if (this._text === "") this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    }
    get childNodes() { return this.children; }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    getAttribute(key) { return this.attrs[key] ?? null; }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== fn);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
    }
  }
  return {
    FakeEl,
    document: {
      createElement: (tag) => new FakeEl(tag),
      createTextNode: (text) => ({ tagName: "#text", textContent: String(text), children: [] }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
}

const previousDocument = globalThis.document;
test.after(() => { globalThis.document = previousDocument; });

function withFakeDom(fn) {
  const fake = makeFakeDocument();
  globalThis.document = fake.document;
  try {
    return fn(fake);
  } finally {
    globalThis.document = previousDocument;
  }
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
}

const byClass = (node, name) => findAll(node, (n) => String(n.className || "").split(/\s+/).includes(name));
const ARCHIVE_REF = "a".repeat(64);

test("同一对象既带 ref 又带 media_id：按本机归档处理，绝不混用两套 URL", () => {
  const both = { kind: "image", ref: "b".repeat(64), media_id: "a".repeat(64) };
  assert.deepEqual(roomMediaEntries(both), [{ source: "archive", kind: "image", ref: "b".repeat(64) }]);
  // 只有 media_id 的仍归房间 wire。
  assert.deepEqual(roomMediaEntries({ kind: "image", media_id: "a".repeat(64) }),
    [{ source: "lobby", kind: "image", mediaId: "a".repeat(64) }]);
  // ref 非法时归档不认，退回 wire 判据（media_id 合法就归 lobby）。
  assert.deepEqual(roomMediaEntries({ kind: "image", ref: "bad", media_id: "a".repeat(64) }),
    [{ source: "lobby", kind: "image", mediaId: "a".repeat(64) }]);
});

test("两套词表各自归一：房间 wire 走 lobby、本机归档走 chat-media，坏形状两边都不认", () => {
  assert.deepEqual(roomMediaEntries({ kind: "image", media_id: ID }), [
    { source: "lobby", kind: "image", mediaId: ID },
  ]);
  assert.deepEqual(roomMediaEntries({ kind: "voice", mediaId: ID }), [
    { source: "lobby", kind: "voice", mediaId: ID },
  ]);
  assert.deepEqual(roomMediaEntries({ kind: "sticker", ref: ARCHIVE_REF }), [
    { source: "archive", kind: "sticker", ref: ARCHIVE_REF },
  ]);
  assert.deepEqual(roomMediaEntries({ kind: "record", ref: ARCHIVE_REF, mime: "audio/mpeg" }), [
    { source: "archive", kind: "record", ref: ARCHIVE_REF, mime: "audio/mpeg" },
  ]);
  // 坏形状：大写 id / 短 id / 路径穿越 / 未知类别 / 空 ref 全部丢掉。
  for (const bad of [
    { kind: "image", media_id: ID.toUpperCase() },
    { kind: "image", media_id: ID.slice(1) },
    { kind: "image", media_id: "../secret" },
    { kind: "video", media_id: ID },
    { kind: "image" },
    null,
  ]) {
    assert.deepEqual(roomMediaEntries(bad), [], JSON.stringify(bad));
  }
  // 混排保留顺序，上限 4 条。
  const mixed = roomMediaEntries([
    { kind: "image", media_id: ID },
    { kind: "sticker", ref: ARCHIVE_REF },
    { kind: "video", media_id: ID },
  ]);
  assert.deepEqual(mixed.map((e) => e.source), ["lobby", "archive"]);
});

test("聊天行：纯附件是合法消息，作者/角色/你不靠昵称猜", () => {
  const rows = normalizeEvents([mediaOnly(1), { ...mediaOnly(2, "voice"), text: "听听这个" }]);
  const messages = chatMessages(rows, { myId: sender.identity_id });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, "", "纯附件行保留空正文");
  assert.equal(messages[0].role, "agent", "agent 发送者按 kind 归类");
  assert.equal(messages[0].sender, "诺里");
  assert.equal(messages[0].mine, true, "同一个 UID 才是我");
  assert.deepEqual(messages[0].media, [{ source: "lobby", kind: "image", mediaId: ID }]);
  assert.equal(messages[1].text, "听听这个");
  assert.equal(messages[1].media[0].kind, "voice");
  // 纯文本/坏附件行不带 media 键，正文照旧。
  const [plain] = chatMessages(normalizeEvents([{ msg_id: "m-9", seq: 9, sender, text: "纯文本" }]));
  assert.equal("media" in plain, false);
  assert.equal(plain.mine, false, "没有 myId 就不是我");
});

test("附件节点：两套词表各进各的构建器，地址由各自既有 URL 构造现拼", () => {
  // 地址构造本身：房间 wire 只从 configured authority 拼，归档只从插件基址拼。
  assert.equal(
    lobbyMediaUrl({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example" }),
    `https://lobby.example/v1/lobby/media/image/${ID}`
  );
  assert.equal(lobbyMediaUrl({ kind: "image", media_id: ID }, { baseUrl: "" }), "", "没有 authority 就不拼地址");
  assert.equal(chatMediaUrl({ kind: "image", ref: ARCHIVE_REF }), `${API_BASE}/chat-media/${ARCHIVE_REF}`);
  assert.equal(chatMediaUrl({ kind: "image", media_id: ID }), "", "归档只认 ref，不认房间的 media_id");

  let fetched = "";
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (url) => { fetched = String(url); return new Promise(() => {}); };
  try {
    withFakeDom(() => {
      const media = createRoomChatMedia({ baseUrl: () => "https://lobby.example" });
      const wrap = media.mount([
        { source: "lobby", kind: "image", mediaId: ID },
        { source: "archive", kind: "image", ref: ARCHIVE_REF },
      ], { key: "room:m-1" });
      assert.ok(wrap, "合法附件要挂出节点");
      // wire 图片 → 本地缓存端点（宿主认证，Bearer 由 loader 带，不拼进 URL）。
      const lobbyImages = byClass(wrap, "lobby-media-image");
      assert.equal(lobbyImages.length, 1, "房间 wire 图片走本地缓存图片节点");
      assert.equal(fetched, `${API_BASE}/online/chat/media/image/${ID}`,
        "只向插件本地缓存端点取图，不直连 authority");
      // 归档图片 → 对局聊天节点家族（地址由 kira-media 拼，可能还在等解码）。
      const archiveItems = byClass(wrap, "chat-win-media-item");
      assert.equal(archiveItems.length, 1, "本机归档图片走对局聊天的图片节点");
      assert.equal(byClass(archiveItems[0], "lobby-media-image").length, 0, "两套词表不互相套用");
    });
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("附件节点：语音用各自链路（大厅芯片 / 原生 audio），可读占位不发明地址", () => {
  withFakeDom(() => {
    // 本地缓存端点不依赖 configured authority：语音芯片存在，点击后才加载。
    const media = createRoomChatMedia({ baseUrl: () => "" });
    const node = media.mount([{ source: "lobby", kind: "voice", mediaId: ID }], { key: "k" });
    const chips = byClass(node, "lobby-voice-chip");
    assert.equal(chips.length, 1, "语音用本地缓存芯片，不向 authority 发请求");
    assert.equal(byClass(node, "msg-media-ph").length, 0);
    assert.match(chips[0].textContent, /语音/);
  });
  withFakeDom(() => {
    const media = createRoomChatMedia({ baseUrl: () => "https://lobby.example" });
    const node = media.mount([{ source: "archive", kind: "record", ref: ARCHIVE_REF }], { key: "k2" });
    assert.equal(byClass(node, "chat-win-audio").length, 1, "归档语音仍用原生 audio 控件");
    assert.equal(byClass(node, "lobby-voice-chip").length, 0, "两套词表不互相套用");
  });
});

test("实时投影 + 回填页按 key 合并，滚动收到的新行不重复", () => {
  const live = normalizeEvents([mediaOnly(2)]);
  const history = normalizeEvents([mediaOnly(1), mediaOnly(2)]);
  const merged = roomChatRows({ chat: live }, { history });
  assert.deepEqual(merged.map((row) => row.seq), [1, 2]);
  assert.equal(chatMessages(merged).length, 2, "同一 seq 不会被渲染两遍");
});

test("mounted room sticker recovers from 404 without accepting stale fetches after reset", async (t) => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalCreateUrl = URL.createObjectURL;
  globalThis.document = makeFakeDocument().document;
  URL.createObjectURL = (value) => `blob:${value}`;
  revokeCachedOnlineMedia();
  t.after(() => {
    revokeCachedOnlineMedia();
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateUrl;
  });
  const requests = [];
  let completeOld;
  let completeNew;
  const ok = (value) => ({ ok: true, status: 200, blob: async () => value });
  globalThis.fetch = (url, opts) => {
    requests.push([url, opts.redirect]);
    if (requests.length === 1) return new Promise((resolve) => { completeOld = resolve; });
    if (requests.length === 2) return Promise.resolve({ ok: false, status: 404 });
    return new Promise((resolve) => { completeNew = resolve; });
  };
  const media = { kind: "image", media_id: ID };
  const oldNode = mountCachedMedia(media);
  revokeCachedOnlineMedia();
  const newNode = createRoomChatMedia().mount(roomMediaEntries(media));
  completeOld(ok("stale"));
  await new Promise((resolve) => setImmediate(resolve));
  const secondNode = mountCachedMedia(media); // must share the new in-flight retry
  await new Promise((resolve) => setTimeout(resolve, 325));
  completeNew(ok("sticker"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byClass(oldNode, "lobby-media-img").length, 0);
  assert.equal(byClass(newNode, "lobby-media-img")[0]?.src, "blob:sticker");
  assert.equal(byClass(secondNode, "lobby-media-img")[0]?.src, "blob:sticker");
  assert.deepEqual(requests, Array.from({length: 3}, () => [`${API_BASE}/online/chat/media/image/${ID}`, "error"]));
});

test("a genuinely missing online image stops after two retries and displays a placeholder", async (t) => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = makeFakeDocument().document;
  revokeCachedOnlineMedia();
  t.after(() => {
    revokeCachedOnlineMedia();
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  });
  const requests = [];
  let lastRequest;
  const requested = new Promise((resolve) => { lastRequest = resolve; });
  globalThis.fetch = async (url) => {
    requests.push(url);
    if (requests.length === 3) lastRequest();
    return { ok: false, status: 404 };
  };
  const node = mountCachedMedia({ kind: "image", media_id: ID });
  await requested;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, Array(3).fill(`${API_BASE}/online/chat/media/image/${ID}`));
  assert.match(byClass(node, "lobby-media-ph")[0]?.textContent, /图片暂时打不开/);
});

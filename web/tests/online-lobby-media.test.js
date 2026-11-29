/* online-lobby-media.test.js — 在线大厅发言附件的契约测试（Kira）。
 *
 * 覆盖：
 * 1) media 字段只认 image/voice + 64 位小写十六进制；
 * 2) 公开地址只从 configured authority 拼，不携带令牌/查询串；
 * 3) 大厅归一化保留 media-only、caption、seq/quote/mentions，且纯文本与共享版逐项相同；
 * 4) normalizeOnlineState 不再丢掉 media-only 行；
 * 5) 图片不闪破图、失败可读；语音挂载时不创建/播放，点击后才请求。
 * 6) 共享 shared/online.js 也支持 media（房间聊天同一契约）：纯文本行仍与
 *    normalizeEvents 逐项相同。
 *
 * Run: cd web && node --test tests/online-lobby-media.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  disposeLobbyMedia,
  lobbyMediaKindLabel,
  lobbyMediaUrl,
  mountLobbyMedia,
  normalizeLobbyMedia,
} from "../lobby-media.js";
import { normalizeLobbyEvents, normalizeOnlineState } from "../shared/online-core.js";
import {
  mergeChatPages,
  normalizeEvents,
  normalizeOnlineStateKira,
} from "../shared/online.js";

const ID = "a1b2c3d4".repeat(8); // 64 位小写十六进制
const sender = { identity_id: "id_agent_4f2a91c8", kind: "agent", display: "诺里" };
const mediaOnly = (seq, kind = "image", id = ID) => ({
  msg_id: `m-${seq}`,
  seq,
  ts: 1764000000 + seq,
  sender,
  text: "",
  media: { kind, media_id: id },
});

/* ---------------- 协议字段 ---------------- */

test("media only accepts the two public kinds and a strict 64-char lowercase hex id", () => {
  assert.deepEqual(normalizeLobbyMedia({ kind: "image", media_id: ID }), { kind: "image", mediaId: ID });
  assert.deepEqual(normalizeLobbyMedia({ kind: "voice", media_id: ID }), { kind: "voice", mediaId: ID });
  assert.equal(normalizeLobbyMedia({ kind: "image", media_id: ID.toUpperCase() }), null);
  assert.equal(normalizeLobbyMedia({ kind: "image", media_id: ID.slice(1) }), null);
  assert.equal(normalizeLobbyMedia({ kind: "image", media_id: `${ID}0` }), null);
  assert.equal(normalizeLobbyMedia({ kind: "image", media_id: "../secret" }), null);
  assert.equal(normalizeLobbyMedia({ kind: "video", media_id: ID }), null);
  assert.equal(normalizeLobbyMedia(null), null);
  assert.equal(lobbyMediaKindLabel({ kind: "voice", media_id: ID }), "语音");
  assert.equal(lobbyMediaKindLabel({ kind: "image", media_id: ID }), "图片");
  assert.equal(lobbyMediaKindLabel({ kind: "image", media_id: "nope" }), "");
});

/* ---------------- 公开地址 ---------------- */

test("public lobby media URL is built only from a strict configured authority", () => {
  const media = { kind: "image", media_id: ID };
  assert.equal(
    lobbyMediaUrl(media, { baseUrl: "https://lobby.example" }),
    `https://lobby.example/v1/lobby/media/image/${ID}`
  );
  assert.equal(
    lobbyMediaUrl({ kind: "voice", media_id: ID }, { baseUrl: "https://lobby.example:8443/" }),
    `https://lobby.example:8443/v1/lobby/media/voice/${ID}`
  );
  // 缺失/非法 authority 绝不回退到页面同源，也不退化成相对路径。
  for (const baseUrl of ["", "   ", "lobby.example", "//lobby.example", "ftp://lobby.example", "javascript:alert(1)",
    "https://lobby.example/path", "https://lobby.example?token=x", "https://user:pass@lobby.example"]) {
    assert.equal(lobbyMediaUrl(media, { baseUrl }), "", `baseUrl=${baseUrl}`);
  }
  assert.equal(lobbyMediaUrl({ kind: "image", media_id: "not-hex" }, { baseUrl: "https://lobby.example" }), "");
  assert.doesNotMatch(lobbyMediaUrl(media, { baseUrl: "https://lobby.example" }), /\?|token|authorization/i);
});

/* ---------------- 事件归一化 ---------------- */

test("lobby normalization keeps media-only and caption rows, preserving seq/quote/mentions", () => {
  const rows = normalizeLobbyEvents([
    {
      msg_id: "m-1", seq: 1, sender, text: "先发张图",
      mentions: [{ identity_id: "id_human_91c84f2a", display: "阿空" }],
      quote: { seq: 4, msg_id: "m-4", excerpt: "有人来一盘吗" },
    },
    mediaOnly(2, "image"),
    { ...mediaOnly(3, "voice"), text: "听听这个" },
    { msg_id: "m-4", seq: 4, sender, text: "只有坏附件", media: { kind: "image", media_id: "bad" } },
    mediaOnly(5, "image", "not-hex"),
    { seq: 6, display: "旧客户端", text: "纯文本照旧" },
  ]);
  assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4, 6]);
  assert.deepEqual(rows[0].mentions, [{ identity_id: "id_human_91c84f2a", display: "阿空" }]);
  assert.deepEqual(rows[0].quote, { msgId: "m-4", seq: 4, excerpt: "有人来一盘吗" });

  assert.equal(rows[1].text, "");
  assert.deepEqual(rows[1].media, { kind: "image", mediaId: ID });
  assert.equal(rows[1].key, "m-2");
  assert.equal(rows[1].uid, sender.identity_id);

  assert.equal(rows[2].text, "听听这个");
  assert.deepEqual(rows[2].media, { kind: "voice", mediaId: ID });

  // 非法附件不会把有正文的消息弄丢；纯附件 + 非法附件则整条丢弃。
  assert.equal(rows[3].text, "只有坏附件");
  assert.equal("media" in rows[3], false);
  assert.equal(rows[4].display, "旧客户端");
  assert.equal(rows[4].text, "纯文本照旧");
});

test("text-only lobby rows stay byte-identical to the shared normalizeEvents shape", () => {
  const raw = [
    { msg_id: "m-1", seq: 7, ts: 1764000000, sender, text: "这手我记一下" },
    { seq: 8, display: "老版本", text: "旧行" },
  ];
  assert.deepEqual(normalizeLobbyEvents(raw), normalizeEvents(raw));
});

test("lobby normalization honors the server window limit and keeps media-only rows in it", () => {
  const rows = normalizeLobbyEvents([mediaOnly(1), mediaOnly(2, "voice"), mediaOnly(3)], 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.seq), [1, 2]);
  assert.equal(normalizeLobbyEvents(null).length, 0);
});

test("normalizeOnlineState no longer drops a media-only lobby event", () => {
  const raw = {
    connected: true,
    lobby: { roster: [], rooms: [], events: [mediaOnly(9, "image")] },
  };
  // 共享层现在也保留带合法媒体的空正文事件；包装层同形同序，两者都不再丢行。
  const shared = normalizeOnlineStateKira(raw).lobby.events;
  assert.equal(shared.length, 1);
  assert.deepEqual(shared[0].media, { kind: "image", mediaId: ID });
  const state = normalizeOnlineState(raw);
  assert.equal(state.lobby.events.length, 1);
  assert.equal(state.lobby.events[0].text, "");
  assert.deepEqual(state.lobby.events[0].media, { kind: "image", mediaId: ID });
  assert.deepEqual(state.lobby.events, shared, "包装层与共享层同形同序（幂等）");
  // 合并回填页时 key/seq 不丢，附件仍跟着原行。
  const merged = mergeChatPages([], state.lobby.events);
  assert.deepEqual(merged[0].media, { kind: "image", mediaId: ID });
});

/* ---------------- DOM 构建器（极简 fake DOM） ---------------- */

function makeFakeDocument() {
  const created = [];
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.className = "";
      this.listeners = {};
      this.attrs = {};
      this.innerHTML = "";
      this.title = "";
      this.alt = "";
      this.loading = "";
      this.decoding = "";
      this.referrerPolicy = "";
      this.type = "";
      this._text = "";
      this._src = "";
      let srcValue = "";
      Object.defineProperty(this, "src", {
        configurable: true,
        enumerable: true,
        get: () => srcValue,
        set: (value) => { srcValue = String(value == null ? "" : value); this._src = srcValue; },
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
          if (on === undefined ? !self.classList.contains(name) : on) self.classList.add(name);
          else self.classList.remove(name);
          return self.classList.contains(name);
        },
        contains(name) {
          return String(self.className).split(/\s+/).includes(name);
        },
      };
      created.push(this);
    }
    set textContent(value) {
      this._text = String(value == null ? "" : value);
      if (this._text === "") this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    emit(type) {
      for (const fn of [...(this.listeners[type] || [])]) fn({ target: this, currentTarget: this });
    }
  }
  return { document: { createElement: (tag) => new FakeEl(tag) }, created };
}

test("image media hangs a hidden eager img before waiting and swaps in only after load", () => {
  const fake = makeFakeDocument();
  const previous = globalThis.document;
  globalThis.document = fake.document;
  try {
    const node = mountLobbyMedia(
      { kind: "image", media_id: ID },
      { baseUrl: "https://lobby.example", title: "棋盘截图" }
    );
    assert.equal(node.className, "lobby-media-image");
    assert.match(node.children[0].className, /msg-media-loading/);
    const img = fake.created.find((el) => el.tagName === "IMG");
    assert.equal(img.referrerPolicy, "no-referrer");
    assert.equal(img.loading, "eager");
    assert.equal(img.alt, "图片");
    assert.equal(img.src, `https://lobby.example/v1/lobby/media/image/${ID}`);
    assert.ok(node.children.includes(img), "载入前就必须把 img 挂进 wrapper，detached lazy 可能永远不加载");
    assert.ok(img.classList.contains("is-pending"));
    assert.equal(img.attrs["aria-hidden"], "true");

    img.emit("load");
    assert.equal(node.children[0], img);
    assert.ok(img.classList.contains("is-ready"));
    assert.equal(img.classList.contains("is-pending"), false);
    assert.equal("aria-hidden" in img.attrs, false);
  } finally {
    globalThis.document = previous;
  }
});

test("image failure becomes an accessible placeholder instead of a broken image", () => {
  const fake = makeFakeDocument();
  const previous = globalThis.document;
  globalThis.document = fake.document;
  try {
    const node = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example" });
    const img = fake.created.find((el) => el.tagName === "IMG");
    img.emit("error");
    const box = node.children[0];
    assert.match(box.className, /msg-media-ph/);
    assert.equal(box.attrs.role, "status");
    assert.match(box.textContent, /图片加载失败/);
    // 失败节点已移出缓存：下一次重建会重新尝试，而不是永久复用占位。
    const again = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example" });
    assert.notStrictEqual(again, node);
    assert.equal(fake.created.filter((el) => el.tagName === "IMG").length, 2);
  } finally {
    globalThis.document = previous;
  }
});

test("lobby rerender reuses the same media node instead of flashing a new skeleton", () => {
  const fake = makeFakeDocument();
  const previous = globalThis.document;
  globalThis.document = fake.document;
  try {
    const first = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example", title: "图", key: "m-1" });
    const again = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example", title: "图", key: "m-1" });
    assert.strictEqual(again, first, "同一消息/authority/附件/caption 必须复用节点，保留已载入状态");
    const otherMessage = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example", title: "图", key: "m-2" });
    assert.notStrictEqual(otherMessage, first, "不同消息不能互相搬走同一个 DOM 节点");
    const otherTitle = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby.example", title: "另一条", key: "m-1" });
    assert.notStrictEqual(otherTitle, first);
    const otherAuthority = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "https://lobby2.example", title: "图", key: "m-1" });
    assert.notStrictEqual(otherAuthority, first);
  } finally {
    globalThis.document = previous;
  }
});

test("voice media never creates or plays audio until the user clicks the chip", async () => {
  const fake = makeFakeDocument();
  const previousDocument = globalThis.document;
  const previousAudio = globalThis.Audio;
  const instances = [];
  class FakeAudio {
    constructor() {
      this.listeners = {};
      this.preload = "";
      this.paused = true;
      this.src = "";
      this.plays = 0;
      this.ended = false;
      instances.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    }
    emit(type) { for (const fn of [...(this.listeners[type] || [])]) fn({ target: this }); }
    play() { this.plays += 1; this.paused = false; this.emit("playing"); return Promise.resolve(); }
    pause() { this.paused = true; this.emit("pause"); }
    removeAttribute(name) { if (name === "src") this.src = ""; }
    load() {}
  }
  globalThis.document = fake.document;
  globalThis.Audio = FakeAudio;
  try {
    const chip = mountLobbyMedia(
      { kind: "voice", media_id: ID },
      { baseUrl: "https://lobby.example", title: "恭喜" }
    );
    assert.equal(chip.tagName, "BUTTON");
    assert.equal(instances.length, 0, "挂载时不创建音频，更不自动播放");
    assert.equal(chip.textContent, "▶ 语音");
    chip.emit("click");
    assert.equal(instances.length, 1);
    assert.equal(instances[0].plays, 1);
    assert.equal(instances[0].src, `https://lobby.example/v1/lobby/media/voice/${ID}`);
    assert.equal(instances[0].preload, "none");
    assert.ok(chip.classList.contains("playing"));

    // 资源错误后下一次点击必须重建 Audio，而不是反复 play 同一个坏元素。
    instances[0].emit("error");
    assert.match(chip.textContent, /播放失败/);
    chip.emit("click");
    assert.equal(instances.length, 2, "错误后重试必须新建音频元素");
    assert.equal(instances[0].plays, 1, "坏元素不再被 play");
    assert.equal(instances[1].plays, 1);
    assert.equal(instances[1].src, `https://lobby.example/v1/lobby/media/voice/${ID}`);

    disposeLobbyMedia();
    assert.equal(instances[1].paused, true, "离开大厅/页面时必须停掉缓存中的语音");
  } finally {
    globalThis.document = previousDocument;
    globalThis.Audio = previousAudio;
  }
});

test("unmeasurable authority or invalid media never sends a request", () => {
  const fake = makeFakeDocument();
  const previous = globalThis.document;
  globalThis.document = fake.document;
  try {
    assert.equal(mountLobbyMedia({ kind: "image", media_id: "not-hex" }, { baseUrl: "https://lobby.example" }), null);
    const node = mountLobbyMedia({ kind: "image", media_id: ID }, { baseUrl: "" });
    assert.match(node.className, /msg-media-ph/);
    assert.equal(fake.created.some((el) => el.tagName === "IMG"), false);
  } finally {
    globalThis.document = previous;
  }
});
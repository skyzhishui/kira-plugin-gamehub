/* kira-media.test.js — 对局聊天附件渲染层（web/shared/kira-media.js）契约测试。
 *
 * 覆盖：
 * 1) 附件字段只认 image/sticker/record + 严格 sha256，unavailable 免 ref；
 * 2) 地址只由插件 API 基址 + sha256 拼出，不接查询串/外部地址/令牌；
 * 3) 图片：先骨架，解码成功才换入 <img>，失败变可读占位；同一消息重绘复用节点；
 * 4) 语音：原生 <audio controls preload="metadata">，从不调用 play()（手动播放）；
 * 5) 服务端 unavailable 不发请求；
 * 6) chat-panel 接线：media-only 消息归一/合并/渲染，没有正文就不出空气泡，
 *    离页 destroy 暂停音频。
 *
 * Run: cd web && node --test tests/kira-media.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  chatMediaTitle,
  chatMediaUrl,
  disposeChatMedia,
  mountChatMedia,
  mountChatMediaPlaceholder,
  normalizeChatMedia,
} from "../shared/kira-media.js";
import { mergeMessages, normalizeMessage } from "../chat-panel.js";
import { createChatPanel } from "../chat-panel.js";

const REF = "a1b2c3d4".repeat(8); // 64 位小写十六进制
const OTHER = "0123456789abcdef".repeat(4);
const image = (ref = REF, extra = {}) => ({ kind: "image", ref, ...extra });
const record = (ref = REF, extra = {}) => ({ kind: "record", ref, ...extra });

/* ---------------- 极简 fake DOM ---------------- */

function makeDocument() {
  const created = [];
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.listeners = new Map();
      this.className = "";
      this._text = "";
      this.value = "";
      this.disabled = false;
      this.pauseCalls = 0;
      this.loadCalls = 0;
      const self = this;
      this.classList = {
        add(name) {
          if (!self.classList.contains(name)) self.className = `${self.className} ${name}`.trim();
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
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }
    getAttribute(name) {
      return this.attributes[name] != null ? this.attributes[name] : null;
    }
    removeAttribute(name) {
      delete this.attributes[name];
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn({ target: this });
    }
    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.children = child.parentNode.children.filter((node) => node !== child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((node) => node !== this);
      }
      this.parentNode = null;
    }
    focus() {}
    pause() {
      this.pauseCalls += 1;
    }
    load() {
      this.loadCalls += 1;
    }
  }
  return { created, document: { createElement: (tag) => new El(tag) } };
}

function installDom() {
  const fake = makeDocument();
  const previous = globalThis.document;
  globalThis.document = fake.document;
  return {
    created: fake.created,
    document: fake.document,
    restore() {
      globalThis.document = previous;
    },
  };
}

function walk(node, out = []) {
  out.push(node);
  node.children.forEach((child) => walk(child, out));
  return out;
}

function byClass(root, cls) {
  return walk(root).filter((node) => node.classList && node.classList.contains(cls));
}

/* ---------------- 字段归一 ---------------- */

test("media normalization accepts only the three kinds and a strict sha256 ref", () => {
  assert.deepEqual(normalizeChatMedia(image()), [image()]);
  assert.deepEqual(normalizeChatMedia(record(REF, { mime: "audio/mpeg", size: 12 })), [
    { kind: "record", ref: REF, mime: "audio/mpeg", size: 12 },
  ]);
  assert.deepEqual(normalizeChatMedia({ kind: "sticker", ref: REF, caption: "笑" }), [
    { kind: "sticker", ref: REF, caption: "笑" },
  ]);
  assert.deepEqual(normalizeChatMedia({ kind: "image", unavailable: true, caption: "过期" }), [
    { kind: "image", unavailable: true, caption: "过期" },
  ]);
  // 非法形状整条丢弃，但不连累同一条消息里的合法附件。
  const mixed = normalizeChatMedia([
    { kind: "video", ref: REF },
    image(REF.toUpperCase()),
    image(REF.slice(1)),
    { kind: "image" },
    { kind: "image", ref: `../${REF}` },
    image(OTHER),
  ]);
  assert.deepEqual(mixed, [image(OTHER)]);
  assert.deepEqual(normalizeChatMedia(null), []);
  // 最多 4 条，防止一条消息撑爆 read model / DOM。
  const capped = normalizeChatMedia(Array.from({ length: 9 }, () => image()));
  assert.equal(capped.length, 4);
});

test("media URLs come only from the plugin API base plus the sha256 ref", () => {
  const url = chatMediaUrl(record());
  assert.equal(url, `/api/plugin/kira-plugin-gamehub/chat-media/${REF}`);
  assert.doesNotMatch(url, /token|authorization|\?|\.\./i);
  assert.equal(chatMediaUrl({ kind: "record", unavailable: true }), "");
  assert.equal(chatMediaUrl({ kind: "record", ref: "not-hex" }), "");
  assert.equal(chatMediaUrl(null), "");
  assert.equal(chatMediaTitle(record(REF, { transcript: "轮到你了" })), "轮到你了");
  assert.equal(chatMediaTitle(image(REF, { caption: "棋盘" })), "棋盘");
  assert.equal(chatMediaTitle({ kind: "sticker", unavailable: true }), "表情包");
});

/* ---------------- 图片 ---------------- */

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("image media shows a skeleton, then swaps in the img only after it loads", async () => {
  const dom = installDom();
  try {
    const wrap = mountChatMedia([image(REF, { caption: "棋盘" })], { key: "m1" });
    assert.equal(wrap.className, "chat-win-media");
    const img = dom.created.find((node) => node.tagName === "IMG");
    assert.equal(img.src, `/api/plugin/kira-plugin-gamehub/chat-media/${REF}`);
    assert.equal(img.referrerPolicy, "no-referrer");
    assert.equal(byClass(wrap, "msg-media-loading").length, 1, "载入前是骨架");
    assert.equal(byClass(wrap, "msg-media-img").length, 0, "解码成功前不把 img 挂进 DOM");

    img.emit("load");
    await flush();
    const ready = byClass(wrap, "msg-media-img")[0];
    assert.equal(ready, img);
    assert.ok(img.classList.contains("is-ready"));
    assert.equal(img.alt, "棋盘");
    assert.equal(byClass(wrap, "msg-media-loading").length, 0);
  } finally {
    dom.restore();
  }
});

test("image failure becomes a readable placeholder and is retried on the next render", async () => {
  const dom = installDom();
  try {
    const first = mountChatMedia([image(REF)], { key: "m1" });
    const img = dom.created.find((node) => node.tagName === "IMG");
    img.emit("error");
    await flush();
    const placeholder = byClass(first, "msg-media-ph")[0];
    assert.ok(placeholder);
    assert.match(placeholder.textContent, /图片加载失败/);
    assert.equal(byClass(first, "msg-media-img").length, 0, "坏图不入 DOM");

    const again = mountChatMedia([image(REF)], { key: "m1" });
    assert.notEqual(again, first);
    assert.equal(dom.created.filter((node) => node.tagName === "IMG").length, 2, "失败节点不缓存，重绘再试");
  } finally {
    dom.restore();
  }
});

test("re-rendering the same message reuses the loaded image node instead of flashing", async () => {
  const dom = installDom();
  try {
    const first = mountChatMedia([image(REF)], { key: "m1" });
    const img = dom.created.find((node) => node.tagName === "IMG");
    img.emit("load");
    await flush();
    const firstItem = first.children[0];

    const again = mountChatMedia([image(REF)], { key: "m1" });
    assert.equal(again.children[0], firstItem, "同一消息/附件复用节点（整表重绘不闪骨架）");
    const otherKey = mountChatMedia([image(REF)], { key: "m2" });
    assert.notEqual(otherKey.children[0], firstItem, "不同消息不能抢同一个节点");
    const otherMedia = mountChatMedia([image(OTHER)], { key: "m1" });
    assert.notEqual(otherMedia.children[0], firstItem);
  } finally {
    dom.restore();
  }
});

/* ---------------- 语音 ---------------- */

test("voice media mounts a native audio control and never plays by itself", () => {
  const dom = installDom();
  try {
    const wrap = mountChatMedia([record(REF, { transcript: "轮到你" })], { key: "m1" });
    const audio = dom.created.find((node) => node.tagName === "AUDIO");
    assert.ok(audio, "语音用原生 audio 元素");
    assert.equal(audio.controls, true);
    assert.equal(audio.preload, "metadata");
    assert.equal(audio.src, `/api/plugin/kira-plugin-gamehub/chat-media/${REF}`);
    assert.equal(audio.getAttribute("controls"), "");
    assert.equal(audio.getAttribute("preload"), "metadata");
    assert.equal(audio.getAttribute("autoplay"), null, "绝不自动播放");
    assert.equal(byClass(wrap, "chat-win-audio").length, 1);

    // 资源失败时原生控件仍在（再点一次就是重试），另有可读说明。
    audio.emit("error");
    assert.ok(wrap.children[0].classList.contains("is-error"));
    const note = byClass(wrap, "chat-win-media-note")[0];
    assert.ok(note);
    assert.match(note.textContent, /语音加载失败/);

    // 同一消息重绘保留播放控件（不重建、不丢进度）。
    const firstItem = wrap.children[0];
    const again = mountChatMedia([record(REF, { transcript: "轮到你" })], { key: "m1" });
    assert.equal(again.children[0], firstItem);
  } finally {
    dom.restore();
  }
});

/* ---------------- 服务端 unavailable ---------------- */

test("server-marked unavailable media renders a placeholder without any request", () => {
  const dom = installDom();
  try {
    const wrap = mountChatMedia(
      [{ kind: "record", unavailable: true, transcript: "这段听不了" }],
      { key: "m1" },
    );
    assert.equal(dom.created.filter((node) => node.tagName === "AUDIO").length, 0);
    const box = byClass(wrap, "msg-media-ph")[0];
    assert.ok(box);
    assert.match(box.textContent, /语音暂时听不了/);
    assert.match(box.textContent, /这段听不了/);
    const node = mountChatMediaPlaceholder({ kind: "image", unavailable: true }, { failed: false });
    assert.match(node.textContent, /图片暂时打不开/);
  } finally {
    dom.restore();
  }
});

test("dispose pauses cached players and clears the cache", () => {
  const dom = installDom();
  try {
    mountChatMedia([record(REF)], { key: "m1" });
    const audio = dom.created.find((node) => node.tagName === "AUDIO");
    disposeChatMedia();
    assert.equal(audio.pauseCalls, 1, "离页暂停语音");
    const rebuilt = mountChatMedia([record(REF)], { key: "m1" });
    assert.equal(dom.created.filter((node) => node.tagName === "AUDIO").length, 2, "缓存已清空");
    assert.ok(rebuilt);
  } finally {
    dom.restore();
  }
});

/* ---------------- chat-panel 接线 ---------------- */

test("chat normalization keeps media-only rows and never lets text dedupe swallow them", () => {
  const sticker = normalizeMessage({ ts: 1, role: "agent", sender: "AI", text: "", media: [image()] });
  assert.ok(sticker);
  assert.equal(sticker.text, "");
  assert.deepEqual(sticker.media, [image()]);
  assert.equal(normalizeMessage({ ts: 1, role: "agent", text: "", media: [{ kind: "video", ref: REF }] }), null);

  const merged = mergeMessages([], [
    { id: "s1", ts: 1000, role: "agent", text: "", media: [image()] },
    { id: "s2", ts: 1000, role: "agent", text: "", media: [image(OTHER)] },
  ]);
  assert.equal(merged.list.length, 2, "两条 media-only 消息都在（空文本不触发同文去重）");
  const textRows = mergeMessages([], [
    { id: "t1", ts: 1_700_000_000_000, role: "agent", text: "同一句" },
    { id: "t2", ts: 1_700_000_000_000, role: "agent", text: "同一句" },
  ]);
  assert.equal(textRows.list.length, 1, "原有的同文去重仍然生效");
});

/* ---- 面板挂载（假 fetch + 假 DOM） ---- */

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

function installFetch(messages) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET" });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: { enabled: true, messages } }),
    };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = previous;
    },
  };
}

test("panel renders a media-only reply with the media block and no empty bubble", async () => {
  const dom = installDom();
  const net = installFetch([
    { id: "m1", ts: 1_700_000_000_000, role: "agent", sender: "AI", text: "", media: [record(REF)] },
  ]);
  const host = dom.document.createElement("div");
  const panel = createChatPanel({ panelHost: host, getAgentName: () => "AI", storage: memoryStorage() });
  try {
    panel.mount();
    await panel.load();
    assert.equal(byClass(host, "chat-win-msg").length, 1);
    assert.equal(byClass(host, "chat-win-media").length, 1, "附件块已挂载");
    assert.equal(byClass(host, "chat-win-audio").length, 1);
    assert.equal(byClass(host, "chat-win-bubble").length, 0, "media-only 行不渲染空气泡");
    assert.ok(byClass(host, "chat-win-who")[0].textContent.includes("AI"));

    const audio = dom.created.find((node) => node.tagName === "AUDIO");
    panel.destroy();
    assert.equal(audio.pauseCalls, 1, "destroy 释放语音");
  } finally {
    net.restore();
    dom.restore();
  }
});

test("a live media-only agent frame appends exactly once per persisted id", async () => {
  const dom = installDom();
  const net = installFetch([]);
  const host = dom.document.createElement("div");
  const panel = createChatPanel({ panelHost: host, getAgentName: () => "AI", storage: memoryStorage() });
  try {
    panel.mount();
    await panel.load();
    const frame = { type: "agent_message", sid: "s", id: "77", ts: 1_700_000_001_000, text: "", media: [image()] };
    assert.equal(panel.onAgentMessage(frame), true);
    assert.equal(panel.onAgentMessage(frame), false, "同 id 重放不重复追加");
    assert.equal(panel.onAgentMessage({ type: "agent_message", sid: "s", text: "  " }), false, "空帧忽略");
    assert.equal(byClass(host, "chat-win-msg").length, 1);
    assert.equal(byClass(host, "chat-win-media").length, 1);
  } finally {
    net.restore();
    dom.restore();
  }
});

test("media-only WS replay uses a supplied session and timestamp without merging distinct deliveries", async () => {
  const dom = installDom();
  const net = installFetch([]);
  const host = dom.document.createElement("div");
  const panel = createChatPanel({ panelHost: host, storage: memoryStorage() });
  try {
    panel.mount();
    await panel.load();
    const frame = { type: "agent_message", sid: "gamehub:gm:room", text: "", speech_source: "coach_reply", media: [image()] };
    const timed = { ...frame, ts: 1_700_000_001_000 };
    assert.equal(panel.onAgentMessage(timed), true);
    await panel.refresh();
    assert.equal(panel.onAgentMessage({ ...timed, ts: 1_700_000_001, media: [image()] }), false,
      "the same timestamped frame stays deduplicated after reconnect");
    assert.equal(panel.onAgentMessage({ ...timed, ts: timed.ts + 1 }), true, "the same attachment can be sent again");
    assert.equal(panel.onAgentMessage({ ...timed, sid: "other" }), true, "the session distinguishes deliveries");
    assert.equal(panel.onAgentMessage({ ...timed, media: [record(REF)] }), true, "different attachments may share a timestamp");
    assert.equal(panel.onAgentMessage(frame), true);
    assert.equal(panel.onAgentMessage({ ...frame }), true, "untimestamped server frames have no replay identity");
    assert.equal(byClass(host, "chat-win-msg").length, 6);
  } finally {
    net.restore();
    dom.restore();
  }
});

/* kira-media.js — 对局聊天窗口的消息附件渲染层（Kira 专用）。
 *
 * 服务端契约（``host/media.py`` + ``GET /chat`` / WS 帧的 ``media`` 字段）：
 *   media: [
 *     { kind: "image" | "sticker" | "record",
 *       ref: "<64 位小写十六进制 sha256>",
 *       mime?: "image/png", caption?: string, transcript?: string,
 *       size?: number },
 *     { kind: ..., unavailable: true, caption?: string },
 *   ]
 * 字段形状由插件自己的 read model 定义，不猜宿主 WebUI 的 items/segments，
 * 也不依赖宿主 MessageMedia.vue（hashed chunk，插件不能 import）。
 *
 * 渲染语义对齐宿主 webchat：
 * - 图片/表情包：先挂载等宽骨架，解码成功后才换入 <img>，失败换成可读占位；
 * - 语音：原生 <audio controls preload="metadata">，绝不自动播放（不调用
 *   play()、不写 autoplay），只有用户点原生控件才出声；
 * - 服务端标注 unavailable 的条目直接给占位，不发请求；
 * - URL 只由插件 API 基址 + 严格 sha256 拼出，查询串/令牌/外部地址一律不接。
 *
 * 节点按 (消息 key, 附件, 标题) 做有界复用：整表重绘（回填/重连补拉）时已
 * 载入的图片不会闪骨架，播放中的语音也不会丢控制。离页时 dispose 暂停并
 * 释放缓存。
 */

import { API_BASE } from "./api.js?v=k18";

const MEDIA_REF_RE = /^[0-9a-f]{64}$/;
const KINDS = new Set(["image", "sticker", "record"]);
const MAX_PER_MESSAGE = 4;
const MAX_HINT_CHARS = 200;

const PICTURE_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="10" r="1.7" fill="currentColor"/><path d="M5.5 17.5l4.2-4.2 3 3 2.6-2.6 3.2 3.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const SPEAKER_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 9.5v5h3.4L12 18.6V5.4L7.4 9.5H4z"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" d="M15 9.3a4 4 0 0 1 0 5.4"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" d="M17.6 6.9a7.4 7.4 0 0 1 0 10.2"/></svg>';

/* ---------------- 纯逻辑：归一化（Node 可测） ---------------- */

function hint(value) {
  return String(value == null ? "" : value).trim().slice(0, MAX_HINT_CHARS);
}

/**
 * 归一消息附件：只认三种 kind 与严格 sha256 引用；unavailable 条目允许没有
 * ref。非法条目整个丢掉（不会把同一条消息里的正文一起丢掉）。最多 4 条。
 */
export function normalizeChatMedia(raw) {
  const items = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const kind = String(item.kind == null ? "" : item.kind).trim();
    if (!KINDS.has(kind)) continue;
    const entry = { kind };
    const unavailable = item.unavailable === true;
    const ref = String(item.ref == null ? "" : item.ref).trim();
    if (unavailable) {
      entry.unavailable = true;
    } else {
      if (!MEDIA_REF_RE.test(ref)) continue;
      entry.ref = ref;
    }
    const mime = hint(item.mime);
    const family = kind === "record" ? "audio/" : "image/";
    if (mime && mime.length <= 64 && mime.toLowerCase().startsWith(family)) entry.mime = mime;
    const caption = hint(item.caption);
    if (caption) entry.caption = caption;
    const transcript = hint(item.transcript);
    if (transcript) entry.transcript = transcript;
    const size = Number(item.size);
    if (Number.isFinite(size) && size > 0) entry.size = Math.round(size);
    out.push(entry);
    if (out.length >= MAX_PER_MESSAGE) break;
  }
  return out;
}

/** 附件地址：插件 API 基址 + 严格 sha256；不可用/非法返回空串。 */
export function chatMediaUrl(entry) {
  const [valid] = normalizeChatMedia(entry);
  if (!valid || valid.unavailable) return "";
  return `${API_BASE}/chat-media/${valid.ref}`;
}

/** 展示标题：caption → transcript → 类别名（只进 title/aria，不进 HTML）。 */
export function chatMediaTitle(entry) {
  const [valid] = normalizeChatMedia(entry);
  if (!valid) return "";
  if (valid.caption) return valid.caption;
  if (valid.transcript) return valid.transcript;
  if (valid.kind === "record") return "语音";
  if (valid.kind === "sticker") return "表情包";
  return "图片";
}

function placeholderLabel(entry, failed) {
  if (entry.kind === "record") return failed ? "语音播放失败" : "语音暂时听不了";
  return failed ? "图片加载失败" : "图片暂时打不开";
}

/* ---------------- DOM：可读占位 ---------------- */

function iconNode(svg) {
  const node = document.createElement("span");
  node.className = "ph-ic";
  node.innerHTML = svg; // 静态常量 SVG，无插值面
  return node;
}

/** 加载失败/服务端 unavailable 的可读占位（不发任何请求）。 */
export function mountChatMediaPlaceholder(entry, { failed = false } = {}) {
  const valid = normalizeChatMedia(entry)[0];
  const kind = valid ? valid.kind : "image";
  const box = document.createElement("span");
  box.className = "chat-win-media-item msg-media-ph";
  box.setAttribute("role", "status");
  box.appendChild(iconNode(kind === "record" ? SPEAKER_SVG : PICTURE_SVG));
  const label = document.createElement("span");
  label.textContent = placeholderLabel({ kind }, failed);
  box.appendChild(label);
  const desc = valid ? chatMediaTitle(valid) : "";
  if (desc) {
    const small = document.createElement("small");
    small.textContent = desc;
    box.appendChild(small);
  }
  return box;
}

/* ---------------- DOM：节点复用（有界 LRU） ---------------- */

const MAX_CACHED_MEDIA = 48;
const mediaNodeCaches = new WeakMap();

function nodeCache(create = true) {
  const doc = globalThis.document;
  if (!doc || typeof doc !== "object") return null;
  let store = mediaNodeCaches.get(doc);
  if (!store) {
    if (!create) return null;
    store = new Map();
    mediaNodeCaches.set(doc, store);
  }
  return store;
}

function takeNode(key) {
  const store = nodeCache();
  const node = store && store.get(key);
  if (!node) return null;
  store.delete(key); // Map 顺序即 LRU：命中后移到末尾
  store.set(key, node);
  return node;
}

function disposeNode(node) {
  try {
    if (node && typeof node.__kiraDispose === "function") node.__kiraDispose();
  } catch {
    /* 清理失败不影响新渲染 */
  }
}

function rememberNode(key, node) {
  const store = nodeCache();
  if (!store) return;
  store.set(key, node);
  while (store.size > MAX_CACHED_MEDIA) {
    const oldest = store.keys().next().value;
    const dropped = store.get(oldest);
    store.delete(oldest);
    if (dropped !== node) disposeNode(dropped);
  }
}

function forgetNode(key, node = null) {
  const store = nodeCache(false);
  if (!store) return;
  if (node && store.get(key) !== node) return;
  store.delete(key);
}

/** 离页销毁：暂停缓存里的语音并清空节点，避免隐藏页面后继续出声。 */
export function disposeChatMedia() {
  const store = nodeCache(false);
  if (!store) return;
  for (const node of [...store.values()]) disposeNode(node);
  store.clear();
}

/* ---------------- DOM：图片 / 表情包 ---------------- */

/**
 * 解码就绪判定：优先 decode()（真正可展示才算成功），无 decode 的内核
 * 回落一次性 load/error；先挂监听再赋 src，避免缓存命中时错过事件。
 */
function whenImageReady(img, src) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      img.removeEventListener("load", ok);
      img.removeEventListener("error", bad);
      if (err) reject(err);
      else resolve();
    };
    const ok = () => finish(null);
    const bad = () => finish(new Error("图片解码失败"));
    img.addEventListener("load", ok);
    img.addEventListener("error", bad);
    img.src = src;
    if (typeof img.decode === "function") {
      try {
        const pending = img.decode();
        if (pending && typeof pending.then === "function") pending.then(ok, bad);
      } catch {
        bad();
      }
    }
  });
}

function mountImage(entry, { title, cacheKey }) {
  const box = document.createElement("span");
  box.className = `chat-win-media-item is-image${entry.kind === "sticker" ? " is-sticker" : ""}`;
  const url = chatMediaUrl(entry);
  if (!url) {
    box.appendChild(mountChatMediaPlaceholder(entry, { failed: false }));
    return box;
  }
  const loading = document.createElement("span");
  loading.className = "msg-media-loading skel";
  loading.setAttribute("aria-hidden", "true");
  loading.appendChild(iconNode(PICTURE_SVG));
  box.appendChild(loading);

  const img = document.createElement("img");
  img.className = "msg-media-img";
  img.alt = title || (entry.kind === "sticker" ? "表情包" : "图片");
  img.title = title;
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.setAttribute("referrerpolicy", "no-referrer");
  img.setAttribute("aria-hidden", "true");
  let settled = false;
  whenImageReady(img, url).then(
    () => {
      if (settled) return;
      settled = true;
      img.classList.add("is-ready");
      img.removeAttribute("aria-hidden");
      box.textContent = "";
      box.appendChild(img); // 解码成功才换入，绝不闪破图/alt
    },
    () => {
      if (settled) return;
      settled = true;
      try {
        img.removeAttribute("src");
      } catch {
        /* ignore */
      }
      // 失败节点不进缓存：下次重绘还会重新试一次。
      forgetNode(cacheKey, box);
      box.textContent = "";
      box.appendChild(mountChatMediaPlaceholder(entry, { failed: true }));
    }
  );
  return box;
}

/* ---------------- DOM：语音（原生控件，手动播放） ---------------- */

function mountRecord(entry, { title }) {
  const box = document.createElement("span");
  box.className = "chat-win-media-item is-record";
  const url = chatMediaUrl(entry);
  if (!url) {
    box.appendChild(mountChatMediaPlaceholder(entry, { failed: false }));
    return box;
  }
  const audio = document.createElement("audio");
  audio.className = "chat-win-audio";
  audio.controls = true; // 原生播放/暂停；不写 autoplay、不调用 play()
  audio.preload = "metadata";
  audio.src = url;
  audio.setAttribute("controls", "");
  audio.setAttribute("preload", "metadata");
  audio.setAttribute("aria-label", title || "语音");
  audio.addEventListener("error", () => {
    box.classList.add("is-error");
    // Native controls stay usable (a second play is a real retry); the note
    // explains a silent/broken player instead of leaving an unexplained gap.
    const note = document.createElement("span");
    note.className = "chat-win-media-note";
    note.setAttribute("role", "status");
    note.textContent = "语音加载失败，可点播放重试";
    box.appendChild(note);
  }, { once: true });
  box.__kiraDispose = () => {
    try {
      audio.pause();
    } catch {
      /* ignore */
    }
    try {
      audio.removeAttribute("src");
      if (typeof audio.load === "function") audio.load();
    } catch {
      /* ignore */
    }
  };
  box.appendChild(audio);
  return box;
}

/* ---------------- DOM：一条消息的附件列 ---------------- */

/**
 * 挂载一条消息的全部附件；没有合法附件返回 null。
 * ``key`` 是消息 id：同一消息重绘复用节点（保留已载入图片/播放中的语音）。
 */
export function mountChatMedia(raw, { key = "" } = {}) {
  const list = normalizeChatMedia(raw);
  if (!list.length) return null;
  const wrap = document.createElement("div");
  wrap.className = "chat-win-media";
  list.forEach((entry, index) => {
    if (entry.unavailable) {
      wrap.appendChild(mountChatMediaPlaceholder(entry, { failed: false }));
      return;
    }
    const title = chatMediaTitle(entry);
    const cacheKey = `${String(key)}\u0000${index}\u0000${entry.ref}\u0000${title}`;
    const cached = takeNode(cacheKey);
    if (cached) {
      wrap.appendChild(cached);
      return;
    }
    const node = entry.kind === "record"
      ? mountRecord(entry, { title })
      : mountImage(entry, { title, cacheKey });
    rememberNode(cacheKey, node);
    wrap.appendChild(node);
  });
  return wrap;
}
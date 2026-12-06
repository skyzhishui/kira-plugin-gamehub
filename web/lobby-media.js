/* lobby-media.js — 在线大厅公开发言的图片/语音附件（Kira 专用外壳）。
 *
 * 协议（服务端事件可选字段）：
 *   media: { kind: "image" | "voice", media_id: <64 位小写十六进制> }
 *
 * 安全边界（与公开头像同一条判据，绝不例外）：
 * - URL 只由 configured authority + 固定路径拼出，页面不接收任意地址；
 *   authority 必须是纯 http(s) origin，缺失/带路径/凭据/查询串一律拒绝，
 *   绝不回退成页面同源地址；media_id 必须严格匹配，杜绝路径穿越；
 * - 不附带 Authorization 或任何令牌；图片请求显式 no-referrer；
 * - 语音由浏览器媒体元素取，使用大厅页面的 no-referrer 策略；公开端点不使用
 *   cookie 认证，页面也不设置请求头或凭据；
 * - 图片/媒体元素请求仍可能按浏览器自身 cookie jar 携带同站 cookie；这是
 *   元素加载的浏览器行为，代码不读取也不设置 cookie，权威公开端点不依赖它；
 * - 图片由浏览器直接取（先挂隐藏 img 再等载入），语音只在用户点击后手动播放，
 *   绝不自动播放；
 * - 地址不可信/加载失败时给可读占位，不露破图，也不发试探请求。
 *
 * 节点按 (authority URL, 附件, caption) 做有界复用：大厅轮询会重建消息列表，
 * 复用已载入的图片/语音芯片可避免每轮闪骨架，也能让播放中的语音保留控制。
 *
 * 这里只做「大厅附件展示」；大厅输入区、房间/对局页都不提供媒体上行，也没有
 * 认证媒体加载器。共享的 shared/online.js 与 Nori 逐字节相同、不能改，所以
 * 归一化包装放在 shared/online-core.js 里，本文件只提供纯函数与 DOM 构建器。
 */

import { safeAvatarUrl } from "./shared/online.js?v=k47";

const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const KINDS = new Set(["image", "voice"]);

const PICTURE_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="10" r="1.7" fill="currentColor"/><path d="M5.5 17.5l4.2-4.2 3 3 2.6-2.6 3.2 3.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const SPEAKER_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 9.5v5h3.4L12 18.6V5.4L7.4 9.5H4z"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" d="M15 9.3a4 4 0 0 1 0 5.4"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" d="M17.6 6.9a7.4 7.4 0 0 1 0 10.2"/></svg>';

/** 只认可两种 kind 和严格 64 位小写十六进制；形状不对一律当没有。 */
export function normalizeLobbyMedia(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = String(raw.kind == null ? "" : raw.kind).trim();
  if (!KINDS.has(kind)) return null;
  // 线上字段是 media_id；内部归一后的形状是 mediaId（同一判据，幂等）。
  const rawId = raw.media_id == null ? raw.mediaId : raw.media_id;
  const mediaId = String(rawId == null ? "" : rawId).trim();
  if (!MEDIA_ID_RE.test(mediaId)) return null;
  return { kind, mediaId };
}

/** 展示用类别名：只给界面/引用摘录用，不参与 URL 或身份判断。 */
export function lobbyMediaKindLabel(media) {
  const valid = normalizeLobbyMedia(media);
  if (!valid) return "";
  return valid.kind === "voice" ? "语音" : "图片";
}

/**
 * configured authority 必须是一个纯 http(s) origin：拒绝空值、非 HTTP(S)、
 * 用户名/密码、查询串/锚点和任何路径前缀。绝不拿页面 origin 兜底。
 */
function authorityOrigin(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return "";
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password) return "";
  if (parsed.search || parsed.hash) return "";
  if (parsed.pathname && parsed.pathname !== "/") return "";
  return parsed.origin;
}

/**
 * 公开附件地址：只从 configured authority 的固定路径生成。
 * 复用 safeAvatarUrl 的 URL 清洗（拒绝 data:/blob:/凭据/查询串），但锚点
 * 只取 authority；authority 缺失/非法时返回空串，调用方渲染可读占位。
 */
export function lobbyMediaUrl(media, { baseUrl = "" } = {}) {
  const valid = normalizeLobbyMedia(media);
  const authority = authorityOrigin(baseUrl);
  if (!valid || !authority) return "";
  const path = `/v1/lobby/media/${valid.kind}/${valid.mediaId}`;
  const url = safeAvatarUrl(path, { baseUrl: authority });
  if (!url) return "";
  try {
    const resolved = new URL(url);
    // 双保险：结果必须仍是同一个 authority，不能借路径/编码漂到别处。
    if (resolved.origin !== authority) return "";
    return `${resolved.origin}${resolved.pathname}`;
  } catch {
    return "";
  }
}

function iconNode(svg) {
  const node = document.createElement("span");
  node.className = "ph-ic";
  node.innerHTML = svg; // 静态常量 SVG，无插值面
  return node;
}

function shortTitle(title) {
  const text = String(title == null ? "" : title).trim();
  if (!text) return "";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

/* ---------------- 轮询重建时的节点复用 ----------------
 *
 * 大厅轮询每轮都会重建整个聊天列。附件节点若每轮重新创建，已载入图片会闪
 * 骨架、播放中的语音会丢失芯片控制。这里按文档做有界 LRU：同一 authority
 * URL + 同一 caption 复用同一个节点；旧父节点被丢弃时 appendChild 会把节点
 * 移到新位置，状态（图片已载入 / 音频播放中）自然保留。
 */
const MAX_CACHED_MEDIA = 48;
const mediaNodeCaches = new WeakMap();

function nodeCache() {
  const doc = globalThis.document;
  if (!doc || typeof doc !== "object") return null;
  let store = mediaNodeCaches.get(doc);
  if (!store) {
    store = new Map();
    mediaNodeCaches.set(doc, store);
  }
  return store;
}

function takeNode(key) {
  const store = nodeCache();
  const node = store && store.get(key);
  if (!node) return null;
  // Map 顺序即 LRU：命中后移到末尾。
  store.delete(key);
  store.set(key, node);
  return node;
}

function disposeNode(node) {
  try {
    if (node && typeof node.__lobbyDispose === "function") node.__lobbyDispose();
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
  const store = nodeCache();
  if (!store) return;
  if (node && store.get(key) !== node) return;
  store.delete(key);
}

/** 离开大厅/页面时调用：暂停缓存里的音频并清空节点，避免隐藏后继续出声。 */
export function disposeLobbyMedia() {
  const store = nodeCache();
  if (!store) return;
  for (const node of [...store.values()]) disposeNode(node);
  store.clear();
}

/** 可读占位：加载失败/地址不可用时使用，不发任何请求。 */
export function mountLobbyMediaPlaceholder(media, { failed = false, title = "" } = {}) {
  const kind = media && media.kind === "voice" ? "voice" : "image";
  const box = document.createElement("span");
  box.className = "msg-media-ph lobby-media-ph";
  box.setAttribute("role", "status");
  box.appendChild(iconNode(kind === "voice" ? SPEAKER_SVG : PICTURE_SVG));
  const label = document.createElement("span");
  label.textContent = failed
    ? (kind === "voice" ? "语音播放失败" : "图片加载失败")
    : (kind === "voice" ? "语音暂时听不了" : "图片暂时打不开");
  box.appendChild(label);
  const desc = shortTitle(title);
  if (desc) {
    const small = document.createElement("small");
    small.textContent = desc;
    box.appendChild(small);
  }
  return box;
}

function mountImage(media, { url, title, cacheKey }) {
  const wrap = document.createElement("span");
  wrap.className = "lobby-media-image";
  if (!url) {
    wrap.appendChild(mountLobbyMediaPlaceholder(media, { failed: false, title }));
    return wrap;
  }
  const loading = document.createElement("span");
  loading.className = "msg-media-loading skel";
  loading.setAttribute("aria-hidden", "true");
  loading.appendChild(iconNode(PICTURE_SVG));
  wrap.appendChild(loading);

  const img = document.createElement("img");
  img.className = "msg-media-img lobby-media-img is-pending";
  img.alt = "图片";
  img.title = String(title || "").trim() || "图片";
  // 关键：先把隐藏 img 挂进 wrapper 再赋 src。detached + lazy 的组合在部分
  // 浏览器里永远等不到 load；这里 eager 且 absolute 1px，既会真的发请求，
  // 又不参与布局、不闪 alt/破图。
  img.loading = "eager";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.setAttribute("referrerpolicy", "no-referrer");
  img.setAttribute("aria-hidden", "true");
  img.addEventListener("load", () => {
    wrap.textContent = "";
    img.classList.remove("is-pending");
    img.removeAttribute("aria-hidden");
    img.classList.add("is-ready");
    wrap.appendChild(img);
  }, { once: true });
  img.addEventListener("error", () => {
    // 失败节点不进缓存：下一次重绘还会重新试一次，而不是永久占位。
    forgetNode(cacheKey, wrap);
    wrap.textContent = "";
    wrap.appendChild(mountLobbyMediaPlaceholder(media, { failed: true, title }));
  }, { once: true });
  wrap.appendChild(img);
  img.src = url;
  return wrap;
}

function setChip(chip, state, title) {
  chip.classList.toggle("playing", state === "playing");
  chip.classList.toggle("is-error", state === "error");
  const label = String(title || "").trim();
  if (state === "playing") {
    chip.textContent = "❚❚ 播放中";
    chip.setAttribute("aria-label", label ? `暂停语音：${label}` : "暂停语音");
  } else if (state === "paused") {
    chip.textContent = "▶ 继续";
    chip.setAttribute("aria-label", label ? `继续播放语音：${label}` : "继续播放语音");
  } else if (state === "error") {
    chip.textContent = "语音播放失败，点此重试";
    chip.setAttribute("aria-label", "语音播放失败，点此重试");
  } else {
    chip.textContent = "▶ 语音";
    chip.setAttribute("aria-label", label ? `播放语音：${label}` : "播放语音");
  }
}

function mountVoice(media, { url, title }) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "voice-chip lobby-voice-chip";
  chip.title = String(title || "").trim() || "播放语音";
  setChip(chip, "idle", title);
  let audio = null;

  function detach(player) {
    if (!player || !player.__lobbyHandlers) return;
    const handlers = player.__lobbyHandlers;
    for (const type of Object.keys(handlers)) {
      try {
        player.removeEventListener(type, handlers[type]);
      } catch {
        /* ignore */
      }
    }
    player.__lobbyHandlers = null;
  }

  function dropAudio() {
    const player = audio;
    audio = null;
    if (!player) return;
    detach(player);
    try {
      player.pause();
    } catch {
      /* ignore */
    }
    try {
      if (typeof player.removeAttribute === "function") player.removeAttribute("src");
      if (typeof player.load === "function") player.load();
    } catch {
      /* ignore */
    }
  }

  function ensureAudio() {
    if (audio) return audio;
    try {
      const player = new Audio();
      player.preload = "none";
      const handlers = {
        playing: () => setChip(chip, "playing", title),
        pause: () => {
          if (player.ended) return;
          setChip(chip, "paused", title);
        },
        ended: () => setChip(chip, "idle", title),
        error: () => {
          // 坏源/网络错误后必须丢弃这个元素；下一次点击重建新的 Audio，
          // 否则只是反复 play() 一个永久 failed 的元素。
          dropAudio();
          setChip(chip, "error", title);
        },
      };
      player.__lobbyHandlers = handlers;
      for (const type of Object.keys(handlers)) player.addEventListener(type, handlers[type]);
      audio = player;
      player.src = url;
    } catch {
      audio = null;
    }
    return audio;
  }

  chip.__lobbyDispose = dropAudio;

  chip.addEventListener("click", () => {
    const player = ensureAudio();
    if (!player) {
      setChip(chip, "error", title);
      return;
    }
    if (player.paused === false) {
      player.pause();
      return;
    }
    try {
      const played = player.play();
      // 播放失败（含自动播放策略/资源错误）同样丢弃元素：下一次点击是
      // 全新的加载，不把一次失败永久粘在这个节点上。
      if (played && typeof played.catch === "function") {
        played.catch(() => {
          if (audio !== player) return;
          dropAudio();
          setChip(chip, "error", title);
        });
      }
    } catch {
      dropAudio();
      setChip(chip, "error", title);
    }
  });
  return chip;
}

/**
 * 大厅附件节点。非法媒体返回 null；authority 缺失/不可信或加载失败返回可读占位。
 * 语音不会在挂载时创建/播放音频，必须由真实点击触发。
 * 同一消息（可选 key）+ authority URL + 附件 + caption 的节点在同一文档内
 * 复用，供大厅轮询重建列表时保留已载入图片和正在播放的语音。
 */
export function mountLobbyMedia(media, { baseUrl = "", title = "", key = "" } = {}) {
  const valid = normalizeLobbyMedia(media);
  if (!valid) return null;
  const url = lobbyMediaUrl(valid, { baseUrl });
  if (!url) return mountLobbyMediaPlaceholder(valid, { failed: false, title });
  if (valid.kind === "voice" && typeof globalThis.Audio !== "function") {
    return mountLobbyMediaPlaceholder(valid, { failed: false, title });
  }
  const cacheKey = `${String(key || "")}\u0000${url}\u0000${String(title || "")}`;
  const cached = takeNode(cacheKey);
  if (cached) return cached;
  const node = valid.kind === "voice"
    ? mountVoice(valid, { url, title })
    : mountImage(valid, { url, title, cacheKey });
  rememberNode(cacheKey, node);
  return node;
}
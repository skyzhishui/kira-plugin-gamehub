/* chat-panel.js — 对局页「对局聊天窗口」（独立于座位 say 气泡的第二块聊天面板）。
 *
 * 数据链（后端契约，前端只按此接线）：
 * - GET  /chat?limit=100 → { enabled, messages:[{id,ts,role,sender,text,media?}] }（按 ts 正序）
 * - POST /chat {text}    → { message:{id,ts,role:"player",sender,text} }
 * - WS   {type:"agent_message", sid, text, media?[, id, ts]} → 追加一条 role="agent" 的回复
 *        （带库内 id/ts 时按 id 归并，重连补拉不重复；无 id 的纯附件帧仅在有 sid/ts 时去重）
 * - media 是可选附件数组（表情包/图片/语音），形状与渲染见 shared/kira-media.js；
 *   media-only 行（没有正文的贴纸/语音）是合法消息。
 * - GET  /ui-config 的 chat_enabled 与上面 enabled 联合决定输入区是否可用
 *
 * 设计要点：
 * - 本模块独占聊天窗口逻辑；match.js 只做接线（构造 / 初始化 / 喂 ui-config
 *   与 agent_message 帧）。纯逻辑（合并去重 / 字数上限 / 未读 / 自动滚动判定）
 *   全部导出为无 DOM 的纯函数，Node 可直接单测。
 * - 一律 textContent 渲染，不拼 HTML。
 * - 折叠状态存 sessionStorage（gamehub_chat_collapsed）。
 * - 桌面：右栏（.side-col）内、走子记录下方；窄屏（<720px）：动作行下的抽屉
 *   入口，打开后是贴底抽屉，从不全屏。
 */

import { api } from "./shared/api.js?v=k19";
import { errorText } from "./shared/i18n.js";
import { disposeChatMedia, mountChatMedia, normalizeChatMedia } from "./shared/kira-media.js?v=k3";
import { spectatorMode } from "./shared/spectator.js?v=k19";

/* ---------------- 常量 ---------------- */

export const CHAT_MAX_CHARS = 500;
/** 超过该字数才出现实时计数（>400 起出现，500 封顶）。 */
export const CHAT_COUNTER_FROM = 400;
const CHAT_PAGE_LIMIT = 100;
export const CHAT_COLLAPSED_KEY = "gamehub_chat_collapsed";
/** 相同文本在该毫秒窗口内重复到达视为同一条（WS 帧与 POST 回包可能撞车）。 */
export const CHAT_DEDUPE_MS = 2000;
/** 距底部多少 px 内仍算「贴底」（继续自动滚动）。 */
export const CHAT_STICK_PX = 24;
/** 列表最多保留的条数（DOM 不无限增长）。 */
export const CHAT_KEEP_MAX = 200;

export const CHAT_TEXT = {
  title: "对局聊天",
  empty: "还没有人说话，先打个招呼吧。",
  disabled: "对局聊天未开放",
  placeholder: "说点什么…",
  send: "发送",
  sending: "发送中",
  latest: "有新消息 · 回到最新",
  collapse: "收起聊天",
  expand: "展开聊天",
  me: "我",
  agent: "AI",
  sendFailed: "发送失败，请重试",
  loadFailed: "聊天记录加载失败",
};

/* ---------------- 纯逻辑：消息归一 ---------------- */

/** 秒级时间戳兜底成毫秒。 */
function toMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/** WS 回复去重：指定角色（默认 agent）的相同文本、且在窗口内已出现过 → 重复。 */
export function isDuplicateText(list, text, now = Date.now(), { windowMs = CHAT_DEDUPE_MS, role = "agent" } = {}) {
  const t = String(text == null ? "" : text).trim();
  if (!t) return true;
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || m.text !== t) continue;
    if (role && m.role !== role) continue;
    if (Math.abs(now - toMs(m.ts)) <= windowMs) return true;
  }
  return false;
}

/** Normalize chat roles, timestamps, and viewer-specific ownership.
 * `normalizeMedia` 可替换：本地对局页用 shared/kira-media.js 的归档词表，
 * 在线房间同时认房间 wire 的 {kind, media_id}（见 online-room.js 的适配器）。
 * 缺省行为与旧版逐项相同。 */
export function normalizeMessage(raw, normalizeMedia = normalizeChatMedia) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text == null ? "" : raw.text).trim();
  const media = (typeof normalizeMedia === "function" ? normalizeMedia : normalizeChatMedia)(raw.media);
  const mediaList = Array.isArray(media) ? media : [];
  // A delivered sticker / voice record can be the whole message: keep it even
  // when there is no text, but a row with neither is still dropped.
  if (!text && !mediaList.length) return null;
  const role = raw.role === "agent" ? "agent" : raw.role === "spectator" ? "spectator" : "player";
  const ts = toMs(raw.ts);
  const fallback = text || `media:${mediaList.map((m) => m.ref || m.mediaId || m.kind).join(",")}`;
  const id = raw.id != null && String(raw.id) !== "" ? String(raw.id) : `x:${role}|${ts}|${fallback}`;
  const quote = raw.quote && typeof raw.quote === "object" && String(raw.quote.msg_id || "").trim()
    ? {
      msg_id: String(raw.quote.msg_id).trim(),
      ...(raw.quote.missing === true ? { missing: true } : {}),
      ...(String(raw.quote.sender || "").trim() ? { sender: String(raw.quote.sender).trim() } : {}),
      ...(String(raw.quote.text || "").trim() ? { text: String(raw.quote.text) } : {}),
    }
    : null;
  return {
    id,
    ts,
    role,
    ...(typeof raw.mine === "boolean" ? { mine: raw.mine } : {}),
    ...(raw.hasAuthoritativeId === true ? { hasAuthoritativeId: true } : {}),
    ...(typeof raw.speech_source === "string" ? { speech_source: raw.speech_source } : {}),
    ...(mediaList.length ? { media: mediaList } : {}),
    ...(quote ? { quote } : {}),
    sender: String(raw.sender == null ? "" : raw.sender).trim(),
    text,
  };
}

/**
 * 合并进现有列表：按 id 去重（重复 id 用新内容覆盖）、按 ts 升序、裁剪到
 * CHAT_KEEP_MAX。返回 { list, added }，added 只含真正新增的条目。
 * Unclassified legacy agent rows retain the short text fallback for synthetic
 * WS ids. Authoritative online rows and explicit speech sources are deduplicated
 * only by identity.
 */
export function mergeMessages(list, incoming, normalizeMedia = normalizeChatMedia, { sort = true } = {}) {
  const out = Array.isArray(list) ? list.slice() : [];
  const index = new Map();
  out.forEach((m, i) => index.set(m.id, i));
  const added = [];
  for (const raw of Array.isArray(incoming) ? incoming : [incoming]) {
    const msg = normalizeMessage(raw, normalizeMedia);
    if (!msg) continue;
    const at = index.get(msg.id);
    if (at != null) {
      out[at] = { ...out[at], ...msg };
      continue;
    }
    // Empty text is a media-only line (sticker/voice): the text-duplicate
    // window only applies to real text, so it can never swallow it.
    if (msg.text && msg.role === "agent" && !msg.hasAuthoritativeId && !msg.speech_source
      && isDuplicateText(out, msg.text, msg.ts)) continue;
    index.set(msg.id, out.length);
    out.push(msg);
    added.push(msg);
  }
  // ordered 模式（在线聊天）保留调用方顺序：历史是宿主时间顺序，实时尾已按 msg_id 排好。
  if (sort) out.sort((a, b) => a.ts - b.ts);
  return { list: out.slice(-CHAT_KEEP_MAX), added };
}

/* ---------------- 纯逻辑：字数上限 / 发送闸门 ---------------- */

/** 硬上限：按码点截断（emoji 不会被劈成半个）。 */
export function clampChatText(value, max = CHAT_MAX_CHARS) {
  const chars = Array.from(String(value == null ? "" : value));
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
}

export function chatCharCount(value) {
  return Array.from(String(value == null ? "" : value)).length;
}

/** 实时计数只在 400 字之后出现。 */
export function showCharCounter(value, from = CHAT_COUNTER_FROM) {
  return chatCharCount(value) > from;
}

/** 计数文案：`420/500`；未到阈值返回空串（不显示）。 */
export function chatCounterText(value) {
  return showCharCounter(value) ? `${chatCharCount(value)}/${CHAT_MAX_CHARS}` : "";
}

/** 发送闸门：未开放 / 在途 / 空白 / 超上限都不发。 */
export function canSend({ enabled = false, text = "", sending = false } = {}) {
  if (!enabled || sending) return false;
  const t = String(text == null ? "" : text).trim();
  return t.length > 0 && chatCharCount(t) <= CHAT_MAX_CHARS;
}

/* ---------------- 纯逻辑：启用状态 / 未读 / 滚动 ---------------- */

/** ui-config.chat_enabled 与 GET /chat 的 enabled 联合判定：任一侧明确 false 即禁用。
 * 缺省（undefined/null）= 未知，不误伤（服务端 POST 仍是最终裁决）。 */
export function resolveEnabled(cfgEnabled, apiEnabled) {
  return cfgEnabled !== false && apiEnabled !== false;
}

/**
 * 未读计数：折叠时到达的新消息才累计；展开且贴底时清零。
 * 返回新的未读数（不修改入参）。
 */
export function nextUnread({ unread = 0, collapsed = false, addedCount = 0, nearBottom = true } = {}) {
  if (!collapsed && nearBottom) return 0;
  if (!(addedCount > 0)) return unread;
  return unread + addedCount;
}

/** 是否贴底（距离 <= stick）：决定新消息到达时要不要自动滚。 */
export function shouldAutoScroll({ scrollTop = 0, scrollHeight = 0, clientHeight = 0, stick = CHAT_STICK_PX } = {}) {
  const distance = Number(scrollHeight) - Number(clientHeight) - Number(scrollTop);
  if (!Number.isFinite(distance)) return true;
  return distance <= stick;
}

/* ---------------- 纯逻辑：折叠状态持久化 ---------------- */

export function readCollapsed(storage, key = CHAT_COLLAPSED_KEY) {
  try {
    return !!storage && storage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function writeCollapsed(storage, collapsed, key = CHAT_COLLAPSED_KEY) {
  try {
    if (storage) storage.setItem(key, collapsed ? "1" : "0");
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

/* ---------------- 纯逻辑：时间 ---------------- */

/** HH:MM；跨天补 MM-DD；无有效时间返回空串。 */
export function chatClock(ts) {
  const ms = toMs(ts);
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/* ---------------- DOM ---------------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

function defaultStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** 窄屏（<720px）用抽屉：初始化时抽屉默认关闭，不吃掉桌面端的展开记忆。 */
function narrowViewport() {
  try {
    return typeof globalThis.matchMedia === "function" && !!globalThis.matchMedia("(max-width: 719px)").matches;
  } catch {
    return false;
  }
}

/**
 * 聊天窗口控制器。opts：
 * - panelHost  面板挂载点（桌面右栏）
 * - chipHost   窄屏入口挂载点（动作行下方），可为空
 * - getAgentName  当前宿主主 agent 名（agent 行的 sender）
 * - onError    (err, text) 可选：失败时的上层提示（toast）
 * - storage / now  可注入（测试用）
 * - transport  可替换的数据通道（在线房间用房间聊天/轮询；缺省走本机 /chat）：
 *     load() → {enabled?, messages:[]}
 *     send(text) → {message?}
 *     refresh() → {messages, serverNowMs}（可选，缺省回落 load）
 * - media  可替换的附件链路 {normalize, mount, dispose}（缺省 shared/kira-media.js）
 * - title  面板标题（在线房间是「房间聊天」）
 */
export function createChatPanel({
  panelHost = null,
  chipHost = null,
  getAgentName = () => CHAT_TEXT.agent,
  onError = null,
  storage = defaultStorage(),
  now = () => Date.now(),
  matchId = "",
  transport = null,
  media = null,
  title = CHAT_TEXT.title,
  ordered = false,
  optimisticId = null,
  orderKey = null,
} = {}) {
  /* ---- 附件链路（词表 + 节点构建可替换） ---- */
  const mediaKit = {
    normalize: normalizeChatMedia,
    mount: mountChatMedia,
    dispose: disposeChatMedia,
    ...(media && typeof media === "object" ? media : {}),
  };

  /* ---- 数据通道（缺省 = 本机 /chat 契约） ---- */
  const channel = {
    async load() {
      const data = await api(`/chat?limit=${CHAT_PAGE_LIMIT}${matchId ? `&match_id=${encodeURIComponent(matchId)}` : ""}`);
      return data && typeof data === "object"
        ? { enabled: data.enabled, messages: Array.isArray(data.messages) ? data.messages : [] }
        : { messages: [] };
    },
    async send(text) {
      const data = await api(`/chat${matchId ? `?match_id=${encodeURIComponent(matchId)}` : ""}`, {
        method: "POST",
        body: { text, ...(matchId ? { match_id: matchId } : {}) },
      });
      return { message: data && data.message ? data.message : null };
    },
    async refresh() {
      const data = await api(`/chat?limit=${CHAT_PAGE_LIMIT}${matchId ? `&match_id=${encodeURIComponent(matchId)}` : ""}`);
      if (!data || typeof data !== "object") return { messages: [] };
      return {
        messages: Array.isArray(data.messages) ? data.messages : [],
        enabled: data.enabled,
        serverNowMs: data.server_now_ms,
      };
    },
    ...(transport && typeof transport === "object" ? transport : {}),
  };
  /* ---- 内部状态 ---- */
  let list = [];
  let cfgEnabled; // undefined = 未知
  let apiEnabled; // undefined = 未知
  let sending = false;
  let unread = 0;
  let collapsed = readCollapsed(storage);
  let nearBottom = true;
  let hintError = "";
  let historyBoundary = 0;
  let loaded = false;
  let destroyed = false;
  let anonymousSpeech = 0;

  const isEnabled = () => resolveEnabled(cfgEnabled, apiEnabled);

  /* ---- 结构 ---- */
  const root = el("section", "chat-win");
  root.setAttribute("aria-label", title);

  const head = el("div", "chat-win-head");
  const dot = el("i", "chat-win-dot", "");
  dot.setAttribute("aria-hidden", "true");
  head.appendChild(dot);
  head.appendChild(el("span", "chat-win-title", title));
  const badge = el("span", "chat-win-unread hidden");
  badge.setAttribute("aria-live", "polite");
  head.appendChild(badge);
  const foldBtn = el("button", "chat-win-fold");
  foldBtn.type = "button";
  foldBtn.appendChild(el("span", "chat-win-fold-ic", "▾"));
  head.appendChild(foldBtn);
  root.appendChild(head);

  const body = el("div", "chat-win-body");
  const listWrap = el("div", "chat-win-list-wrap");
  const scroller = el("div", "chat-win-list");
  scroller.setAttribute("role", "log");
  scroller.setAttribute("aria-live", "polite");
  listWrap.appendChild(scroller);

  const jump = el("button", "chat-win-jump hidden");
  jump.type = "button";
  jump.appendChild(el("span", "chat-win-jump-ic", "↓"));
  jump.appendChild(el("span", "chat-win-jump-text", CHAT_TEXT.latest));
  listWrap.appendChild(jump);
  body.appendChild(listWrap);

  const form = el("form", "chat-win-input");
  const field = el("div", "chat-win-field");
  const input = el("input", "chat-win-text");
  input.type = "text";
  input.autocomplete = "off";
  input.maxLength = CHAT_MAX_CHARS;
  input.placeholder = CHAT_TEXT.placeholder;
  const counter = el("span", "chat-win-count hidden");
  field.appendChild(input);
  field.appendChild(counter);
  const sendBtn = el("button", "btn primary chat-win-send", CHAT_TEXT.send);
  sendBtn.type = "submit";
  form.appendChild(field);
  form.appendChild(sendBtn);
  body.appendChild(form);

  const hint = el("div", "chat-win-hint hidden");
  hint.setAttribute("role", "status");
  body.appendChild(hint);

  root.appendChild(body);

  /* 窄屏入口（抽屉开关 + 未读数） */
  let chip = null;
  let chipBadge = null;
  if (chipHost) {
    chip = el("button", "btn sm chat-win-chip");
    chip.type = "button";
    const chipDot = el("i", "chat-win-dot", "");
    chipDot.setAttribute("aria-hidden", "true");
    chip.appendChild(chipDot);
    chip.appendChild(el("span", null, CHAT_TEXT.title));
    chipBadge = el("span", "chat-win-unread hidden");
    chip.appendChild(chipBadge);
    chipHost.appendChild(chip);
  }

  /* ---- 渲染 ---- */

  function renderBadge() {
    const text = unread > 99 ? "99+" : String(unread);
    const show = collapsed && unread > 0;
    [badge, chipBadge].forEach((b) => {
      if (!b) return;
      b.textContent = text;
      b.classList.toggle("hidden", !show);
    });
  }

  function renderHead() {
    const label = collapsed ? CHAT_TEXT.expand : CHAT_TEXT.collapse;
    foldBtn.setAttribute("aria-expanded", String(!collapsed));
    foldBtn.setAttribute("aria-label", label);
    foldBtn.title = label;
    root.classList.toggle("folded", collapsed);
    if (panelHost) panelHost.classList.toggle("folded", collapsed);
    if (chip) {
      chip.setAttribute("aria-expanded", String(!collapsed));
      chip.title = label;
    }
    renderBadge();
  }

  function renderEmpty() {
    scroller.textContent = "";
    scroller.appendChild(el("p", "chat-win-empty", CHAT_TEXT.empty));
  }

  /** Offset of a row inside the scroller, independent of the offsetParent chain. */
  function rowTopWithin(node) {
    if (!node) return null;
    if (typeof node.getBoundingClientRect === "function" && typeof scroller.getBoundingClientRect === "function") {
      return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    }
    if (Number.isFinite(node.offsetTop) && Number.isFinite(scroller.offsetTop)) {
      return node.offsetTop - scroller.offsetTop;
    }
    return null;
  }

  /** The first visible message is a stable anchor across any reorder/trim: keep
   * that row at the same on-screen offset instead of trusting a whole-table
   * scrollHeight delta (which is wrong when rows move between places). */
  function captureVisibleAnchor() {
    if (!scroller || !(scroller.clientHeight > 0)) return null;
    const rows = Array.from(scroller.children || []).filter((n) => n.classList.contains("chat-win-msg"));
    for (const row of rows) {
      const top = rowTopWithin(row);
      if (top == null) continue;
      const height = row.getBoundingClientRect ? row.getBoundingClientRect().height : row.offsetHeight;
      if (top + (Number(height) || 0) > 0) {
        return { id: row.dataset.msgId || "", offset: top, top: scroller.scrollTop };
      }
    }
    return rows.length ? { id: "", offset: 0, top: scroller.scrollTop } : null;
  }

  function restoreVisibleAnchor(anchor) {
    if (!anchor) return;
    if (anchor.id) {
      const row = Array.from(scroller.children || [])
        .find((n) => n.dataset && n.dataset.msgId === anchor.id);
      const top = rowTopWithin(row);
      if (row && top != null) {
        scroller.scrollTop += top - anchor.offset;
        return;
      }
    }
    // Anchor row was trimmed / not laid out: fall back to the exact old offset.
    scroller.scrollTop = anchor.top;
  }

  function messageMine(m) {
    return m.mine ?? (!spectatorMode() && m.role === "player");
  }

  function messageMeta(m, mine) {
    const meta = el("div", "chat-win-meta");
    const who = m.sender || (mine ? CHAT_TEXT.me : String(getAgentName() || CHAT_TEXT.agent));
    meta.appendChild(el("span", "chat-win-who", who));
    const t = chatClock(m.ts);
    if (t) meta.appendChild(el("span", "chat-win-time", t));
    return meta;
  }

  function messageRow(m, { fresh = false } = {}) {
    const mine = messageMine(m);
    const row = el("div", `chat-win-msg ${mine ? "mine" : "theirs"}${fresh ? " is-new" : ""}`);
    row.dataset.msgId = String(m.id == null ? "" : m.id);
    const main = el("div", "chat-win-msg-main");
    main.appendChild(messageMeta(m, mine));
    if (m.quote) {
      const quote = el("blockquote", "chat-win-quote");
      if (m.quote.missing === true) quote.classList.add("is-orphan");
      if (m.quote.sender) quote.appendChild(el("span", "chat-win-quote-name", m.quote.sender));
      quote.appendChild(el("span", "chat-win-quote-text",
        m.quote.missing === true || !m.quote.text ? "引用了未知消息" : m.quote.text));
      main.appendChild(quote);
    }
    if (m.text) main.appendChild(el("div", "chat-win-bubble", m.text));
    if (m.media && m.media.length) {
      const mediaNode = mediaKit.mount(m.media, { key: m.id });
      if (mediaNode) main.appendChild(mediaNode);
    }
    row.appendChild(main);
    return row;
  }

  function renderList() {
    if (!list.length) {
      renderEmpty();
      return;
    }
    // Suspend announcements during a full-table rebuild (backfill / first fill /
    // trim / out-of-order): aria-live would read every new node, turning a history
    // backfill into one long repeated monologue. polite is restored after the
    // rebuild, so items appended incrementally are still announced one by one.
    // try/finally: a throwing row builder must not leave the region muted forever.
    const anchor = nearBottom ? null : captureVisibleAnchor();
    scroller.setAttribute("aria-live", "off");
    try {
      scroller.textContent = "";
      list.forEach((m) => scroller.appendChild(messageRow(m)));
    } finally {
      scroller.setAttribute("aria-live", "polite");
      // Keep the reader's place: a visible message stays at the same screen
      // offset even when history reordered or trimmed rows above it.
      if (anchor) restoreVisibleAnchor(anchor);
    }
  }

  function renderJump() {
    jump.classList.toggle("hidden", nearBottom || collapsed || !list.length);
  }

  function renderInput() {
    const on = isEnabled();
    input.disabled = !on;
    input.placeholder = on ? CHAT_TEXT.placeholder : CHAT_TEXT.disabled;
    sendBtn.disabled = !on || sending;
    sendBtn.textContent = sending ? CHAT_TEXT.sending : CHAT_TEXT.send;
    root.classList.toggle("is-off", !on);

    const count = chatCharCount(input.value);
    const show = showCharCounter(input.value);
    counter.textContent = chatCounterText(input.value);
    counter.classList.toggle("hidden", !show);
    counter.classList.toggle("is-full", count >= CHAT_MAX_CHARS);

    const text = hintError || (!on ? CHAT_TEXT.disabled : "");
    hint.textContent = text;
    hint.classList.toggle("hidden", !text);
    hint.classList.toggle("is-error", !!hintError);
  }

  function scrollToLatest() {
    nearBottom = true;
    renderJump();
    scroller.scrollTop = scroller.scrollHeight;
    // 刚展开 / 刚插入节点时高度还在算：下一帧再贴一次底（用户已滚走就不动）
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (nearBottom && !collapsed) scroller.scrollTop = scroller.scrollHeight;
      });
    }
  }

  /* ---- 状态变更 ---- */

  function clearUnread() {
    unread = 0;
    renderBadge();
  }

  /** 追加一批消息（GET 回填 / POST 回包 / WS 帧共用）。backfill 不累计未读。 */
  function ingest(incoming, { backfill = false } = {}) {
    const previous = list;
    const previousLength = previous.length;
    const merged = mergeMessages(list, incoming, mediaKit.normalize, { sort: !ordered });
    const added = merged.added.length;
    // mergeMessages bounds the window at CHAT_KEEP_MAX and trims the oldest rows.
    const trimmed = Math.max(0, previousLength + added - merged.list.length);
    // A bounded merge trims from the front, which can shorten the history prefix.
    if (ordered) historyBoundary = Math.max(0, historyBoundary - (list.length + added - merged.list.length));
    list = merged.list;
    // 回填按「列表顺序」而不是服务端到达顺序渲染（契约是 ts 正序，但这里不信任）
    if (backfill && added) {
      renderList();
      renderJump();
      if (!collapsed) scrollToLatest();
      return added;
    }
    if (added || (list.length && list.some((m, i) => m !== previous[i]))) {
      // ordered 模式：历史窗口保持原序，只把实时尾按权威 ID 排一次序。
      if (added && orderKey && list.length > historyBoundary + 1) {
        const head = list.slice(0, historyBoundary);
        const tail = list.slice(historyBoundary);
        const before = tail.map((m) => m.id).join("\u0000");
        tail.sort((a, b) => {
          const ka = orderKey(a);
          const kb = orderKey(b);
          if (ka === kb) return 0;
          if (ka == null) return 1;
          if (kb == null) return -1;
          return String(ka) < String(kb) ? -1 : 1;
        });
        if (before !== tail.map((m) => m.id).join("\u0000")) list = head.concat(tail);
      }
      const rows = scroller.children;
      const retained = rows.length - trimmed;
      // Before changing the DOM, verify that the surviving rows and all new
      // messages would produce exactly the final order after merging and trimming.
      const canUpdateInPlace = previousLength > 0 && rows.length === previousLength
        && retained >= 0 && retained + added === list.length
        && list.every((m, i) => m.id === (i < retained
          ? rows[i + trimmed].dataset.msgId
          : merged.added[i - retained].id));
      if (!canUpdateInPlace) {
        renderList();
      } else {
        const corrections = [];
        for (let i = 0; i < retained; i += 1) {
          const old = previous[i + trimmed];
          const message = list[i];
          if (old === message) continue;
          const mine = messageMine(message);
          const replace = old.text !== message.text
            || (old.quote !== message.quote && JSON.stringify(old.quote) !== JSON.stringify(message.quote))
            || (old.media !== message.media && JSON.stringify(old.media) !== JSON.stringify(message.media));
          if (replace || mine !== messageMine(old) || old.sender !== message.sender || old.ts !== message.ts) {
            corrections.push({ i, message, mine, replace });
          }
        }
        // Corrections and trimming can shift rows above the reader's anchor.
        const anchor = !nearBottom && (trimmed || corrections.length) ? captureVisibleAnchor() : null;
        for (let i = 0; i < trimmed; i += 1) rows[0].remove();
        for (const { i, message, mine, replace } of corrections) {
          const row = rows[i];
          if (replace) row.replaceWith(messageRow(message));
          else {
            // A metadata correction must not detach an active audio or video node.
            row.classList.toggle("mine", mine);
            row.classList.toggle("theirs", !mine);
            row.children[0].children[0].replaceWith(messageMeta(message, mine));
          }
        }
        for (let i = retained; i < list.length; i += 1) {
          scroller.appendChild(messageRow(list[i], { fresh: true }));
        }
        if (anchor) restoreVisibleAnchor(anchor);
      }
    }
    if (added) {
      unread = nextUnread({ unread, collapsed, addedCount: added, nearBottom });
      renderBadge();
      renderJump();
      if (nearBottom && !collapsed) scrollToLatest();
    }
    return added;
  }

  /* ---- 网络 ---- */

  async function load() {
    if (destroyed) return;
    try {
      const data = await channel.load();
      if (destroyed) return;
      if (data && typeof data === "object") {
        apiEnabled = data.enabled === false ? false : data.enabled === true ? true : apiEnabled;
        renderInput();
        ingest(Array.isArray(data.messages) ? data.messages : [], { backfill: true });
      }
      hintError = "";
    } catch (err) {
      if (destroyed) return;
      if (err && err.code === "chat_disabled") {
        apiEnabled = false;
      } else {
        hintError = errorText(err, CHAT_TEXT.loadFailed);
      }
    } finally {
      if (!destroyed) {
        loaded = true;
        renderInput();
      }
    }
  }

  async function submit() {
    if (destroyed) return;
    const text = clampChatText(input.value).trim();
    if (!canSend({ enabled: isEnabled(), text, sending })) {
      if (!text && isEnabled() && !sending) {
        try {
          input.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
      return;
    }
    sending = true;
    hintError = "";
    const optimistic = typeof optimisticId === "function" ? String(optimisticId() || "") : "";
    renderInput();
    if (optimistic) {
      // 乐观行：先展示，ACK 后按权威 msg_id 去重/转正；失败再撤掉。
      ingest([{ id: optimistic, ts: now(), role: "player", sender: "", text, mine: true }]);
      scrollToLatest();
    }
    try {
      const data = await channel.send(text, { optimisticId: optimistic });
      if (destroyed) return;
      const msg = data && data.message ? data.message : null;
      // 只清掉已提交的文本（提交期间用户可能又打了字）
      if (clampChatText(input.value).trim() === text) input.value = "";
      if (optimistic && data && data.replaceId) remove(optimistic);
      if (msg) ingest([msg]); // 服务端回包即为唯一真相，按 id 去重后追加
      scrollToLatest();
    } catch (err) {
      if (destroyed) return;
      if (optimistic) remove(optimistic);
      const textOut = errorText(err, CHAT_TEXT.sendFailed);
      if (err && err.code === "chat_disabled") apiEnabled = false;
      hintError = textOut;
      // 抽屉/面板收着时看不到内联提示，交给页面 toast
      if (typeof onError === "function" && collapsed) onError(err, textOut);
    } finally {
      sending = false;
      if (!destroyed) renderInput();
    }
  }

  /* ---- 交互 ---- */

  function setCollapsed(next) {
    collapsed = !!next;
    writeCollapsed(storage, collapsed);
    if (!collapsed) {
      clearUnread();
      scrollToLatest();
      try {
        input.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    renderHead();
    renderJump();
  }

  foldBtn.addEventListener("click", () => setCollapsed(!collapsed));
  if (chip) chip.addEventListener("click", () => setCollapsed(!collapsed));

  jump.addEventListener("click", () => {
    clearUnread();
    scrollToLatest();
  });

  scroller.addEventListener("scroll", () => {
    const stick = shouldAutoScroll({
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    if (stick === nearBottom) return;
    nearBottom = stick;
    if (stick) clearUnread();
    renderJump();
  });

  input.addEventListener("input", () => {
    // 硬上限：粘贴超长文本就地截断（maxlength 对粘贴在部分内核不生效）
    const clamped = clampChatText(input.value);
    if (clamped !== input.value) input.value = clamped;
    renderInput();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });

  /* ---- 对外 API ---- */

  function mount() {
    // 窄屏：抽屉默认收起（保留桌面端记忆，不改写 sessionStorage）
    if (!collapsed && narrowViewport()) collapsed = true;
    if (panelHost) {
      panelHost.appendChild(root);
      panelHost.classList.toggle("folded", collapsed); // 右栏让位给走子记录
    }
    renderHead();
    renderInput();
    renderList();
    renderJump();
    return root;
  }

  /** ui-config 结果（host_agent_name 已由 match.js 写进模式层，这里只取 chat_enabled）。 */
  function applyUiConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    if (typeof cfg.chat_enabled === "boolean") {
      cfgEnabled = cfg.chat_enabled;
      renderInput();
    }
  }

  /** Use persisted ids where possible. Only unclassified legacy frames use the
   * existing text fallback: separate explicit replies can say the same thing. */
  function onAgentMessage(frame) {
    if (destroyed || !frame || typeof frame !== "object") return false;
    if (frame.type === "chat_message") return ingest([frame]) > 0;
    const text = String(frame.text == null ? "" : frame.text).trim();
    const mediaList = (typeof mediaKit.normalize === "function" ? mediaKit.normalize : normalizeChatMedia)(frame.media);
    const media = Array.isArray(mediaList) ? mediaList : [];
    if (!text && !media.length) return false;
    const sender = String(getAgentName() || CHAT_TEXT.agent);
    const frameId = frame.id == null ? "" : String(frame.id);
    const sid = String(frame.sid == null ? "" : frame.sid);
    if (frameId || frame.speech_source || !text) {
      const frameTs = toMs(frame.ts);
      // Unstored server frames lack ts. Arrival time cannot identify a replay,
      // and separate attachments can share a timestamp even within one session.
      const mediaId = !frameId && !text && sid && frameTs
        ? `ws:media:${JSON.stringify([sid, frameTs, frame.speech_source || "", media])}` : "";
      return ingest([{
        id: frameId || mediaId || `ws:speech:${++anonymousSpeech}`,
        ts: frameTs || now(),
        role: "agent",
        sender,
        text,
        speech_source: frame.speech_source,
        ...(media.length ? { media } : {}),
      }]) > 0;
    }
    const ts = now();
    if (isDuplicateText(list, text, ts)) return false;
    return ingest([{
      id: sid ? `ws:${sid}:${ts}` : "",
      ts,
      role: "agent",
      sender,
      text,
      ...(media.length ? { media } : {}),
    }]) > 0;
  }

  /** Reconnect backfill merges missed rows and corrections without counting unread.
   * Unlike load(), it fails silently so the next reconnect can retry. */
  async function refresh() {
    if (destroyed) return;
    try {
      const data = await channel.refresh();
      if (destroyed || !data || typeof data !== "object") return;
      apiEnabled = data.enabled === false ? false : data.enabled === true ? true : apiEnabled;
      renderInput();
      const rows = Array.isArray(data.messages) ? data.messages : [];
      ingest(rows, { backfill: true });
      // Return the persisted rows independently of what the panel added. A load
      // or WS frame may already have ingested the row before this refresh.
      return {
        rows: rows.filter((row) => row?.id != null && String(row.id).trim())
          .map((row) => normalizeMessage(row, mediaKit.normalize)).filter(Boolean).sort((a, b) => a.ts - b.ts),
        serverNowMs: data.serverNowMs,
      };
    } catch {
      /* 补拉失败不打扰用户：漏掉的帧在下一次建连/刷新时回填 */
    }
  }

  /** Merge authoritative room messages, including corrections to existing rows.
   * Only newly added rows count toward unread and the return value. */
  function sync(rows) {
    if (destroyed) return 0;
    return ingest(Array.isArray(rows) ? rows : [], { backfill: false });
  }

  /** 外部决定输入区可用性（房间状态/只读部署）；undefined = 未知不误伤。 */
  function setEnabled(on) {
    if (destroyed) return;
    apiEnabled = on === false ? false : on === true ? true : undefined;
    renderInput();
  }

  /** 撤掉单条（乐观行失败 / ACK 已被实时回声覆盖）。 */
  function remove(id) {
    if (destroyed) return false;
    const key = String(id == null ? "" : id);
    const at = list.findIndex((m) => m.id === key);
    if (at < 0) return false;
    list.splice(at, 1);
    renderList();
    renderJump();
    return true;
  }

  /** 首载/重连：替换历史并接上保留的实时尾；仅历史前缀不参与实时排序。 */
  function replaceAll(rows, { liveTail = [] } = {}) {
    if (destroyed) return;
    const stick = nearBottom;
    const options = { sort: !ordered };
    const head = mergeMessages([], Array.isArray(rows) ? rows : [], mediaKit.normalize, options).list;
    const merged = mergeMessages(head, liveTail, mediaKit.normalize, options);
    list = merged.list;
    historyBoundary = Math.max(0, list.length - merged.added.length);
    renderList();
    renderJump();
    if (stick) scrollToLatest();
  }

  function destroy() {
    destroyed = true;
    if (typeof mediaKit.dispose === "function") mediaKit.dispose();
    if (root.parentElement) root.remove();
    if (chip && chip.parentElement) chip.remove();
    list = [];
  }

  return {
    root,
    mount,
    load,
    refresh,
    sync,
    setEnabled,
    remove,
    replaceAll,
    applyUiConfig,
    onAgentMessage,
    setCollapsed,
    destroy,
    isEnabled,
    isLoaded: () => loaded,
    // 供测试/诊断读取内部状态
    state: () => ({ list, unread, collapsed, nearBottom, sending, hintError, cfgEnabled, apiEnabled }),
  };
}

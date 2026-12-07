/* chat-live.js — 在线大厅/房间聊天：本地历史 + 实时增量 + 乐观发送。
 *
 * 数据口径（与插件后端 `/online/chat/history`、`/online/chat/ws` 一致）：
 * - 历史行与实时行是同一个形状：
 *   `{id, msg_id, role, sender, uid, text, mentions, quote, media, ts, mine}`；
 *   `ts` 是 epoch 毫秒整数；`quote` 只认 `msg_id`（命中时可带本地摘录
 *   `sender/text`，未命中带 `missing:true`）；`media` 是
 *   `{kind:"image"|"voice", media_id:<hex>, url?}`。
 * - 历史顺序是宿主的本地时间顺序：**原样保留，不重排**；
 *   实时增量只按权威 `msg_id` 排序与去重。
 * - 旧行可能没有 `msg_id`：给一个确定性的本地键（只用于 DOM 稳定，
 *   不参与去重、不伪造权威身份）。
 *
 * 这个模块不碰 DOM、不发网络请求（链接部分只做协议与生命周期），
 * 页面只负责把行变成节点；Node 测试可直接调用。
 */

export const LIVE_TAIL_MAX = 200;
export const GAP_RETRY_LIMIT = 3;
const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const MEDIA_KINDS = new Set(["image", "voice"]);
const ROLES = new Set(["player", "agent", "spectator", "system"]);
const CHAT_MENTION_MAX = 8; // 与后端 MAX_CHAT_MENTIONS 同口径

/** 秒级/毫秒级时间戳统一成毫秒；非法值返回 0。 */
export function chatTs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/** 附件：只认两种 kind + 64 位小写十六进制；可选 `url` 只接受 http(s)。 */
export function normalizeChatMedia(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = String(raw.kind == null ? "" : raw.kind).trim();
  const rawId = raw.media_id == null ? raw.mediaId : raw.media_id;
  const mediaId = String(rawId == null ? "" : rawId).trim();
  if (!MEDIA_KINDS.has(kind) || !MEDIA_ID_RE.test(mediaId)) return null;
  const out = { kind, mediaId };
  const url = String(raw.url == null ? "" : raw.url).trim();
  if (url && /^https?:\/\//i.test(url)) out.url = url;
  return out;
}

/**
 * 引用：只认 `msg_id`。命中的本地摘录（sender/text）原样保留，
 * 未命中时 `missing:true`；不猜目标、不按正文匹配。
 */
export function normalizeChatQuote(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawId = raw.msg_id == null ? raw.msgId : raw.msg_id;
  const msgId = String(rawId == null ? "" : rawId).trim();
  if (!msgId) return null;
  const out = { msg_id: msgId };
  if (raw.missing === true) out.missing = true;
  const sender = String(raw.sender == null ? "" : raw.sender).trim();
  if (sender) out.sender = sender;
  const text = String(raw.text == null ? "" : raw.text).slice(0, 160);
  if (text) out.text = text;
  return out;
}

/**
 * @ 目标：只认 `{identity_id, display}`；缺身份就当没有（不按昵称兜底），
 * 按 identity_id 去重并封顶 8 个。保留规范化后的 mentions，渲染层才能画出胶囊。
 */
export function normalizeChatMentions(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const identityId = String(item.identity_id == null ? "" : item.identity_id).trim();
    if (!identityId || seen.has(identityId)) continue;
    seen.add(identityId);
    out.push({ identity_id: identityId, display: String(item.display == null ? "" : item.display).trim() });
    if (out.length >= CHAT_MENTION_MAX) break;
  }
  return out;
}

/**
 * 一条历史/实时行 → 页面行。空正文且无附件才丢弃。
 * `key` 是 DOM 稳定键：有权威 ID 用 `msg:<id>`，旧行用确定性本地键。
 */
export function normalizeChatLine(raw, { scope = "lobby", mineId = "" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const text = String(raw.text == null ? "" : raw.text).trim();
  const media = normalizeChatMedia(raw.media);
  if (!text && !media) return null;
  const rawMsgId = raw.msg_id == null ? raw.msgId : raw.msg_id;
  const msgId = String(rawMsgId == null ? "" : rawMsgId).trim();
  const localId = String(raw.id == null ? "" : raw.id).trim();
  const uid = String(raw.uid == null ? "" : raw.uid).trim();
  const sender = String(raw.sender == null ? "" : raw.sender).trim();
  const role = ROLES.has(raw.role) ? raw.role : "player";
  const ts = chatTs(raw.ts);
  const quote = normalizeChatQuote(raw.quote);
  const mentions = normalizeChatMentions(raw.mentions);
  // 「你」只属于当前人类玩家本人，不按 player/spectator 角色判定：观战发言也是
  // 这位人类本人；agent 行永远不是「你」（历史投影误标的 mine 也不采信）。
  const mine = role !== "agent" && role !== "system"
    && (raw.mine === true || (!!mineId && !!uid && uid === mineId));
  const localKey = localId || `local|${scope}|${ts}|${uid}|${sender}|${text.slice(0, 24)}`;
  const line = {
    key: msgId ? `msg:${msgId}` : `local:${localKey}`,
    id: msgId || localId,
    msgId,
    role,
    sender,
    uid,
    text,
    ts,
    mine,
  };
  if (quote) line.quote = quote;
  if (media) line.media = media;
  if (mentions.length) line.mentions = mentions;
  return line;
}

/** 权威 ID 的可排序比较：msg_id 固定长度、字典序即分配顺序。 */
function compareMsgId(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * 一个 scope 的聊天状态：宿主历史（固定顺序） + 实时尾（按 msg_id 排序） +
 * 乐观发送行（rid 键，ACK 后换成权威 msg_id）。
 *
 * 去重只认权威 `msg_id`；未知 ID 的历史行用本地键保留，不做正文匹配。
 */
export function createChatStore({ scope = "lobby", mineId = "", keepMax = LIVE_TAIL_MAX } = {}) {
  let history = [];
  let tail = [];
  let pending = [];
  // 当前历史窗口最旧的权威 msg_id：更早的实时行属于窗口外旧消息。
  let floorMsgId = "";
  const byMsgId = new Map(); // msg_id → 行（历史或实时）
  const byRid = new Map(); // rid → 乐观行

  function indexLine(line) {
    if (line.msgId) byMsgId.set(line.msgId, line);
  }

  function unindexLine(line) {
    if (line.msgId && byMsgId.get(line.msgId) === line) byMsgId.delete(line.msgId);
  }

  /** 历史：原样采用宿主顺序，只按权威 ID 去重（保留第一条）。 */
  function setHistory(rawLines) {
    const seen = new Set();
    const next = [];
    for (const raw of Array.isArray(rawLines) ? rawLines : []) {
      const line = normalizeChatLine(raw, { scope, mineId });
      if (!line) continue;
      if (line.msgId) {
        if (seen.has(line.msgId)) continue;
        seen.add(line.msgId);
      }
      next.push(line);
    }
    history = next;
    byMsgId.clear();
    for (const line of history) indexLine(line);
    // 历史窗口的起点：早于它的实时尾行属于上一段更老的消息。它们既不在
    // 本次历史窗口内，也不应作为“新消息”追加到窗口末尾（否则会浮到底部）。
    const oldest = history.find((line) => line.msgId);
    floorMsgId = oldest ? oldest.msgId : "";
    // 实时尾已被历史覆盖的行可以丢掉；保留仍只在尾部、且不早于窗口起点的
    // 实时行与乐观行。
    tail = tail.filter((line) => {
      if (!line.msgId) return true;
      if (byMsgId.has(line.msgId)) return false;
      return !floorMsgId || compareMsgId(line.msgId, floorMsgId) >= 0;
    });
    // 重新登记尾行（历史重建后 Map 只含历史行 + 仍保留的尾行）
    for (const line of tail) indexLine(line);
    return { lines: lines(), added: history.slice() };
  }

  /** 实时行：按权威 ID 去重/更新；新行按 msg_id 插入排序。 */
  function appendLive(raw) {
    const line = normalizeChatLine(raw, { scope, mineId });
    if (!line || !line.msgId) return { added: [], updated: [] };
    // 历史窗口起点之前的实时行（例如每次 hello 都重发的旧尾窗）不是新消息，
    // 不能追加到页面末尾，否则会显示成“最后一条”。
    if (floorMsgId && compareMsgId(line.msgId, floorMsgId) < 0) {
      return { added: [], updated: [] };
    }
    if (byMsgId.has(line.msgId)) {
      const existing = byMsgId.get(line.msgId);
      // 历史窗口里的行保持宿主本地时间/内容，实时回声只做去重。
      if (!tail.includes(existing)) return { added: [], updated: [] };
      Object.assign(existing, line, { key: existing.key });
      return { added: [], updated: [existing] };
    }
    // 理论上不会有第二个同 ID 的尾行；保留这段兜底避免重复节点。
    const at = tail.findIndex((item) => !item.pending && item.msgId === line.msgId);
    if (at >= 0) {
      Object.assign(tail[at], line, { key: tail[at].key });
      byMsgId.set(line.msgId, tail[at]);
      return { added: [], updated: [tail[at]] };
    }
    let insertAt = tail.length;
    while (insertAt > 0) {
      const prev = tail[insertAt - 1];
      if (!prev.pending && compareMsgId(prev.msgId, line.msgId) <= 0) break;
      insertAt -= 1;
    }
    tail.splice(insertAt, 0, line);
    indexLine(line);
    // 只淘汰没有乐观标记的旧实时行；乐观行由 ACK/失败收尾。
    const removed = [];
    while (tail.length > keepMax) {
      const dropped = tail.find((item) => !item.pending);
      if (!dropped) break;
      tail = tail.filter((item) => item !== dropped);
      unindexLine(dropped);
      removed.push(dropped.key);
    }
    return { added: [line], updated: [], removed };
  }

  /** 乐观行：rid 键，先展示，等 ACK 换成权威 msg_id。 */
  function send({ rid, text, sender = "", uid = "", quote = null, media = null } = {}) {
    const id = String(rid || "").trim();
    if (!id) return null;
    const existing = byRid.get(id);
    if (existing) return existing;
    const line = {
      key: `rid:${id}`,
      id,
      msgId: "",
      rid: id,
      role: "player",
      sender,
      uid,
      text: String(text == null ? "" : text).trim(),
      ts: Date.now(),
      mine: true,
      pending: true,
    };
    if (quote) line.quote = normalizeChatQuote(quote);
    if (media) {
      const normalized = normalizeChatMedia(media);
      if (normalized) line.media = normalized;
    }
    byRid.set(id, line);
    pending.push(line);
    tail.push(line);
    return line;
  }

  /**
   * ACK：rid → idx 权威 msg_id。
   * - 实时回声先到：权威行已在 tail，删掉乐观行，避免同一句出现两遍；
   * - ACK 先到：乐观行原地转正（保留 DOM 键），后续实时行按 msg_id 更新它。
   * 返回 `{removed:[key], updated:[line]}`，页面据此增删单个节点。
   */
  function ack(rid, msgId) {
    const id = String(rid || "").trim();
    const target = String(msgId || "").trim();
    const line = byRid.get(id);
    if (!line || !target) return { removed: [], updated: [] };
    if (line.msgId === target && !line.pending) return { removed: [], updated: [] };
    // ACK 可能晚于历史刷新：权威行已经在 history（不只在 tail）时，
    // 乐观行直接撤掉，不能把同一 msg_id 再转正成第二行。
    const echo = byMsgId.get(target);
    if (echo && echo !== line) {
      byRid.delete(id);
      pending = pending.filter((item) => item !== line);
      tail = tail.filter((item) => item !== line);
      return { removed: [line.key], updated: [] };
    }
    line.msgId = target;
    line.pending = false;
    byRid.delete(id);
    pending = pending.filter((item) => item !== line);
    // ACK 可能晚于别人的实时行：本人行已不再 pending，必须按权威 msg_id
    // 重新落位，不能留在 ACK 前的尾部；后续 pending 仍保持在末尾。
    tail = tail.filter((item) => item !== line);
    let insertAt = tail.length;
    while (insertAt > 0) {
      const prev = tail[insertAt - 1];
      if (!prev.pending && compareMsgId(prev.msgId, line.msgId) <= 0) break;
      insertAt -= 1;
    }
    tail.splice(insertAt, 0, line);
    indexLine(line);
    return { removed: [], updated: [line] };
  }

  /** 发送明确失败：撤掉乐观行（草稿由页面恢复）。 */
  function fail(rid) {
    const id = String(rid || "").trim();
    const line = byRid.get(id);
    if (!line) return { removed: [] };
    byRid.delete(id);
    pending = pending.filter((item) => item !== line);
    tail = tail.filter((item) => item !== line);
    return { removed: [line.key] };
  }

  /** 权威 ID → 行（引用解析只用当前历史窗口 + 有界实时尾）。 */
  function byId(msgId) {
    const id = String(msgId || "").trim();
    return id ? byMsgId.get(id) || null : null;
  }

  /** 页面顺序：历史原序 + 实时尾（已按 msg_id 排序，乐观行在末尾）。 */
  function lines() {
    return history.concat(tail);
  }

  function reset() {
    history = [];
    tail = [];
    pending = [];
    floorMsgId = "";
    byMsgId.clear();
    byRid.clear();
  }

  return {
    scope,
    setHistory,
    appendLive,
    send,
    ack,
    fail,
    byId,
    lines,
    reset,
    hasHistory: () => history.length > 0,
    pendingCount: () => pending.length,
    state: () => ({ history: history.slice(), tail: tail.slice(), pending: pending.slice() }),
  };
}

/** 历史响应的防御性归一：`{lines, cursor:{epoch, offset}, window, scope}`。 */
export function normalizeHistoryPayload(raw, { scope = "lobby" } = {}) {
  const data = raw && typeof raw === "object" ? raw : {};
  const lines = Array.isArray(data.lines) ? data.lines : [];
  const cursorRaw = data.cursor && typeof data.cursor === "object" ? data.cursor : {};
  const epoch = String(cursorRaw.epoch == null ? "" : cursorRaw.epoch).trim();
  const offset = Number(cursorRaw.offset);
  return {
    lines,
    cursor: {
      epoch,
      offset: Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0,
    },
    window: Number.isFinite(Number(data.window)) && Number(data.window) >= 0 ? Math.floor(Number(data.window)) : 0,
    scope: String(data.scope || scope),
  };
}

/**
 * 实时链接：先拉本地历史快照，再用同一 cursor 打开 WS。
 *
 * 协议：
 * - 服务端 → 浏览器：`{type:"hello",scope,lines,cursor,gap}`、
 *   `{type:"chat",line}`、`{type:"pong"}`、`{type:"error",code}`；
 * - 浏览器 → 服务端：`{type:"ping"}`。
 * - 断开/可见性变化后重连：重新拉历史 + 重开 WS（msg_id 去重兜底）。
 * - hello 报 gap：有界重试（重新拉历史、重新握手）；仍缺口时显式上报，
 *   不伪造完整、不向服务端补拉。
 *
 * 网络与计时器可注入，Node 测试用假 WebSocket 驱动。
 */
export function createChatLink({
  loadHistory,
  wsUrl,
  onHistory = () => {},
  onLine = () => {},
  onStatus = () => {},
  onGap = () => {},
  gapRetryLimit = GAP_RETRY_LIMIT,
  WebSocketImpl = globalThis.WebSocket,
  setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutImpl = (id) => clearTimeout(id),
  setIntervalImpl = (fn, ms) => setInterval(fn, ms),
  clearIntervalImpl = (id) => clearInterval(id),
  doc = globalThis.document,
  now = () => Date.now(),
} = {}) {
  let stopped = false;
  let hidden = false;
  let started = false;
  let ws = null;
  let cursor = null;
  let attempt = 0;
  let gapAttempts = 0;
  let retryTimer = 0;
  let pingTimer = 0;
  let watchTimer = 0;
  let lastMessageAt = 0;
  let status = "";
  let bootToken = 0; // 并发 bootstrap 只允许最后一次握手生效，防旧请求留下第二只 socket

  function setStatus(next, info) {
    status = next;
    onStatus(next, info);
  }

  function clearTimers() {
    if (retryTimer) { clearTimeoutImpl(retryTimer); retryTimer = 0; }
    if (pingTimer) { clearIntervalImpl(pingTimer); pingTimer = 0; }
    if (watchTimer) { clearIntervalImpl(watchTimer); watchTimer = 0; }
  }

  function closeSocket() {
    if (!ws) return;
    const socket = ws;
    ws = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try { socket.close(); } catch { /* 已关闭 */ }
  }

  function scheduleRetry() {
    if (stopped || hidden) return;
    const delay = Math.min(1000 * 2 ** Math.min(attempt, 4), 15000);
    attempt += 1;
    setStatus("retrying", { attempt });
    retryTimer = setTimeoutImpl(() => {
      retryTimer = 0;
      bootstrap();
    }, delay);
  }

  async function bootstrap() {
    if (stopped || hidden) return;
    const token = ++bootToken;
    clearTimers();
    setStatus("loading");
    let data = null;
    try {
      data = normalizeHistoryPayload(await loadHistory(), { scope: "lobby" });
    } catch (err) {
      if (token !== bootToken) return;
      onHistory(null, err);
      setStatus("error", { error: err });
      scheduleRetry();
      return;
    }
    if (stopped || hidden || token !== bootToken) return;
    cursor = data.cursor;
    onHistory(data);
    openSocket();
  }

  function startHeartbeat() {
    clearTimers();
    pingTimer = setIntervalImpl(() => {
      if (!ws || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify({ type: "ping" })); } catch { /* 断开由 onclose 收尾 */ }
    }, 25000);
    watchTimer = setIntervalImpl(() => {
      if (!ws || ws.readyState !== 1) return;
      if (now() - lastMessageAt <= 40000) return;
      closeSocket(); // 触发 onclose → 退避重连
      scheduleRetry();
    }, 5000);
  }

  function openSocket() {
    if (stopped || hidden) return;
    if (typeof WebSocketImpl !== "function") {
      setStatus("error", { error: new Error("WebSocket 不可用") });
      return;
    }
    setStatus("connecting");
    let socket;
    try {
      socket = new WebSocketImpl(wsUrl(cursor));
    } catch {
      scheduleRetry();
      return;
    }
    ws = socket;
    socket.onopen = () => {
      lastMessageAt = now();
      setStatus("live");
      startHeartbeat();
    };
    socket.onmessage = (event) => handleFrame(event && event.data);
    socket.onerror = () => {}; // 随后必然 onclose
    socket.onclose = () => {
      clearTimers();
      ws = null;
      if (stopped || hidden) return;
      scheduleRetry();
    };
  }

  function handleFrame(text) {
    lastMessageAt = now();
    let frame = null;
    try { frame = JSON.parse(text); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "hello") {
      attempt = 0;
      const helloCursor = frame.cursor && typeof frame.cursor === "object" ? {
        epoch: String(frame.cursor.epoch == null ? "" : frame.cursor.epoch),
        offset: Number(frame.cursor.offset) || 0,
      } : cursor;
      cursor = helloCursor;
      if (Array.isArray(frame.lines) && frame.lines.length) {
        for (const line of frame.lines) onLine(line);
      }
      if (frame.gap === true) {
        gapAttempts += 1;
        if (gapAttempts <= gapRetryLimit) {
          onGap({ gap: true, attempt: gapAttempts, remaining: gapRetryLimit - gapAttempts + 1 });
          setStatus("gap", { attempt: gapAttempts });
          closeSocket();
          bootstrap();
          return;
        }
        onGap({ gap: true, attempt: gapAttempts, remaining: 0, exhausted: true });
      } else {
        // 一次成功的非 gap 握手说明恢复完成；预算按「连续失败重试」计，
        // 不能把相隔很久的几次 transient gap 累计成永久耗尽。
        gapAttempts = 0;
      }
      setStatus("live");
      return;
    }
    if (frame.type === "chat" && frame.line) {
      attempt = 0;
      onLine(frame.line);
      return;
    }
    if (frame.type === "pong") {
      attempt = 0;
      if (status !== "live") setStatus("live");
      return;
    }
    if (frame.type === "error") {
      setStatus("error", { frame });
    }
  }

  function onVisibility() {
    if (!doc) return;
    if (doc.hidden) {
      hidden = true;
      clearTimers();
      closeSocket();
      setStatus("hidden");
      return;
    }
    hidden = false;
    if (stopped) return;
    attempt = 0;
    bootstrap();
  }

  function start() {
    if (started) return;
    started = true;
    stopped = false;
    hidden = !!(doc && doc.hidden);
    if (doc && typeof doc.addEventListener === "function") {
      doc.addEventListener("visibilitychange", onVisibility);
    }
    if (hidden) {
      setStatus("hidden");
      return;
    }
    bootstrap();
  }

  function stop() {
    stopped = true;
    started = false;
    clearTimers();
    closeSocket();
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibility);
    }
    setStatus("stopped");
  }

  return {
    start,
    stop,
    status: () => status,
    cursor: () => cursor,
  };
}

/**
 * 聊天 WS 地址：宿主 bearer 走 query（浏览器 WebSocket 不能带 Authorization 头），
 * cursor 用 `epoch`/`offset` 两个参数交接实时流。`basePath` 由各宿主给。
 */
export function chatSocketUrl({
  basePath,
  scope,
  room = "",
  cursor = null,
  token = "",
  location: loc = globalThis.location,
} = {}) {
  const base = String(basePath || "").replace(/\/+$/, "");
  const proto = loc && loc.protocol === "https:" ? "wss:" : "ws:";
  const host = (loc && loc.host) || "";
  const params = new URLSearchParams({ scope: String(scope || "") });
  if (room) params.set("room", String(room));
  if (cursor && cursor.epoch) {
    // 统一游标：?epoch=<epoch>&offset=<非负整数>（十进制、无小数；两者只一起出现）。
    const offset = Number(cursor.offset);
    params.set("epoch", String(cursor.epoch));
    params.set("offset", String(Number.isFinite(offset) && offset >= 0 ? Math.trunc(offset) : 0));
  }
  if (token) params.set("token", String(token));
  return `${proto}//${host}${base}/online/chat/ws?${params}`;
}

/**
 * 一次 ACK/命令结果里取权威 msg_id。
 * 服务端 ACK：大厅 `{rid,applied,msg_id,seq}`、房间 `{rid,applied,chat_seq,msg_id}`；
 * 只消费 `rid`/`msg_id`/`applied`，不要求 event、version 或 seq。
 * 传 expectedRid 时，ACK 若带 rid 必须一致，避免把别的命令的回执算到这条乐观行上。
 */
export function ackMsgId(data, expectedRid = "") {
  if (!data || typeof data !== "object") return "";
  const rid = String(data.rid == null ? "" : data.rid).trim();
  if (expectedRid && rid && rid !== String(expectedRid)) return "";
  if (data.applied === false) return "";
  const direct = data.msg_id == null ? data.msgId : data.msg_id;
  if (String(direct || "").trim()) return String(direct).trim();
  const receipt = data.receipt && typeof data.receipt === "object" ? data.receipt : null;
  if (receipt) {
    const nested = receipt.msg_id == null ? receipt.msgId : receipt.msg_id;
    if (String(nested || "").trim()) return String(nested).trim();
  }
  return "";
}

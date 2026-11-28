/* chat.js — match-page "chat" shared layer: plugin identity + bubble pure logic.
 *
 * KiraAI host differences (relative to the nori original):
 * - This plugin has no host webchat panel: table narration goes through the plugin's
 *   own notice channel (host/notices.py -> ctx.publish_notice), so there is no SSE
 *   event stream, no send entry point, and no host chat history here. The match page
 *   only renders bubble entries from the match view / WS frames. The host-history and
 *   target-resolution API had no callers and was removed.
 * - Identity is the plugin's own identity.json with a single display name:
 *   GET /identity -> { actor, name, effective_name, page_session }
 *   POST /identity { name } -> same shape (no user_id, no session switching).
 * - Remaining pure logic (bubble watermark keys, match.chat delta picking) is kept
 *   and unit-tested.
 */

import { api } from "./api.js?v=k18";
import { isCoachMatch } from "./mode.js?v=k18";

/* ---------------- 身份（插件 REST） ---------------- */

export function fetchIdentity() {
  return api("/identity");
}

/** 只提交显示名（服务端契约仅接受 name）。 */
export function saveIdentity({ name } = {}) {
  return api("/identity", { method: "POST", body: { name: String(name == null ? "" : name).trim() } });
}

/* ---------------- 只读/目标诊断（/ui-config 字段，纯解析） ---------------- */

/** 固定中文提示（单源，测试断言用） */
export const CHAT_READ_ONLY_HINT = "陪玩发言发往其他渠道，此处仅可查看";

/** Fixed hint: this match's proactive AI lines are not mirrored here, while the
 * page conversation keeps working (non-blocking). */
export const CHAT_EXTERNAL_NOTICE_HINT =
  "AI 的桌边发言会发到另一个会话，不在这里显示。你仍可在本页与 AI 聊天。";

/** /ui-config → 游戏聊天是否只读。只认 chat_read_only === true。 */
export function isChatReadOnly(cfg) {
  return !!(cfg && typeof cfg === "object" && cfg.chat_read_only === true);
}

/** /ui-config → whether this match's proactive AI lines go to another session
 * (chat-origin match or an overridden notice target). Hint-only: it never
 * feeds the writable decision, because player lines always publish into the
 * page session. */
export function isExternalNotMirrored(cfg) {
  return !!(cfg && typeof cfg === "object" && cfg.external_not_mirrored === true);
}

/**
 * Text for #chat-status: the target diagnostic error and the not-mirrored hint
 * share one status line. Read-only yields an empty string so the dedicated
 * #chat-readonly bar keeps that message; a lone error is shown verbatim. The
 * "you can still talk here" wording is dropped when the page chat is disabled.
 */
export function chatStatusText({ readOnly = false, error = "", externalNotMirrored = false, chatEnabled = true } = {}) {
  if (readOnly) return "";
  const showExternal = externalNotMirrored === true && chatEnabled !== false;
  const err = String(error == null ? "" : error).trim();
  if (!err) return showExternal ? CHAT_EXTERNAL_NOTICE_HINT : "";
  // Only normalise the separator when both sentences share the line.
  return showExternal ? `${err.replace(/[。.！!?？；;]+$/u, "")}。${CHAT_EXTERNAL_NOTICE_HINT}` : err;
}

/** notice 目标诊断字段（notice_target_session_id / notice_target_platform /
 * notice_target_status: default|override|invalid|unknown / notice_target_error）。
 * 前端仅消费 error 做提示，其余为诊断值不进 UI。 */
export function noticeTargetFromConfig(cfg) {
  const empty = { session: "", effectiveSession: "", platform: "", status: "", error: "" };
  if (!cfg || typeof cfg !== "object") return empty;
  const t = (k) => String(cfg[k] ?? "").trim();
  return {
    session: t("notice_target_session_id"),
    effectiveSession: t("effective_notice_target_session_id"),
    platform: t("notice_target_platform"),
    status: t("notice_target_status"),
    error: cfg.effective_notice_target_error == null
      ? t("notice_target_error")
      : t("effective_notice_target_error"),
  };
}

/** 页面/对局 UI 配置。对局页传当前 match_id（后端按局解析 notice 目标与气泡上限）。 */
export function fetchUiConfig(matchId) {
  const id = matchId == null ? "" : String(matchId).trim();
  return api(id ? `/ui-config?match_id=${encodeURIComponent(id)}` : "/ui-config");
}

/* ---------------- 气泡水位键 ---------------- */

/** match.chat 单条 say 的签名（后端 schema {seat,text,t,at}，无 id）。
 * 同帧历史整体下发时用签名集合做增量水位。 */
export function matchSayKey(entry) {
  if (!entry || typeof entry !== "object") return "";
  return `${entry.seat}|${entry.t == null ? "" : entry.t}|${entry.at == null ? "" : entry.at}|${String(
    entry.text == null ? "" : entry.text
  )}`;
}

/** 对手座位新发言（match.chat 增量）：首帧由调用方只播种 seen，绝不调用本函数。
 * 默认仅陪练局、仅非人类座位（对手 agent）进入结果；人类手打 say 永不弹气泡。
 * allowSeat 可选：提供时拥有**完整裁决权**（不再叠加内置的人类座位/本人过滤），
 * 并以第三参收整条 say —— 代下宿主发言按人类座位落库（by="host"），需要回调
 * 按 by 标记放行这类条目；未提供时保持旧默认语义。返回 {nextSeen, entries}（正序）。
 *
 * now/maxAgeMs：新鲜度闸门。后台/断连期间累积的旧 say 在切回前台时会随快照
 * 一次性下发，只按签名去重就会把它们当成“新发言”逐条补播；``now - e.t``
 * 超过 maxAgeMs 的条目只推进水位、不进气泡。缺少 ``t`` 或未提供 now 时
 * 不做年龄判断（保持旧行为）。``now`` 必须与 ``e.t`` 同为服务端毫秒时钟。 */
export function pickNewMatchSays(chatArr, seen, {
  practice = false, seats = [], me = -1, allowSeat = null, now = null, maxAgeMs = 0,
} = {}) {
  const nextSeen = new Set(seen || []);
  const entries = [];
  const custom = typeof allowSeat === "function" ? allowSeat : null;
  const stale = Number.isFinite(now) && Number.isFinite(maxAgeMs) && maxAgeMs > 0;
  for (const e of Array.isArray(chatArr) ? chatArr : []) {
    const key = matchSayKey(e);
    if (!key) continue;
    if (nextSeen.has(key)) continue;
    nextSeen.add(key);
    const seat = Array.isArray(seats) ? seats[e.seat] : null;
    const allowed = custom
      ? !!custom(e.seat, seat, e)
      : !!seat && seat.kind !== "human"
        && !(typeof me === "number" && me >= 0 && e.seat === me)
        && practice;
    if (!allowed) continue;
    if (stale && isExpiredSay(e, now, maxAgeMs)) continue;
    entries.push(e);
  }
  return { nextSeen, entries };
}

/** say 是否已超出可补播年龄。``t`` 缺失/非法 → 不判断（返回 false）。 */
function isExpiredSay(entry, now, maxAgeMs) {
  const t = Number(entry && entry.t);
  if (!Number.isFinite(t) || t <= 0) return false;
  return now - t > maxAgeMs;
}

export const COACH_SEAT = -1;
const COACH_BACKFILL_MAX_AGE_MS = 10_000;
/** 座位气泡只补播 20s 内的 say：正常 WS 帧到达即弹，切回前台时更旧的积压
 * 不再逐条重放（与核心侧 GROUP_BUBBLE_MAX_AGE_MS 同口径）。 */
export const MATCH_SAY_MAX_AGE_MS = 20_000;

/** Feed seat queues from authoritative sources, never from matching text.
 * The first snapshot only seeds the Match.chat watermark. Chat-window mirrors
 * are never bubble inputs, even if the authoritative say has been truncated.
 *
 * ``now`` is a visit clock (performance.now) used for the coach backfill age cap;
 * Match.chat ``t`` values are server epoch ms, so freshness is judged on a server
 * clock estimate anchored from the chat-history ``serverNowMs`` (same call that
 * already feeds coach backfill) and advanced with the visit clock.
 *
 * Pre-anchor policy: the age gate stays OFF (legacy behaviour) until the
 * authoritative ``server_now_ms`` arrives. An uncorrected browser clock cannot
 * stand in for the server clock: a fast clock (ahead by more than the gate
 * window) would expire every fresh say and kill the bubbles for the whole
 * session, which is worse than briefly replaying a backlog. ``applyBackfill`` is
 * issued on every (re)connect, so the gate is active as soon as the panel
 * refresh lands.
 *
 * Snapshot timestamps (``updated_at`` / ``log[].t`` / ``chat[].t``) are
 * deliberately NOT used to anchor: they carry the time of the last event, not
 * the server's current time. Using them would make the newest say in the batch
 * look 0ms old and re-play the backlog we are trying to gate. Only the explicit
 * ``server_now_ms`` from the chat history anchors the estimate. */
export function createSpeechBubbleFeed({
  enqueue,
  reset = () => {},
  now = () => performance.now(),
  pageStartedAt = now(),
} = {}) {
  let match = null;
  let seen = new Set();
  let anonymous = 0;
  let disposed = false;
  let clockSkewMs = null; // server clock - visit clock

  /** 估算的服务端毫秒时钟；未锚定时返回 null（调用方据此关闭年龄闸门）。 */
  const serverNowMs = () => (clockSkewMs == null ? null : now() + clockSkewMs);

  function applyMatch(nextMatch) {
    if (disposed || !nextMatch?.id) return;
    const first = match?.id !== nextMatch.id;
    match = nextMatch;
    const rows = Array.isArray(match.chat) ? match.chat : [];
    if (first) {
      seen = new Set(rows.map(matchSayKey).filter(Boolean));
      reset();
      return;
    }
    const delta = pickNewMatchSays(rows, seen, {
      seats: match.seats,
      allowSeat: (index, seat, entry) => entry.by === "host"
        || (!!seat && seat.kind !== "human" && index !== match.me),
      // 未锚定（还没有权威 server_now_ms）→ 不做年龄判断（旧行为）。
      now: serverNowMs(),
      maxAgeMs: MATCH_SAY_MAX_AGE_MS,
    });
    seen = delta.nextSeen;
    for (const row of delta.entries) {
      const text = String(row.text ?? "").trim();
      const seat = row.by === "host" ? COACH_SEAT : Number(row.seat);
      if (text && Number.isInteger(seat)) enqueue(seat, text, matchSayKey(row));
    }
  }

  function enqueueCoachReply(row, { persisted = false, serverNowMs, maxAgeMs } = {}) {
    if (disposed || !isCoachMatch(match) || row?.speech_source !== "coach_reply") return;
    const text = String(row.text ?? "").trim();
    const id = String(row.id ?? "").trim();
    if (!text) return;
    if (persisted) {
      if (row.role !== "agent" || !id || !Number.isFinite(row.ts) || row.ts <= 0) return;
      const ageMs = serverNowMs - row.ts;
      if (!(ageMs >= 0 && ageMs <= maxAgeMs)) return;
    }
    enqueue(COACH_SEAT, text, id ? `coach:${id}` : `coach-anon:${++anonymous}`);
  }

  return {
    applyMatch,
    applyFrame(frame) {
      if (frame?.type === "agent_message") enqueueCoachReply(frame);
    },
    applyBackfill({ rows, serverNowMs } = {}) {
      if (disposed) return;
      // Anchor the server clock even when this batch is empty: the panel refresh
      // (initial load and every reconnect) is the authoritative clock reference.
      if (Number.isSafeInteger(serverNowMs) && serverNowMs > 0) {
        clockSkewMs = serverNowMs - now();
      }
      if (!Array.isArray(rows) || !Number.isSafeInteger(serverNowMs) || serverNowMs <= 0) return;
      // Compare timestamps on the server clock; the visit clock only caps the age.
      const maxAgeMs = Math.min(COACH_BACKFILL_MAX_AGE_MS, now() - pageStartedAt);
      for (const row of rows) enqueueCoachReply(row, { persisted: true, serverNowMs, maxAgeMs });
    },
    dispose() {
      disposed = true;
      match = null;
      seen.clear();
      reset();
    },
  };
}

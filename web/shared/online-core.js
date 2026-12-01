/* shared/online-core.js — 在线大厅纯逻辑层入口（Kira 专用外壳）。
 *
 * 实现已收敛到本目录的 online.js（与 Nori 侧逐字节相同，
 * 由 gamehub-server 的 engine_sync_check.py --compare 守卫）。
 * 这里保留原来的历史名字（errorCopy / canStart / waitingReadiness / noticeText），
 * 并在不修改共享 online.js 的前提下补一层 Kira 专属包装：
 *
 * - 大厅发言附件（media）：共享 online.js 现在也保留「只有图片/语音」的发言并
 *   校验附件形状。下面的 normalizeLobbyEvents 与 normalizeOnlineState 保持历史
 *   入口不变（与共享版同形同序、幂等），页面 import 路径与既有行为照旧。
 * - 附件地址/节点构建器从 ../lobby-media.js 转出，页面只记一个版本号。
 *
 * online-hub.js 与既有测试的 import 路径和语义都不变。
 */

import {
  MAX_CHAT_MENTIONS,
  normalizeChatMention,
  normalizeChatQuote,
  normalizeEvents as normalizeSharedEvents,
  normalizeOnlineStateKira,
} from "./online.js?v=k42";
import { normalizeLobbyMedia } from "../lobby-media.js?v=k42";

export * from "./online.js?v=k42";

export {
  errorCopyKira as errorCopy,
  canStartKira as canStart,
  noticeTextKira as noticeText,
  waitingReadinessKira as waitingReadiness,
} from "./online.js?v=k42";

export { disposeLobbyMedia, lobbyMediaKindLabel, lobbyMediaUrl, mountLobbyMedia } from "../lobby-media.js?v=k42";

/* ---------------- 观战发言的行角色（Kira 专用补位） ---------------- */

/**
 * 共享 `normalizeEvents` 只保留消息正文/身份，不保留 `role`；观战发言
 * (`role:"spectator"`) 的展示角色因此只能从原始帧按 `seq` 认回来。
 * 镜像后的共享实现若已保留 `role`，这里的映射只是幂等补位。
 */
function eventRole(item) {
  const sender = item && typeof item === "object" ? item.sender : null;
  const role = String((item && item.role) || (sender && typeof sender === "object" ? sender.role : "") || "")
    .toLowerCase();
  return role === "player" || role === "agent" || role === "spectator" ? role : "";
}

function rolesBySeq(raw) {
  const roles = new Map();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item && Number.isInteger(item.seq)) roles.set(item.seq, eventRole(item));
  }
  return roles;
}

function withEventRoles(rows, roles) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== "object" || row.role) return row;
    return { ...row, role: roles.get(row.seq) || "" };
  });
}

export function normalizeEvents(raw, limit = 50) {
  return withEventRoles(normalizeSharedEvents(raw, limit), rolesBySeq(raw));
}

/* ---------------- 大厅发言附件（Kira 专用归一化） ---------------- */

/**
 * 大厅事件归一化：与 shared/online.js `normalizeEvents` 同形同序（共享版现在
 * 也保留带合法 media 的空正文行）。保留这层包装只为页面 import 路径与历史名字
 * 不变：字段（key/msgId/seq/ts/uid/display/kind/avatarUrl/mentions/quote/media）
 * 逐项沿用共享口径，旧事件不会变形。
 *
 * 非法 media 当没有：有正文的仍按普通消息渲染，无正文的仍被丢弃。
 */
export function normalizeLobbyEvents(raw, limit = 50) {
  if (!Array.isArray(raw)) return [];
  const max = Number(limit) > 0 ? Math.floor(Number(limit)) : 0;
  const out = [];
  if (!max) return out;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.text || item.message || "").trim();
    const media = normalizeLobbyMedia(item.media);
    if (!text && !media) continue;
    const sender = item.sender && typeof item.sender === "object" ? item.sender : null;
    const display = String(
      (sender && sender.display) || item.display || (typeof item.sender === "string" ? item.sender : "") || "大厅"
    ).trim() || "大厅";
    const kind = String((sender && sender.kind) || item.kind || item.role || "").toLowerCase();
    const seq = Number(item.seq);
    const role = eventRole(item);
    const ts = Number(item.ts);
    const mentions = (Array.isArray(item.mentions) ? item.mentions : [])
      .map(normalizeChatMention)
      .filter(Boolean)
      .slice(0, MAX_CHAT_MENTIONS);
    const line = {
      key: String(item.msg_id || item.id || item.seq || out.length),
      msgId: String(item.msg_id || item.id || "").trim(),
      seq: Number.isInteger(seq) ? seq : null,
      ts: Number.isFinite(ts) && ts > 0 ? ts : null,
      uid: String((sender && sender.identity_id) || item.identity_id || "").trim(),
      display,
      kind: kind === "agent" ? "agent" : "",
      role,
      avatarUrl: String(
        (sender && sender.avatar_url) || item.avatar_url || ""
      ).trim(),
      text,
      mentions,
      quote: normalizeChatQuote(item.quote),
    };
    if (media) line.media = media;
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 页面状态归一化（Kira 版）：共享壳的其余部分原样保留，仅把大厅事件换成
 * 支持附件的包装。这样轮询/状态/渲染层拿到的 `lobby.events` 不会漏掉
 * media-only 行；房间聊天仍是纯文本契约，不在这里扩。
 */
export function normalizeOnlineState(raw) {
  const state = normalizeOnlineStateKira(raw);
  const data = raw && typeof raw === "object" ? raw : {};
  const lobby = data.lobby;
  if (state && state.lobby && lobby && typeof lobby === "object") {
    state.lobby.events = normalizeLobbyEvents(lobby.events || lobby.chat);
  }
  if (state.agentRoom) {
    state.agentRoom.seated = data.agent_room?.seated === true;
    state.agentRoom.agentDriving = data.agent_room?.agent_driving === true;
  }
  // 本安装的本地执子状态在人类自己的房间视图上（同一字段名）。
  if (state.room) state.room.agentDriving = data.room?.agent_driving === true;
  for (const [key, field] of [["room", "room"], ["spectatorRoom", "spectator_room"]]) {
    const room = state && state[key];
    if (room) room.chat = withEventRoles(room.chat, rolesBySeq(data[field]?.chat?.events));
  }
  return state;
}

/* online-roster-activity.js — KiraAI 首页在线大厅：名册观战入口 + 服务端形状归一。
 *
 * 边界（改这里前先读）：
 * - `shared/online.js` 是与 Nori 逐字节一致的共享契约（由引擎同步校验守卫），
 *   归一器会丢掉未知的 profile 键，所以这里的私有形状不能塞进共享层。
 * - 服务端可能给公开、可观战的名册身份挂 activity（`{room_id, kind, status}`）。
 *   这里先按「公开正在玩的房间」严格归一，再在共享归一之后挂回 roster
 *   （withRosterActivity）——顺序不能反，反了就被共享归一丢掉。
 * - 排行榜的常量与归一（LEADERBOARD_*）同属「页面私有的服务端形状」，一并收在
 *   这一层：名次与积分只认服务端，客户端不排序、不累加、不猜身份标记。
 * - 名册入口只做「观战」：点击后由页面调用既有的 spectateRoom(roomId)，
 *   本模块不实现第二条订阅/退订/错误路径。
 */

import { BOARD_KINDS, validRoomId } from "./shared/online-core.js?v=k47";

/* ---------------- 名册 activity（服务端公开形状） ---------------- */

/**
 * 名册行上的观战状态。只接受精确的公开形状：status 必须是 "playing"，
 * room_id 必须是合法房间号，kind 必须是本页支持的棋种；其余一律视为没有
 * （私有房、别的状态都不会变成按钮）。
 */
export function normalizeActivity(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const roomId = String(raw.room_id || "").trim();
  const kind = String(raw.kind || "").trim();
  if (raw.status !== "playing") return null;
  if (!validRoomId(roomId) || !BOARD_KINDS.includes(kind)) return null;
  return { room_id: roomId, kind, status: "playing" };
}

/** 共享归一之后再挂回 activity：归一器不认识这个键，只能在它之后补。 */
export function withRosterActivity(state, raw) {
  const lobby = state && state.lobby;
  if (!lobby || !Array.isArray(lobby.roster) || !lobby.roster.length) return state;
  const source = raw && raw.lobby && (raw.lobby.roster || raw.lobby.online);
  if (!Array.isArray(source)) return state;
  const byUid = new Map();
  for (const row of source) {
    if (!row || typeof row !== "object") continue;
    const uid = String(row.identity_id || "").trim();
    const activity = normalizeActivity(row.activity);
    if (uid && activity) byUid.set(uid, activity);
  }
  if (!byUid.size) return state;
  lobby.roster = lobby.roster.map((person) => {
    const activity = byUid.get(person.identity_id);
    return activity ? { ...person, activity } : person;
  });
  return state;
}

/* ---------------- 排行榜（页面私有纯函数） ----------------
 *
 * 权威结算每一分与每个名次。浏览器只把服务端给的名次 / 积分原样画出来，
 * 不在本地排名或累计。分页固定 50 行（与服务端 limit 对齐），「加载更多」
 * 只推进 offset，绝不一次拉全表。
 */

/** 总榜在前，其后按服务端代理的棋种顺序排列。 */
export const LEADERBOARD_KINDS = Object.freeze(["all", ...BOARD_KINDS]);
/** 每页条数：与 GET /online/leaderboard 的 limit 一致，绝不请求更多。 */
export const LEADERBOARD_PAGE = 50;

/** 代理路径：未知棋种退回总榜；offset 必须 ≥ 0。 */
export function leaderboardPath(kind = "all", offset = 0) {
  const safeKind = LEADERBOARD_KINDS.includes(kind) ? kind : "all";
  const from = Number.isInteger(offset) && offset > 0 ? offset : 0;
  return `/online/leaderboard?kind=${encodeURIComponent(safeKind)}&limit=${LEADERBOARD_PAGE}&offset=${from}`;
}

/**
 * 排行榜信封的防御式归一：`data` 是标准信封里的
 * `{kind, entries, total, limit, offset}`。缺字段或坏行直接跳过，不抛错；
 * 名次与积分只取服务端的值，缺任一项就丢掉这一行（宁可不显示，也不在本地
 * 编一个名次或分数）。`kind` 是服务端的人/AI 断言，其它值一律留空，
 * 页面就不显示徽标，而不是按昵称/ID 猜一个。
 */
export function normalizeLeaderboard(raw, requested = "all") {
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const kind = LEADERBOARD_KINDS.includes(requested) ? requested : "all";
  const entries = [];
  const rawEntries = Array.isArray(data.entries) ? data.entries : [];
  for (const row of rawEntries) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const identityId = String(row.identity_id == null ? "" : row.identity_id).trim();
    const display = String(row.display == null ? "" : row.display).trim();
    if (!identityId || !display) continue;
    // Server values only: drop the row rather than inventing rank or points.
    if (!Number.isInteger(row.rank) || row.rank <= 0) continue;
    if (typeof row.points !== "number" || !Number.isFinite(row.points)) continue;
    const marker = row.kind === "human" || row.kind === "agent" ? row.kind : null;
    entries.push({
      rank: row.rank,
      identity_id: identityId,
      display,
      points: row.points,
      kind: marker,
    });
  }
  const limit = Number.isInteger(data.limit) && data.limit > 0
    ? Math.min(data.limit, LEADERBOARD_PAGE)
    : LEADERBOARD_PAGE;
  const offset = Number.isInteger(data.offset) && data.offset >= 0 ? data.offset : 0;
  const total = Number.isInteger(data.total) && data.total >= 0 ? data.total : null;
  // Advance by the rows the server actually returned, so skipped bad rows
  // cannot make the next request spin on the same offset.
  const received = rawEntries.length;
  // Trust the server total when present; without it, only a full page allows more.
  const hasMore = total !== null ? offset + received < total : received >= limit;
  return { kind, entries, total, limit, offset, received, hasMore };
}

/* ---------------- 名册观战入口（DOM 构建） ---------------- */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

/**
 * 某人正在公开房里玩：名册状态本身就是观战入口。
 * 点击只走页面注入的 onWatch(roomId)（复用既有 spectateRoom），所以这里没有
 * 第二套订阅/错误/退出流程。只读部署、缺少能力、自己所在的房、本机 AI 正在
 * 玩的房、正在观战的房、以及自己仍坐在另一个房间里（观战会被拒）都退化成
 * 静态标签，不做一个点了必然失败的动作。
 */
export function rosterActivityButton(person, {
  online = null,
  capability = () => true,
  ownAgentRoom = () => null,
  gameName = (kind) => kind,
  onWatch = () => {},
} = {}) {
  const activity = person && person.activity;
  if (!activity || activity.status !== "playing" || !validRoomId(activity.room_id)
      || !BOARD_KINDS.includes(activity.kind)) return null;
  const game = gameName(activity.kind) || "游戏";
  const roomId = activity.room_id;
  const data = (online && online.data) || {};
  const mine = !!(data.room && data.room.id === roomId);
  const watching = !!(data.spectatorRoom && data.spectatorRoom.id === roomId);
  const ownAgent = !!ownAgentRoom(roomId);
  // spectateRoom() refuses while the local player sits in any room, so a button
  // rendered from another room would only ever toast.
  const inRoom = !!data.room;
  const watchable = data.writable !== false && capability("spectate") && !mine && !watching && !ownAgent && !inRoom;
  const label = `${game}游戏中`;
  if (!watchable) {
    const chip = el("span", "roster-activity is-static", label);
    chip.title = mine ? "你正在这一局里" : watching ? "你正在观战这一局"
      : ownAgent ? "你的 AI 正在这一局里" : inRoom ? "你还在自己的房间里，先离开房间再观战"
        : "这台机器现在不能从这里观战";
    return chip;
  }
  const btn = el("button", "roster-activity", label);
  btn.type = "button";
  btn.disabled = !!(online && online.spectatorBusy === true);
  btn.title = `观战 ${person.display} 正在进行的${game}对局`;
  btn.setAttribute("aria-label", btn.title);
  btn.addEventListener("click", (event) => {
    // 提到人是行主体按钮的职责；这枚只观战，绝不 @。
    event.stopPropagation();
    if (btn.disabled) return;
    onWatch(roomId);
  });
  return btn;
}
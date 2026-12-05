/* online-room.js — 在线房间 → 本地对局渲染层的适配（Kira 侧）。
 *
 * 在线房间与本地对局页共用 shared/match-render.js，所以这里只做三件事：
 * 1) 把归一后的房间投影整理成本地渲染层认的 matchLike（座位/顺序/终局文案）；
 * 2) 把房间生命周期（等待/暂停/归档/解散）翻成状态行覆盖文案；
 * 3) 房间聊天：事件行 → chat-panel 消息，并把两套附件词表
 *    （房间 wire `{kind:"image"|"voice", media_id}` 走 lobby-media URL；
 *     本机归档 `{kind:"image"|"sticker"|"record", ref}` 走 kira-media URL）
 *    各自送进自己的节点构建器，绝不混用地址。
 *
 * 纯逻辑（roomMatch / roomStatusOverride / chatMessages / roomMediaEntries /
 * mergeMoveRows / roomEmptyLog）不碰 DOM，Node 直接单测；只有 createRoomChatMedia
 * 的 mount 用 document（与 kira-media/lobby-media 同一约定）。
 */

import {
  mergeChatEvents,
  normalizeMoves,
  movesToLog,
  roomToMatchView,
  seatOccupied,
} from "./shared/online-core.js?v=k46";
import { normalizeChatMedia, mountChatMedia, disposeChatMedia } from "./shared/kira-media.js?v=k2";
import { normalizeLobbyMedia, mountLobbyMedia, disposeLobbyMedia } from "./lobby-media.js?v=k46";
import { delegateWord, emptyLogText } from "./shared/match-render.js?v=k23";
import { API_BASE, localToken } from "./shared/api.js?v=k18";

/** 座位显示顺序：从自己的座位起环绕，结构与对端对称；观战/无座位按服务端顺序。 */
export function seatOrderFromViewer(room, count = 0) {
  const total = Math.max(0, Number.isInteger(count) ? count : 0);
  const base = Array.from({ length: total }, (_, i) => i);
  const you = room && Number.isInteger(room.seat) ? room.seat : null;
  if (you === null || total < 2 || you >= total) return base;
  return [...base.slice(you), ...base.slice(0, you)];
}

/** 终局文案：胜方按座位里的公开昵称（缺失退「座位 N」），不猜身份。 */
export function settledText(room) {
  if (!room || room.status !== "settled") return "";
  const winners = (room.outcome && room.outcome.winners) || [];
  const seats = Array.isArray(room.seats) ? room.seats : [];
  const names = winners
    .map((seat) => {
      const row = seats.find((item) => item && item.seat === seat);
      // 与座位卡同一口径：对手席认权威 driver；本方席只在本地执子开关打开时
      // 认 driver，关掉后立即回退椅主。终局后权威仍保留 driver 提示。
      const driving = row && row.driver
        && (room.seat !== row.seat || room.agentDriving === true) ? row.driver : null;
      const shown = driving || (row && row.person);
      return shown && shown.display ? shown.display : `座位 ${seat + 1}`;
    })
    .filter(Boolean);
  if (names.length) return `本局结束：${names.join("、")} 胜`;
  return room.outcome && room.outcome.reason === "forfeit" ? "本局结束：对手认输" : "本局结束";
}

/**
 * 房间生命周期 → 状态行覆盖文案（{kind, text}）。
 * 返回 null 表示交给本地状态逻辑（轮到你/思考中/观战中…）。
 */
export function roomStatusOverride(room) {
  if (!room) return null;
  if (room.status === "archived" || room.status === "abandoned") {
    return { kind: "wait", text: room.status === "abandoned" ? "这间房已经解散" : "这间房已归档" };
  }
  if (room.status === "settled") return { kind: "over", text: settledText(room) };
  if (room.status !== "playing") return null;
  if (room.turn && room.turn.phase === "paused") return { kind: "wait", text: "回合已暂停，等房主处理" };
  if (!room.turn) return { kind: "wait", text: "等待服务端发下一手…" };
  return null;
}

/**
 * 房间投影 → 本地渲染层的 matchLike。
 *
 * 只做结构搬运：`roomToMatchView`（shared/online.js）给出座位/等待回合/终局，
 * 这里补上座位号、座位显示顺序与走子日志（`movesToLog` 的结果），并把人称对齐
 * 本地渲染层（观战 `me = -1`，不是 null）。
 * 等待房还没绑椅子时，座位由权威成员（occupants）铺出来——名单不能因为
 * 服务端还没写 chairs 就消失。
 *
 * 两处「谁在打这一席」的覆盖（都由调用方按本地状态判定后传入，本身保持纯函数）：
 * - `driverSeat` + `driverPerson`：我方人类持席、但本机主 AI 正在代下。这一席的
 *   卡片换成 AI 的公开资料（昵称/头像/agent 身份），并打上 `actingAi`——它是代理
 *   出手的那一方，不是「你」。
 * - `aiSeated`：本机 AI 自己占着椅子。席位卡按 AI 的资料画，人称折成 -1，
 *   避免把 AI 的座位标成「你」（观战/无席位同一套口径）。
 */
export function roomMatch(room, {
  log = null,
  logNext = null,
  logTruncated = null,
  driverSeat = null,
  driverPerson = null,
  aiSeated = false,
} = {}) {
  const base = roomToMatchView(room);
  if (!base) return null;
  const waiting = room.status === "waiting" || room.status === "starting";
  const rawSeats = Array.isArray(room.seats) ? room.seats : [];
  // 代理出手的那一席：座位号必须对得上，且拿到了 AI 的公开资料才算数。
  const driving = Number.isInteger(driverSeat) && driverPerson ? driverSeat : null;
  const identityOfPerson = (person) => (person && person.kind === "agent" ? "agent" : "human");
  const seats = waiting
    ? waitingSeats(room)
    : base.seats.map((seat, index) => {
      // 按座位号找椅子，不靠数组下标（服务端顺序不保证）。
      const row = rawSeats.find((item) => item && item.seat === index) || null;
      // The mirrored view exposes name and kind, but not the profile used for avatars.
      if (index === driving) {
        const name = String(driverPerson.display || "").trim();
        return {
          ...seat,
          seat: index,
          identity: identityOfPerson(driverPerson),
          person: driverPerson,
          kind: driverPerson.kind === "agent" ? "ai" : "human",
          name: name || seat.name,
          actingAi: true,
        };
      }
      // 权威公开的执子者优先于椅主：对手 AI 代下/代打时，卡面也要换人。
      // 本机已停掉代下时权威帧可能还在广播旧 driver（上报是 best-effort），
      // 自己这一席信本地状态、立即回退椅主，与 humanTurn 的可落子口径一致。
      const staleLocalDriver = index === room.seat && room.agentDriving === false;
      const authoritative = row?.driver && !staleLocalDriver ? row.driver : null;
      const shown = authoritative || row?.person || null;
      return {
        ...seat,
        seat: index,
        identity: identityOfPerson(shown),
        person: shown,
        ...(authoritative && authoritative.kind === "agent"
          ? { kind: "ai", name: authoritative.display || seat.name, actingAi: true }
          : {}),
      };
    });
  // 走子记录：调用方显式传入优先，其次读调用方写回房间的字段（契约 ②：
  // 「写回 room.log / logNext / logTruncated」，任何走 roomToMatchView 的地方都拿得到）。
  const rows = Array.isArray(log) ? log : Array.isArray(room.log) ? room.log : [];
  const next = Number.isInteger(logNext) ? logNext : Number.isInteger(room.logNext) ? room.logNext : 0;
  const truncated = typeof logTruncated === "boolean" ? logTruncated : room.logTruncated === true;
  // AI 自己坐着椅子时它不是「你」：与观战同一套人称口径（-1）。
  const me = Number.isInteger(room.seat) && !aiSeated ? room.seat : -1;
  return {
    ...base,
    seats,
    me,
    order: seatOrderFromViewer(room, seats.length),
    status: { ...base.status, resultText: settledText(room) },
    spectator: room.viewerRole !== "player",
    log: rows,
    logNext: next,
    logTruncated: truncated,
  };
}

/** 等待房座位：先按椅子铺（服务端给了几张就画几张，空位照画），再把还没绑椅子
 * 的成员补成「准备后入座」的卡。不凭空补空位——名单里有几个人就至少几张卡。 */
function waitingSeats(room) {
  const chairs = Array.isArray(room.seats) ? room.seats : [];
  const occupants = Array.isArray(room.occupants) ? room.occupants : [];
  const boundTop = occupants.reduce((max, occ) => (
    Number.isInteger(occ && occ.seat) && occ.seat >= 0 ? Math.max(max, occ.seat + 1) : max
  ), 0);
  // 椅子是权威几何；没有椅子时只按已绑的座位号铺，剩下的成员另起一张卡。
  const total = chairs.length ? Math.max(chairs.length, boundTop) : boundTop;
  const seats = [];
  for (let i = 0; i < total; i += 1) {
    const chair = chairs.find((row) => row && row.seat === i) || null;
    const occ = occupants.find((row) => row && row.seat === i) || null;
    const person = (chair && chair.person) || (occ && occ.profile) || null;
    const joined = seatOccupied(chair) || !!occ;
    seats.push({
      seat: i,
      kind: person && person.kind === "agent" ? "ai" : "human",
      identity: person && person.kind === "agent" ? "agent" : "human",
      name: person ? person.display : joined ? `座位 ${i + 1}` : "",
      joined,
      ready: !!((chair && chair.ready) || (occ && occ.ready)),
      person,
    });
  }
  for (const occ of occupants) {
    if (Number.isInteger(occ && occ.seat) && occ.seat >= 0 && occ.seat < total) continue;
    const person = (occ && occ.profile) || null;
    seats.push({
      seat: seats.length,
      kind: person && person.kind === "agent" ? "ai" : "human",
      identity: person && person.kind === "agent" ? "agent" : "human",
      name: person ? person.display : `座位 ${seats.length + 1}`,
      joined: !!occ,
      ready: !!(occ && occ.ready),
      person,
      pending: true,
    });
  }
  return seats;
}

/** 等待房的座位状态片：已准备/未准备（和本地对局的「等待加入」同一列）。
 * 还没绑椅子的成员给「准备后入座」——名单不会因为服务端还没写 chairs 就消失。
 * 对局中只给「代下」那一枚：卡面此刻画的是本机 AI 的昵称，用棋种措辞
 * （代下 / 代打 / 代出）说明这一席是谁在打，不与「等待加入」的席位状态混用。 */
export function roomSeatChips(room) {
  return ({ seat }) => {
    if (!room || !seat) return [];
    if (room.status === "playing" && seat.actingAi) {
      return [{ cls: "pill accent", text: delegateWord(room) }];
    }
    if (room.status !== "waiting" || !seat.joined) return [];
    if (seat.pending) return [{ cls: "pill", text: "准备后入座" }];
    return [{ cls: seat.ready ? "pill is-ready" : "pill", text: seat.ready ? "已准备" : "未准备" }];
  };
}

/**
 * 对局记录为空时的说明：先区分「为什么看不到」，再回落到棋种文案。
 * - denied：本房明确拒绝（403/409），换房/换视角不影响；
 * - supported=false：这间服务器根本没有这个接口（会话级 markUnsupported）。
 */
export function roomEmptyLog(room, { supported = true, match = null, watching = false, denied = false } = {}) {
  // 观战与玩家同一条读权；这里只区分“本房拒绝 / 服务器没接口 / 还没落子”。
  if (denied) return "这间房没有提供对局记录。";
  if (!supported) return "这间服务器还没有对局记录接口。";
  if (room && room.status === "waiting") return "开局后这里会显示每一手。";
  if (room && room.status === "archived") return "这间房已经归档，没有留存的记录。";
  return match ? emptyLogText(match) : "还没有落子，棋盘等第一手。";
}

/* ---------------- 房间聊天 ---------------- */

/**
 * 附件归一：两套词表各走各的判据，输出带来源标记的规范条目。
 * - `{source:"lobby", kind:"image"|"voice", mediaId}`：房间 wire，地址由
 *   configured authority + /v1/lobby/media/... 现拼（lobby-media.js）；
 * - `{source:"archive", kind, ref, ...}`：本机归档，地址由插件 API 基址 +
 *   sha256 现拼（kira-media.js）。
 * 两套都不认的形状整个丢掉，不编造地址。
 */
export function roomMediaEntries(raw) {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    // 归档词表优先：同一对象既带 ref 又带 media_id 时按本机归档处理
    // （生产方不会产出这种混排，纯防御——两套 URL 构造绝不能混用）。
    const [archive] = normalizeChatMedia(item);
    if (archive) {
      out.push({ source: "archive", ...archive });
    } else {
      const lobby = normalizeLobbyMedia(item);
      if (lobby) {
        const url = String(item.url || "").trim();
        out.push({ source: "lobby", kind: lobby.kind, mediaId: lobby.mediaId,
          ...(/^https?:\/\//i.test(url) ? { url } : {}) });
      }
    }
    if (out.length >= 4) break;
  }
  return out;
}

/** 房间聊天事件行 → chat-panel 消息（id/ts/role/sender/text/media）。 */
export function chatMessages(rows, { myId = "" } = {}) {
  const out = [];
  (Array.isArray(rows) ? rows : []).forEach((row, index) => {
    if (!row || typeof row !== "object") return;
    const text = String(row.text == null ? "" : row.text).trim();
    const media = roomMediaEntries(row.media);
    // 纯附件行（贴纸/图片/语音）是合法消息；两样都没有才丢。
    if (!text && !media.length) return;
    out.push({
      id: `room:${row.msgId || row.key || row.seq || index}`,
      ...(row.msgId ? { hasAuthoritativeId: true } : {}),
      ts: row.ts, // 秒级时间戳，chat-panel 自己折算毫秒
      role: row.role === "spectator" ? "spectator" : row.kind === "agent" ? "agent" : "player",
      sender: String(row.display || "").trim(),
      text,
      mine: !!(myId && row.uid && row.uid === myId),
      ...(media.length ? { media } : {}),
    });
  });
  return out;
}

/**
 * 一条 `/online/chat` 行（历史或实时）→ chat-panel 消息。
 * 顺序语义由调用方保留（ordered 面板），这里只做字段投影与引用解析。
 */
export function chatLineMessage(line, index = null) {
  if (!line || typeof line !== "object") return null;
  const text = String(line.text == null ? "" : line.text).trim();
  const media = roomMediaEntries(line.media);
  if (!text && !media.length) return null;
  const msgId = String(line.msg_id || line.msgId || "").trim();
  let quote = null;
  if (line.quote && String(line.quote.msg_id || "").trim()) {
    const target = index && typeof index.get === "function" ? index.get(String(line.quote.msg_id).trim()) : null;
    const targetText = target
      ? (String(target.text || "").trim() || (target.media && typeof target.media === "object"
        ? (target.media.kind === "voice" ? "语音" : "图片") : ""))
      : String(line.quote.text || "").trim();
    quote = {
      msg_id: String(line.quote.msg_id).trim(),
      ...(target || targetText
        ? { sender: target ? target.sender : (line.quote.sender || ""), text: targetText }
        : { missing: true }),
    };
    if (!target && line.quote.missing === true) quote.missing = true;
  }
  return {
    id: line.key || (msgId ? `msg:${msgId}` : `line:${line.id || ""}`),
    ...(msgId ? { hasAuthoritativeId: true } : {}),
    ts: line.ts,
    role: line.role === "agent" ? "agent" : line.role === "spectator" ? "spectator" : "player",
    sender: String(line.sender == null ? "" : line.sender).trim(),
    text,
    mine: line.mine === true,
    ...(quote ? { quote } : {}),
    ...(media.length ? { media } : {}),
  };
}

/** 实时投影 + 回填页合并（按 key 去重、按 seq 升序）。 */
export function roomChatRows(room, { history = [] } = {}) {
  const live = room && Array.isArray(room.chat) ? room.chat : [];
  if (!history || !history.length) return live;
  return mergeChatEvents(history, live);
}

/**
 * chat-panel 的附件链路：同一面板里同时能渲染房间 wire 与本机归档两种附件。
 * `baseUrl()` / `title()` 由页面提供（权威服务器地址 + 当前消息正文）。
 */
export function createRoomChatMedia({ baseUrl = () => "", title = () => "" } = {}) {
  const voiceOwner = { disposed: false };
  return {
    normalize: roomMediaEntries,
    mount(entries, { key = "" } = {}) {
      const list = Array.isArray(entries) ? entries : roomMediaEntries(entries);
      if (!list.length) return null;
      const wrap = document.createElement("div");
      wrap.className = "chat-win-media is-room";
      list.forEach((entry, index) => {
        if (entry.source === "archive") {
          const node = mountChatMedia([stripSource(entry)], { key: `${key}\u0000a${index}` });
          if (node) wrap.appendChild(node);
          return;
        }
        const cached = mountCachedMedia({ kind: entry.kind, mediaId: entry.mediaId }, {
          title: String(title() || ""), voiceOwner,
        });
        const node = cached || mountLobbyMedia(
          { kind: entry.kind, media_id: entry.mediaId },
          { baseUrl: String(baseUrl() || ""), title: String(title() || ""), key: `${key}\u0000l${index}` }
        );
        if (node) wrap.appendChild(node);
      });
      return wrap.childNodes.length ? wrap : null;
    },
    dispose() {
      voiceOwner.disposed = true;
      for (const voice of cachedVoices) {
        if (voice.owner === voiceOwner) voice.release();
      }
      disposeChatMedia();
      disposeLobbyMedia();
    },
  };
}

/* ---------------- 在线聊天本地缓存附件 ----------------
 * 附件只走宿主认证的本地端点（Bearer → blob），不把令牌拼进 URL，也不加载外链。
 * 未缓存/失败给可读占位；对象 URL 有界缓存，换会话时统一回收。 */
const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const onlineMediaCache = new Map(); // url → objectUrl（Map 顺序即 LRU）
const onlineMediaInflight = new Map();
const ONLINE_MEDIA_MAX = 40;
let onlineMediaGeneration = 0;
const cachedVoices = new Set();
let activeCachedVoice = null;
let cachedVoiceObserver = null;

export function revokeCachedOnlineMedia() {
  onlineMediaGeneration += 1;
  for (const voice of cachedVoices) voice.release();
  for (const url of onlineMediaCache.values()) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  onlineMediaCache.clear();
  onlineMediaInflight.clear();
}

function cachedMediaEndpoint(media) {
  const kind = String((media && media.kind) || "").trim();
  const rawId = media && (media.media_id == null ? media.mediaId : media.media_id);
  const mediaId = String(rawId == null ? "" : rawId).trim();
  if ((kind !== "image" && kind !== "voice") || !MEDIA_ID_RE.test(mediaId)) return "";
  return `${API_BASE}/online/chat/media/${kind}/${mediaId}`;
}

function cachedMediaObjectUrl(media) {
  const url = cachedMediaEndpoint(media);
  if (!url) return Promise.reject(new Error("缺少本地缓存地址"));
  const hit = onlineMediaCache.get(url);
  if (hit) return Promise.resolve(hit);
  const pending = onlineMediaInflight.get(url);
  if (pending) return pending;
  const token = localToken();
  const generation = onlineMediaGeneration;
  function requireCurrent() {
    if (generation !== onlineMediaGeneration) throw new Error("媒体会话已切换");
  }
  const task = (async () => {
    let response;
    for (const delay of (media.kind === "image" ? [0, 250, 750] : [0])) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      requireCurrent();
      response = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: "same-origin",
        redirect: "error",
        ...(media.kind === "image" ? { cache: "no-store" } : {}),
      });
      requireCurrent();
      if (response.status !== 404) break;
    }
    if (!response.ok) throw new Error(`媒体加载失败（HTTP ${response.status}）`);
    return response.blob();
  })()
    .then((blob) => {
      requireCurrent();
      const src = URL.createObjectURL(blob);
      onlineMediaCache.set(url, src);
      while (onlineMediaCache.size > ONLINE_MEDIA_MAX) {
        const oldest = onlineMediaCache.keys().next().value;
        try { URL.revokeObjectURL(onlineMediaCache.get(oldest)); } catch { /* ignore */ }
        onlineMediaCache.delete(oldest);
      }
      return src;
    })
    .finally(() => {
      if (onlineMediaInflight.get(url) === task) onlineMediaInflight.delete(url);
    });
  onlineMediaInflight.set(url, task);
  return task;
}

function cachedVoiceVisible(chip) {
  return chip.isConnected !== false && !chip.closest?.("#online-hall.hidden, #panel-online.hidden");
}

function retainCachedVoice(voice) {
  cachedVoices.add(voice);
  // Lobby rows can be removed or hidden without a room media dispose call.
  if (!cachedVoiceObserver && typeof MutationObserver === "function") {
    cachedVoiceObserver = new MutationObserver(() => {
      for (const voice of cachedVoices) {
        if (!cachedVoiceVisible(voice.chip)) voice.release();
      }
    });
    cachedVoiceObserver.observe(voice.chip.ownerDocument, {
      childList: true, subtree: true, attributeFilter: ["class"],
    });
  }
}

function mountCachedVoice(media, title, owner) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "voice-chip lobby-voice-chip";
  chip.textContent = "▶ 语音";
  chip.title = String(title || "").trim() || "播放语音";
  const generation = onlineMediaGeneration;
  let player = null;
  let attempt = 0;

  const voice = { chip, owner, pause, release };
  const isCurrent = () => generation === onlineMediaGeneration
    && !owner?.disposed && cachedVoiceVisible(chip);

  function pause() {
    if (!player) {
      release();
      return;
    }
    ++attempt;
    if (activeCachedVoice === voice) activeCachedVoice = null;
    player.pause();
    chip.textContent = player.ended ? "▶ 语音" : "▶ 继续";
  }

  function release() {
    ++attempt;
    if (activeCachedVoice === voice) activeCachedVoice = null;
    if (player) {
      player.removeEventListener("ended", onEnded);
      player.removeEventListener("error", onError);
      player.pause();
      player.removeAttribute("src");
      player.load();
      player = null;
    }
    chip.textContent = "▶ 语音";
    cachedVoices.delete(voice);
    if (!cachedVoices.size && cachedVoiceObserver) {
      cachedVoiceObserver.disconnect();
      cachedVoiceObserver = null;
    }
  }

  function onEnded() {
    if (!player?.ended) return;
    ++attempt;
    if (activeCachedVoice === voice) activeCachedVoice = null;
    chip.textContent = "▶ 语音";
  }

  function onError() {
    release();
    if (isCurrent()) chip.textContent = "语音播放失败，点此重试";
  }

  chip.addEventListener("click", async () => {
    if (!isCurrent()) return;
    if (activeCachedVoice === voice) {
      pause();
      return;
    }
    if (activeCachedVoice) activeCachedVoice.pause();
    activeCachedVoice = voice;
    retainCachedVoice(voice);
    const request = ++attempt;
    chip.textContent = "❚❚ 暂停";
    try {
      if (!player) {
        const src = await cachedMediaObjectUrl(media);
        if (request !== attempt || !isCurrent()) return;
        player = new Audio(src);
        player.addEventListener("ended", onEnded);
        player.addEventListener("error", onError);
      }
      await player.play();
    } catch {
      if (request === attempt && isCurrent()) onError();
    }
  });
  return chip;
}

/** 本地缓存附件节点：图片先占位再换真实图；语音点击后才加载/播放。 */
export function mountCachedMedia(media, { title = "", voiceOwner = null } = {}) {
  if (!cachedMediaEndpoint(media)) return null;
  const box = document.createElement("span");
  box.className = "lobby-media-image";
  if (media.kind === "voice") {
    box.appendChild(mountCachedVoice(media, title, voiceOwner));
    return box;
  }
  cachedMediaObjectUrl(media)
    .then((src) => {
      const img = document.createElement("img");
      img.className = "msg-media-img lobby-media-img";
      img.alt = "图片";
      img.decoding = "async";
      img.addEventListener("error", () => {
        img.remove();
        box.textContent = "";
        const ph = document.createElement("span");
        ph.className = "msg-media-ph lobby-media-ph";
        ph.textContent = "图片暂时打不开";
        box.appendChild(ph);
      }, { once: true });
      img.src = src;
      box.textContent = "";
      box.appendChild(img);
    })
    .catch(() => {
      box.textContent = "";
      const ph = document.createElement("span");
      ph.className = "msg-media-ph lobby-media-ph";
      ph.textContent = "图片暂时打不开";
      box.appendChild(ph);
    });
  return box;
}

function stripSource(entry) {
  const { source, ...rest } = entry;
  return rest;
}

/* ---------------- 走子日志 ---------------- */

/**
 * 分页累积（契约口径：concat → normalizeMoves）：同一 seq 后到者为准、按 seq
 * 升序。校验/去重/排序全交给共享层，页面不另写一套规则。
 * `page` 是 `normalizeMoves()` 的结果。
 */
export function mergeMoveRows(existing, page) {
  const current = Array.isArray(existing) ? existing : [];
  const incoming = page && Array.isArray(page.moves) ? page.moves : [];
  return normalizeMoves({ moves: [...current, ...incoming] }).moves;
}

/** 归一后的走子页 → 本地 renderLog 直接可吃的行（`movesToLog` 的唯一调用点）。 */
export function movesLog(rows) {
  return movesToLog(rows);
}

/** 服务端返回的一页可能被外层包了一层（宿主中继）；只认真正的页对象。 */
export function movePageOf(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (Array.isArray(payload.moves)) return payload;
  const nested = payload.data && typeof payload.data === "object" ? payload.data : null;
  if (nested && Array.isArray(nested.moves)) return nested;
  return null;
}

export { normalizeMoves };

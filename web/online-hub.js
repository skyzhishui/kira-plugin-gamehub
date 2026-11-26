/* online-hub.js — 首页「在线大厅」（Kira 侧控制器：DOM + 宿主 REST）。
 *
 * 边界（改这里前先读）：
 * - 登录固定令牌只走表单 → POST /online/login 请求体，读出来立刻清空输入框；
 *   不写 localStorage/sessionStorage、不进 URL、不进提示文案与日志。
 * - 与在线服务器的一切交互都经 Kira 插件 REST（宿主 JWT 鉴权），浏览器不直连
 *   在线服务器、不开 WS；页面只轮询 GET /online 和发 POST /online/command。
 * - 读不到在线接口（旧后端 404 / 宿主未登录 401 / 非 WebUI 环境）时整张卡隐藏：
 *   本机棋桌与对局完全不受影响。
 * - 头像只认同源或同一在线服务器基址的路径；其余（含加载失败）走按 UID 固定的
 *   兜底，不给外部主机留下请求痕迹。
 * - 大厅/房间数据先经 shared/online-core.js 归一，再一律 textContent 渲染。
 * - 棋盘只复用 games/registry.js 的模块契约（mount/update/destroy）：六个棋种
 *   （五子棋/黑白棋/国际象棋/UNO/斗地主/飞行棋）共用同一条挂载路径，
 *   本页不写任何棋规分支，也不按棋种复制渲染代码。
 * - 观战是服务端下发的独立 spectator_room（只读）；本机 AI 的房间只走
 *   POST /online/agent/control，浏览器永远拿不到 agent 的会话凭据。
 */

import { hostApi } from "./shared/api.js?v=k15";
import { toast } from "./shared/toast.js";
import { GAME_NAMES } from "./shared/matches.js?v=k15";
import { ensureGameSheets, loadGameModule } from "./games/registry.js?v=k15";
import { confettiBurst } from "./shared/confetti.js";
import {
  BOARD_KINDS,
  SPECTATE_NOTE,
  agentControlBody,
  avatarFallback,
  boardSupport,
  canStart,
  commandFrame,
  errorCopy,
  humanTurn,
  looksLikeRoomId,
  mergeChatEvents,
  mySeat,
  myTurn,
  newRid,
  normalizeEvents,
  normalizeOnlineState,
  normalizeServerUrl,
  noticeText,
  profileLabel,
  profilesShareName,
  resolveState,
  roomActionPayload,
  rendererMatch,
  safeAvatarUrl,
  seatBounds,
  seatLabel,
  seatLayout,
  stateLabel,
  waitingReadiness,
} from "./shared/online-core.js?v=k20";

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text); // 一律 textContent，杜绝 HTML 注入
  return n;
}

/* 命令类型沿用服务端 WS 命令名；后端换名时只改这张表，不动渲染。 */
const ONLINE_COMMAND = {
  lobbyChat: "lobby.chat",
  roomChat: "room.chat",
  roomChatHistory: "room.chat.history",
  roomCreate: "room.create",
  roomJoin: "room.join",
  roomLeave: "room.leave",
  roomReady: "room.ready",
  roomStart: "room.start",
  roomAction: "room.action",
  roomTakeover: "room.takeover",
  roomDelegate: "room.delegate",
  spectate: "spectate.subscribe",
  unspectate: "spectate.unsubscribe",
};

/** 牌桌类棋种：宿主是宽牌桌，不是正方形棋盘（CSS 也按这个分档）。 */
const CARD_KINDS = new Set(["uno", "doudizhu"]);

/** 每个棋种「出手」的说法：一句人话，不把棋类术语套到牌桌上。 */
const TURN_VERB = {
  gomoku: "落子", reversi: "落子", chess: "走子",
  uno: "出牌", doudizhu: "出牌", aeroplane: "掷骰",
};

/** 按服务端局面细分动作词（斗地主叫分 ≠ 出牌，UNO 挑战 ≠ 出牌）。 */
function turnVerb(room) {
  const phase = room && room.view && typeof room.view.phase === "string" ? room.view.phase : "";
  if (room && room.kind === "doudizhu") return phase === "bid" ? "叫分" : "出牌";
  if (room && room.kind === "uno") return phase === "challenge" ? "决定是否挑战" : "出牌";
  return TURN_VERB[room && room.kind] || "行动";
}

// 只有服务端没给 code 时才用状态码兜底（正常路径总是带 code）。
const ONLINE_BY_STATUS = {
  0: "remote_unavailable",
  401: "unauthorized",
  403: "online_read_only",
  429: "auth_rate_limited",
  502: "remote_protocol",
  503: "remote_unavailable",
  504: "remote_unavailable",
};

const ROOM_STATUS = {
  waiting: "等待对手", starting: "准备中", playing: "对局中", settled: "已结束",
  archived: "已归档", abandoned: "已解散",
};

const ONLINE = {
  data: null,        // normalizeOnlineState 结果
  state: "idle",     // 顶部状态片
  busy: false,       // 登录请求在途
  error: "",         // 登录/连接错误
  poll: 0,
  agentBusy: false,  // 「邀请 AI 入席」请求在途
  agentInvited: "",  // 已发出邀请、还在等座位出现的 room id
  agentControlBusy: "", // 本机 AI 控制端点正在执行的 op（create/join/ready/start/leave）
  takeoverBusy: false,
  delegateBusy: false,
  historyBusy: false,
  historyRoom: "",   // 刚回填过聊天历史的 room id
  historyEvents: [], // 回填到的完整聊天页（与实时投影合并展示）
  historyTried: new Set(), // 本会话自动回填过的房间（服务端标了 truncated 才试一次）
  roomError: "",     // 房间级错误（入席/开局/落子被拒等），随重渲染保留
  timers: [],        // 短轮询定时器
  noticeTimer: 0,    // 回合提醒倒计时
  createdRooms: new Set(), // 本会话亲手建过的房（房主判断的兜底，不靠昵称）
  admittedRooms: new Set(), // 本会话 create/join 已被服务端受理的房（等待房准备前的成员凭证）
  board: null,       // { key, host, meta, ctl }：棋盘只挂一次，重渲染复用同一个宿主节点
  lastCommandError: "",
  moveBusy: false,
  pendingKind: "",
  createKind: BOARD_KINDS[0],
  agentCreateKind: BOARD_KINDS[0],
  agentCreateVisibility: "public",
  agentJoinId: "",   // 「AI 加入这桌」房间号输入框的草稿（只在内存，重渲染时回填）
  readyBusy: false,
  startBusy: false,
  resultKey: "",     // 终局贴纸/彩纸去重（room id + version）
  agentStart: { mode: "casual", timeout_policy: "bot", turn_seconds: 60, allow_takeover: false },
};

/* ---------------- 状态与文案 ---------------- */

function onlineCard() {
  return $("online");
}

function onlineErrorText(err) {
  const code = String((err && err.code) || "");
  const status = Number(err && err.status) || 0;
  const raw = String((err && err.message) || "");
  // 这是「浏览器 ↔ 本机插件」没通，不是在线服务器的问题，文案别指错方向
  if (code === "network" || code === "timeout" || status === 0) {
    return "没连上本机插件，稍后再试；本机棋桌不受影响。";
  }
  return errorCopy(code || ONLINE_BY_STATUS[status] || "", raw);
}

function showOnlineError(id, message) {
  const p = $(id);
  if (!p) return;
  p.textContent = message || "";
  p.classList.toggle("hidden", !message);
}

function clearOnlineErrors() {
  showOnlineError("online-url-err", "");
  showOnlineError("online-token-err", "");
  showOnlineError("online-login-err", "");
}

function roomTitle(room) {
  return room.title || GAME_NAMES[room.kind] || room.kind || "房间";
}

function roomStatusText(status) {
  return ROOM_STATUS[status] || "";
}

/* ---------------- 加载 / 轮询 ---------------- */

let onlineLoading = false; // 一次只有一发 GET /online 在途

/** 拉一次在线状态。`quiet` 用于轮询：失败时保留上一份数据，不闪错误。 */
async function loadOnline({ quiet = false } = {}) {
  const card = onlineCard();
  if (!card) return null;
  if (onlineLoading) return ONLINE.data; // 上一拍还没回来：跳过，避免请求叠罗汉
  onlineLoading = true;
  try {
    const data = await hostApi("/online");
    ONLINE.data = normalizeOnlineState(data);
    ONLINE.state = resolveState(ONLINE.data, quiet ? ONLINE.state : "idle");
    if (ONLINE.state === "bad") ONLINE.state = resolveState(ONLINE.data, "idle");
    ONLINE.error = "";
    card.classList.remove("hidden");
    renderOnline();
    scheduleOnlinePoll();
    return ONLINE.data;
  } catch (err) {
    const status = Number(err && err.status) || 0;
    // 没有在线能力（旧后端 404 / 未登录 401 / 方法不支持）→ 不显示死入口
    if (!ONLINE.data && [401, 403, 404, 405, 501].includes(status)) {
      card.classList.add("hidden");
      return null;
    }
    if (quiet && ONLINE.data) return ONLINE.data;
    ONLINE.state = "bad";
    ONLINE.error = onlineErrorText(err);
    card.classList.remove("hidden");
    renderOnline();
    return null;
  } finally {
    onlineLoading = false;
  }
}

/** 单次定时器自续：每拍都按当前房间状态重算间隔，
 * 等待房→开局→终局的状态切换不会卡在上一档的节奏里。 */
function scheduleOnlinePoll() {
  if (ONLINE.poll) clearTimeout(ONLINE.poll);
  ONLINE.poll = 0;
  if (!ONLINE.data || !ONLINE.data.configured || !ONLINE.data.writable) return;
  ONLINE.poll = setTimeout(async () => {
    ONLINE.poll = 0;
    if (!document.hidden && !document.querySelector(".online-name-input")) {
      await loadOnline({ quiet: true });
    }
    scheduleOnlinePoll();
  }, pollDelay());
}

/** 轮询间隔：对局中要跟手（1.8s），等待房稍慢，断线待重连 6s，纯大厅 10s。
 * 正在观战或本机 AI 正在下一局时也要跟手。 */
function pollDelay() {
  const data = ONLINE.data;
  if (data && !data.connected) return 6000;
  const room = data && (data.room || data.spectatorRoom);
  if (room) {
    if (room.status === "playing") return 1800;
    if (room.status === "waiting" || room.status === "starting") return 3000;
    return 8000;
  }
  if (data && data.agentRoom && data.agentRoom.status === "playing") return 2500;
  return 10000;
}

function refreshSoon(delays) {
  for (const delay of delays) {
    ONLINE.timers.push(setTimeout(() => loadOnline({ quiet: true }), delay));
  }
}

function clearTimers() {
  while (ONLINE.timers.length) clearTimeout(ONLINE.timers.pop());
}

/* ---------------- 渲染：人物 / 头像 ---------------- */

function avatarNode(person, { you = false } = {}) {
  const box = el("span", `online-avatar${person.kind === "agent" ? " is-agent" : " is-human"}${you ? " is-me" : ""}`);
  box.setAttribute("aria-hidden", "true");
  const fallback = avatarFallback(person.identity_id, person.display);
  const paintFallback = () => {
    box.textContent = fallback.initial;
    box.style.background = `hsl(${fallback.hue} 58% ${fallback.lightness}%)`;
    box.style.color = "#fff";
  };
  paintFallback();
  const src = safeAvatarUrl(person.avatar_url, {
    origin: location.origin,
    baseUrl: ONLINE.data && ONLINE.data.base_url,
  });
  if (!src) return box;
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.addEventListener("error", () => { img.remove(); }, { once: true });
  img.src = src;
  box.appendChild(img);
  return box;
}

function personRow(person, { editable = false, you = false } = {}) {
  const row = el("div", `online-person${person.kind === "agent" ? " is-agent" : " is-human"}`);
  row.dataset.kind = person.kind;
  row.dataset.uid = person.identity_id || "";
  row.appendChild(avatarNode(person, { you }));

  const who = el("div", "who");
  who.appendChild(el("b", null, person.display));
  const sub = [];
  if (person.client_family) sub.push(person.client_family);
  if (you) sub.push("这台机器");
  if (sub.length) who.appendChild(el("span", null, sub.join(" · ")));
  row.appendChild(who);

  row.appendChild(el("span", "online-role", profileLabel(person.kind)));

  if (editable) {
    const edit = el("button", "btn ghost sm", "改称呼");
    edit.type = "button";
    edit.setAttribute("aria-label", `修改${profileLabel(person.kind)}的昵称`);
    edit.addEventListener("click", () => startProfileEdit(row, person));
    row.appendChild(edit);
  }
  return row;
}

function startProfileEdit(row, person) {
  const who = row.querySelector(".who");
  if (!who || !ONLINE.data || !ONLINE.data.writable) return;
  who.textContent = "";

  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 128;
  input.value = person.display;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", `${profileLabel(person.kind)}的昵称`);
  input.className = "online-name-input";

  const save = el("button", "btn primary sm", "保存");
  save.type = "button";
  const cancel = el("button", "btn ghost sm", "取消");
  cancel.type = "button";

  who.appendChild(input);
  const actions = el("span", "online-name-actions");
  actions.appendChild(save);
  actions.appendChild(cancel);
  who.appendChild(actions);

  const stop = () => renderOnline();
  cancel.addEventListener("click", stop);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); stop(); }
    if (e.key === "Enter") { e.preventDefault(); save.click(); }
  });
  save.addEventListener("click", async () => {
    const display = input.value.trim();
    if (!display || display.length > 128) {
      showOnlineError("online-login-err", errorCopy("online_profile_bad"));
      input.focus();
      return;
    }
    save.disabled = true;
    save.textContent = "保存中…";
    try {
      const data = await hostApi("/online/profile", {
        method: "POST",
        body: { kind: person.kind, display },
      });
      if (data && typeof data === "object" && ("profiles" in data || "connected" in data)) {
        ONLINE.data = normalizeOnlineState(data);
      }
      toast("大厅称呼已更新", "ok");
      await loadOnline({ quiet: true });
    } catch (err) {
      // 后端还没实现该端点时，别让人以为已经改好了
      const status = Number(err && err.status) || 0;
      toast(status === 404 || status === 405 ? "服务端还没开放改称呼" : onlineErrorText(err), "error");
      stop();
    } finally {
      save.disabled = false;
      save.textContent = "保存";
    }
  });
  input.focus();
  input.select();
}

/* ---------------- 渲染：大厅 / 房间 ---------------- */

function chatList(lines, emptyText) {
  if (!lines.length) return el("p", "online-empty", emptyText);
  const box = el("div", "online-chat");
  for (const line of lines) {
    const row = el("div", `online-line${line.kind === "agent" ? " is-agent" : ""}`);
    row.appendChild(el("b", null, `${line.display}：`));
    row.appendChild(document.createTextNode(line.text));
    box.appendChild(row);
  }
  return box;
}

function composeRow(placeholder, onSend) {
  const wrap = el("div", "online-compose");
  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 200;
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.setAttribute("aria-label", placeholder);
  const send = el("button", "btn ghost sm", "发送");
  send.type = "button";
  const disabled = !ONLINE.data || !ONLINE.data.writable;
  input.disabled = disabled;
  send.disabled = disabled;
  const fire = () => onSend(input);
  send.addEventListener("click", fire);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); fire(); }
  });
  wrap.appendChild(input);
  wrap.appendChild(send);
  return wrap;
}

function renderProfiles() {
  const slot = $("online-profiles");
  if (!slot || !ONLINE.data) return;
  slot.textContent = "";
  const profiles = ONLINE.data.profiles;
  for (const [kind, person] of [["human", profiles.human], ["agent", profiles.agent]]) {
    if (person) {
      slot.appendChild(personRow(person, { editable: ONLINE.data.writable, you: kind === "human" }));
    } else {
      const row = el("div", "online-person is-empty");
      row.appendChild(el("span", "online-empty", `${profileLabel(kind)}：未登记`));
      slot.appendChild(row);
    }
  }
  if (profilesShareName(profiles)) {
    slot.appendChild(el("p", "identity-note", "两个昵称一样，按右边的角色标签区分。"));
  }
}

function hallColumn(title, node, extra = "") {
  const col = el("div", `hall-col${extra ? ` ${extra}` : ""}`);
  col.appendChild(el("h3", null, title));
  col.appendChild(node);
  return col;
}

function hallList(items, emptyText, mapRow) {
  if (!items.length) return el("p", "online-empty", emptyText);
  const list = el("div", "online-list");
  for (const item of items) list.appendChild(mapRow(item));
  return list;
}

/** 一行动作按钮（加入 / 观战 / AI 加入），窄屏会换行，不挤在一起。 */function rowActions(actions) {
  const box = el("div", "online-row-actions");
  for (const action of actions) {
    if (!action || !action.label) continue;
    const btn = el("button", `btn ${action.cls || "ghost"} sm`, action.label);
    btn.type = "button";
    if (action.id) btn.id = action.id;
    btn.disabled = !ONLINE.data || !ONLINE.data.writable || !!action.disabled;
    btn.addEventListener("click", () => action.onClick(btn));
    box.appendChild(btn);
  }
  return box;
}

/** 大厅一行：标题 + 说明 + 右侧动作。 */
function lobbyRow(title, sub, actions = [], extra = "") {
  const row = el("div", `online-row${extra ? ` ${extra}` : ""}`);
  const grow = el("div", "grow");
  grow.appendChild(el("div", "title", title));
  if (sub) grow.appendChild(el("div", "sub", sub));
  row.appendChild(grow);
  const box = rowActions(actions);
  if (box.childNodes.length) row.appendChild(box);
  return row;
}

/** 新建房间的棋种选择器：六个网页棋盘都已接入，逐个登记即可。 */
function kindSelect(id, { label = "新建房间的棋种", value = "" } = {}) {
  const select = document.createElement("select");
  select.id = id;
  select.setAttribute("aria-label", label);
  for (const kind of BOARD_KINDS) {
    const opt = document.createElement("option");
    opt.value = kind;
    opt.textContent = GAME_NAMES[kind] || kind;
    select.appendChild(opt);
  }
  if (value) select.value = value;
  select.disabled = !ONLINE.data || !ONLINE.data.writable;
  return select;
}

function renderHall() {
  const hall = $("online-hall");
  const lobbySlot = $("online-lobby");
  const roomSlot = $("online-room");
  if (!hall || !lobbySlot || !roomSlot) return;
  const data = ONLINE.data;
  const lobby = data && data.lobby;
  const shown = data && (data.room || data.spectatorRoom);
  if (!data || !data.connected || (!lobby && !shown)) {
    hall.classList.add("hidden");
    disposeBoard();
    return;
  }
  hall.classList.remove("hidden");

  const title = $("hall-title");
  const count = $("hall-count");
  if (shown) {
    const spectate = watching(shown);
    title.textContent = spectate ? `观战 · ${roomTitle(shown)}` : roomTitle(shown);
    const bits = [roomStatusText(shown.status)];
    if (spectate) {
      bits.push(`${shown.participants.length} 人在桌上`);
    } else {
      if (shown.participants.length) bits.push(`${shown.participants.length} 人在房间里`);
      if (shown.seat !== null) bits.push(`你的座位 ${shown.seat + 1}`);
    }
    if (shown.delegate) bits.push(`${agentName()}代下`);
    count.textContent = bits.filter(Boolean).join(" · ");
    count.classList.toggle("hidden", !bits.filter(Boolean).length);

    lobbySlot.classList.add("hidden");
    lobbySlot.textContent = "";
    roomSlot.classList.remove("hidden");
    renderRoom(roomSlot, shown);
    return;
  }

  title.textContent = "在线大厅";
  count.textContent = `${lobby.roster.length} 人在线 · ${lobby.rooms.length} 个房间${ONLINE.data.agentRoom ? " · 本机 AI 有桌" : ""}`;
  count.classList.remove("hidden");
  roomSlot.classList.add("hidden");
  roomSlot.textContent = "";
  disposeBoard();

  lobbySlot.textContent = "";
  lobbySlot.appendChild(
    hallColumn("在线", hallList(lobby.roster, "大厅里还没有别人", (p) => personRow(p)))
  );

  // 建房：列网页端真有棋盘的棋种（六个都已接入；未知棋种建了也下不了，等于假入口）
  const createHost = el("div", "online-create");
  const select = kindSelect("online-create-kind", { value: ONLINE.createKind });
  select.addEventListener("change", () => { ONLINE.createKind = select.value; });
  const createBtn = el("button", "btn primary sm", ONLINE.pendingKind ? "开房中…" : "开一间");
  createBtn.type = "button";
  createBtn.id = "online-create";
  createBtn.disabled = !ONLINE.data.writable || ONLINE.pendingKind !== "";
  createBtn.addEventListener("click", () => createOnlineRoom(select.value));
  createHost.appendChild(select);
  createHost.appendChild(createBtn);

  const roomsBox = el("div", "hall-col-body");
  roomsBox.appendChild(createHost);
  roomsBox.appendChild(hallList(lobby.rooms, "还没有等待中的房间", (card) => {
    const seats = card.capacity
      ? `${card.count}/${card.capacity} 人`
      : card.count
        ? `${card.count} 人`
        : "";
    // 网页端没有棋盘的房间不给「加入/观战」：进去了也下不了，等于假入口
    const playable = boardSupport(card.kind);
    const bits = [roomStatusText(card.status), seats];
    if (card.visibility === "unlisted") bits.push("非公开");
    if (!playable) bits.push("网页棋盘未接入");
    const actions = [];
    if (playable && card.joinable) {
      actions.push({
        label: "加入",
        cls: "primary",
        id: `online-join-${card.id}`,
        onClick: () => joinOnlineRoom(card.id),
      });
    }
    if (playable && ONLINE.data.agentRoom === null && !ONLINE.data.room) {
      // 两台机器各让自家 AI 上桌：这一行直接请本机 AI 入席（agent 自己带凭据）
      actions.push({
        label: "让 AI 加入",
        id: `online-agent-join-${card.id}`,
        disabled: ONLINE.agentControlBusy === "join",
        onClick: () => agentControl("join", { room: card.id }),
      });
    }
    if (playable && !ONLINE.data.room) {
      actions.push({
        label: "观战",
        id: `online-watch-${card.id}`,
        onClick: () => spectateRoom(card.id),
      });
    }
    return lobbyRow(roomTitle(card), bits.filter(Boolean).join(" · "), actions);
  }));
  lobbySlot.appendChild(hallColumn("房间", roomsBox));

  const chat = el("div", "hall-col chat");
  chat.appendChild(el("h3", null, "大厅聊天"));
  chat.appendChild(chatList(lobby.events, "大厅还没人说话"));
  chat.appendChild(composeRow("在大厅说一句", (input) => sendChat(input, ONLINE_COMMAND.lobbyChat)));
  lobbySlot.appendChild(chat);

  // 本机 AI：自己开桌 / 入席 / 准备 / 开局 / 离桌（P4 的自有 AI 房间控制）。
  // 放在三列之后独占一行：别把聊天列挤到下一排、留下空洞。
  lobbySlot.appendChild(renderAgentPanel());
}

/**
 * 本机 AI 的桌（`GET /online` 的 `agent_room`）：只看六个安全标量，
 * 控制一律走 `POST /online/agent/control`。两台机器的 AI 可以互相对局，
 * 两边的人都不必坐在椅子上。
 */
function renderAgentPanel() {
  const info = ONLINE.data && ONLINE.data.agentRoom;
  const panel = el("div", "hall-col wide agent-panel");
  const head = el("div", "agent-panel-head");
  head.appendChild(el("h3", null, `本机 AI · ${agentName()}`));
  if (info) {
    const chip = el("span", "chip", GAME_NAMES[info.kind] || info.kind || "对局");
    head.appendChild(chip);
  }
  panel.appendChild(head);

  if (!info) {
    panel.appendChild(el("p", "online-empty", "还没让本机 AI 上桌。两台机器各开一桌、再互相入席，AI 就能对打，人不用坐下。"));
    const createRow = el("div", "online-create");
    const kind = kindSelect("online-agent-kind", { label: "给本机 AI 开一桌的棋种", value: ONLINE.agentCreateKind });
    kind.addEventListener("change", () => { ONLINE.agentCreateKind = kind.value; });
    const visibility = document.createElement("select");
    visibility.id = "online-agent-visibility";
    visibility.setAttribute("aria-label", "AI 的桌是否公开");
    for (const [value, label] of [["public", "公开"], ["unlisted", "非公开"]]) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      visibility.appendChild(opt);
    }
    visibility.value = ONLINE.agentCreateVisibility;
    visibility.addEventListener("change", () => { ONLINE.agentCreateVisibility = visibility.value; });
    visibility.disabled = !ONLINE.data || !ONLINE.data.writable;
    const create = el("button", "btn primary sm", ONLINE.agentControlBusy === "create" ? "开桌中…" : "AI 开一桌");
    create.type = "button";
    create.id = "online-agent-create";
    create.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    create.addEventListener("click", () => agentControl("create", {
      kind: kind.value,
      visibility: visibility.value,
    }));
    createRow.appendChild(kind);
    createRow.appendChild(visibility);
    createRow.appendChild(create);
    panel.appendChild(createRow);

    const joinRow = el("div", "online-create");
    const joinId = document.createElement("input");
    joinId.type = "text";
    joinId.id = "online-agent-join-id";
    joinId.maxLength = 16;
    joinId.autocomplete = "off";
    joinId.spellcheck = false;
    joinId.placeholder = "房间号（大厅里那一桌）";
    joinId.setAttribute("aria-label", "让本机 AI 加入的房间号");
    joinId.setAttribute("aria-describedby", "online-agent-join-err");
    joinId.disabled = !ONLINE.data || !ONLINE.data.writable;
    joinId.value = ONLINE.agentJoinId; // 轮询会整块重建这块面板，值从内存里接回来
    const joinErr = el("p", "id-err hidden");
    joinErr.id = "online-agent-join-err";
    joinErr.setAttribute("role", "alert");
    const join = el("button", "btn ghost sm", ONLINE.agentControlBusy === "join" ? "入席中…" : "AI 加入这桌");
    join.type = "button";
    join.id = "online-agent-join";
    join.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    // 房间号先在本地过一遍：不是服务端认得的形状就不出网，直接给人话
    join.addEventListener("click", () => {
      const typed = joinId.value.trim();
      ONLINE.agentJoinId = joinId.value;
      if (!looksLikeRoomId(typed)) {
        joinErr.textContent = errorCopy("online_room_id_bad");
        joinErr.classList.remove("hidden");
        joinId.focus();
        return;
      }
      joinErr.classList.add("hidden");
      agentControl("join", { room: typed });
    });
    joinId.addEventListener("input", () => {
      ONLINE.agentJoinId = joinId.value;
      joinErr.classList.add("hidden");
    });
    joinRow.appendChild(joinId);
    joinRow.appendChild(join);
    panel.appendChild(joinRow);
    panel.appendChild(joinErr);
    return panel;
  }

  const state = [
    roomStatusText(info.status),
    info.owned ? "AI 是房主" : "AI 已入座",
    info.status === "waiting" ? (info.ready ? "已准备" : "未准备") : "",
  ].filter(Boolean);
  panel.appendChild(el("p", "agent-panel-state", state.join(" · ")));

  const actions = el("div", "online-actions");
  if (info.status === "waiting") {
    const ready = el("button", `btn ${info.ready ? "ghost" : "primary"} sm`, ONLINE.agentControlBusy === "ready" ? "提交中…" : info.ready ? "AI 取消准备" : "AI 准备");
    ready.type = "button";
    ready.id = "online-agent-ready";
    ready.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
    ready.addEventListener("click", () => agentControl("ready", { room: info.id, payload: { ready: !info.ready } }));
    actions.appendChild(ready);

    if (info.owned) {
      const start = el(
        "button",
        `btn ${info.canStart ? "primary" : "ghost"} sm`,
        ONLINE.agentControlBusy === "start" ? "开局中…" : "AI 开局"
      );
      start.type = "button";
      start.id = "online-agent-start";
      start.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable || !info.canStart;
      start.addEventListener("click", () => startRoomByAgent(info, readAgentStartSettings()));
      actions.appendChild(start);
    } else {
      actions.appendChild(el("span", "online-note", "等房主开局"));
    }
  }
  if (info.status === "playing") {
    const watch = el("button", "btn primary sm", "观战这桌");
    watch.type = "button";
    watch.id = "online-agent-watch";
    watch.disabled = !ONLINE.data.writable;
    watch.addEventListener("click", () => spectateRoom(info.id));
    actions.appendChild(watch);
    // 收回这一席依赖权威对局里的 takeover 预检（playing 才保证有这个字段）
    if (!ONLINE.data.room) {
      const takeover = el("button", "btn ghost sm", ONLINE.takeoverBusy ? "接管中…" : `我来接手${agentName()}的座位`);
      takeover.type = "button";
      takeover.id = "online-takeover";
      takeover.disabled = ONLINE.takeoverBusy || !ONLINE.data.writable;
      takeover.addEventListener("click", () => takeOverAgentSeat({ id: info.id }));
      actions.appendChild(takeover);
    }
  }
  const leave = el("button", "btn ghost sm", ONLINE.agentControlBusy === "leave" ? "离桌中…" : "AI 离桌");
  leave.type = "button";
  leave.id = "online-agent-leave";
  leave.disabled = ONLINE.agentControlBusy !== "" || !ONLINE.data.writable;
  leave.addEventListener("click", () => agentControl("leave", { room: info.id }));
  actions.appendChild(leave);
  panel.appendChild(actions);

  if (info.status === "waiting" && info.owned) {
    // 开局设置：只出现服务端允许的四个键；默认值就是合法值。
    const row = el("div", "agent-start-settings");
    const mode = smallSelect("online-agent-mode", "mode", [["casual", "休闲"], ["ranked", "排位"]], ONLINE.agentStart.mode);
    const timeout = smallSelect(
      "online-agent-timeout",
      "timeout_policy",
      [["bot", "超时交给 AI"], ["forfeit", "超时判负"], ["pause", "超时暂停"]],
      ONLINE.agentStart.timeout_policy
    );
    const seconds = document.createElement("input");
    seconds.id = "online-agent-turn-seconds";
    seconds.type = "number";
    seconds.min = "10";
    seconds.max = "3600";
    seconds.step = "10";
    seconds.value = String(ONLINE.agentStart.turn_seconds);
    seconds.setAttribute("aria-label", "每手时限（秒）");
    seconds.disabled = !ONLINE.data.writable;
    seconds.addEventListener("change", () => {
      const n = Math.trunc(Number(seconds.value));
      if (Number.isInteger(n) && n > 0) ONLINE.agentStart.turn_seconds = n;
      else seconds.value = String(ONLINE.agentStart.turn_seconds);
    });
    const takeover = document.createElement("label");
    takeover.className = "agent-toggle";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "online-agent-allow-takeover";
    box.checked = ONLINE.agentStart.allow_takeover;
    box.addEventListener("change", () => { ONLINE.agentStart.allow_takeover = box.checked; });
    takeover.appendChild(box);
    takeover.appendChild(document.createTextNode(" 允许人中途接手"));
    row.appendChild(mode);
    row.appendChild(timeout);
    row.appendChild(seconds);
    row.appendChild(takeover);
    panel.appendChild(row);
  }

  panel.appendChild(el("p", "identity-note", `房间号 ${info.id} · 同一间房在两台机器上各让 AI 上桌，就能由 AI 对打。`));
  return panel;
}

function smallSelect(id, key, options, value) {
  const select = document.createElement("select");
  select.id = id;
  for (const [val, label] of options) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    select.appendChild(opt);
  }
  select.value = value;
  select.disabled = !ONLINE.data || !ONLINE.data.writable;
  select.addEventListener("change", () => { ONLINE.agentStart[key] = select.value; });
  return select;
}

function readAgentStartSettings() {
  return { ...ONLINE.agentStart };
}

/** 在线服务器上的 AI 队友称呼：优先用服务端下发的公开昵称，拿不到才用中性词。
 * 不写死身份词，也不冒充宿主当前人设（这里的座位是插件自己的对弈 agent）。 */
function agentName() {
  const agent = ONLINE.data && ONLINE.data.profiles.agent;
  const display = agent && agent.display ? String(agent.display).trim() : "";
  return display || "AI 队友";
}

/** 房间里的 AI 队友是不是已经入席（按 profile 的 kind/identity 判，不按名字猜）。 */
function agentSeated(room) {
  const agentId = ONLINE.data && ONLINE.data.profiles.agent
    ? ONLINE.data.profiles.agent.identity_id
    : "";
  return room.participants.some((p) => p.kind === "agent" && (!agentId || p.identity_id === agentId));
}

/**
 * 房主身份只从结构化字段取：服务端 `room.state.host_identity`（权威），
 * 其次大厅卡片 `host_identity`，最后是「本次会话亲手建的这个房」（服务端
 * 暂时没下发时的兜底）。三者都没有时就诚实地说看不出房主，绝不用昵称/角色猜。
 */
function hostState(room) {
  const human = ONLINE.data && ONLINE.data.profiles.human;
  const myId = human ? human.identity_id : "";
  const lobby = ONLINE.data && ONLINE.data.lobby;
  const card = ((lobby && lobby.rooms) || []).find((row) => row.id === room.id) || null;
  const hostId = room.host || (card && card.host) || "";
  if (hostId && myId) {
    return { known: true, mine: hostId === myId, source: room.host ? "room" : "card" };
  }
  if (ONLINE.createdRooms.has(room.id)) {
    return { known: true, mine: true, source: "created" };
  }
  return { known: false, mine: false, source: "" };
}

/* ---------------- 棋盘（只挂一次，重渲染复用） ---------------- */

/** 当前要画的房间：自己的房间优先；观战时画独立的 spectator_room。 */
function boardRoom() {
  const data = ONLINE.data;
  if (!data) return null;
  return data.room || data.spectatorRoom || null;
}

/** 观战投影和「自己的房间」都是同一套渲染器，但只能看不能下。 */
function watching(room) {
  const data = ONLINE.data;
  return !!(data && room && data.spectatorRoom && data.spectatorRoom.id === room.id && !data.room);
}

function ensureBoard(room) {
  const key = `${room.id}:${room.kind}`;
  if (ONLINE.board && ONLINE.board.key === key) return ONLINE.board;
  disposeBoard();
  const table = CARD_KINDS.has(room.kind);
  const host = el("div", `online-board${table ? " is-table" : ""}`);
  host.dataset.kind = room.kind;
  // 棋种专属信息条槽位：黑白棋/国际象棋/飞行棋会往里画，牌桌会清空并保持隐藏。
  const meta = el("div", "board-meta online-board-meta hidden");
  const entry = { key, host, meta, ctl: null, failed: false };
  ONLINE.board = entry;
  ensureGameSheets(room.kind);
  loadGameModule(room.kind)
    .then((mod) => {
      if (ONLINE.board !== entry) return; // 房间/棋种已经变了
      if (!mod || !mod.default || typeof mod.default.mount !== "function") {
        entry.failed = true;
        host.appendChild(el("p", "board-missing", "这个棋种还没有网页棋盘，先在大厅聊天或观战。"));
        return;
      }
      entry.ctl = mod.default.mount(host, {
        onPlace: (place) => submitRendererMove(place && place.move),
        meta,
      });
      updateBoard();
    })
    .catch(() => {
      if (ONLINE.board !== entry) return;
      entry.failed = true;
      host.appendChild(el("p", "board-missing", "棋盘加载失败，刷新页面再试。"));
    });
  return entry;
}

function updateBoard() {
  const entry = ONLINE.board;
  const room = boardRoom();
  if (!entry || !entry.ctl || !room || !room.view) return;
  const watch = watching(room);
  entry.ctl.update(rendererMatch(room), {
    // 代下中（房间把这一席交给 AI）棋盘只读，状态行说明由 AI 接手。
    canAct: !watch && humanTurn(room),
    busy: ONLINE.moveBusy,
    over: room.status !== "playing",
    delegated: !watch && room.delegate === true,
    hostName: agentName(),
  });
}

function disposeBoard() {
  const entry = ONLINE.board;
  ONLINE.board = null;
  ONLINE.resultKey = "";
  if (!entry) return;
  try {
    if (entry.ctl && typeof entry.ctl.destroy === "function") entry.ctl.destroy();
  } catch {
    /* 销毁失败不影响重挂 */
  }
  if (entry.host && entry.host.parentNode) entry.host.parentNode.removeChild(entry.host);
}

/** 局内状态：轮到谁、胜负、超时/暂停这类「服务端说了算」的事实。 */
function roomStatusLine(room) {
  if (room.status === "archived" || room.status === "abandoned") {
    return room.status === "abandoned" ? "这间房已经解散" : "这间房已归档";
  }
  if (room.status === "settled") {
    const winners = (room.outcome && room.outcome.winners) || [];
    const names = winners
      .map((seat) => {
        const row = room.seats.find((item) => item.seat === seat);
        return row && row.person ? row.person.display : `座位 ${seat + 1}`;
      })
      .filter(Boolean);
    if (names.length) return `本局结束：${names.join("、")} 胜`;
    return room.outcome && room.outcome.reason === "forfeit" ? "本局结束：对手认输" : "本局结束";
  }
  if (room.status !== "playing") return "";
  const turn = room.turn;
  const verb = turnVerb(room);
  if (!turn) return "等待服务端发下一手…";
  if (turn.phase === "paused") return "回合已暂停，等房主处理";
  if (watching(room)) {
    const row = room.seats.find((item) => item.seat === turn.seat);
    const who = row && row.person ? row.person.display : `座位 ${turn.seat + 1}`;
    return `观战中 · 等 ${who}${verb}`;
  }
  const row = room.seats.find((item) => item.seat === turn.seat);
  const who = row && row.person ? row.person.display : `座位 ${turn.seat + 1}`;
  if (myTurn(room)) {
    return room.delegate === true ? `${agentName()}正在替你${verb}…` : `轮到你${verb}`;
  }
  return `等 ${who}${verb}`;
}

/** 终局结果层：胜/负贴纸只给本局参局者；房主观战或和棋不叠贴纸。 */
function resultGlass(room) {
  if (room.status !== "settled" || room.seat === null) return null;
  const winners = (room.outcome && room.outcome.winners) || [];
  const won = winners.includes(room.seat);
  const glass = el("div", "online-result");
  const img = document.createElement("img");
  img.className = `result-sticker ${won ? "win" : "lose"}`;
  img.src = won ? "./assets/sticker-win.png" : "./assets/sticker-lose.png";
  img.alt = won ? "这局你赢了" : "这局输了";
  img.addEventListener("error", () => img.remove(), { once: true });
  glass.appendChild(img);
  glass.appendChild(el("span", "result-text", roomStatusLine(room)));
  return glass;
}

function maybeConfetti(room) {
  if (room.status !== "settled" || room.seat === null) return;
  const winners = (room.outcome && room.outcome.winners) || [];
  if (!winners.includes(room.seat)) return;
  const key = `${room.id}:${room.version}`;
  if (key === ONLINE.resultKey) return;
  ONLINE.resultKey = key;
  if (ONLINE.board && ONLINE.board.host) confettiBurst(ONLINE.board.host);
}

function renderBoardBlock(room) {
  const table = CARD_KINDS.has(room.kind);
  const box = el("div", `online-board-block${table ? " is-table" : ""}`);
  const line = el("p", "online-turn");
  line.id = "online-turn";
  line.setAttribute("aria-live", "polite");
  line.textContent = roomStatusLine(room);
  if (myTurn(room) && !watching(room)) line.classList.add("is-mine");
  box.appendChild(line);

  const notice = turnNoticeLine(room);
  if (notice) box.appendChild(notice);

  if (boardSupport(room.kind)) {
    if (!room.view) {
      box.appendChild(el("p", "online-empty", "棋盘还没同步过来，稍等一下。"));
    } else {
      const entry = ensureBoard(room);
      box.appendChild(entry.meta);
      box.appendChild(entry.host);
      // 结果层只建一次：每次重渲染重建会让贴纸动画重新播一遍（截屏/视觉都抖）
      let glass = entry.host.querySelector(".online-result");
      if (room.status === "settled") {
        if (!glass) {
          glass = resultGlass(room);
          if (glass) entry.host.appendChild(glass);
        }
      } else if (glass) {
        glass.remove();
      }
      updateBoard();
      maybeConfetti(room);
    }
  } else {
    // 没有网页棋盘的棋种：诚实说明，不留死按钮。
    box.appendChild(el("p", "online-empty", "这个棋种在网页上还没有棋盘；可以先去大厅看看别的桌，或让本机 AI 上桌。"));
  }
  return box;
}

/**
 * 回合提醒（`room.notice`）：服务端只发给该出手的人，所以这里再核一次
 * 「确实轮到我、且没有交给 AI 代下」。秒数按本地时钟算，deadline 是权威值。
 */
function turnNoticeLine(room) {
  if (!room.notice || watching(room) || room.delegate === true || !myTurn(room)) return null;
  const remaining = room.notice.deadline - Date.now() / 1000;
  const text = noticeText(room.notice, { remaining, mine: true });
  if (!text) return null;
  const p = el("p", `online-notice${room.notice.code === "turn_final" ? " is-final" : ""}`, text);
  p.id = "online-notice";
  p.setAttribute("role", "status");
  return p;
}

/** 只在本回合有提醒时跑 1s 定时器；节点消失或提醒结束就自我清理。 */
function syncNoticeTicker() {
  const room = ONLINE.data && ONLINE.data.room;
  const node = typeof document === "undefined" ? null : document.getElementById("online-notice");
  if (node && room && room.notice) {
    if (!ONLINE.noticeTimer) {
      ONLINE.noticeTimer = setInterval(() => {
        const live = document.getElementById("online-notice");
        const current = ONLINE.data && ONLINE.data.room;
        if (!live || !current || !current.notice) {
          clearInterval(ONLINE.noticeTimer);
          ONLINE.noticeTimer = 0;
          return;
        }
        live.textContent = noticeText(current.notice, {
          remaining: current.notice.deadline - Date.now() / 1000,
          mine: true,
        });
      }, 1000);
    }
    return;
  }
  if (ONLINE.noticeTimer) {
    clearInterval(ONLINE.noticeTimer);
    ONLINE.noticeTimer = 0;
  }
}

/** 座位在各自棋种里的叫法：棋类按棋色，牌桌按第几席。 */
/* ---------------- 渲染：房间视图 ---------------- */

/**
 * 房间座位网格。等待房在第一次准备前 chairs 为空（服务端还没绑椅子），
 * 这时如果我是已受理的成员，就多给一格「你 · 准备后入座」，
 * 免得自己看着两个空位以为没进去。
 */
function seatGrid(room, readiness) {
  const seats = seatLayout(room);
  const unseated = !!(readiness && readiness.member && !readiness.seated);
  const grid = el("div", `seat-grid seats-${seats.length}`);
  if (unseated) {
    // 还没绑椅子：成员资格已确认，点准备时才真正入座（服务端 room.ready 绑定）。
    // 放在第一位：一眼能看到「我已经在房间里」，后面才是空位。
    const card = el("div", "seat-card is-human is-pending");
    const me = ONLINE.data && ONLINE.data.profiles.human;
    if (me) card.appendChild(avatarNode(me, { you: true }));
    else card.appendChild(el("span", "seat-avatar is-empty", "你"));
    const who = el("div", "seat-who");
    const nameRow = el("div", "seat-name-row");
    nameRow.appendChild(el("span", "seat-name", me ? me.display : "你"));
    nameRow.appendChild(el("span", "pill you", "你"));
    who.appendChild(nameRow);
    who.appendChild(el("span", "seat-where", "已进入房间"));
    card.appendChild(who);
    card.appendChild(el("span", "seat-state", "准备后入座"));
    grid.appendChild(card);
  }
  for (const row of seats) {
    const card = el("div", "seat-card");
    const where = el("span", "seat-where", seatLabel(room.kind, row.seat));
    if (!row.occupied || !row.person) {
      card.classList.add("is-empty");
      card.appendChild(el("span", "seat-avatar is-empty", String(row.seat + 1)));
      const who = el("div", "seat-who");
      who.appendChild(el("span", "seat-name", "空位"));
      who.appendChild(where);
      card.appendChild(who);
      card.appendChild(el("span", "seat-state", "等一位玩家"));
    } else {
      card.classList.add(row.person.kind === "agent" ? "is-agent" : "is-human");
      card.appendChild(avatarNode(row.person, { you: row.seat === room.seat }));
      const who = el("div", "seat-who");
      const nameRow = el("div", "seat-name-row");
      nameRow.appendChild(el("span", "seat-name", row.person.display));
      if (row.seat === room.seat) nameRow.appendChild(el("span", "pill you", "你"));
      who.appendChild(nameRow);
      who.appendChild(where);
      card.appendChild(who);
      card.appendChild(el("span", `seat-state${row.ready ? " is-ready" : ""}`, row.ready ? "已准备" : "未准备"));
    }
    grid.appendChild(card);
  }
  return grid;
}

/** 宿主仅允许在活跃房间发言或回填聊天，终局只展示已有记录。 */
function liveRoomChat(room) {
  return ["waiting", "starting", "playing"].includes(room?.status);
}

function renderRoom(slot, room) {
  slot.textContent = "";
  // 换了房间就丢掉上一间的「已邀请/错误/回填」残留
  if (ONLINE.agentInvited && ONLINE.agentInvited !== room.id) ONLINE.agentInvited = "";
  if (ONLINE.historyRoom && ONLINE.historyRoom !== room.id) {
    ONLINE.historyRoom = "";
    ONLINE.historyEvents = [];
  }
  if (!room.id) ONLINE.roomError = "";
  if (ONLINE.board && ONLINE.board.key !== `${room.id}:${room.kind}`) disposeBoard();

  const seated = agentSeated(room);
  if (seated) ONLINE.agentInvited = "";

  const waiting = room.status === "waiting";
  const starting = room.status === "starting";
  const closed = room.status === "archived" || room.status === "abandoned";
  const playing = ["playing", "settled", "archived", "abandoned"].includes(room.status) && !starting;
  const host = hostState(room);
  const spectate = watching(room);
  // 等待房准备之前服务端还没绑椅子（成员会投影成 spectator）：用成员资格判断，
  // 而不是只看 mySeat。旁观者四条依据都不成立，拿不到准备入口；观战席更不行。
  const readiness = waitingReadiness(room, {
    myId: (ONLINE.data && ONLINE.data.profiles.human && ONLINE.data.profiles.human.identity_id) || "",
    admitted: ONLINE.admittedRooms.has(room.id),
    spectating: spectate,
  });
  const waitingMember = !!(readiness && readiness.member);
  // 宿主 AI 是这间房的房主时，开局由它自己按（走专用控制端点）
  const agentRoom = ONLINE.data && ONLINE.data.agentRoom;
  const agentHosted = !!(agentRoom && agentRoom.id === room.id && agentRoom.owned);

  // 上方：局内状态 + 棋盘（等待中不摆空棋盘，省得看起来像能下）
  if (playing) slot.appendChild(renderBoardBlock(room));

  const grid = el("div", "hall-grid room-grid");
  grid.appendChild(hallColumn("房间座位", seatGrid(room, readiness)));
  const chat = el("div", "hall-col chat");
  chat.appendChild(el("h3", null, "房间聊天"));
  const chatRows = mergeChatEvents(ONLINE.historyRoom === room.id ? ONLINE.historyEvents : [], room.chat);
  chat.appendChild(chatList(chatRows, "房间里还没人说话"));
  if (spectate) {
    chat.appendChild(el("p", "online-empty", "观战席只能看，不能发言。"));
  } else if (liveRoomChat(room)) {
    // 服务端只为最近一小段聊天保鲜；需要时再按 since=0 回填完整记录。
    const loaded = ONLINE.historyRoom === room.id;
    const history = el(
      "button",
      "btn ghost sm online-history",
      ONLINE.historyBusy ? "载入中…" : loaded ? "已载入完整记录" : "载入更早的聊天"
    );
    history.type = "button";
    history.id = "online-chat-history";
    history.disabled = ONLINE.historyBusy || loaded || !ONLINE.data.writable;
    history.addEventListener("click", () => loadChatHistory(room));
    chat.appendChild(history);
    chat.appendChild(composeRow("在房间里说一句", (input) => sendChat(input, ONLINE_COMMAND.roomChat, room.id)));
    // 服务端明说这段聊天被截断过：进房后自动回填一次（不反复重试）。
    if (room.chatTruncated && !ONLINE.historyTried.has(room.id) && ONLINE.data.writable) {
      ONLINE.historyTried.add(room.id);
      setTimeout(() => loadChatHistory(room), 0);
    }
  }
  grid.appendChild(chat);
  slot.appendChild(grid);

  if (!room.id) return;

  const actions = el("div", "online-actions");

  // 同一行只允许一个高亮按钮：没准备好时高亮「准备」，准备好后高亮「开始对局」
  const readyToStart = canStart(room);
  let hint = "";

  if (spectate) {
    // 观战席：只读。服务端同样拒绝一切落子/发言，这里不留假按钮。
    hint = SPECTATE_NOTE;
    const stop = el("button", "btn ghost sm", "退出观战");
    stop.type = "button";
    stop.id = "online-spectate-stop";
    stop.disabled = !ONLINE.data.writable;
    stop.addEventListener("click", () => onlineCommand(ONLINE_COMMAND.unspectate, {}));
    actions.appendChild(stop);
    actions.prepend(el("span", "online-note", hint));
    slot.appendChild(actions);
    if (ONLINE.roomError) {
      const err = el("p", "id-err", ONLINE.roomError);
      err.id = "online-agent-err";
      err.setAttribute("role", "alert");
      slot.appendChild(err);
    }
    return;
  }

  if (waiting) {
    if (waitingMember) {
      const readyState = readiness.ready;
      const ready = el(
        "button",
        `btn ${readyState ? "ghost" : "primary"} sm`,
        ONLINE.readyBusy ? "提交中…" : readyState ? "取消准备" : "准备"
      );
      ready.type = "button";
      ready.id = "online-ready";
      ready.disabled = ONLINE.readyBusy || !ONLINE.data.writable;
      ready.addEventListener("click", () => toggleReady(room, !readyState));
      actions.appendChild(ready);
      if (!readiness.seated) hint = "点「准备」后入座";
    }

    // 开局：只有确认是房主才给按钮，看不出房主就不给（不做假入口）
    if (agentHosted) {
      // AI 房主：人类不给普通开局按钮，改用专用端点（见下）
      if (!readyToStart) hint = `等${agentName()}和你都准备好`;
    } else if (host.known && host.mine) {
      const start = el(
        "button",
        `btn ${readyToStart ? "primary" : "ghost"} sm`,
        ONLINE.startBusy ? "开局中…" : "开始对局"
      );
      start.type = "button";
      start.id = "online-start";
      start.disabled = ONLINE.startBusy || !ONLINE.data.writable || !readyToStart;
      start.addEventListener("click", () => startRoom(room));
      actions.appendChild(start);
      if (!readyToStart) {
        const need = seatBounds(room.kind).min;
        hint = need > 2
          ? `要 ${need} 个人、每人点准备，才能开局`
          : "要两个人、而且每人都点了准备，才能开局";
      }
    } else if (!host.known) {
      hint = "看不出谁是房主，等对面开局";
    } else if (!seated) {
      hint = "等房主开局";
    }

    if (seated) {
      if (!hint) hint = agentHosted ? `${agentName()}是房主，准备好请它开局` : `${agentName()}已在房间里`;
    } else {
      const invite = el("button", "btn ghost sm", ONLINE.agentBusy ? "邀请中…" : `邀请${agentName()}入席`);
      invite.type = "button";
      invite.id = "online-agent-join";
      invite.disabled = ONLINE.agentBusy || ONLINE.agentInvited === room.id || !ONLINE.data.writable;
      invite.addEventListener("click", () => inviteOnlineAgent(room));
      actions.appendChild(invite);
      if (ONLINE.agentInvited === room.id) {
        hint = `已发出邀请，正在等${agentName()}坐下…`;
      }
    }

    // AI 队友是房主时，开局按钮由它自己按（浏览器只发一个受控请求）。
    if (agentHosted && agentRoom.canStart) {
      const letAgent = el("button", "btn primary sm", ONLINE.startBusy ? "开局中…" : `请${agentName()}开局`);
      letAgent.type = "button";
      letAgent.id = "online-agent-start";
      letAgent.disabled = ONLINE.startBusy || !ONLINE.data.writable;
      letAgent.addEventListener("click", () => startRoomByAgent(room));
      actions.appendChild(letAgent);
    }
    if (hint) actions.prepend(el("span", "online-note", hint));
  } else if (room.status === "settled") {
    actions.appendChild(el("span", "online-note", "本局已结束，记录在服务端"));
  } else if (starting) {
    actions.appendChild(el("span", "online-note", "正在开局…"));
  } else if (closed) {
    actions.appendChild(el("span", "online-note", room.status === "abandoned" ? "这间房已经解散" : "这间房已归档"));
  } else {
    const verb = turnVerb(room);
    let playHint = myTurn(room)
      ? room.delegate === true ? `${agentName()}正在替你${verb}…` : `轮到你${verb}`
      : "等对手行动";
    // 观战席/未坐下：说明只能看，不给落子文案
    if (room.viewerRole !== "player" || room.seat === null) playHint = "观战中：只能看，不能出手";
    actions.prepend(el("span", "online-note", playHint));

    // 这一席交给本机 AI 代下 / 收回（P5）：服务端按 chair_epoch 复核。
    if (room.viewerRole === "player" && room.seat !== null) {
      const delegated = room.delegate === true;
      const toggle = el(
        "button",
        `btn ghost sm online-delegate${delegated ? " on" : ""}`,
        ONLINE.delegateBusy
          ? "提交中…"
          : delegated ? `停止${agentName()}代下` : `让${agentName()}代下`
      );
      toggle.type = "button";
      toggle.id = "online-delegate";
      toggle.setAttribute("aria-pressed", delegated ? "true" : "false");
      toggle.disabled = ONLINE.delegateBusy || !ONLINE.data.writable;
      toggle.addEventListener("click", () => toggleDelegate(room, !delegated));
      actions.appendChild(toggle);
    }
  }

  // 收回这一席（从本机 AI 手里拿回控制）：只在本机 AI 正坐着这把椅子时出现。
  if (!spectate && ownsAiSeat(room) && room.status !== "settled" && room.status !== "archived" && room.status !== "abandoned") {
    const takeover = el("button", "btn ghost sm", ONLINE.takeoverBusy ? "接管中…" : `收回${agentName()}这一席`);
    takeover.type = "button";
    takeover.id = "online-takeover";
    takeover.disabled = ONLINE.takeoverBusy || !ONLINE.data.writable;
    takeover.addEventListener("click", () => takeOverAgentSeat(room));
    actions.appendChild(takeover);
  }

  // 观察中/已坐下都不影响「离开房间」；观战走独立的退出观战。
  const leave = el("button", "btn ghost sm", "离开房间");
  leave.type = "button";
  leave.id = "online-room-leave";
  leave.disabled = !ONLINE.data.writable;
  leave.addEventListener("click", () => onlineCommand(ONLINE_COMMAND.roomLeave, { room: room.id }));
  actions.appendChild(leave);
  slot.appendChild(actions);

  if (ONLINE.roomError) {
    const err = el("p", "id-err", ONLINE.roomError);
    err.id = "online-agent-err";
    err.setAttribute("role", "alert");
    slot.appendChild(err);
  } else if (waiting) {
    slot.appendChild(el("p", "identity-note", "准备后由房主开局；AI 队友只进这间等待中的房间。"));
  }
}

/** 这把椅子是不是本机 AI 坐着（按 identity_id，不按昵称）。 */
function ownsAiSeat(room) {
  const agent = ONLINE.data && ONLINE.data.profiles.agent;
  if (!agent || room.viewerRole !== "player" || room.seat === null) return false;
  const row = mySeat(room);
  return !!(row && row.person && row.person.identity_id === agent.identity_id);
}

/* ---------------- 动作 ---------------- */

/** 建房：room.create 只带 kind，房间可见性用服务端默认（public）。 */
async function createOnlineRoom(kind) {
  const pick = String(kind || "").trim();
  if (!pick || ONLINE.pendingKind) return;
  if (!boardSupport(pick)) {
    toast(errorCopy("online_board_unsupported"), "error");
    return;
  }
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return;
  }
  if (ONLINE.data.room) {
    toast(errorCopy("online_already_in_room"), "error");
    return;
  }
  ONLINE.pendingKind = pick;
  ONLINE.roomError = "";
  renderOnline();
  let created = "";
  try {
    const data = await onlineCommand(ONLINE_COMMAND.roomCreate, { payload: { kind: pick } });
    if (!data.ok) return; // onlineCommand 已经 toast 过
    created = String((data.data && (data.data.room_id || data.data.id)) || "");
    if (created) {
      ONLINE.createdRooms.add(created);
      ONLINE.admittedRooms.add(created);
    }
    await loadOnline({ quiet: true });
  } finally {
    ONLINE.pendingKind = "";
    renderOnline();
  }
}

/** 加入别人的等待房：受理即记入 admittedRooms，等待房还没绑椅子时也能点准备。 */
async function joinOnlineRoom(roomId) {
  const id = String(roomId || "").trim();
  if (!id || !ONLINE.data || !ONLINE.data.writable) return;
  if (ONLINE.data.room) {
    toast(errorCopy("online_already_in_room"), "error");
    return;
  }
  const result = await onlineCommand(ONLINE_COMMAND.roomJoin, { room: id });
  if (result.ok) {
    ONLINE.admittedRooms.add(id);
    refreshSoon([250]);
  }
}

/** 只读观战：spectate.subscribe 后服务端在状态里给独立的 spectator_room。 */
async function spectateRoom(roomId) {
  const id = String(roomId || "").trim();
  if (!id || !ONLINE.data || !ONLINE.data.writable) return;
  if (ONLINE.data.room) {
    toast("你还在自己的房间里，先离开房间再观战", "error");
    return;
  }
  const result = await onlineCommand(ONLINE_COMMAND.spectate, { room: id });
  if (result.ok) refreshSoon([300, 900]);
}

/** 准备/取消准备：只改自己那把椅子。 */
async function toggleReady(room, ready) {
  if (ONLINE.readyBusy) return;
  ONLINE.readyBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomReady, {
      room: room.id,
      payload: { ready: Boolean(ready) },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([250]);
  } finally {
    ONLINE.readyBusy = false;
    renderOnline();
  }
}

/** 房主开局：服务端自己再校验房主/人数/全员准备。 */
async function startRoom(room) {
  if (ONLINE.startBusy) return;
  ONLINE.startBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomStart, {
      room: room.id,
      payload: { mode: "casual" },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([400, 1200]);
  } finally {
    ONLINE.startBusy = false;
    renderOnline();
  }
}

/** 本机 AI 控制完成后的提示：每个 op 一句，不把内部状态词说给用户。 */
const AGENT_CONTROL_DONE = {
  create: "本机 AI 已开好一桌",
  join: "本机 AI 已入席",
  start: "本机 AI 已开局",
  leave: "本机 AI 已离桌",
};

/**
 * 本机 AI 的一切操作都走宿主的专用控制端点 `POST /online/agent/control`：
 * 浏览器永远拿不到 agent 的会话凭据，也不在这里替它拼房间/座位。
 * 请求体现在统一由 `agentControlBody` 生成（只允许服务端认识的键）。
 */
async function agentControl(op, { room = "", kind = "", visibility = "", payload } = {}) {
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return false;
  }
  const body = agentControlBody(op, { room, kind, visibility, payload });
  if (!body) {
    // 本地预检失败：房间号形状不对时给具体提示，而不是笼统的「请求没被接受」
    const badRoom = op !== "create" && !looksLikeRoomId(room);
    ONLINE.roomError = errorCopy(badRoom ? "online_room_id_bad" : "invalid_request");
    renderOnline();
    return false;
  }
  ONLINE.agentControlBusy = op;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const data = await hostApi("/online/agent/control", { method: "POST", body });
    const done = op === "ready"
      ? (payload && payload.ready ? "本机 AI 已就位" : "本机 AI 已取消准备")
      : AGENT_CONTROL_DONE[op] || "已交给本机 AI";
    toast(done, "ok");
    if (data && typeof data === "object" && ["configured", "connected", "agent_room"].some((key) => key in data)) {
      ONLINE.data = normalizeOnlineState(data);
      ONLINE.state = resolveState(ONLINE.data, "ok");
    }
    refreshSoon([300, 900, 1800]);
    return true;
  } catch (err) {
    ONLINE.roomError = onlineErrorText(err);
    toast(ONLINE.roomError, "error");
    return false;
  } finally {
    ONLINE.agentControlBusy = "";
    renderOnline();
  }
}

/** AI 是房主时由它自己开局（同一个控制端点，只带允许的开局设置）。 */
function startRoomByAgent(room, settings) {
  return agentControl("start", { room: room.id, payload: settings || { mode: "casual" } });
}

/**
 * 提交渲染器给出的动作（`onPlace({move})`）。
 * 渲染器已经做过该棋种的选择/升变/选色/叫分，这里不再二次解释，
 * 只原样拼成服务端 `{type:"move", move}`，并带齐 CAS 三件套。
 */
async function submitRendererMove(move) {
  const room = ONLINE.data && ONLINE.data.room;
  if (!room || ONLINE.moveBusy) return;
  const text = String(move == null ? "" : move).trim();
  if (!text) return;
  if (watching(room)) return; // 观战渲染器不会给按钮，这里再兜一层
  if (!humanTurn(room)) return;
  const payload = roomActionPayload(room, { type: "move", move: text });
  if (!payload) {
    ONLINE.roomError = "回合还没同步好，稍等一下再出手";
    renderOnline();
    return;
  }
  ONLINE.moveBusy = true;
  ONLINE.roomError = "";
  updateBoard();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomAction, { room: room.id, payload });
    if (!result.ok) {
      ONLINE.roomError = ONLINE.lastCommandError || "";
      // 棋局已经变了（对手先落子/回合过期）：立刻同步一次，别让人对着旧盘重试
      loadOnline({ quiet: true });
    } else {
      refreshSoon([250, 900]);
    }
  } finally {
    ONLINE.moveBusy = false;
    updateBoard();
    renderOnline();
  }
}

/** 这一席交给本机 AI 代下 / 收回：`room.delegate {delegate}`（服务端补 chair_epoch）。 */
async function toggleDelegate(room, delegate) {
  if (ONLINE.delegateBusy) return;
  ONLINE.delegateBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomDelegate, {
      room: room.id,
      payload: { delegate: Boolean(delegate) },
    });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([300, 1000]);
  } finally {
    ONLINE.delegateBusy = false;
    renderOnline();
  }
}

/** 从本机 AI 手里收回这一席：`room.takeover`，payload 必须为空。 */
async function takeOverAgentSeat(room) {
  if (ONLINE.takeoverBusy) return;
  if (!window.confirm(`收回后这一席由你亲自下，${agentName()}会离开座位。确定吗？`)) return;
  ONLINE.takeoverBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const result = await onlineCommand(ONLINE_COMMAND.roomTakeover, { room: room.id });
    if (!result.ok) ONLINE.roomError = ONLINE.lastCommandError || "";
    else refreshSoon([300, 1000]);
  } finally {
    ONLINE.takeoverBusy = false;
    renderOnline();
  }
}

/**
 * 聊天回填：`room.chat.history {since:0}`。
 * 服务端的实时投影只带最近一段；这里显式拉完整记录并替换当前聊天页
 * （事件按 seq 去重由服务端保证，前端只做展示）。
 */
async function loadChatHistory(room) {
  const current = ONLINE.data?.room;
  if (ONLINE.historyBusy || !ONLINE.data?.writable || !room.id || current?.id !== room.id || !liveRoomChat(current)) return;
  ONLINE.historyBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const page = await hostApi("/online/command", {
      method: "POST",
      body: commandFrame({
        type: ONLINE_COMMAND.roomChatHistory,
        room: room.id,
        payload: { since: 0 },
        rid: newRid(),
      }),
    });
    const events = normalizeEvents(page && page.events);
    if (events.length && ONLINE.data && ONLINE.data.room && ONLINE.data.room.id === room.id) {
      // 回填页与实时投影合并展示（不替换实时投影：轮询后新消息还在）
      ONLINE.historyRoom = room.id;
      ONLINE.historyEvents = mergeChatEvents(events, ONLINE.data.room.chat);
      toast("已载入更早的聊天", "ok");
    } else {
      ONLINE.roomError = "服务端没有更早的聊天记录";
    }
  } catch (err) {
    ONLINE.roomError = onlineErrorText(err);
  } finally {
    ONLINE.historyBusy = false;
    renderOnline();
  }
}

/**
 * 邀请 AI 入席：POST /online/agent/join {}（宿主鉴权 + 只读部署会被服务端拦）。
 * 后端是「发出后异步入席」，返回的 state 可能还没包含座位，所以成功后短轮询几次。
 */
async function inviteOnlineAgent(room) {
  if (!ONLINE.data || !ONLINE.data.writable || ONLINE.agentBusy) return;
  ONLINE.agentBusy = true;
  ONLINE.roomError = "";
  renderOnline();
  try {
    const data = await hostApi("/online/agent/join", { method: "POST", body: {} });
    if (data && typeof data === "object" && ["configured", "connected", "lobby", "profiles", "room"].some((k) => k in data)) {
      ONLINE.data = normalizeOnlineState(data);
      ONLINE.state = resolveState(ONLINE.data, "ok");
    }
    ONLINE.agentInvited = room.id;
    toast(`已邀请${agentName()}入席`, "ok");
    scheduleAgentRefresh();
  } catch (err) {
    ONLINE.roomError = onlineErrorText(err);
  } finally {
    ONLINE.agentBusy = false;
    renderOnline();
  }
}

/** 入席是异步的：短轮询几次，让座位/错误尽快出现。 */
function scheduleAgentRefresh() {
  clearTimers();
  for (const delay of [700, 1800, 3500]) {
    ONLINE.timers.push(setTimeout(() => loadOnline({ quiet: true }), delay));
  }
  // 服务端受理了但一直没坐下：别把按钮永久锁在「等待中」，给一次重试
  ONLINE.timers.push(setTimeout(() => {
    const room = ONLINE.data && ONLINE.data.room;
    if (!room || agentSeated(room)) return;
    if (!ONLINE.agentInvited) return;
    ONLINE.agentInvited = "";
    ONLINE.roomError = `${agentName()}还没坐下，可以再试一次`;
    renderOnline();
  }, 9000));
}

/** 轮询重渲染前，把正在输入的大厅/房间草稿接回来（别让人打字打到一半被清空）。
 * 「AI 加入这桌」的房间号也在其中：值与内存同步，这里额外记住焦点和选区。 */
function captureOnlineDraft() {
  const active = document.activeElement;
  if (!active || typeof active.closest !== "function") return null;
  if (active.id === "online-agent-join-id") {
    return {
      join: true,
      start: active.selectionStart,
      end: active.selectionEnd,
      direction: active.selectionDirection,
    };
  }
  const wrap = active.closest(".online-compose");
  if (!wrap || !wrap.closest("#online-hall")) return null;
  return { value: active.value, room: !!wrap.closest("#online-room") };
}

function restoreOnlineDraft(draft) {
  if (!draft) return;
  if (draft.join) {
    const input = $("online-agent-join-id");
    if (!input || input.disabled) return;
    input.focus({ preventScroll: true });
    if (typeof draft.start === "number" && typeof input.setSelectionRange === "function") {
      try {
        input.setSelectionRange(draft.start, draft.end ?? draft.start, draft.direction || "none");
      } catch {
        /* 非文本输入没有选区，忽略 */
      }
    }
    return;
  }
  const scope = draft.room ? "#online-room" : "#online-lobby";
  const input = document.querySelector(`${scope} .online-compose input`);
  if (!input || input.disabled) return;
  input.value = draft.value;
  input.focus();
}

/* ---------------- 渲染：在线卡 ---------------- */

function renderOnline() {
  const card = onlineCard();
  if (!card) return;
  const data = ONLINE.data;
  const state = ONLINE.busy ? "busy" : ONLINE.state;
  card.dataset.state = state;
  const label = $("online-state");
  if (label) label.textContent = stateLabel(state);

  const connected = !!(data && data.connected);
  // 已登记但此刻连不上：后端会一直自动重连，这时再显示登录表单只会换来 409
  const registered = !!(data && data.configured);
  const writable = data ? data.writable : true;
  const locked = ONLINE.busy || !writable;
  const form = $("online-form");
  const body = $("online-body");
  if (form) form.classList.toggle("hidden", connected || registered);
  if (body) body.classList.toggle("hidden", !connected && !registered);

  // 地址：固定服务器时只读展示；否则回填上次的地址（不含任何凭据），令牌框永远空
  const urlInput = $("online-url");
  const fixed = data && data.server_url ? data.server_url : "";
  if (urlInput) {
    if (fixed) {
      urlInput.value = fixed;
      urlInput.readOnly = true;
    } else {
      urlInput.readOnly = false;
      if (!urlInput.value && data && data.base_url) urlInput.value = data.base_url;
    }
  }
  const fixedNote = $("online-server-note");
  if (fixedNote) fixedNote.classList.toggle("hidden", !fixed);
  const readonlyNote = $("online-readonly-note");
  if (readonlyNote) readonlyNote.classList.toggle("hidden", writable);
  for (const id of ["online-url", "online-token", "online-connect", "online-token-eye"]) {
    const node = $(id);
    if (node) node.disabled = locked;
  }
  const connect = $("online-connect");
  if (connect) connect.textContent = ONLINE.busy ? "登录中…" : "登录大厅";

  const meta = $("online-meta");
  if (meta) {
    meta.textContent = connected
      ? "已连上在线大厅。本机的棋桌和对局照常可用。"
      : registered
        ? "已登记在线大厅，正在等服务器。本机的棋桌和对局照常可用。"
        : "连上后可以和别的机器的人同坐一桌；本机棋桌不用登录。";
  }
  const offlineNote = $("online-offline-note");
  if (offlineNote) offlineNote.classList.toggle("hidden", connected || !registered);

  // 只读只留一条说明（就在表单顶部），不重复成红色错误
  if (!ONLINE.busy && ONLINE.state !== "bad") {
    showOnlineError("online-login-err", "");
  } else if (ONLINE.state === "bad" && ONLINE.error) {
    showOnlineError("online-login-err", ONLINE.error);
  }

  const summary = $("online-summary");
  if (summary) {
    summary.textContent = "";
    const shown = (data && (data.base_url || data.server_url)) || "";
    if (shown) {
      summary.appendChild(document.createTextNode("服务器："));
      const b = document.createElement("b");
      b.textContent = shown;
      summary.appendChild(b);
    }
    if (ONLINE.busy) summary.appendChild(document.createTextNode("正在连服务器…"));
  }

  if (connected) {
    renderProfiles();
  } else if ($("online-profiles")) {
    $("online-profiles").textContent = "";
  }
  const draft = captureOnlineDraft();
  renderHall();
  restoreOnlineDraft(draft);
  syncNoticeTicker();
}

/* ---------------- 命令 ---------------- */

async function onlineCommand(type, { room = "", payload } = {}) {
  if (!ONLINE.data || !ONLINE.data.writable) {
    toast(errorCopy("online_read_only"), "error");
    return { ok: false };
  }
  try {
    const data = await hostApi("/online/command", {
      method: "POST",
      body: commandFrame({ type, room, payload, rid: newRid() }),
    });
    ONLINE.roomError = "";
    const looksLikeState = data && typeof data === "object"
      && ["configured", "connected", "lobby", "profiles", "room"].some((key) => key in data);
    if (looksLikeState) {
      ONLINE.data = normalizeOnlineState(data);
      ONLINE.state = resolveState(ONLINE.data, "ok");
      renderOnline();
    } else {
      await loadOnline({ quiet: true });
    }
    ONLINE.lastCommandError = "";
    return { ok: true, data };
  } catch (err) {
    ONLINE.lastCommandError = onlineErrorText(err);
    toast(ONLINE.lastCommandError, "error");
    return { ok: false };
  }
}

async function sendChat(input, type, room = "") {
  const text = String(input.value || "").trim();
  if (!text) return;
  input.value = "";
  const result = await onlineCommand(type, { room, payload: { text } });
  if (!result.ok) input.value = text; // 发失败把话放回去，别让人白打一遍
}

/* ---------------- 登录 / 忘记 ---------------- */

async function submitOnlineLogin(ev) {
  ev.preventDefault();
  if (ONLINE.busy) return;
  clearOnlineErrors();

  const urlInput = $("online-url");
  const fixed = ONLINE.data && ONLINE.data.server_url ? ONLINE.data.server_url : "";
  let url = fixed;
  if (!url) {
    const parsed = normalizeServerUrl(urlInput.value);
    if (parsed.error) {
      showOnlineError("online-url-err", errorCopy(parsed.error));
      urlInput.focus();
      return;
    }
    url = parsed.url;
    urlInput.value = parsed.url;
  }

  const tokenInput = $("online-token");
  const token = tokenInput.value.trim();
  tokenInput.value = ""; // 先清空：提交后无论成败都不把令牌留在 DOM 里
  if (!token) {
    showOnlineError("online-token-err", errorCopy("online_token_missing"));
    tokenInput.focus();
    return;
  }

  ONLINE.busy = true;
  renderOnline();
  try {
    const data = await hostApi("/online/login", {
      method: "POST",
      body: { url, token },
    });
    ONLINE.data = normalizeOnlineState(data);
    ONLINE.state = resolveState(ONLINE.data, "ok");
    ONLINE.error = "";
    toast("已登录在线大厅", "ok");
  } catch (err) {
    ONLINE.state = "bad";
    ONLINE.error = onlineErrorText(err);
  } finally {
    ONLINE.busy = false;
    renderOnline();
    scheduleOnlinePoll();
  }
}

async function forgetOnline() {
  if (!ONLINE.data || !ONLINE.data.writable) return;
  const ok = window.confirm("忘记后要重新输入令牌才能再登录；本机棋桌不受影响。确定忘记吗？");
  if (!ok) return;
  try {
    await hostApi("/online/logout", { method: "POST", body: {} });
    clearTimers();
    ONLINE.data = null;
    ONLINE.state = "idle";
    ONLINE.error = "";
    ONLINE.agentInvited = "";
    ONLINE.agentJoinId = "";
    ONLINE.roomError = "";
    clearOnlineErrors();
    const tokenInput = $("online-token");
    if (tokenInput) tokenInput.value = "";
    toast("已忘记这台服务器的登录", "ok");
  } catch (err) {
    toast(onlineErrorText(err), "error");
  }
  await loadOnline({ quiet: true });
}

/* ---------------- 绑定 ---------------- */

/** 首页启动时调用一次：绑定折叠卡，静默拉一次在线状态。 */
export function initOnlineHub() {
  const card = onlineCard();
  if (!card) return;
  if (card.dataset.bound === "1") return;
  card.dataset.bound = "1";

  $("online-form").addEventListener("submit", submitOnlineLogin);
  $("online-forget").addEventListener("click", forgetOnline);
  $("online-refresh").addEventListener("click", () => loadOnline({ quiet: true }));

  $("online-token-eye").addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const input = $("online-token");
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    btn.setAttribute("aria-pressed", reveal ? "true" : "false");
    btn.textContent = reveal ? "隐藏" : "显示";
    input.focus();
  });

  $("online-url").addEventListener("input", () => showOnlineError("online-url-err", ""));
  $("online-token").addEventListener("input", () => showOnlineError("online-token-err", ""));

  // 展开时才拉一次大厅；收起不轮询
  card.addEventListener("toggle", () => {
    const bar = card.closest(".hero-bar");
    if (bar) bar.classList.toggle("online-open", card.open);
    if (card.open && !ONLINE.data) loadOnline({ quiet: true });
  });

  // 回到前台立刻补一次（轮询在 hidden 时跳过，切回来不用等下一拍）
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadOnline({ quiet: true });
  });

  loadOnline({ quiet: true });
}

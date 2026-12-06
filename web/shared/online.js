/* shared/online.js — 在线大厅共享纯逻辑层（无 DOM、无 fetch、无宿主耦合）。
 *
 * ⚠️ 逐字节冻结点：本文件在 Nori 与 Kira 各有一份完全相同的拷贝
 * （nori_plugin_gamehub/web/shared/online.js 与 kira-plugin-gamehub/web/shared/online.js），
 * 由 gamehub-server 的 scripts/engine_sync_check.py --compare 连同 28 个引擎文件
 * 一起守卫（共 29 项）。改动必须两边同时落同一字节，再各自 `--update` 清单。
 *
 * 宿主入口现在是薄 re-export（本文件落地前的历史路径都保留）：
 * - Nori: web/online.js              → `export * from "./shared/online.js"`，再把 Nori 变体绑回原名；
 * - Kira : web/shared/online-core.js → `export * from "./online.js"`，再把 Kira 变体绑回原名。
 *
 * 只做「看得见的决定」，全部可在 node:test 直接断言：
 * - 服务器地址规范化与脱敏（口令/查询串绝不进 URL、日志或界面）；
 * - 状态与错误文案（中文在页面；失败原因不回声令牌）；
 * - 头像地址白名单（只认同源或同一 server 基址，其余一律走兜底）；
 * - 头像兜底（按 identity_id 稳定配色，同一人每次登录颜色一致）；
 * - 大厅花名册 / 房间卡片 / 聊天行 / 房间视图 / 走子日志的防御性归一；
 * - 命令帧 shape（type/room/payload/rid）。
 *
 * 不发请求、不读存储：真正调后端的是各宿主页面（Nori hub.js / Kira online-hub.js）
 * 与各自的插件 REST。
 *
 * 同名不同实现：两个宿主历史行为确有差异的五个入口
 * （errorCopy / canStart / waitingReadiness / noticeText / normalizeOnlineState）
 * 在这里以 `*Nori` / `*Kira` 后缀各自导出，由宿主 shim 绑定回原名，保证任何一侧
 * 页面行为都不变；其余函数只保留一份实现（取两边更防御或超集的那个）。
 */

/** 页面顶部状态片的六种状态（与 app.css 的 [data-state] 一一对应）。 */
export const ONLINE_STATES = ["idle", "busy", "ok", "bad", "readonly", "unauth"];

const STATE_LABEL = {
  idle: "· 未连接",
  busy: "· 连接中",
  ok: "· 已连接",
  bad: "· 连接失败",
  readonly: "· 只读",
  unauth: "· 不可用",
};

/** 角色标签：同一个人名在两侧出现时，靠它区分「你」和「AI」。
 * 只用于角色 chip；「AI 队友的房间」这类面板标题与错误文案不走这里。 */
const ROLE_LABEL = { human: "玩家", agent: "AI" };

/* 文案键与服务端错误码一一对应（Nori web_api.py `_ONLINE_ERROR_COPY` /
 * Kira 插件 REST 的 online 错误码），客户端自检再补几个 online_* 前缀的本地码。
 * 两个宿主的同一码历史文案有差别：都保留，分别由 errorCopyNori / errorCopyKira
 * 使用，未知码仍回服务端文案并先过 scrubSecret。 */
const ERROR_TEXT_NORI = {
  // 本地自检（还没发请求）
  online_bad_url: "地址要写成 http:// 或 https:// 开头，例如 https://lobby.example.com",
  online_bad_scheme: "只支持 http:// 和 https:// 地址",
  online_url_credentials: "地址里不要带用户名或密码；令牌只填在下面的输入框",
  online_url_path: "只填站点地址（协议 + 主机 + 端口），不要带路径或参数",
  online_insecure_url: "请使用 HTTPS；本机回环 HTTP 需宿主显式开启本机调试，公网 HTTP 需在宿主插件配置中开启「允许公网 HTTP」",
  online_token_missing: "请填写登录令牌",
  online_profile_bad: "昵称 1-128 个字，不能只有空格",
  online_no_kind: "先选一个要玩的游戏",
  online_already_in_room: "你已经在房间里了，先离开再开新房",
  online_not_host: "只有房主能开始这一局",
  online_board_unsupported: "这个棋种在网页上还没有棋盘，先在大厅里等人齐、由房主开局",
  // 服务端错误码
  invalid_origin: "只填站点地址（协议 + 主机 + 端口），不要带路径、参数或凭据",
  origin_blocked: "宿主安全策略不允许连接这个地址",
  unauthorized: "服务端不接受这个令牌，确认用的是服务端配置的固定令牌",
  invalid_token: "令牌格式不对：请粘贴服务端生成的完整固定令牌",
  already_configured: "这台机器已经登记过在线大厅；换服务器请先「忘记」",
  not_configured: "这台机器还没登记在线大厅",
  not_connected: "还没连上在线大厅，稍后再试",
  remote_unavailable: "连不上这个地址，确认服务端已启动、地址和端口没写错",
  remote_protocol: "这个地址不像在线服务端，或双方版本对不上",
  online_unavailable: "在线大厅模块还没启用",
  online_read_only: "当前 WebUI 是只读部署，不能在这里登录",
  auth_rate_limited: "尝试太频繁了，过一分钟再试",
  unsupported_command: "服务端不接受这个操作",
  // 邀请主 AI 入席（服务端会校验：只在等待中的房间里可入席）
  room_not_joinable: "房间现在不能入席：要在等待开局的状态下邀请，已经开打就不行了",
  agent_unavailable: "主 AI 现在上不了桌（模型或对局服务不可用）",
  already_in_room: "主 AI 已经在这个房间里了",
  not_ready: "房间还没准备好：要人齐、而且每个座位都点了准备",
  room_full: "房间已经满座",
  not_host: "只有房主能开始这一局",
  no_room: "你现在不在任何房间里",
  room_not_found: "房间已经不在了",
  invalid_kind: "服务端没有这个游戏",
  invalid_request: "请求没被服务端接受，刷新后重试",
  credential_storage: "本机无法安全保存在线大厅凭据：Windows 按当前用户账户加密保存，类 Unix 需要 0600 私有文件；请检查插件数据目录权限或联系管理员",
  internal: "在线大厅内部错误，已记录日志；请稍后重试或查看服务端日志",
  online_internal: "在线大厅出了点问题，稍后再试",
  // 观战 / 接管 / 执子 / 聊天回补（服务端与插件公开命令）
  spectator_readonly: "观战席位不能落子或出牌，但可以看记录、聊天和发言",
  spectator_rate_limited: "观战请求太频繁，稍等一下再开",
  fence_lost: "这一手正在提交，等落定后再切换执子",
  not_in_room: "你不在这个房间里（可能已经离开或换了房间）",
  stale_epoch: "座位已经变化，刷新后再试",
  stale_version: "局面已经更新，稍等同步后再试",
  stale_turn: "这一步已经过期，等新的回合",
  turn_expired: "这一回合超时了",
  forbidden: "服务端不允许这个操作",
  rid_conflict: "同一次操作带了两份不同内容，刷新后重试",
  session_conflict: "当前房间归属已经变化，刷新后重试",
  invalid_quote: "这条消息已经不在房间里了，换个引用或直接发送",
  installation_seated: "同一安装的玩家与 AI 在同一房间只能占一个席位；配对玩家可加入本方席位或接管。",
  not_playing: "只有进行中的对局可以认输。",
  rate_limited: "操作太频繁，过一会儿再试",
  // 自己的 AI 队友（宿主 AI 控制端点）
  online_agent_create: "先选一个棋种再让 AI 开桌",
  online_agent_join: "房间号是 16 位小写字母数字（如 ab2c4d6e8f1g3h5i）",
  online_agent_unsupported: "这台机器的服务端还没开放 AI 房间控制",
  online_spectate_unsupported: "这个服务端还没开放网页观战",
};

const ERROR_TEXT_KIRA = {
  // 本地自检（还没发请求）
  online_bad_url: "地址要写成 http:// 或 https:// 开头，例如 https://lobby.example.com",
  online_bad_scheme: "只支持 http:// 和 https:// 地址",
  online_url_credentials: "地址里不要带用户名或密码；令牌只填在下面的输入框",
  online_url_path: "只填站点地址（协议 + 主机 + 端口），不要带路径或参数",
  online_insecure_url: "请使用 HTTPS；本机回环 HTTP 需宿主显式开启本机调试，公网 HTTP 需在宿主插件配置中开启「允许公网 HTTP」",
  online_token_missing: "请填写登录令牌",
  online_profile_bad: "昵称 1-128 个字，不能只有空格",
  online_no_kind: "先选一个要玩的游戏",
  online_room_id_bad: "房间号是 16 位小写字母/数字（服务端生成的那串），确认没粘错",
  online_already_in_room: "你已经在房间里了，先离开再开新房",
  online_not_host: "只有房主能开始这一局",
  online_board_unsupported: "这个棋种在网页上还没有棋盘；可以先去大厅看看别的桌，或让本机 AI 上桌",
  // 服务端错误码
  invalid_origin: "只填站点地址（协议 + 主机 + 端口），不要带路径、参数或凭据",
  origin_blocked: "宿主安全策略不允许连接这个地址",
  unauthorized: "服务端不接受这个令牌，确认用的是服务端配置的固定令牌",
  invalid_token: "令牌格式不对：请粘贴服务端生成的完整固定令牌",
  already_configured: "这台机器已经登记过在线大厅；换服务器请先「忘记」",
  not_configured: "这台机器还没登记在线大厅",
  not_connected: "还没连上在线大厅，稍后再试",
  remote_unavailable: "连不上这个地址，确认服务端已启动、地址和端口没写错",
  remote_protocol: "这个地址不像在线服务端，或双方版本对不上",
  remote_error: "在线服务端处理这个请求时出错了，稍后再试",
  remote_redirect: "这个地址把请求转到了别处，请填最终站点地址",
  online_unavailable: "在线大厅模块还没启用",
  online_read_only: "当前 WebUI 是只读部署，不能在这里登录",
  invalid_host_policy: "宿主没有配置可用的在线网络策略，在线大厅暂时不可用",
  auth_rate_limited: "尝试太频繁了，过一分钟再试",
  unsupported_command: "服务端不接受这个操作",
  // 邀请 AI 入席（服务端会校验：只在等待中的房间里可入席）
  room_not_joinable: "房间现在不能入席：要在等待开局的状态下邀请，已经开打就不行了",
  agent_unavailable: "AI 队友现在上不了桌（模型或对局服务不可用）",
  already_in_room: "AI 队友已经在这个房间里了",
  not_ready: "房间还没准备好：要人齐、而且每个座位都点了准备",
  room_full: "房间已经满座",
  not_host: "只有房主能开始这一局",
  not_in_room: "你现在不在这个房间里了",
  forbidden: "服务端拒绝了这次操作（没有权限或房间状态不符）",
  spectator_readonly: "观战席位不能落子或出牌，但可以看记录、聊天和发言",
  spectator_rate_limited: "观战请求太频繁，稍等一下再开",
  fence_lost: "这一手正在提交，等落定后再切换执子",
  illegal_move: "这一步不符合规则，换一手试试",
  stale_turn: "回合已经变了（可能对手先落子），棋局已刷新",
  stale_version: "棋局版本已更新，棋盘已刷新",
  stale_epoch: "座位状态已变化，看看座位再落子",
  turn_expired: "这一手的时限到了，等服务器给下一手",
  seat_taken: "这个座位已经被占了",
  no_room: "你现在不在任何房间里",
  room_not_found: "房间已经不在了",
  rid_conflict: "这次操作重复了，刷新后重试",
  session_conflict: "你的另一个身份已经在这间房里了",
  invalid_quote: "这条消息已经不在房间里了，换个引用或直接发送",
  installation_seated: "同一安装的玩家和 AI 在同一房间只能占一个席位。配对玩家可加入本方席位或接管。",
  not_playing: "只有进行中的对局可以认输。",
  rate_limited: "操作太频繁，稍后再试",
  unavailable: "在线服务暂时不可用，稍后再试",
  internal_error: "在线服务内部出错了，稍后再试",
  invalid_kind: "服务端没有这个游戏",
  invalid_request: "请求没被服务端接受，刷新后重试",
  credential_storage: "本机无法安全保存在线大厅凭据：Windows 按当前用户账户加密保存，类 Unix 需要 0600 私有文件；请检查插件数据目录权限或联系管理员",
  internal: "在线大厅内部错误，已记录日志；请稍后重试或查看服务端日志",
  online_internal: "在线大厅出了点问题，稍后再试",
};

const DEV_HTTP_AUTHORITY = /^(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/;

/** 稳定 32 位哈希（头像兜底配色用；同一 identity_id 每次结果相同）。 */
function hash32(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h >>> 0;
}

/** 首个用户可见字符（按码点，避免把代理对切成乱码）。 */
function firstCharacter(text) {
  const chars = Array.from(String(text == null ? "" : text).trim());
  const head = chars.find((ch) => !/\s/.test(ch)) || "";
  return head ? head.toUpperCase() : "?";
}

/** 令牌等敏感串的兜底擦除：任何要显示出来的服务端文案都先过这里。 */
export function scrubSecret(text, secret) {
  const value = String(text == null ? "" : text);
  const needle = String(secret == null ? "" : secret).trim();
  if (!needle || needle.length < 8) return value;
  return value.split(needle).join("…");
}

/**
 * Normalize a server address.
 *
 * - Without a scheme, only the literal 127.0.0.1 and [::1] default to http; everything else defaults to https;
 * - Explicit http:// is limited to those two literal loopback hosts by default. When the host plugin
 *   explicitly allows public HTTP (`state.allow_http` -> allowHttp === true), other hosts are accepted;
 * - Only http/https are accepted; credentials are rejected (tokens go in the input field);
 * - Query strings and fragments are dropped silently;
 * - Paths are rejected (the server only accepts an origin); trailing slashes are removed.
 *
 * @param {string} raw
 * @param {{allowHttp?: boolean}} [options] allowHttp comes from server state only; a browser preference is not authority.
 * @returns {{url: string, error: string}}
 */
export function normalizeServerUrl(raw, { allowHttp = false } = {}) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return { url: "", error: "online_bad_url" };
  // 显式写出来的协议仍然要校验：`javascript:` / `data:` / `ftp://` 直接拒绝。
  const explicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const schemeMatch = text.match(/^([a-z][a-z0-9+.-]*):/i);
  const looksLikeHostPort = /^[a-z0-9.-]+:\d/i.test(text);
  let candidate = text;
  if (!explicitScheme) {
    if (schemeMatch && !looksLikeHostPort) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        return { url: "", error: "online_bad_scheme" };
      }
    } else {
      const authority = text.split(/[/?#]/, 1)[0];
      const scheme = DEV_HTTP_AUTHORITY.test(authority) ? "http" : "https";
      candidate = `${scheme}://${text}`;
    }
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { url: "", error: "online_bad_url" };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return { url: "", error: "online_bad_scheme" };
  }
  if (parsed.username || parsed.password) {
    return { url: "", error: "online_url_credentials" };
  }
  if (!parsed.hostname) return { url: "", error: "online_bad_url" };

  // 服务端只接受 origin（scheme://host[:port]），路径/参数一律不带。
  if (parsed.pathname && parsed.pathname !== "/") {
    return { url: "", error: "online_url_path" };
  }
  const url = `${protocol}//${parsed.host}`;
  if (protocol === "http:") {
    // WHATWG URL 会把简写 IPv4、百分号编码等归一成回环地址；只接受输入中的字面地址。
    const authority = /^http:\/\/([^/?#]*)/i.exec(candidate)?.[1];
    // Only literal loopback hosts may use http by default; the host plugin can allow other hosts.
    if (allowHttp !== true && !DEV_HTTP_AUTHORITY.test(authority || "")) {
      return { url: "", error: "online_insecure_url" };
    }
    if (parsed.port === "0") return { url: "", error: "online_bad_url" };
  }
  return { url, error: "" };
}

/** 只保留 scheme + host + port + path：给界面和日志用，永不含口令/查询串。 */
export function redactServerUrl(raw) {
  if (!raw) return "";
  try {
    const parsed = new URL(String(raw));
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return "";
  }
}

/** 顶部状态片文案。 */
export function stateLabel(state) {
  return STATE_LABEL[state] || STATE_LABEL.idle;
}

/* Local credential-storage failures are the one case where the host backend
 * reports a machine-readable reason code. Only that code crosses into the
 * page: the text always comes from this table, so backend wording can change
 * without silently demoting the message to the generic one. */
const CREDENTIAL_STORAGE_PREFIX = "本机无法安全读取或保存在线大厅凭据。";
const CREDENTIAL_STORAGE_REASONS = {
  unsupported: "当前系统缺少安全存储支持；Windows 请确认运行账户可使用 DPAPI。",
  owner_mismatch: "请让插件以匹配的账户或容器 UID 运行，或让管理员修正挂载目录和文件的属主。",
  unsafe_path: "请使用插件账户控制的实际目录和普通文件，不要使用链接、重解析点或共享可写路径。",
  permissions: "请检查插件数据目录的访问权限；类 Unix 凭据需为当前账户独占的 0600 文件。",
  io: "请检查插件数据目录是否可读写、磁盘空间是否充足。",
  corrupt: "本机凭据损坏或无法解密；请使用原 Windows 账户，或确认后忘记本机登记并重新登录。",
  legacy_plaintext: "Windows 不会读取旧明文凭据；请忘记本机登记后重新登录。",
};

function credentialStorageText(table, reason) {
  const key = typeof reason === "string" ? reason : "";
  if (Object.prototype.hasOwnProperty.call(CREDENTIAL_STORAGE_REASONS, key)) {
    return CREDENTIAL_STORAGE_PREFIX + CREDENTIAL_STORAGE_REASONS[key];
  }
  return table.credential_storage;
}

/** 错误码 → 中文（Nori 文案表；未知码直接回服务端文案，仍先过 scrubSecret）。 */
export function errorCopyNori(code, fallback = "", secret = "", reason = "") {
  if (code === "credential_storage") {
    return credentialStorageText(ERROR_TEXT_NORI, reason);
  }
  const text = ERROR_TEXT_NORI[code];
  if (text) return text;
  return scrubSecret(fallback || ERROR_TEXT_NORI.online_internal, secret);
}

/** 错误码 → 中文（Kira 文案表；未知码直接回服务端文案，仍先过 scrubSecret）。 */
export function errorCopyKira(code, fallback = "", secret = "", reason = "") {
  if (code === "credential_storage") {
    return credentialStorageText(ERROR_TEXT_KIRA, reason);
  }
  const text = ERROR_TEXT_KIRA[code];
  if (text) return text;
  return scrubSecret(fallback || ERROR_TEXT_KIRA.online_internal, secret);
}

/** 角色标签：人类/AI 必须一眼分开，哪怕昵称一模一样。 */
export function profileLabel(kind) {
  return ROLE_LABEL[kind] || ROLE_LABEL.human;
}

/**
 * 归一一个公开身份（服务端 public shape：identity_id/display/kind/avatar_url/client_family）。
 * 任何缺字段都不抛错，界面按「未登记」处理。
 */
export function normalizePerson(raw) {
  if (!raw || typeof raw !== "object") return null;
  const identityId = String(raw.identity_id || "").trim();
  const display = String(raw.display || "").trim();
  const kind = String(raw.kind || "").toLowerCase() === "agent" ? "agent" : "human";
  if (!identityId && !display) return null;
  return {
    identity_id: identityId,
    display: display || "未命名",
    kind,
    avatar_url: typeof raw.avatar_url === "string" ? raw.avatar_url : "",
    client_family: String(raw.client_family || "").trim(),
  };
}

/** Waiting-room occupant row. Authority shape:
 *  {identity_id, seat|null, ready, profile|null}. Only public profile fields survive. */
export function normalizeOccupant(raw) {
  if (!raw || typeof raw !== "object") return null;
  const identityId = String(raw.identity_id || "").trim();
  if (!identityId) return null;
  return {
    identity_id: identityId,
    seat: Number.isInteger(raw.seat) && raw.seat >= 0 ? raw.seat : null,
    ready: raw.ready === true,
    profile: normalizePerson(raw.profile),
  };
}

/** Max occupants shown; waiting rooms are bounded by the authority. */
export function normalizeOccupants(raw, limit = 16) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, Math.max(0, limit))) {
    const row = normalizeOccupant(item);
    if (row) out.push(row);
  }
  return out;
}

/** `seat_transfer` is the host's own-installation waiting-room preview. The UI
 *  may show `owner` and use `expectedVersion` only as state; the browser command
 *  never carries it. Invalid shapes are treated as absent. */
export function normalizeSeatTransfer(raw, roomVersion = null) {
  if (!raw || typeof raw !== "object") return null;
  const owner = raw.owner === "human" || raw.owner === "agent" ? raw.owner : "";
  const expected = raw.expected_version ?? raw.expectedVersion;
  if (!owner || !Number.isInteger(expected) || expected < 0) return null;
  if (Number.isInteger(roomVersion) && expected !== roomVersion) return null;
  return { owner, expectedVersion: expected };
}

/** Optional verified in-play takeover preview. Host lanes may expose it on a
 *  spectator room when the paired AI is seated and takeover is allowed. */
export function normalizeTakeoverPreview(raw) {
  if (!raw || typeof raw !== "object") return null;
  const seat = raw.seat;
  const epoch = raw.expected_chair_epoch ?? raw.expectedChairEpoch;
  if (!Number.isInteger(seat) || seat < 0) return null;
  if (!Number.isInteger(epoch) || epoch < 0) return null;
  return { seat, expectedChairEpoch: epoch };
}

/** `profiles` 固定两行：human / agent；缺席是 null（界面显示「未登记」）。
 * 角色一律按 key 定（这一层就是「谁是这台机器的人、谁是 AI 队友」），
 * 不依赖服务端在档案里重复的 kind 字段。 */
export function normalizeProfiles(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const of = (kind) => {
    const person = normalizePerson(source[kind]);
    return person ? { ...person, kind } : null;
  };
  return { human: of("human"), agent: of("agent") };
}

/** 两侧昵称撞名时，界面要额外说明「靠角色区分」。 */
export function profilesShareName(profiles) {
  const human = profiles && profiles.human;
  const agent = profiles && profiles.agent;
  if (!human || !agent) return false;
  return human.display.trim().toLowerCase() === agent.display.trim().toLowerCase();
}

/** 花名册：去重、截断、跳过坏行；顺序保持服务端给的顺序。 */
export function normalizeRoster(raw, limit = 50) {
  if (!Array.isArray(raw)) return [];
  const max = Number(limit) > 0 ? Math.floor(Number(limit)) : 0;
  if (!max) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const person = normalizePerson(item);
    if (!person) continue;
    const key = person.identity_id || person.display;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(person);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 房间卡片。服务端 wire：`{room_id, kind, joinable, status, visibility,
 * member_count, capacity, host_identity?}`——没有标题字段，标题由 kind 推。
 */
export function normalizeRooms(raw, limit = 30) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.room_id || item.id || "").trim();
    const count = Number.isFinite(Number(item.member_count))
      ? Number(item.member_count)
      : Array.isArray(item.participants)
        ? item.participants.length
        : Number(item.count) || 0;
    const capacity = Number.isFinite(Number(item.capacity)) ? Number(item.capacity) : 0;
    out.push({
      id,
      title: String(item.title || item.name || "").trim(),
      kind: String(item.kind || "").trim(),
      status: String(item.status || "").trim(),
      visibility: String(item.visibility || "").trim(),
      count,
      capacity,
      host: String(item.host_identity || "").trim(),
      joinable: item.joinable === true,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** 服务端单条消息最多带多少个 @ 目标（与 gamehub-server `MAX_CHAT_MENTIONS` 同口径）。 */
export const MAX_CHAT_MENTIONS = 8;
/** 引用摘录长度上限（与 gamehub-server `MAX_CHAT_QUOTE_EXCERPT` 同口径）。 */
export const MAX_CHAT_QUOTE_EXCERPT = 160;

/** 一条 @ 目标：`{identity_id, display}`；身份缺失就当没有，绝不按昵称兜底。 */
export function normalizeChatMention(raw) {
  if (!raw || typeof raw !== "object") return null;
  const identity_id = String(raw.identity_id == null ? "" : raw.identity_id).trim();
  if (!identity_id) return null;
  return { identity_id, display: String(raw.display == null ? "" : raw.display).trim() };
}

/**
 * 引用：只认 `msg_id`（服务端不再补 seq/摘录，也不再校验目标是否存在）。
 * 命中时允许带本地摘录 `{sender?, text?}`，未命中时 `{missing:true}`；
 * 形状不对就当没有引用，绝不编造。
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
  const rawText = raw.text == null ? raw.excerpt : raw.text;
  const text = String(rawText == null ? "" : rawText).slice(0, MAX_CHAT_QUOTE_EXCERPT);
  if (text) out.text = text;
  return out;
}

/** 附件 id：64 位小写十六进制（与服务端/大厅同一判据）。 */
const CHAT_MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const CHAT_MEDIA_KINDS = new Set(["image", "voice"]);

/**
 * 一条消息的可选附件：`{kind:"image"|"voice", media_id:"<64hex>"}`。
 * 形状严格校验（kind 只认两种、id 必须 64 位小写十六进制），归一后是
 * `{kind, mediaId}`；形状不对一律当没有附件——地址由渲染侧按 configured
 * authority 现拼，这里不接受也不编造任何 URL。
 */
export function normalizeChatMedia(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = String(raw.kind == null ? "" : raw.kind).trim();
  if (!CHAT_MEDIA_KINDS.has(kind)) return null;
  const rawId = raw.media_id == null ? raw.mediaId : raw.media_id;
  const mediaId = String(rawId == null ? "" : rawId).trim();
  if (!CHAT_MEDIA_ID_RE.test(mediaId)) return null;
  return { kind, mediaId };
}

/**
 * 上行聊天载荷：只有 `text` 时与历史逐字节相同；带 @/引用才追加
 * `mentions`（按 identity_id 去重、上限 8）与 `quote`（只送 msg_id，
 * 摘录由本地按当前窗口解析）。昵称提示可带可不带，不发更保守。
 */
export function chatPayload({ text, mentions = [], quote = null } = {}) {
  const body = { text: String(text == null ? "" : text) };
  const picked = [];
  const seen = new Set();
  for (const item of Array.isArray(mentions) ? mentions : []) {
    const id = String(item && item.identity_id != null ? item.identity_id : "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    picked.push({ identity_id: id });
    if (picked.length >= MAX_CHAT_MENTIONS) break;
  }
  if (picked.length) body.mentions = picked;
  const target = quote && typeof quote === "object" ? quote : null;
  const targetId = String((target && (target.msg_id == null ? target.msgId : target.msg_id)) || "").trim();
  if (targetId) body.quote = { msg_id: targetId };
  return body;
}

/** 同名消歧用的稳定短尾：取 UID 末尾 4 位（`id_ab…` 仍有区分度，且不泄露整串）。 */
export function shortUid(uid) {
  const text = String(uid == null ? "" : uid).trim();
  if (!text) return "";
  return text.slice(-4);
}

/**
 * 找出“当前可见身份里撞名”的昵称集合。只把撞名的人加短尾，不重名时不加噪音。
 * 返回 `Set<display>`；调用方再决定给哪些 UID 追加 `shortUid`。
 */
export function sharedDisplayNames(people) {
  const seen = new Map();
  for (const person of Array.isArray(people) ? people : []) {
    const name = String(person && person.display != null ? person.display : "").trim();
    if (!name) continue;
    seen.set(name, (seen.get(name) || 0) + 1);
  }
  const out = new Set();
  for (const [name, count] of seen) if (count > 1) out.add(name);
  return out;
}

/** 手打 @ 的解析上限：与结构化 @ 共用同一个服务端上限。 */
const TYPED_MENTION_LIMIT = MAX_CHAT_MENTIONS;

/** 名字内部的字符：ASCII 字母/数字/下划线。其余（中文、空白、标点）都算词边界。 */
function isMentionNameChar(ch) {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

/**
 * 按 key 建「唯一索引」：同一 key 对应多个 UID 时留空——重名/重尾宁可不猜。
 * 返回 `Map<key, identity_id>`。
 */
function uniqueMentionIndex(people, keyOf) {
  const groups = new Map();
  for (const person of Array.isArray(people) ? people : []) {
    const key = keyOf(person);
    const id = String(person && person.identity_id != null ? person.identity_id : "").trim();
    if (!key || !id) continue;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(id);
  }
  const out = new Map();
  for (const [key, ids] of groups) {
    if (ids.size === 1) out.set(key, [...ids][0]);
  }
  return out;
}

/**
 * 把手打的 `@昵称` / `@UID末4位` 解析成结构化提及 `[{identity_id}]`。
 *
 * 只认词首的 `@`（行首，或前一个字符不是字母/数字/下划线/`@`/斜杠；中文可以紧跟），
 * 昵称最长优先，重名或短尾相同一律不猜；候选只来自传入的在线名单，显式标成
 * `online:false` / `present:false` 的人跳过。结果按 UID 去重、最多 `limit`
 * （默认 8）个。**完全不改正文**：页面照原样发送用户输入，只额外附带提及。
 */
export function resolveTypedMentions(text, people, { limit = TYPED_MENTION_LIMIT } = {}) {
  const src = String(text == null ? "" : text);
  const wanted = Number(limit);
  const max = Number.isFinite(wanted)
    ? Math.max(0, Math.min(TYPED_MENTION_LIMIT, Math.floor(wanted)))
    : TYPED_MENTION_LIMIT;
  if (!src || max <= 0) return [];
  const roster = (Array.isArray(people) ? people : []).filter(
    (person) => person && person.online !== false && person.present !== false
  );
  const displays = uniqueMentionIndex(roster, (p) =>
    String(p.display == null ? "" : p.display).trim().toLowerCase()
  );
  const tails = uniqueMentionIndex(roster, (p) => shortUid(p.identity_id).toLowerCase());
  // 匹配用的名字表必须包含**重名**：只拿唯一名当表时，重名的长昵称会被整个丢掉，
  // 于是 `@小林美`（两个同名）会退回去命中更短且唯一的 `小林`，@ 落到错误的人。
  const names = [...new Set(
    roster.map((p) => String(p.display == null ? "" : p.display).trim().toLowerCase()).filter(Boolean)
  )].sort((a, b) => b.length - a.length);
  const out = [];
  const seen = new Set();
  const at = /(^|[^A-Za-z0-9_@/\\])@/g;
  let matchedAt;
  // 已消费到哪个位置 —— 用**小写切片的坐标**记，和 `matched.length` 同一套下标。
  // 大小写映射会改长度（"İ" 小写是两个码元），拿原文下标加小写长度会错位，
  // 把后面本来合法的 @ 误跳过。
  let consumedUntil = 0;
  while ((matchedAt = at.exec(src))) {
    const start = matchedAt.index + matchedAt[1].length + 1;
    const startLower = src.slice(0, start).toLowerCase().length;
    if (startLower < consumedUntil) continue;
    const rest = src.slice(start).toLowerCase();
    let matched = "";
    let identityId = "";
    let nameMatched = false;
    for (const name of names) {
      // 最长优先：名字后面必须已经是词边界，避免把 "@Anna" 截成 "Ann"。
      // 边界字符从**小写切片**里取：name 是 lower 过的，而大小写映射会改长度
      // （"İ".toLowerCase() 是两个码元），拿 src 的下标会读错位。
      if (!rest.startsWith(name) || isMentionNameChar(rest.charAt(name.length))) continue;
      // 命中的是已知最长名就到此为止：重名时 displays 里没有它，宁可这次不解析，
      // 也不能退回去匹配更短的前缀（否则 `@小林美` 会落到 `小林`）。
      nameMatched = true;
      matched = name;
      identityId = displays.get(name) || "";
      break;
    }
    if (!identityId && !nameMatched) {
      // 昵称对不上时再看 UID 末 4 位；同样要求唯一且后面是词边界。
      const tail = rest.slice(0, 4);
      if (tail.length === 4 && !isMentionNameChar(rest.charAt(4))) {
        const id = tails.get(tail);
        if (id) {
          matched = tail;
          identityId = id;
        }
      }
    }
    if (!identityId || seen.has(identityId)) continue;
    seen.add(identityId);
    out.push({ identity_id: identityId });
    consumedUntil = startLower + matched.length;
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 聊天/事件行。服务端 wire 的 sender 是对象：
 * `{identity_id, kind, display, avatar_url, client_family}`，事件还带
 * `msg_id / seq / ts / mentions / quote`，以及可选的 `media`
 * （`{kind:"image"|"voice", media_id:"<64hex>"}`）；也兼容旧的纯字符串
 * sender / display。`uid` 按服务端身份归属，头像/名字按 UID 归属：同一身份
 * 换昵称不会串行。`avatarUrl` 原样留着（是否可信由 `safeAvatarUrl` 判定）。
 *
 * 只有附件、没有正文的发言是合法消息：`text` 为空但有合法 `media` 时保留一行，
 * 渲染侧按附件画；非法 `media` 当没有（有正文照常、纯附件则整条丢弃）。
 */
export function normalizeEvents(raw, limit = 50) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.text || item.message || "").trim();
    const media = normalizeChatMedia(item.media);
    if (!text && !media) continue;
    const sender = item.sender && typeof item.sender === "object" ? item.sender : null;
    const display = String(
      (sender && sender.display) || item.display || (typeof item.sender === "string" ? item.sender : "") || "大厅"
    ).trim() || "大厅";
    const kind = String((sender && sender.kind) || item.kind || item.role || "").toLowerCase();
    const role = String(item.role || (sender && sender.role) || "").toLowerCase();
    const seq = Number(item.seq);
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
      // 头像/名字按 UID 归属：同一身份换昵称不会串行
      uid: String((sender && sender.identity_id) || item.identity_id || "").trim(),
      display,
      kind: kind === "agent" ? "agent" : "",
      // room.chat 的发言角色（player/agent/spectator）：观战发言 role=spectator、
      // seat=null，但 sender 仍是真实身份；UI 用它区分观战者而不是猜昵称。
      role: role === "player" || role === "agent" || role === "spectator" ? role : "",
      avatarUrl: String(
        (sender && sender.avatar_url) || item.avatar_url || ""
      ).trim(),
      text,
      mentions,
      quote: normalizeChatQuote(item.quote),
    };
    // 没有附件时不加这个键：纯文本行的形状与旧版逐项相同。
    if (media) line.media = media;
    out.push(line);
    if (out.length >= limit) break;
  }
  return out;
}

/* ---------------- 走子日志（room.move.history → GET /v1/rooms/{id}/moves） ----------------
 *
 * 服务端一页：`{moves:[{seq, seat, action, move, cards?, t}], truncated, next}`
 * （见 gamehub-server 走子日志端点契约）。`seq` = match_version（从 2 起连续升序），
 * `t` 是**整数秒**，`next` 是下一次请求的排他游标。
 *
 * 这里逐行严格校验，畸形行整行丢弃：宁可少一行记录，也不把认不出的形状交给
 * 本地 renderLog（它按 `{seat, move, t 毫秒, cards?}` 渲染）。
 */

/** 服务端承认的两种日志动作：落子/出牌，以及认输（契约里 move 恒为 null）。 */
export const MOVE_ACTIONS = Object.freeze(["move", "resign"]);

/**
 * 走子日志页面归一：`{moves:[{seq, seat, action, move, cards?, t}], truncated, next}`。
 *
 * 严格判据（任一不满足就丢这一行）：
 * - `seq` 正整数、`seat` 非负整数（与服务端座位号同口径）；
 * - `action` 只认 `move` / `resign`；`move` 是字符串，认输行一律归成 null；
 * - `cards` 出现时必须是字符串数组（斗地主出牌行），否则整行丢弃；
 * - `t` 是有限的非负秒数（渲染侧自己 ×1000）。
 *
 * 同一 seq 后到者为准，结果按 seq 升序：分页累积时可以放心 concat 后再归一。
 * 非对象 payload（含裸数组）都退回空结果，不抛错。
 * `next` 缺失时退到末行 seq；一行都没有就是 null（调用方沿用自己手里的游标）。
 */
export function normalizeMoves(payload) {
  const source = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const rows = Array.isArray(payload) ? payload : source.moves;
  const bySeq = new Map();
  for (const item of Array.isArray(rows) ? rows : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { seq, seat, t } = item;
    const action = String(item.action == null ? "" : item.action);
    if (!Number.isInteger(seq) || seq < 1) continue;
    if (!Number.isInteger(seat) || seat < 0) continue;
    if (!MOVE_ACTIONS.includes(action)) continue;
    if (!Number.isFinite(t) || t < 0) continue;
    let move = null;
    if (action === "move") {
      if (typeof item.move !== "string" || !item.move.trim()) continue;
      move = item.move;
    }
    let cards = null;
    if (item.cards != null) {
      if (!Array.isArray(item.cards) || !item.cards.length) continue;
      if (!item.cards.every((card) => typeof card === "string" && card.trim())) continue;
      cards = item.cards;
    }
    const row = { seq, seat, action, move, t };
    if (cards) row.cards = cards;
    bySeq.set(seq, row);
  }
  const moves = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let next = null;
  if (Number.isInteger(source.next) && source.next >= 0) next = source.next;
  else if (moves.length) next = moves[moves.length - 1].seq;
  return { moves, truncated: source.truncated === true, next };
}

/**
 * 日志行 → 本地 `renderLog` 直接可吃的形状：`{seat, move, t(毫秒), cards?}`。
 *
 * - `t` 秒 × 1000，四舍五入到毫秒（服务端是整数秒，渲染侧 `fmtClock` 要毫秒）；
 * - 认输行与两仓本地对局同口径：`move` 就写规范形式 `"resign"`，
 *   「认输」两个字由 `renderLog` / `games/<kind>/logic.js` 自己翻译（文案只有一份）；
 * - 没有内容的非认输行（空 move）直接丢掉，免得记录里出现孤零零的 `?`。
 */
export function movesToLog(moves) {
  const out = [];
  for (const row of Array.isArray(moves) ? moves : []) {
    if (!row || typeof row !== "object") continue;
    const t = Number(row.t);
    if (!Number.isInteger(row.seat) || row.seat < 0 || !Number.isFinite(t) || t < 0) continue;
    const action = String(row.action == null ? "" : row.action);
    const move = action === "resign" ? "resign" : String(row.move == null ? "" : row.move).trim();
    if (!move) continue;
    const line = { seat: row.seat, move, t: Math.round(t * 1000) };
    const cards = (Array.isArray(row.cards) ? row.cards : []).filter((card) => typeof card === "string" && card);
    if (cards.length) line.cards = cards;
    out.push(line);
  }
  return out;
}

/**
 * 网页端已有在线棋盘的棋种（= 本地对局页同一套 games/* 模块）。
 *
 * 六个棋种全部复用本机对局同一套 `games/<kind>/index.js` 模块契约
 * （mount/update/destroy）：本机怎么下，在线就怎么下，页面里不复制规则。
 * 登记即获得建房、加入、棋盘挂载与 CAS 落子；未登记的新棋种仍然诚实降级。
 */
export const BOARD_KINDS = Object.freeze(["gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]);

/** 棋盘/牌桌布局：方块棋盘 vs 整宽牌桌（决定挂载容器样式，不参与规则）。 */
export function boardLayout(kind) {
  const k = String(kind || "").trim();
  return k === "uno" || k === "doudizhu" ? "table" : "board";
}

/** 这个棋种在本页能不能真的下（不是「服务端支不支持」）。 */
export function boardSupport(kind) {
  return BOARD_KINDS.includes(String(kind || "").trim());
}

/**
 * 各棋种的座位上下限（与服务端 engine/games 的 PlayerSpec 同口径）。
 * 只用于「还没拿到 chairs 时该画几个座位」和「开局按钮何时可点」的提示，
 * 真正的座次/人数仍由服务端决定。
 */
export const GAME_SEATS = Object.freeze({
  gomoku: Object.freeze({ min: 2, max: 2 }),
  reversi: Object.freeze({ min: 2, max: 2 }),
  chess: Object.freeze({ min: 2, max: 2 }),
  uno: Object.freeze({ min: 2, max: 4 }),
  doudizhu: Object.freeze({ min: 3, max: 3 }),
  aeroplane: Object.freeze({ min: 2, max: 4 }),
});

/** 座位上下限；未知棋种按 2-4 人处理（只影响占位，不影响任何提交）。 */
export function seatBounds(kind) {
  return GAME_SEATS[String(kind || "").trim()] || { min: 2, max: 4 };
}

/**
 * 座位行：按 seat 索引补齐到「至少 min 个、最多 max 个」。
 * 服务端 chairs 可能为空（等待房准备前）或只给已占座位，界面不能因此少画座位。
 */
export function seatLayout(room) {
  const rows = room && Array.isArray(room.seats) ? room.seats : [];
  const bounds = seatBounds(room && room.kind);
  const highest = rows.reduce((max, row) => (Number.isInteger(row.seat) ? Math.max(max, row.seat) : max), -1);
  const target = Math.max(bounds.min, Math.min(bounds.max, Math.max(rows.length, highest + 1)));
  const bySeat = new Map(rows.filter((row) => Number.isInteger(row.seat)).map((row) => [row.seat, row]));
  const out = [];
  for (let seat = 0; seat < target; seat += 1) {
    out.push(bySeat.get(seat) || { seat, occupied: false, ready: false, person: null });
  }
  return out;
}

/** 座位在各自棋种里的叫法：棋类按棋色，牌桌按第几席。 */
const SEAT_LABEL = {
  gomoku: ["黑方", "白方"],
  reversi: ["黑方", "白方"],
  chess: ["白方", "黑方"],
};

export function seatLabel(kind, seat) {
  if (!Number.isInteger(seat) || seat < 0) return "座位";
  const named = SEAT_LABEL[String(kind || "").trim()];
  if (named && named[seat]) return named[seat];
  return `第 ${seat + 1} 席`;
}

/** 整排座位名（在线房间投影用）：没有登记的棋种返回空数组，调用方自行兜底。 */
export function seatLabels(kind) {
  const named = SEAT_LABEL[String(kind || "").trim()];
  return named ? [...named] : [];
}

/**
 * 同一局两个浏览器端看到的座位顺序：从本人座位起环绕一圈。
 * 结构因此完全对称（自己永远在同一个位置），只有座号在镜像。
 * 观战/没有座位时保持服务端顺序（观战不冒充任何一端）。
 */
export function seatsFromViewer(room) {
  const seats = seatLayout(room);
  const you = room && Number.isInteger(room.seat) ? room.seat : null;
  if (you === null || seats.length < 2) return seats;
  const at = seats.findIndex((row) => row.seat === you);
  if (at <= 0) return seats;
  return [...seats.slice(at), ...seats.slice(0, at)];
}

/**
 * 房间帧签名：轮询拿到一帧后先比它，未变化就不重渲染。
 * 只覆盖「一改就得重画」的可见字段；clock/倒计时不参与（由单独的 ticker 改文字）。
 * seq 与 turn.phase 也不参与：它们在没有可见变化的帧里也会变（权威的阶段
 * 推进、deadline 延展、重订阅的同内容快照），留着会让整块舞台 DOM 无意义
 * 重建——画布宿主被搬来搬去、无限循环动画从头播，表现为棋盘「闪动」。
 *
 * Chat is excluded: room chat is an incremental `/online/chat/ws` panel, and
 * `chatSeq` / `chat.length` change on every message. Keeping them in the frame
 * signature rebuilt the whole shell per line. The poll side reconciles
 * `room.chat` through the store by msg_id instead of repainting here.
 */
export function roomFrameKey(room) {
  if (!room || !room.id) return "";
  const seats = (room.seats || []).map((row) => [
    row.seat, row.occupied ? 1 : 0, row.ready ? 1 : 0,
    row.person ? row.person.identity_id : "", row.person ? row.person.avatar_url : "",
    // 昵称/角色也会单独变（改名、本地代下后座位改画 AI）：只比 UID+头像会让
    // 这类帧命中旧签名而不重画座位卡。
    row.person ? row.person.display : "", row.person ? row.person.kind : "",
    row.driver ? row.driver.identity_id : "", row.driver ? row.driver.display : "",
    row.driver ? row.driver.kind : "", row.driver ? row.driver.avatar_url : "",
  ]);
  const turn = room.turn ? [room.turn.seat, room.turn.turnId] : null;
  const roster = (room.participants || []).map((p) => p && p.identity_id);
  const occupants = (room.occupants || []).map((row) => [
    row.identity_id, row.seat, row.ready ? 1 : 0,
    row.profile ? row.profile.identity_id : "",
  ]);
  const notice = room.notice ? [room.notice.code, room.notice.deadline] : null;
  const transfer = room.seatTransfer ? [room.seatTransfer.owner, room.seatTransfer.expectedVersion] : null;
  const takeover = room.takeover ? [room.takeover.seat, room.takeover.expectedChairEpoch] : null;
  return JSON.stringify([
    room.id, room.kind, room.status, room.version, room.viewerRole,
    room.seat, room.chairEpoch, room.host, room.agentDriving ? 1 : 0,
    room.roomVersion, occupants, transfer, takeover, room.takeoverAvailable ? 1 : 0,
    turn, room.outcome, seats, roster, notice,
  ]);
}

/**
 * 单调守卫：同一房间的版本/帧序号回退时丢弃这一帧。
 * 换房（room id 不同）或回到大厅时不算回退，所以只拦「同房、且新帧比已应用帧更旧」的情况。
 *
 * 注意：权威服务重启会从快照恢复内存态，房间 version 可能回落到更早的值，
 * 而 rooms.seq 是持久化自增的、不会倒退。宿主据此判断「重启换权威」并接受该帧
 * （两仓 hub 的 `authorityRestarted` 与 hub 侧同构）；
 * 本函数只做纯粹的单调比较，不处理重启。
 */
export function staleRoomFrame(prev, next) {
  if (!prev || !next || !prev.roomId || prev.roomId !== next.roomId) return false;
  if (next.version < prev.version) return true;
  return next.version === prev.version && next.seq < prev.seq;
}

/** 座位→人：只认 profile 里的结构化身份，绝不从昵称猜角色。
 *
 * 椅子的 `profile` 永远是**当前椅主**（可能是我方配对 AI 自占席）。谁在替这一席
 * 出手属于本地执子状态（`agent_driving`），不写在椅子投影里，也不再用第二个
 * driver profile 顶替椅主名字。
 */
function roomSeats(raw) {
  if (!Array.isArray(raw.chairs)) return null;
  return raw.chairs
    .filter((chair) => chair && typeof chair === "object")
    .map((chair) => ({
      seat: Number.isInteger(chair.seat) ? chair.seat : null,
      occupied: chair.occupied === true,
      ready: chair.ready === true,
      person: chair.profile ? normalizePerson(chair.profile) : null,
      // 公开的「这一席此刻谁在出手」：权威在配对 AI 代下/代打时给出，
      // 只影响显示，不改椅主、席位或权限。
      driver: chair.driver ? normalizePerson(chair.driver) : null,
    }))
    .filter((row) => row.seat !== null);
}

/** 座位是否有人：投影给了 profile 就认人；观战投影按契约匿名（playing 房
 *  的 chairs 不带 profile），此时 occupied 是唯一证据，绝不能渲染成空位。 */
export function seatOccupied(row) {
  return !!row && (row.occupied === true || !!row.person);
}

/**
 * 座位卡上画谁：默认画权威椅主；本机 AI 代下我们这一席时画 AI 的公开资料。
 *
 * 椅子的 `profile` 永远是椅主（代下时可能还是人类），谁在出手属于本地执子
 * 状态。卡面跟着「正在出手的身份」走：`actingAgent` 只由调用方在
 * 「agent_driving 且椅主不是本机 AI」时传入，且只作用于 `seat` 这一席；
 * 传空时退回椅主。`actingAi` 让渲染层收起「你」——这一席此刻是 AI 在执子。
 * `localDriving` 传本机的 `agentDriving`：明确为 false 时，自己这一席不认
 * 尚未被 best-effort 上报清掉的权威 driver，立刻回退椅主，与可落子状态一致。
 */
export function seatCardRow(row, { seat = null, actingAgent = null, localDriving = null } = {}) {
  const occupied = seatOccupied(row);
  const chair = (row && row.person) || null;
  // 权威公开的执子者优先于椅主（对手也能看到 AI 代下）；本机刚切换、权威帧
  // 还没到时，`actingAgent` 只补我们这一席，绝不外溢到对手。
  const mine = seat !== null && row && row.seat === seat;
  const driver = (row && row.driver) && !(mine && localDriving === false) ? row.driver : null;
  const acting = actingAgent && row && seat !== null && row.seat === seat ? actingAgent : null;
  const shown = acting || driver || chair;
  return {
    seat: row ? row.seat : null,
    kind: shown && shown.kind === "agent" ? "ai" : "human",
    name: (shown && shown.display) || (occupied ? `座位 ${row.seat + 1}` : "空位"),
    joined: occupied,
    ready: row ? row.ready === true : false,
    person: shown,
    uid: shown ? shown.identity_id || "" : "",
    actingAi: !!acting || !!(driver && driver.kind === "agent"),
  };
}

/** 服务端 `chat` 帧 → `{events, seq, truncated}`（兼容裸数组与旧 messages 字段）。 */
function normalizeChat(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const events = normalizeEvents(Array.isArray(raw) ? raw : source.events);
  const seq = Number(source.seq);
  return { events, seq: Number.isInteger(seq) && seq >= 0 ? seq : 0, truncated: source.truncated === true };
}

/**
 * `room.notice`：`{code:"turn_reminder"|"turn_final", deadline:<epoch 秒>}`。
 * 只保留认识的码和有限数值；其余一律当没有提醒（不编造倒计时）。
 * 玩家视角专属（服务端只挂给该出手的人）；观战/代下时一律没有。
 */
export function normalizeNotice(raw) {
  if (!raw || typeof raw !== "object") return null;
  const code = String(raw.code || "").trim();
  if (code !== "turn_reminder" && code !== "turn_final") return null;
  const deadline = Number(raw.deadline);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return { code, deadline };
}

/**
 * 回合提醒的人话（Nori 版）：deadline 是服务端秒级时间戳，
 * `nowMs` 用本地毫秒时钟折算剩余秒数。
 */
export function noticeTextNori(notice, nowMs = Date.now()) {
  if (!notice) return "";
  const left = Math.max(0, Math.round(notice.deadline - nowMs / 1000));
  const label = notice.code === "turn_final" ? "最后一次提醒" : "回合提醒";
  return left > 0 ? `${label} · 还剩 ${left} 秒` : `${label} · 时间到了`;
}

/**
 * 回合提醒文案（Kira 版）：`turn_reminder` 先提醒，`turn_final` 说最后几秒。
 * `remaining` 由页面按本地时钟算（服务端 deadline 是权威的秒级时间戳）。
 */
export function noticeTextKira(notice, { remaining = null, mine = false } = {}) {
  if (!notice || !notice.code) return "";
  const secs = Number.isFinite(remaining) ? Math.max(0, Math.round(remaining)) : null;
  if (!mine) return "";
  if (notice.code === "turn_final") {
    return secs === null ? "这一手快到时限了，尽快落子" : `这一手只剩 ${secs} 秒`;
  }
  return secs === null ? "轮到你行动，请注意时限" : `轮到你行动 · 还有 ${secs} 秒`;
}

/** 观战席的说明：读记录/聊天、能发言，但不能落子。 */
export const SPECTATE_NOTE = "正在观战：可以看记录和聊天，也能发言，但不能落子。";

/** 观战/公开视图绝不能出现的字段（服务端投影已剥离，这里再兜一层）。 */
const PRIVATE_VIEW_KEYS = Object.freeze([
  "hand", "hands", "drawn", "legal", "legalBids", "hints", "canPass", "myTurn", "choices", "you",
]);

/** 公开视图消毒：只删私有字段，其余原样保留（不解释牌面）。 */
export function publicGameView(view) {
  if (!view || typeof view !== "object" || Array.isArray(view)) return view;
  const out = { ...view };
  for (const key of PRIVATE_VIEW_KEYS) delete out[key];
  return out;
}

/**
 * 房间视图。服务端 `room.state` 投影：
 * `{room_id, kind?, status, seq, version, viewer_role, host_identity, seat,
 *   chair_epoch, chairs[{seat,occupied,ready,profile}], turn{seat,turn_id,deadline,phase?},
 *   outcome{winners,reason?}, view, notice?, chat{seq,events,truncated}}`。
 * - `chairs` 里的空位不编造名字；
 * - `view` 原样带下去给棋盘渲染，不做二次解释；
 * - 只保留「落子需要的 CAS 三件套」：version / chair_epoch / turn.turn_id；
 * - `host` 来自服务端权威的 host_identity（等待房还没椅子时，这是「我在房里」的唯一证据）；
 * - `agentDriving` 是**本安装的本地执子状态**（`agent_driving`），不是权威授权位：
 *   它只决定主 AI 会不会自动出手，绝不阻止玩家本人手动提交；
 * - 聊天带 `chat` / `chatSeq` / `chatTruncated`（seq 是房间总序号，events 是保留窗口）。
 */
export function normalizeRoom(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.room_id || raw.id || "").trim();
  const seats = roomSeats(raw);
  const participants = normalizeRoster(seats ? seats.map((row) => row.person) : raw.participants || raw.players);
  const chat = normalizeChat(raw.chat || raw.messages);
  const view = raw.view && typeof raw.view === "object" ? raw.view : null;
  const roomVersion = Number.isInteger(raw.room_version) && raw.room_version >= 0
    ? raw.room_version : null;
  const occupants = normalizeOccupants(raw.occupants);
  if (!id && !participants.length && !occupants.length && !chat.events.length && !raw.title && !raw.kind) return null;

  const turn = raw.turn && typeof raw.turn === "object" ? raw.turn : null;
  const outcome = raw.outcome && typeof raw.outcome === "object" ? raw.outcome : null;
  // 本地主 AI 是否在替本安装执子（插件本地状态）。缺席=不自动出手。
  const agentDriving = raw.agent_driving === true;
  return {
    id,
    title: String(raw.title || raw.name || "").trim(),
    // 等待房的服务端投影没有 kind：能从大厅卡片/view 补最好，补不到时保持空。
    kind: String(raw.kind || (view && view.kind) || "").trim(),
    status: String(raw.status || "").trim(),
    seat: Number.isInteger(raw.seat) ? raw.seat : null,
    viewerRole: raw.viewer_role === "player" ? "player" : "spectator",
    // 成员资格：服务端明确给了才采信；没给时由等待房判定自己推。
    member: raw.member === true,
    // 房主：room.state 里的 host_identity 是权威值（大厅卡片可能已经消失）。
    host: String(raw.host_identity || "").trim(),
    // Waiting-room authority fields. `roomVersion` is the waiting CAS generation,
    // never the match version; seatTransfer.expectedVersion stays out of commands.
    roomVersion,
    occupants,
    seatTransfer: normalizeSeatTransfer(raw.seat_transfer, roomVersion),
    // Final playing-spectator contract: positive authority/host hint only.
    // Never infer this from room phase, waiting transfer, or local defaults.
    takeoverAvailable: raw.takeover_available === true,
    takeover: normalizeTakeoverPreview(raw.takeover || raw.takeover_preview),
    agentDriving,
    // frame 序号：服务端每推一帧递增（可能重置），浏览器侧用它做单调守卫。
    seq: Number.isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0,
    version: Number.isInteger(raw.version) ? raw.version : 0,
    chairEpoch: Number.isInteger(raw.chair_epoch) ? raw.chair_epoch : null,
    turn: turn && Number.isInteger(turn.seat) && Number.isInteger(turn.turn_id)
      ? {
          seat: turn.seat,
          turnId: turn.turn_id,
          deadline: typeof turn.deadline === "number" ? turn.deadline : null,
          phase: typeof turn.phase === "string" ? turn.phase : "",
        }
      : null,
    outcome: outcome && Array.isArray(outcome.winners)
      ? { winners: outcome.winners.filter((s) => Number.isInteger(s)), reason: String(outcome.reason || "") }
      : null,
    notice: normalizeNotice(raw.notice),
    view,
    seats: seats || [],
    participants,
    chat: chat.events,
    chatSeq: chat.seq,
    chatTruncated: chat.truncated,
  };
}

/** 我这把椅子（没坐下就 null）：只按 seat 索引找，不按名字。 */
export function mySeat(room) {
  if (!room || room.seat === null || room.seat === undefined) return null;
  return room.seats.find((row) => row.seat === room.seat) || null;
}

/** 当前是否轮到我落子（座位、回合同口径，不掺昵称）。 */
export function myTurn(room) {
  return !!(room && room.status === "playing" && room.viewerRole === "player"
    && room.seat !== null && room.turn && room.turn.seat === room.seat);
}

/**
 * 现在能不能由「人」操作：只看轮到我。
 *
 * 主 AI 代下/代打时人类不落子/不出牌（与本地对局一致）：先停掉代下，或从
 * AI 手里接管席位，才能自己出手。`agentDriving` 是本地执子状态，权威仍复核。
 */
export function humanTurn(room) {
  return myTurn(room) && !(room && room.agentDriving === true);
}

/** 会话是否已结束（终局/离场都算；用于关掉棋盘交互）。 */
export function roomOver(room) {
  return !!(room && (room.status === "settled" || room.status === "archived"
    || room.status === "abandoned" || room.outcome));
}

/** 可以切换本安装的执子状态：对局中、我是玩家、有席（命令只带房间号，不带 CAS）。 */
export function canSetAgentDriving(room) {
  return !!(room && room.status === "playing" && room.viewerRole === "player"
    && room.seat !== null);
}

/** 可以替 AI 接管：这间房是我的 AI 的、它坐着、我只是观战（服务端仍复核 allow_takeover）。 */
export function canTakeover(room, agentRoom) {
  return !!(room && agentRoom && room.status === "playing" && room.viewerRole === "spectator"
    && room.id === agentRoom.id && agentRoom.owned === true);
}

/** 人齐且都准备了，房主才能开局（Nori 判据；服务端仍会再校验一次）。 */
export function canStartNori(room) {
  if (!room || room.status !== "waiting") return false;
  const seated = room.seats.filter((row) => row.occupied && row.person);
  return seated.length >= 2 && seated.length === room.seats.filter((row) => row.occupied).length
    && seated.every((row) => row.ready);
}

/**
 * 人齐且都准备了，房主才能开局（Kira 判据；服务端仍会再校验一次）。
 * 座位数不够（如斗地主 3 人只坐了 2 人）时不给开局入口；
 * 上限/人数仍由服务端复核，这里只决定按钮是否可点。
 */
export function canStartKira(room) {
  if (!room || room.status !== "waiting") return false;
  const rows = room.seats.filter((row) => row.seat !== null);
  const need = Math.max(2, seatBounds(room.kind).min);
  if (rows.length < need) return false;
  const seated = rows.filter((row) => row.occupied);
  return seated.length === rows.length && seated.every((row) => row.person && row.ready);
}

/**
 * 观战/成员判定（Nori 版）。服务端 `room.state` 在「已加入但还没准备」时
 * **没有椅子**，投影出来与纯观战同形（seat=null、viewer_role=spectator）；
 * 因此 `member` 必须由调用方给出（本会话受理记录 / room.host_identity），
 * 这里只负责把它和投影合成一个统一形态，绝不靠昵称或角色猜。
 */
export function seatState(room, { member = false } = {}) {
  const seat = mySeat(room);
  if (!room) return { seated: false, member: false, canReady: false, seat: null, row: null };
  return {
    seated: !!seat,
    member: !!seat || !!member,
    // 准备只对「在房里的人」开放：已坐下，或确认加入过（含房主）
    canReady: room.status === "waiting" && (!!seat || !!member),
    seat: room.seat,
    row: seat,
  };
}

/**
 * 等待房里的入席状态（Nori 版；权威顺序：create/join 先写成员资格，
 * 第一次 ready 才绑椅子）。`row` 是我的椅子行（未坐下为 null）。
 *
 * 四条成员依据，缺一不可为观战者开口：
 * 1. 投影里有我的椅子（最权威）；
 * 2. `room.host === myId`：房主必然是成员（服务端 host_identity 是权威值）；
 * 3. 服务端明确给了 `member: true`；
 * 4. 本会话 create/join 已被受理（`admitted`，刷新页面后失效）。
 */
export function waitingReadinessNori(room, { myId = "", admitted = false } = {}) {
  if (!room || room.status !== "waiting") return null;
  const seat = mySeat(room);
  if (seat) return { seated: true, ready: seat.ready === true, member: true, row: seat };
  // Authoritative occupants prove membership before the first chair is bound.
  const occupant = (room.occupants || []).find((row) => row.identity_id === myId);
  if (occupant) {
    return {
      seated: occupant.seat !== null,
      ready: occupant.ready === true,
      member: true,
      row: occupant.seat === null ? null : { seat: occupant.seat, occupied: true, ready: occupant.ready, person: occupant.profile },
    };
  }
  const host = !!(myId && room.host && room.host === myId);
  return {
    seated: false,
    ready: false,
    member: host || room.member === true || admitted === true,
    row: null,
  };
}

/**
 * 等待房里「我」的入席状态（Kira 版；不带 row 字段）。
 *
 * 权威服务端的顺序是：`room.create` / `room.join` 只写 occupancy（成员资格），
 * 第一次 `room.ready` 才 `_bind` 一把椅子。所以等待房在准备之前会这样投影：
 * `viewer_role: "spectator"`、`seat: null`、`chairs: []` —— 成员和旁观者长得一样。
 *
 * 因此「能否点准备」不能只看 mySeat，必须区分「已受理的成员」和「旁观者」：
 * 1. 有椅子 → 成员（最权威）；
 * 2. `host_identity` 是我 → 房主必然是成员；
 * 3. 服务端明确给了 `member: true` → 成员（后端补字段时直接采信）；
 * 4. 本会话亲手 create/join 且已受理（`admitted`）→ 成员。
 * 旁观者这四条都不成立，所以永远拿不到准备入口。
 * 正在观战（`spectating`）时就算服务端投影里带了 member 也不能准备：
 * 观战不能落子，但可以看记录、聊天和发言；准备按钮会变成一句诚实说明。
 *
 * @param {object|null} room 归一后的房间
 * @param {{myId?: string, admitted?: boolean, spectating?: boolean}} opts
 * @returns {{seated: boolean, ready: boolean, member: boolean}|null} 非等待房返回 null
 */
export function waitingReadinessKira(room, { myId = "", admitted = false, spectating = false } = {}) {
  if (!room || room.status !== "waiting") return null;
  if (spectating) return { seated: false, ready: false, member: false };
  const seat = mySeat(room);
  if (seat) return { seated: true, ready: seat.ready === true, member: true };
  // Authoritative occupant rows are the membership proof before chair binding.
  const occupant = (room.occupants || []).find((row) => row.identity_id === myId);
  if (occupant) {
    return { seated: occupant.seat !== null, ready: occupant.ready === true, member: true };
  }
  const host = !!(myId && room.host && room.host === myId);
  return {
    seated: false,
    ready: false,
    member: host || room.member === true || admitted === true,
  };
}

/**
 * room.state 投影 → 现有游戏渲染器消费的 MatchView 形状（两仓共用）。
 *
 * 只做**结构搬运**，不推导规则、不补私有字段：
 * - `view` 原样透传（服务端已按座位投影，含本人合法手/手牌，不含对手私有信息）；
 * - `me` 用座位号；`seats` 由 chairs 的公开 profile 拼，座位名不猜；
 * - `status.waitingOn` 取服务端 turn.seat，不按昵称/角色推断；
 * - 观战（seat=null）不伪造 `you`；
 * - `chat` 是归一后的聊天事件行（`normalizeEvents`，含 P2 的 `media`），
 *   `chatSeq` / `chatTruncated` 一并带下去给聊天面板做游标与「更早」提示；
 * - `log` / `logNext` / `logTruncated` 是走子日志（`movesToLog()` 行、下一次
 *   `room.move.history` 的 since、截断旗标）：**显式传入或写回房间投影均可**，
 *   两种存放方式都对。`normalizeRoom` 每帧重建房间对象，靠写回传递的调用方
 *   需自行处理帧间丢失（页级累积与 best-effort 写回都是合法取舍）；缺席就是空日志。
 *
 * 这样单机 `match.js` 与在线房间共用同一批 games/* 模块，Kira 也能直接复用。
 */
export function roomToMatchView(room) {
  if (!room) return null;
  const seats = room.seats.map((row) => ({
    kind: row.person && row.person.kind === "agent" ? "ai" : "human",
    name: row.person ? row.person.display : `座位 ${row.seat + 1}`,
    joined: seatOccupied(row),
    ready: row.ready,
  }));
  return {
    id: room.id,
    kind: room.kind,
    version: room.version,
    me: room.seat === null ? null : room.seat,
    seats,
    // 棋色座位名必须跟引擎同序（国际象棋 seat0 是白方）：缺省时 mode.js 的
    // 兜底按黑方在前，会把在线象棋座位卡的黑白标贴反。
    labels: seatLabels(room.kind),
    mode_options: {},
    supports_levels: false,
    status: {
      waitingOn: room.turn ? [room.turn.seat] : [],
      outcome: room.outcome ? { winners: [...room.outcome.winners], text: "" } : null,
      resultText: "",
    },
    view: room.view,
    spectator: room.viewerRole !== "player",
    chat: Array.isArray(room.chat) ? room.chat : [],
    chatSeq: Number.isInteger(room.chatSeq) ? room.chatSeq : 0,
    chatTruncated: room.chatTruncated === true,
    log: Array.isArray(room.log) ? room.log : [],
    logNext: Number.isInteger(room.logNext) && room.logNext >= 0 ? room.logNext : 0,
    logTruncated: room.logTruncated === true,
  };
}

/**
 * 交给本机渲染器（games/<kind>/）的 match 形状（Kira 版）。
 *
 * 渲染器只读这几样：`view`（服务端局面）、`me`（座位号，观战为 -1）、
 * `seats`（按座位索引的名字/角色，牌桌用来称呼对手）、`labels`（飞行棋兜底名）。
 * 这里是「服务端投影 → 渲染器」唯一的转换点，不在页面里按棋种分叉。
 *
 * @deprecated 与 `roomToMatchView` 重复。两个 hub 迁移到同一渲染层后只留
 *   `roomToMatchView`（观战用 `me === null`，Kira 侧再按需折成 -1）。
 *   为免打断调用方，导出与返回值保持原样，等迁移完成由统一收尾删除；新代码别再用。
 */
export function rendererMatch(room) {
  const seats = seatLayout(room);
  return {
    id: room.id,
    kind: room.kind,
    version: room.version,
    status: room.status,
    me: room.seat === null ? -1 : room.seat,
    view: room.view,
    seats: seats.map((row) => ({
      seat: row.seat,
      kind: row.person ? row.person.kind : "",
      name: row.person ? row.person.display : "",
    })),
    labels: seats.map((row) => (row.person ? row.person.display : "")),
    turn: room.turn,
  };
}

/**
 * 落子/出牌请求体（Nori 版，fail-closed CAS）：一个字段不全就不发。
 * 服务端仍是唯一裁判（座位归属、回合、版本、epoch 都在服务端复核）。
 *
 * @returns {{payload?: object, error?: string}}
 */
export function actionPayload(room, move) {
  const text = String(move == null ? "" : move).trim();
  if (!text) return { error: "empty_move" };
  if (!room || room.status !== "playing") return { error: "not_playing" };
  if (room.viewerRole !== "player" || room.seat === null) return { error: "not_seated" };
  if (!room.turn || room.turn.seat !== room.seat) return { error: "not_your_turn" };
  if (room.chairEpoch === null) return { error: "no_epoch" };
  return {
    payload: {
      seat: room.seat,
      action: { type: "move", move: text },
      turn_id: room.turn.turnId,
      expected_version: room.version,
      expected_chair_epoch: room.chairEpoch,
    },
  };
}

/**
 * `room.action` 的请求体（Kira 版）：只从服务端快照读 CAS，绝不自算。
 *
 * 服务端 `command(..., own_agent_move=True)` 会逐项核对 `seat` /
 * `turn_id` / `expected_version` / `expected_chair_epoch`，任何一项对不上
 * 就回 `stale_turn`。因此这里不做「尽力而为」：快照缺哪一项就返回 null，
 * 调用方必须诚实地不提交（而不是发一个必定被拒的请求）。
 *
 * @param {object|null} room 归一后的房间
 * @param {{type?: string, move?: string}} action 渲染器给出的动作
 * @returns {object|null} 可直接作为 payload 的对象
 */
export function roomActionPayload(room, action) {
  if (!room || room.seat === null || room.chairEpoch === null) return null;
  if (!room.turn || !Number.isInteger(room.turn.turnId)) return null;
  const type = String((action && action.type) || "move").trim();
  if (!type) return null;
  const move = action && action.move;
  const text = typeof move === "string" ? move.trim() : "";
  // 渲染器给的是「一步棋/一张牌/一次掷骰」：move 为空的 move 动作没有意义
  if (type === "move" && !text) return null;
  const body = { seat: room.seat, action: { type } };
  if (text) body.action.move = text;
  body.turn_id = room.turn.turnId;
  body.expected_version = room.version;
  body.expected_chair_epoch = room.chairEpoch;
  return body;
}

/**
 * 头像地址白名单。
 *
 * 服务端下发的 avatar_url 是**大厅/在线服务器**上的根路径
 * （`/v1/avatars/{uid}/{sha256}`），不是插件站点的资源；所以根路径按
 * `baseUrl` 解析，只有解析出来的 origin 属于「本插件站点」或「当前大厅
 * 服务器」时才允许加载，其余（外部域名、data:、协议相对、带凭据）一律
 * 返回空串让调用方走兜底 —— 不给外部主机留下请求痕迹。
 *
 * @param {string} raw 服务端给的 avatar_url
 * @param {{origin?: string, baseUrl?: string}} opts origin=本页 origin
 */
export function safeAvatarUrl(raw, opts = {}) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return "";
  if (text.startsWith("//")) return "";
  if (/^(data|javascript|vbscript|blob|file):/i.test(text)) return "";

  const parse = (value) => {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:" ? url : null;
    } catch {
      return null;
    }
  };
  const page = parse(opts.origin);
  const server = parse(opts.baseUrl);

  let resolved;
  if (text.startsWith("/")) {
    const anchor = server || page;
    if (!anchor) return "";
    try {
      resolved = new URL(text, anchor);
    } catch {
      return "";
    }
  } else {
    const anchor = page || server;
    if (!anchor) return "";
    try {
      resolved = new URL(text, anchor);
    } catch {
      return "";
    }
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return "";
  if (resolved.username || resolved.password) return "";
  if (!resolved.pathname || resolved.pathname === "/") return "";
  const trusted = [page, server].some((anchor) => anchor && resolved.origin === anchor.origin);
  if (!trusted) return "";
  // 查询串里可能有令牌：头像只用 origin + path。
  return `${resolved.origin}${resolved.pathname}`;
}

/**
 * 兜底头像：颜色按 UID（identity_id）定，字取昵称首字，同一人每次登录长得一样。
 * 没有 UID 时退回昵称当种子，保证永远有东西可画。
 */
export function avatarFallback(uid, display = "") {
  const seed = String(uid == null ? "" : uid).trim() || String(display || "").trim() || "?";
  const hash = hash32(seed);
  return {
    initial: firstCharacter(display || seed),
    hue: hash % 360,
    lightness: 44 + ((hash >>> 9) % 3) * 5,
  };
}

/** 命令帧：只带服务端认识的四个键，rid 由调用方给（幂等键）。 */
export function commandFrame({ type, room, payload, rid } = {}) {
  const frame = { type: String(type || "").trim() };
  if (room) frame.room = String(room).trim();
  if (payload && typeof payload === "object") frame.payload = payload;
  if (rid) frame.rid = String(rid);
  return frame;
}

/** 客户端幂等键：短、够随机、不含任何凭据。 */
export function newRid(now = Date.now(), random = Math.random) {
  const tail = Math.floor(random() * 0xffffff).toString(36).padStart(4, "0").slice(-4);
  return `c-${Number(now).toString(36)}-${tail}`;
}

/** 服务端房间号：16 位小写 base32（`[a-z2-7]`，与 online.py 的 `_ROOM` 同口径）。 */
export function validRoomId(value) {
  return /^[a-z2-7]{16}$/.test(String(value == null ? "" : value).trim());
}

/** 房间号看起来是否像服务端会接受的形状（不是授权，只防手滑/粘贴错）。 */
export function looksLikeRoomId(value) {
  return typeof value === "string" && /^[a-z2-7]{16}$/.test(value.trim());
}

/** AI 控制帧（Nori 版）：create 不带 room；其余必须 16 位房间号；rid 可选。 */
export function agentControlFrame({ op, room = "", payload = {}, rid } = {}) {
  const action = String(op || "").trim();
  if (!["create", "join", "ready", "start", "leave"].includes(action)) {
    return { error: "online_agent_create" };
  }
  const body = { op: action };
  if (action !== "create") {
    if (!validRoomId(room)) return { error: "online_agent_join" };
    body.room = String(room).trim();
  }
  // 浏览器只说「做什么」：座位号、chair_epoch、身份由宿主持有，绝不从这里发。
  body.payload = agentControlPayload(action, payload);
  if (rid) body.rid = String(rid);
  return { body };
}

/**
 * 每个 op 允许的 payload 键（与后端 `_agent_control_request` 同一张表）。
 * 其余键一律丢掉：seat/chair_epoch/uid/kind 之类不从这里上行。
 */
export function agentControlPayload(op, payload = {}) {
  const source = payload && typeof payload === "object" ? payload : {};
  if (op === "create") {
    const out = { kind: String(source.kind || "").trim() };
    if (source.visibility === "unlisted") out.visibility = "unlisted";
    return out;
  }
  if (op === "ready") return { ready: source.ready === true };
  if (op === "start") {
    const out = { mode: "casual" };
    if (source.mode === "ranked") out.mode = "ranked";
    return out;
  }
  return {};
}

/**
 * 本机 AI 控制端点的请求体（Kira 版）：`{op, room?, payload, rid?}`。
 *
 * 与浏览器无关的部分（房间号、座位、凭据）一律不拼：`create` 只带 kind、
 * 其余只带服务端会校验的开关。非法组合在本地就拒绝，不发注定失败的请求。
 */
export const AGENT_CONTROL_OPS = Object.freeze(["create", "join", "ready", "start", "leave"]);

export function agentControlBody(op, { room = "", kind = "", visibility = "", payload } = {}) {
  const verb = String(op || "").trim();
  if (!AGENT_CONTROL_OPS.includes(verb)) return null;
  if (verb === "create") {
    const game = String(kind || "").trim();
    if (!game) return null;
    // create 只带 kind，可见性按服务端默认（public）；unlisted 是可选项
    const body = { op: verb, payload: { kind: game } };
    if (visibility === "unlisted") body.payload.visibility = "unlisted";
    return body;
  }
  const id = String(room || "").trim();
  // join/leave/ready/start 都要一个服务端认得的房间号（create 反而不能带 room）
  if (!looksLikeRoomId(id)) return null;
  const body = { op: verb, room: id, payload: {} };
  if (verb === "ready") {
    // 服务端要求 payload.keys() == {"ready"} 且必须是布尔
    if (!payload || typeof payload.ready !== "boolean") return null;
    body.payload = { ready: payload.ready };
  } else if (verb === "start") {
    // 只允许这几个键；其余由服务端取默认值
    const src = payload && typeof payload === "object" ? payload : {};
    const picked = {};
    if (src.mode === "casual" || src.mode === "ranked") picked.mode = src.mode;
    if (["bot", "forfeit", "pause"].includes(src.timeout_policy)) picked.timeout_policy = src.timeout_policy;
    if (Number.isInteger(src.turn_seconds) && src.turn_seconds > 0) picked.turn_seconds = src.turn_seconds;
    if (typeof src.allow_takeover === "boolean") picked.allow_takeover = src.allow_takeover;
    body.payload = picked;
  }
  // join / leave 服务端要求空 payload
  return body;
}

/** 每个公开命令允许的 payload 键（浏览器不送身份/座位/头像等字段）。 */
export function publicCommandPayload(type, payload = {}) {
  const source = payload && typeof payload === "object" ? payload : {};
  // 本地执子开关：只发一个布尔；房间号走命令外层，绝不转发给权威。
  if (type === "room.control") return { agent_driving: source.agent_driving === true };
  // 只订阅 driver：载荷必须为空。
  if (type === "room.subscribe") return {};
  if (type === "room.chat.history" || type === "room.move.history") {
    // 只接受真正的整数（后端 type(since) is int）：字符串/小数一律回 0。
    // 聊天回补与走子日志共用同一个排他游标口径。
    const since = source.since;
    return { since: Number.isInteger(since) && since >= 0 ? since : 0 };
  }
  return {};
}

/** 两页聊天按 seq 合并（Nori 版；同一 seq 以后到的为准，保持时间顺序）。 */
export function mergeChatPages(current, incoming) {
  const bySeq = new Map();
  const order = [];
  const add = (line) => {
    const key = line && Number.isInteger(line.seq) ? `s:${line.seq}` : `k:${line && line.key}`;
    if (!bySeq.has(key)) order.push(key);
    bySeq.set(key, line);
  };
  for (const line of Array.isArray(current) ? current : []) add(line);
  for (const line of Array.isArray(incoming) ? incoming : []) add(line);
  return order.map((key) => bySeq.get(key)).filter(Boolean).sort((a, b) => {
    const sa = Number.isInteger(a.seq) ? a.seq : Infinity;
    const sb = Number.isInteger(b.seq) ? b.seq : Infinity;
    return sa - sb;
  });
}

/** 更早的聊天是否可能被服务端截断（seq 是房间总序号，events 是保留窗口）。 */
export function chatHasEarlier(room) {
  if (!room || !room.chat || !room.chat.length) return false;
  return room.chatTruncated || (room.chatSeq > 0 && room.chatSeq > room.chat.length);
}

/**
 * 合并聊天页（Kira 版）：服务端实时投影只带最近一段，回填页带完整历史。
 * 按 key 去重、有 seq 的按 seq 排序（同 seq 再按 key，保证稳定），
 * 没有 seq 的旧行保持原有相对顺序排在后面。
 */
export function mergeChatEvents(...lists) {
  const rows = [];
  const seen = new Set();
  for (const list of lists) {
    for (const row of Array.isArray(list) ? list : []) {
      if (!row || typeof row !== "object") continue;
      const key = String(row.key == null ? "" : row.key);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  const numbered = rows.filter((row) => Number.isInteger(row.seq));
  const rest = rows.filter((row) => !Number.isInteger(row.seq));
  numbered.sort((a, b) => (a.seq === b.seq ? String(a.key).localeCompare(String(b.key)) : a.seq - b.seq));
  return [...numbered, ...rest];
}

/**
 * `GET /online` 的能力提示（两仓同形）：后端没说时返回 null（未知，界面按「先试一次」处理）。
 *
 * `moves` 是走子日志回补（`room.move.history`）的能力位：旧服务端没有这一位，
 * 于是保持 null；宿主在第一次失败后 `markUnsupported("moves")` 优雅降级。
 */
export function normalizeCapabilities(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const flag = (key) => (src[key] === true ? true : src[key] === false ? false : null);
  return {
    agentControl: flag("agent_control"),
    spectate: flag("spectate"),
    takeover: flag("takeover"),
    chatHistory: flag("chat_history"),
    moves: flag("moves"),
    notice: flag("notice"),
  };
}

/** 服务端 `agent_room`：只有安全标量，多余字段一律不下传。
 * 它是「提示」，不是授权：开局/入席仍由服务端复核。`agent_driving` 是本安装的
 * 本地执子状态（同一字段也出现在人类自己的 room 视图上）。 */
export function normalizeAgentRoom(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  return {
    id,
    kind: String(raw.kind || "").trim(),
    status: String(raw.status || "").trim(),
    owned: raw.owned === true,
    ready: raw.ready === true,
    canStart: raw.can_start === true,
    agentDriving: raw.agent_driving === true,
  };
}

/**
 * 观战视图：服务端 `spectator_room` 已是公开投影，这里只做**必要降权**：
 * 座位/代次归零、拿掉只属于该玩家的回合提醒、私有棋类字段剥离。
 * 聊天与房主身份属于公开可见范围，照常保留（观战能看记录、能发言）。
 */
export function normalizeSpectatorRoom(raw) {
  const room = normalizeRoom(raw);
  if (!room) return null;
  return {
    ...room,
    viewerRole: "spectator",
    seat: null,
    chairEpoch: null,
    member: false,
    // 观战者不替任何人执子：本地执子开关只属于该席玩家。
    agentDriving: false,
    notice: null,
    // 最终 wire：观战信封可有 takeover 预览；插件也可能把它归成 takeover_available。
    // 两者都是服务端的肯定提示，字符串 "true" 之类仍不采信。
    takeoverAvailable: room.takeoverAvailable === true || !!room.takeover,
    view: publicGameView(room.view),
    spectator: true,
  };
}

/**
 * `GET /online` 的防御性归一（Nori 版）：后端旧版本/字段缺失都不该让落地页报错。
 * `writable === false` 是只读部署；`connected` 才是真的连上了。
 * 额外字段（都可缺席）：
 * - `agent_room`：自己的 AI 队友那间房的六个安全标量（不是权威房间数据）；
 * - `spectator_room`：正在观战的公开投影（已强制降权）；
 * - `capabilities`：后端显式声明的能力；缺席时界面按「先试一次」处理。
 */
export function normalizeOnlineStateNori(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  const connected = data.connected === true;
  const writable = data.writable !== false;
  const capabilities = normalizeCapabilities(data.capabilities);
  const agentRoom = normalizeAgentRoom(data.agent_room);
  const lobby = connected || data.lobby ? normalizeLobby(data.lobby) : null;
  const room = normalizeRoom(data.room);
  // 等待房的服务端投影没有 kind：从公开大厅卡片补
  if (room && !room.kind && lobby) {
    const card = lobby.rooms.find((item) => item.id === room.id);
    if (card && card.kind) room.kind = card.kind;
  }
  if (Object.prototype.hasOwnProperty.call(data, "agent_room") && capabilities.agentControl === null) {
    capabilities.agentControl = true;
  }
  if (Object.prototype.hasOwnProperty.call(data, "spectator_room") && capabilities.spectate === null) {
    capabilities.spectate = true;
  }
  return {
    configured: data.configured === true,
    connected,
    writable,
    // `active` 是连接任务已启动（可能正在重连）；`connected` 只是已就绪。
    // 两者都不代表「已保存凭据」——那是 configured。
    active: data.active === true,
    // 启动时自动登录是「已保存凭据」的偏好，不是当前连接状态：临时离线时它仍然为真。
    // 旧后端没有这个字段时按 false 处理（不在启动时隐式联网）。
    autoLogin: data.auto_login === true,
    // Host plugin allows non-loopback http (online_allow_http). Present before login;
    // it only relaxes the URL input, the server still validates the connection.
    allowHttp: data.allow_http === true,
    base_url: redactServerUrl(data.base_url || ""),
    profiles: normalizeProfiles(data.profiles),
    lobby,
    room,
    agentRoom,
    spectatorRoom: normalizeSpectatorRoom(data.spectator_room),
    capabilities,
    // 本安装已在哪些活跃房间占席（只用于隐藏另一身份的「加入」入口，不是权限依据）。
    installationSeatedRooms: Array.isArray(data.installation_seated_rooms)
      ? data.installation_seated_rooms.filter((id) => typeof id === "string" && id).slice(0, 32)
      : [],
  };
}

/**
 * 固定服务器地址（Kira 版）：宿主可以把在线服务器写死在插件配置里，页面只收令牌。
 * 兼容 `server_url` / `fixed_url` / `fixed_server` 三个键；都没有时返回空串，
 * 页面回退成可编辑的地址输入框（也方便本地联调）。
 */
export function fixedServerUrl(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  for (const key of ["server_url", "fixed_url", "fixed_server"]) {
    const url = redactServerUrl(data[key]);
    if (url) return url;
  }
  return "";
}

/**
 * `GET /online` 的防御性归一（Kira 版）：后端旧版本/字段缺失都不该让落地页报错。
 * `writable === false` 是只读部署；`connected` 才是真的连上了。
 * `server_url` 是宿主固定配置的服务器地址（只用于展示/登录，不是凭据）。
 * `agent_room` 是宿主 AI 队友自己那间房的安全标量（没有权威房间数据），
 * 并带本安装的本地执子状态 `agent_driving`；
 * 观战是独立的公开投影（spectator_room），绝不混进 room，避免把观战当成自己的座位；
 * 它统一走 `normalizeSpectatorRoom`：座位/代次/成员/回合提醒强制降权，聊天与房主身份
 * 照常保留（观战读记录、聊天、发言）；view 再剥一层私有字段（服务端投影已经剥过，
 * 这里只是兜底，公开盘面原样留给棋盘渲染）。
 */
export function normalizeOnlineStateKira(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  const connected = data.connected === true;
  const writable = data.writable !== false;
  return {
    configured: data.configured === true,
    connected,
    writable,
    // 与 Nori 同口径：active=连接任务已启动，connected=已就绪。
    active: data.active === true,
    // 与 Nori 同口径：只归一已存凭据的启动偏好，旧后端缺席按 false。
    autoLogin: data.auto_login === true,
    // Same as Nori: the host plugin allows non-loopback http, available before login.
    allowHttp: data.allow_http === true,
    base_url: redactServerUrl(data.base_url || ""),
    server_url: fixedServerUrl(data),
    profiles: normalizeProfiles(data.profiles),
    lobby: connected || data.lobby ? normalizeLobby(data.lobby) : null,
    room: normalizeRoom(data.room),
    spectatorRoom: normalizeSpectatorRoom(data.spectator_room),
    agentRoom: normalizeAgentRoom(data.agent_room),
    // 本安装已占席的活跃房间：UI 只拿来收起另一身份的入口。
    installationSeatedRooms: Array.isArray(data.installation_seated_rooms)
      ? data.installation_seated_rooms.filter((id) => typeof id === "string" && id).slice(0, 32)
      : [],
  };
}

/** 大厅：花名册 / 房间 / 聊天事件；`null` 表示还没订阅到。 */
export function normalizeLobby(raw) {
  if (!raw || typeof raw !== "object") return null;
  const roster = normalizeRoster(raw.roster || raw.online);
  const rooms = normalizeRooms(raw.rooms);
  const events = normalizeEvents(raw.events || raw.chat);
  return { roster, rooms, events };
}

/** 由状态数据决定顶部该显示哪一档（界面唯一的状态判据）。 */
export function resolveState(data, current = "idle") {
  if (!data) return current === "bad" ? "bad" : "idle";
  if (!data.writable) return "readonly";
  if (current === "busy" || current === "bad") return current;
  return data.connected ? "ok" : "idle";
}

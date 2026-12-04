/* shared/online-core.js — 在线大厅纯逻辑层入口（Kira 专用外壳）。
 *
 * 实现已收敛到本目录的 online.js（与 Nori 侧逐字节相同，
 * 由 gamehub-server 的 engine_sync_check.py --compare 守卫）。
 * 这里保留原来的历史名字（errorCopy / canStart / waitingReadiness / noticeText），
 * normalizeOnlineState 也保留 Kira 的历史入口（直接走共享归一）。
 *
 * 在线聊天正文已不再走 `/online` 快照：大厅/房间聊天由 `../chat-live.js`
 * 读本地历史 + WS 增量；`normalizeLobbyEvents` 与大厅事件覆盖已删除。
 *
 * 附件地址/节点构建器从 ../lobby-media.js 转出，页面只记一个版本号。
 * online-hub.js 与既有测试的 import 路径和语义都不变。
 */

import { normalizeOnlineStateKira } from "./online.js?v=k44";

export * from "./online.js?v=k44";

export {
  errorCopyKira as errorCopy,
  canStartKira as canStart,
  noticeTextKira as noticeText,
  waitingReadinessKira as waitingReadiness,
} from "./online.js?v=k44";

export { disposeLobbyMedia, lobbyMediaKindLabel, lobbyMediaUrl, mountLobbyMedia } from "../lobby-media.js?v=k44";
/** `/online` 归一（Kira 入口）：聊天正文不再从这里取。 */
export function normalizeOnlineState(raw) {
  const state = normalizeOnlineStateKira(raw);
  const data = raw && typeof raw === "object" ? raw : {};
  // 本安装的 AI 席位/执子状态只来自权威信封；聊天由 chat-live 负责，不再从
  // /online 快照投影大厅事件。seated 不在共享 normalizeAgentRoom 的字段里，
  // 但上游控制区依赖它判断「本机 AI 是否已在席」。
  if (state.agentRoom) {
    state.agentRoom.seated = data.agent_room?.seated === true;
    state.agentRoom.agentDriving = data.agent_room?.agent_driving === true;
  }
  if (state.room) state.room.agentDriving = data.room?.agent_driving === true;
  return state;
}

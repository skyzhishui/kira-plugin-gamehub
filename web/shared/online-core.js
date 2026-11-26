/* shared/online-core.js — 在线大厅纯逻辑层入口（薄 re-export）。
 *
 * 实现已收敛到本目录的 online.js（与 Nori 侧逐字节相同，
 * 由 gamehub-server 的 engine_sync_check.py --compare 守卫）。
 * 这里只把共享模块全部导出透传，并把 Kira 变体绑回历史名字
 * （errorCopy / canStart / waitingReadiness / noticeText / normalizeOnlineState），
 * online-hub.js 与既有测试的 import 路径和语义都不变。
 */

export * from "./online.js?v=k19";

export {
  errorCopyKira as errorCopy,
  canStartKira as canStart,
  noticeTextKira as noticeText,
  waitingReadinessKira as waitingReadiness,
  normalizeOnlineStateKira as normalizeOnlineState,
} from "./online.js?v=k19";

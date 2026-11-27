/* games/uno/index.js — UNO 页面模块（目录式模块：web/games/uno/）。
 *
 * 模块契约与其他棋种相同（games/registry.js 动态加载）：
 *   default { kind, moveHint, mount(host, { onPlace, meta }) → { update(match, opts), destroy() } }
 *
 * 规则零实现：能不能出/抽/挑战、颜色的合法性全部读服务端 view.legal；
 * 本模块只把点选与按钮拼成规范 move（play R5 / play W R / draw / end /
 * challenge / pass）。座位卡、头像、思考与气泡由 match.js 统一渲染。
 */

import { mountTable } from "./table.js?v=3";

export * from "./logic.js?v=2";

export default {
  kind: "uno",
  moveHint: "点一张亮起的牌出牌；万能牌要选颜色。没牌可出就抽一张，+4 可以挑战或接受。",

  mount(host, { onPlace, meta } = {}) {
    // UNO 的局数/方向在牌桌顶部，清空页面信息条槽位，避免沿用棋盘计数条。
    if (meta) {
      meta.textContent = "";
      meta.className = "board-meta hidden";
    }
    const table = mountTable(host, { onPlace });
    return {
      /** match: MatchView；opts: { canAct, busy, over, delegated, hostName } */
      update(match, opts = {}) {
        table.update(match, opts);
      },
      destroy() {
        table.destroy();
      },
    };
  },
};

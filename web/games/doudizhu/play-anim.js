/* games/doudizhu/play-anim.js — 一手牌的落桌动效（DOM 可选，规则无关）。
 *
 * 把已经渲染好的「桌面打出的牌」整组从来源位置（自己手牌区 / 对手座位）
 * 飞进桌面中央，170ms 内结束，纯 transform + opacity（不触发布局）。
 *
 * 设计约束：
 * - 由权威状态差值触发（update 里比较前后 view.trick），不是点击意图；
 *   同一手重复推送不会重播，断线重连/跳帧后的旧动作也不会补播。
 * - 拿不到 Web Animations / 节点不可见 / 系统要求减少动效 → 直接跳过，走瞬时路径。
 * - 动画期间调用方通过 settling 标志让手牌不可点，动画结束再放开（见 table.js）。
 */

const DURATION = 170;

/** 动画是否可用：真实 DOM + WAAPI + 未要求减少动效。 */
export function canAnimate(node) {
  if (!node || typeof node.animate !== "function") return false;
  try {
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  } catch {
    /* matchMedia 不可用按“可动效”处理 */
  }
  return true;
}

/** 元素中心点（视口坐标）；节点不可见返回 null。 */
export function centerOf(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null;
  const r = node.getBoundingClientRect();
  if (!r || !r.width || !r.height) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/** 多个节点的平均中心；没有可测节点返回 null。 */
export function centerOfAll(nodes) {
  const points = (Array.isArray(nodes) ? nodes : [nodes]).map(centerOf).filter(Boolean);
  if (!points.length) return null;
  return {
    x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
    y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
  };
}

/**
 * 从来源点（节点、{x,y} 或多节点平均）飞到 toNode（落点，已经渲染好的牌组）。
 * 返回 Animation 或 null。终点用节点当前的计算样式 transform 收尾，避免播完跳回。
 */
export function flyInto(toNode, from, { duration = DURATION, spin = -7 } = {}) {
  if (!canAnimate(toNode)) return null;
  const to = centerOf(toNode);
  const start = from && typeof from.x === "number" && typeof from.y === "number"
    ? from
    : Array.isArray(from) ? centerOfAll(from) : centerOf(from);
  if (!to || !start) return null;
  const dx = start.x - to.x;
  const dy = start.y - to.y;
  const base = (() => {
    try {
      const t = getComputedStyle(toNode).transform;
      return t && t !== "none" ? t : "none";
    } catch {
      return "none";
    }
  })();
  try {
    return toNode.animate([
      { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(0.66) rotate(${spin}deg)`, opacity: 0.22 },
      { transform: base, opacity: 1 },
    ], { duration, easing: "cubic-bezier(0.22, 0.8, 0.3, 1)" });
  } catch {
    return null;
  }
}
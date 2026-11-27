/* games/uno/play-anim.js — 一手牌的落桌动效（DOM 可选，规则无关）。
 *
 * 只做一件事：把已经渲染好的「顶牌」节点从来源位置（自己手牌区 / 对手座位）
 * 飞进弃牌堆顶，170ms 内结束，纯 transform + opacity（不触发布局）。
 *
 * 设计约束：
 * - 由权威状态差值触发（update 里比较前后 view），不是点击意图；重复渲染同一帧
 *   不会重播，重连后的首帧也不会。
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

/**
 * 从来源点（节点或已测量好的 {x,y}）飞到 toNode（落点，已经渲染好的牌）。
 * 返回 Animation 或 null。终点用节点当前的计算样式 transform 收尾，避免播完跳回。
 */
export function flyInto(toNode, from, { duration = DURATION, spin = -9 } = {}) {
  if (!canAnimate(toNode)) return null;
  const to = centerOf(toNode);
  const start = from && typeof from.x === "number" && typeof from.y === "number" ? from : centerOf(from);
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
      { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(0.62) rotate(${spin}deg)`, opacity: 0.25 },
      { transform: base, opacity: 1 },
    ], { duration, easing: "cubic-bezier(0.22, 0.8, 0.3, 1)" });
  } catch {
    return null;
  }
}

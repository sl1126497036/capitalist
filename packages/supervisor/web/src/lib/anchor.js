/**
 * 弹层定位换算：贴锚点上方，上方空间不足且下方更大时翻到下方；水平方向夹在视口内。
 * 只做算术：锚点矩形与视口尺寸由调用方读，返回值直接绑到 `position: fixed` 的 left/top/bottom（px 字符串）。
 */

/**
 * @param {{top:number,bottom:number,left:number}|null} rect 锚点矩形；为空时贴左下角。
 * @param {{height?:number,width?:number,vh:number,vw:number}} view 期望高度、宽度与视口尺寸。
 */
export function anchorPos(rect, {height = 340, width = 340, vh, vw} = {}) {
  if (!rect) return {left: "0px", bottom: "0px"};
  const gap = 6;
  const boxH = Math.min(height, vh * 0.48);
  const above = rect.top - gap;
  const below = vh - rect.bottom - gap;

  const left = `${Math.max(8, Math.min(rect.left, vw - width - 8))}px`;
  return above < boxH && below > above
    ? {left, top: `${rect.bottom + gap}px`}
    : {left, bottom: `${vh - rect.top + gap}px`};
}

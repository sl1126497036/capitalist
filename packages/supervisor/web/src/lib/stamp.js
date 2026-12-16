/**
 * 归档时间戳：月日时分各两位（12 月 14 日 20:27 → `12142027`）。
 *
 * 重建任务根时用于拼接归档目录名 `.capitalist_12142027`。时间戳只在打开弹窗时生成一次：
 * 提示中的目录名与随后传给后端的时间戳必须一致，后端只校验 8 位数字，不重新生成。
 */
export function archiveStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
}
/**
 * 统一的时间显示格式。
 *
 * 记录以 ISO 字符串（UTC）存储，便于跨机器比较；面向用户或模型的文本必须经本模块转换为本机时区，
 * 不能直接插入 ISO 字符串，避免同一句话中的时间与界面其他位置不一致。
 *
 * 三种粒度：`dateTimeOf`（`2026-12-15 12:20:41`）用于首次展示和跨天记录，
 * `clockOf`（`12:20:41`）用于同一天内的列表，`hhmmOf`（`12:20`）用于只需精确到分钟的场景。
 */
export class ClockUtils {


  // 时间戳 -> 本机时区的完整时刻（`2026-12-15 12:20:41`）。
  static dateTimeOf(iso: unknown): string {
    const d = ClockUtils.dateOf(iso);
    if (!d) return "";
    return `${d.getFullYear()}-${ClockUtils.p2(d.getMonth() + 1)}-${ClockUtils.p2(d.getDate())} ${ClockUtils.clockOf(iso)}`;
  }

  // 时间戳 -> 本机时区的钟点（`12:20:41`）。
  static clockOf(iso: unknown): string {
    const d = ClockUtils.dateOf(iso);
    if (!d) return "";
    return `${ClockUtils.p2(d.getHours())}:${ClockUtils.p2(d.getMinutes())}:${ClockUtils.p2(d.getSeconds())}`;
  }

  // 时间戳 -> 本机时区的 `12:20`，用于只需精确到分钟的场景。
  static hhmmOf(iso: unknown): string {
    const d = ClockUtils.dateOf(iso);
    if (!d) return "";
    return `${ClockUtils.p2(d.getHours())}:${ClockUtils.p2(d.getMinutes())}`;
  }

  /**
   * 解析 ISO 字符串、Date、毫秒数或秒级时间戳；无法解析时返回 null。
   *
   * 数值按量级判断：小于 `1e11` 视为秒级时间戳，否则视为毫秒时间戳。
   * `0` 和负数视为未设置，避免解析成 1970 年的有效时间。调用方据此显示“未记录”或省略时间。
   */
  private static dateOf(value: unknown): Date | null {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    const text = String(value ?? "").trim();
    if (!text) return null;
    const d = /^-?\d+(?:\.\d+)?$/.test(text)
      ? new Date(ClockUtils.epochOf(Number(text)))
      : new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // 数字时间戳归一为毫秒；未设置（0 及以下）返回 NaN，由调用方按非法值处理。
  private static epochOf(n: number): number {
    if (!Number.isFinite(n) || n <= 0) return Number.NaN;
    return n < 1e11 ? n * 1000 : n;
  }

  private static p2(n: number): string {
    return String(n).padStart(2, "0");
  }
}
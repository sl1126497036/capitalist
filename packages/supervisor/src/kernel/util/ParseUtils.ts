/**
 * 入参解析：外部值（CLI 选项、查询串、请求体）在这里统一变成内部类型，越界与非数字按“未给”处理。
 */

// 数字选项：`min` / `max` 是接受区间，越界与未给一样返回 `undefined`，默认值由调用方用 `??` 给。
export interface NumberOpts {
  min?: number;
  max?: number;
}

export class ParseUtils {


  // 取文本：`undefined` / `null` 与全空白均按未给。
  static asText(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const v = (typeof raw === "string" ? raw : String(raw)).trim();
    return v ? v : undefined;
  }

  /**
   * 取标识：先取文本，再排除空白、控制符与 `..`。
   *
   * 斜杠是合法成分（会话键就是 `lane/shard`），能穿透目录的只有 `..` 与空白。
   */
  static asId(raw: unknown): string | undefined {
    const v = ParseUtils.asText(raw);
    if (!v) return undefined;
    return /[\s\u0000-\u001f]|\.\./.test(v) ? undefined : v;
  }

  // 取数字：非数字、非有限值、越界均按未给处理。
  static asNumber(raw: unknown, opts: NumberOpts = {}): number | undefined {
    const v = ParseUtils.asText(raw);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    if (opts.min !== undefined && n < opts.min) return undefined;
    if (opts.max !== undefined && n > opts.max) return undefined;
    return n;
  }

  // 取整数：先向下取整再判区间，`2.9` 与 `2` 等价。
  static asInt(raw: unknown, opts: NumberOpts = {}): number | undefined {
    const n = ParseUtils.asNumber(raw);
    if (n === undefined) return undefined;
    const i = Math.floor(n);
    if (opts.min !== undefined && i < opts.min) return undefined;
    if (opts.max !== undefined && i > opts.max) return undefined;
    return i;
  }

  // 解析 since 游标：接受秒、毫秒与 ISO 时间串，统一返回秒；无值或无法识别时返回 undefined。
  static asSince(raw: unknown): number | undefined {
    if (raw === null || raw === undefined) return undefined;
    const text = String(raw).trim();
    if (!text) return undefined;
    const num = Number(text);
    if (Number.isFinite(num)) {
      if (num <= 0) return undefined;
      return num > 1e12 ? num / 1000 : num;
    }
    const ts = Date.parse(text);
    return Number.isFinite(ts) && ts > 0 ? ts / 1000 : undefined;
  }
}

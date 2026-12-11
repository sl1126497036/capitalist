/** 文件尾读的共用实现：按字节取窗口、按行截尾、按 JSONL 解析。只依赖 `node:fs`。
 *  不缓存（缓存属 Service）、不抛出异常（尾读运行在调度轮次与看板轮询里，一次读失败不应放大为一次调度失败）、不写文件。 */

import {closeSync, openSync, readSync, statSync} from "node:fs";


/**
 * 文件末尾 `maxBytes` 字节的文本；文件缺失、`stat` 失败、空文件或 `maxBytes <= 0` 时返回 `""`。
 *
 * 窗口落在文件中间时（`start > 0`）按两条规则对齐：先丢掉窗口开头的半行，再从行长边界解码，
 * 因此结果里不会出现半个字符（UTF-8 续字节）或半行 JSON。
 */

// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({
  // `tailLines` 的默认字节窗口（256 KB）。
  defaultLineBytes: 262_144,
  // `tailJsonRows` 的默认字节窗口（512 KB）。
  defaultRowBytes: 524_288,
});

export class TailUtils {
  private static instance: TailUtils | null = null;

  static of(): TailUtils {
    return (TailUtils.instance ??= new TailUtils());
  }

  tailBytes(file: string, maxBytes: number): string {
    if (!(maxBytes > 0)) return "";
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return "";
    }
    if (size <= 0) return "";

    const start = Math.max(0, size - maxBytes);
    // 多读一个字节：`start > 0` 时用于判断窗口是否正好落在行首。
    const from = start > 0 ? start - 1 : 0;
    const span = size - from;
    const buf = Buffer.alloc(span);
    let read = 0;
    try {
      const fd = openSync(file, "r");
      try {
        read = readSync(fd, buf, 0, span, from);
      } finally {
        closeSync(fd);
      }
    } catch {
      return "";
    }
    if (read <= 0) return "";

    let begin = 0;
    if (start > 0) {
      // 前一字节是换行，说明窗口正好落在行首，首行完整，保留。
      if (buf[0] === 0x0a) begin = 1;
      else {
        const nl = buf.subarray(0, read).indexOf(0x0a);
        if (nl < 0) return "";
        begin = nl + 1;
      }
    }
    return buf.subarray(begin, read).toString("utf8");
  }

  /**
   * 文件末尾行数组：先取 `tailBytes(file, maxBytes)` 的窗口，再取末尾 `maxLines` 条。
   *
   * 行尾 `\r` 去掉（Windows 日志）；空行保留，噪声过滤由调用方按各自判据做。
   * `maxLines <= 0` 返回 `[]`；`Number.POSITIVE_INFINITY` 表示窗口内全部行。
   */
  tailLines(file: string, maxLines: number, maxBytes: number = LIMITS.defaultLineBytes): string[] {
    if (!(maxLines > 0)) return [];
    const text = TailUtils.of().tailBytes(file, maxBytes);
    if (text === "") return [];
    const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    return maxLines === Number.POSITIVE_INFINITY ? lines : lines.slice(-maxLines);
  }

  /**
   * JSONL 文件末尾的记录：逐行 `trim()` 后以 `{` 开头才解析，坏行、半行、非对象一律跳过。
   *
   * 先解析后截断：取末尾 `maxRows` 条**解析成功**的记录，尾部有坏行也不会少给。
   */
  tailJsonRows(
    file: string,
    maxRows = Number.POSITIVE_INFINITY,
    maxBytes: number = LIMITS.defaultRowBytes,
  ): Array<Record<string, unknown>> {
    if (!(maxRows > 0)) return [];
    const rows: Array<Record<string, unknown>> = [];
    for (const line of TailUtils.of().tailLines(file, Number.POSITIVE_INFINITY, maxBytes)) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        const o = JSON.parse(s) as unknown;
        if (o !== null && typeof o === "object") rows.push(o as Record<string, unknown>);
      } catch {
        // 半行写入或坏行：跳过，不让一条损坏数据影响整段
      }
    }
    return maxRows === Number.POSITIVE_INFINITY ? rows : rows.slice(-maxRows);
  }
}

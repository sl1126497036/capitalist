import {Scan, TextTally} from "../usage/LogScanModel";
import {closeSync, openSync, readSync, statSync} from "node:fs";

const LIMITS = Object.freeze({scanCacheMax: 512});
export const TALLY_SKIP_KEYS = new Set(["type", "id", "tool_use_id", "signature", "cache_control"]);

export class TextTallyRules {
  private static instance: TextTallyRules | null = null;

  static of(): TextTallyRules {
    return (TextTallyRules.instance ??= new TextTallyRules());
  }

  newTextTally(): TextTally {
    return {cjk: 0, other: 0};
  }

  // 将一段文本计入统计；非字符串忽略。内嵌的 base64 数据地址（图片、音频等）不是模型上下文文本，跳过不计。
  tallyText(acc: TextTally, text: unknown): void {
    if (typeof text !== "string" || !text) return;
    let pos = 0;
    for (;;) {
      const marker = text.indexOf(";base64,", pos);
      const end = marker >= 0 ? marker : text.length;
      TextTallyRules.of().tallySpan(acc, text, pos, end);
      if (marker < 0) break;
      // 跳过 base64 载荷，直到不属于 base64 字符集的字符（引号、空白或中文等）。
      let i = marker + 8;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        const b64 =
          (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 61;
        if (!b64) break;
        i += 1;
      }
      pos = i;
    }
  }

  // 统计一段子串中的中文与其他字符。
  private tallySpan(acc: TextTally, text: string, start: number, end: number): void {
    for (let i = start; i < end; ) {
      const c = text.codePointAt(i) ?? 0;
      if (TextTallyRules.of().isCjkCode(c)) acc.cjk += 1;
      else acc.other += 1;
      i += c > 0xffff ? 2 : 1;
    }
  }

  tallyValue(acc: TextTally, v: unknown, depth: number): void {
    if (depth > 8) return;
    if (typeof v === "string") {
      TextTallyRules.of().tallyText(acc, v);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) TextTallyRules.of().tallyValue(acc, item, depth + 1);
      return;
    }
    if (!v || typeof v !== "object") return;
    const rec = v as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    // 图片块及其数据地址不计入文本字符统计。
    if (type === "image" || type === "image_url") return;
    // 文本块只取正文，块类型名不计入。
    if (type === "text" || type === "input_text" || type === "output_text") {
      TextTallyRules.of().tallyText(acc, rec.text);
      return;
    }
    if (type === "thinking" || type === "reasoning" || type === "reasoning_text") {
      TextTallyRules.of().tallyText(acc, rec.thinking ?? rec.text ?? rec.reasoning);
      return;
    }
    for (const [k, item] of Object.entries(rec)) {
      if (TALLY_SKIP_KEYS.has(k)) continue;
      TextTallyRules.of().tallyValue(acc, item, depth + 1);
    }
  }

  // 将一条消息的 `content` 计入统计；role / model / usage 等元数据不计。
  tallyMessage(acc: TextTally, message: unknown): void {
    if (!message || typeof message !== "object") return;
    const content = (message as Record<string, unknown>).content;
    if (typeof content === "string" || Array.isArray(content)) TextTallyRules.of().tallyValue(acc, content, 0);
  }

  // 判定字符是否按中文规则计数，覆盖汉字扩展区、兼容区、CJK 标点与全角字符。
  isCjkCode(c: number): boolean {
    return (
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef)
    );
  }

  // 按统计折算 token：中文 3 字符/token、其余 4 字符/token，向上取整。
  estimateContextTokens(acc: TextTally): number {
    const tokens = acc.cjk / 3 + acc.other / 4;
    return tokens > 0 ? Math.ceil(tokens) : 0;
  }

  /** 一段文本的估算 token（计算规则与 {@link estimateContextTokens} 相同）。 */
  estimateTextTokens(text: unknown): number {
    const acc = TextTallyRules.of().newTextTally();
    TextTallyRules.of().tallyText(acc, text);
    return TextTallyRules.of().estimateContextTokens(acc);
  }

  num(v: unknown): number | null {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
  }

  str(v: unknown): string {
    return typeof v === "string" ? v : "";
  }
}

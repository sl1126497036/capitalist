// 附件路径的解析与拼装（唯一规则）：只做文本变换，文件复制在 service/board/messageWrite.ts。

// 附件标记的标签段。行首形式额外认 `[图N]`（截图工具产物），行内形式只认 `[附件]`。
const TAG_LINE = String.raw`\[(?:附件|图\s*\d*)\]`;

const TAG_INLINE = String.raw`\[附件\]`;


// 行首附件：整条标记独占一行开头。路径截至空白或左括号。
const ATT_LINE = new RegExp(`^\\s*${TAG_LINE}[\\s]*([^\\s（(]+)`);


// 行内附件：标记可以出现在句子中间。路径额外排除引号与尖括号，避免将正文标点误读为文件名的一部分。
const ATT_INLINE = new RegExp(`${TAG_INLINE}[\\s]*([^\\s<>"')（(]+)`, "g");


// 路径是否带目录分隔符（Windows 与 POSIX 均算）。
const HAS_DIR = /[\\/]/;

// 路径是否以 2-5 位扩展名结尾。
const HAS_EXT = /\.[A-Za-z0-9]{2,5}$/;

export class AttachmentsRules {
  private static instance: AttachmentsRules | null = null;

  static of(): AttachmentsRules {
    return (AttachmentsRules.instance ??= new AttachmentsRules());
  }

  // 一张图算附件：路径要像文件，避免将“[附件] 已收到”这类话当成路径。
  private looksLikePath(p: string): boolean {
    return HAS_DIR.test(p) && HAS_EXT.test(p);
  }

  /**
   * 一段话里提到的所有附件路径（去重，保留出现顺序）。
   *
   * 行首形式与行内形式均认；不含目录分隔符和扩展名的串不作为路径，避免将正文里的“[附件] 见上”当成文件名写进工作进程提示词。
   */
  attachmentsIn(text: string): string[] {
    const src = String(text ?? "");
    const out: string[] = [];
    const push = (raw: string): void => {
      const p = String(raw ?? "").trim();
      if (!p || !AttachmentsRules.of().looksLikePath(p)) return;
      if (!out.includes(p)) out.push(p);
    };
    for (const line of src.split(/\r?\n/)) {
      const m = ATT_LINE.exec(line);
      if (m) {
        push(String(m[1] ?? ""));
        continue;
      }
      if (!line.includes("[附件]")) continue;
      for (const hit of line.matchAll(ATT_INLINE)) push(String(hit[1] ?? ""));
    }
    return out;
  }

  /**
   * 给用户消息里的附件行编号：`[附件] x.png` -> `[图1] x.png`。
   *
   * 只在用户指令写入消息流时调用一次。此后消息在监工上下文、派单正文、
   * 工作进程提示里使用同一套编号，各处不再自行编号，
   * 不会出现监工与工作进程对同一张图编号不一致的情况。
   *
   * 已编号的行不再处理（只匹配 `[附件]`），重复调用也不会改变。
   */
  numberAttachmentLines(text: string): string {
    let i = 0;
    return String(text ?? "").replace(
      /^[ \t\u3000]*\[附件\][\s\u3000]*([^\s\u3000（(]+)(.*)$/gm,
      (_all, path: string, rest: string) => {
        i += 1;
        return `[图${i}] ${path}${rest ?? ""}`;
      },
    );
  }

  // 将附件行从正文中移除，剩下的才是供人阅读的正文。
  stripAttachments(text: string): string {
    const kept: string[] = [];
    for (const line of String(text ?? "").split(/\r?\n/)) {
      if (ATT_LINE.test(line)) continue;
      if (!line.includes("[附件]")) {
        kept.push(line);
        continue;
      }
      const rest = line
        .replace(ATT_INLINE, "")
        .replace(/[ \t\u3000]{2,}/g, " ")
        .trim();
      if (rest) kept.push(rest);
    }
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  /**
   * 在消息正文末尾补上附件行，已有的不重复加。一行一张：拼接方（spliceDirectives / 重派继承）均要求
   * 「一行一个路径」，压成一行会让第三张图之后的路径均挤在同一个字符串里，worker 按行读取时只能读到第一张。
   * @param text 原有消息正文。
   * @param paths 需包含在其中的附件路径。
   * @returns 补齐后的正文；一条均未补时原样返回（调用方据此判断是否发生变化）。
   */
  withAttachmentLines(text: string, paths: string[]): string {
    const src = String(text ?? "");
    const have = AttachmentsRules.of().attachmentsIn(src);
    const miss = paths.filter((p) => String(p ?? "").trim() !== "" && !have.includes(p));
    if (miss.length === 0) return src;
    const block = miss.map((p) => `[附件] ${p}`).join("\n");
    return src.trim() ? `${src.replace(/\s+$/, "")}\n\n${block}` : block;
  }

  // 按派单中的图重建消息正文里的附件行。
  bindAttachments(text: string, own: string[]): { text: string; kept: string[] } {
    const src = String(text ?? "");
    const kept = [...new Set(own.map((p) => String(p ?? "").trim()).filter(Boolean))];
    const seen: string[] = [];
    const out: string[] = [];
    for (const line of src.split(/\r?\n/)) {
      /*
       * 第 3 组连前导空白一起捕获：`path（现状）` 与 `path （现状）` 是两种写法，重建时原样保留，不替使用者调整空格。
       */
      const m = /^\s*\[((?:附件|图\s*\d*))\][\s\u3000]*([^\s\u3000（(]+)(\s*.*)$/.exec(line);
      if (!m) {
        // 行内形式（“这句话 [附件] x.png”）：移除标记、保留文字，图按 kept 重新排列。
        if (line.includes("[附件]")) {
          const rest = AttachmentsRules.of().stripAttachments(line);
          if (rest) out.push(rest);
        } else {
          out.push(line);
        }
        continue;
      }
      const prefix = String(m[1] ?? "附件").trim();
      const p = String(m[2] ?? "").trim();
      if (!kept.includes(p)) continue;
      if (seen.includes(p)) continue;
      seen.push(p);
      const rest = String(m[3] ?? "");
      out.push(`[${prefix}] ${p}${rest}`.trimEnd());
    }
    const miss = kept.filter((p) => !seen.includes(p));
    let body = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (miss.length) {
      const block = miss.map((p) => `[附件] ${p}`).join("\n");
      body = body ? `${body}\n\n${block}` : block;
    }
    return {text: body, kept};
  }

  /**
   * 解析消息正文里的附件行，原样保留全部路径，不裁剪。
   */
  trimAttachmentLines(text: string): { text: string; kept: string[]; dropped: number } {
    const src = String(text ?? "");
    return {text: src, kept: AttachmentsRules.of().attachmentsIn(src), dropped: 0};
  }
}

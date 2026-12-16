/** 轻量 shell 文本切分：按命令分隔符分段，并按引号感知的方式拆成词元。
 *  只处理静态文本，不启动 shell，也不展开变量、通配符或命令替换。 */

export class ShellSyntaxRules {
  private static instance: ShellSyntaxRules | null = null;

  static of(): ShellSyntaxRules {
    return (ShellSyntaxRules.instance ??= new ShellSyntaxRules());
  }

  // 取路径或命令名的最后一段，统一正斜杠并转小写。
  baseName(p: string): string {
    const s = String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    const i = s.lastIndexOf("/");
    return (i < 0 ? s : s.slice(i + 1)).toLowerCase();
  }

  /**
   * 按 `;`、`&`、`|`、换行切分段落；引号内的分隔符不参与切分。
   *
   * @returns 非空段落，顺序与命令行一致。
   */
  segments(cmd: string): string[] {
    const out: string[] = [];
    let buf = "";
    let quote = "";
    const text = String(cmd ?? "");

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i] as string;
      if (quote) {
        if (ch === "\\" && quote === '"') {
          buf += ch;
          const next = text[i + 1];
          if (next !== undefined) {
            buf += next;
            i += 1;
          }
          continue;
        }
        if (ch === quote) quote = "";
        buf += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === "\n" || ch === ";" || ch === "&" || ch === "|") {
        out.push(buf);
        buf = "";
        const next = text[i + 1];
        if ((ch === "&" || ch === "|") && next === ch) i += 1;
        continue;
      }
      buf += ch;
    }
    out.push(buf);
    return out.filter((s) => s.trim() !== "");
  }

  /** 引号感知的分词：引号内空白不切分，引号本身不进入结果。 */
  tokens(seg: string): string[] {
    const out: string[] = [];
    let buf = "";
    let quote = "";
    const text = String(seg ?? "");

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i] as string;
      if (quote) {
        if (ch === "\\" && quote === '"') {
          buf += ch;
          const next = text[i + 1];
          if (next !== undefined) {
            buf += next;
            i += 1;
          }
          continue;
        }
        if (ch === quote) {
          quote = "";
          continue;
        }
        buf += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (buf !== "") out.push(buf);
        buf = "";
        continue;
      }
      buf += ch;
    }
    if (buf !== "") out.push(buf);
    return out;
  }
}

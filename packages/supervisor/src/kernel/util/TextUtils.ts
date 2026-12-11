/**
 * 文本处理的共用实现：截断（oneLine 折叠空白、clipText 保留换行）、错误消息提取，以及看板与消息域共用的
 * 两个纯函数——pathname 去查询串、bodyKey 取正文比较键。
 */

// 省略号的计法：`count` 计入上限（定长列），`free` 不占位（上限指正文长度）。
export type EllipsisMode = "count" | "free";


/**
 * 行首列表序号：`1. ` / `2、` / `3)` / `4：`。
 *
 * 只认 1-2 位数字，且序号后的点号不能紧跟数字：`2026. 年度盘点`、
 * `3.5 倍的阈值` 是正文，不是列表编号，剥掉数字会丢掉语义。
 *
 * 按原式顺序拆成下列片段，拼接结果与原式逐字对应：
 */
// 行首允许的空白。
const LEAD_SPACE = String.raw`^[ \t]*`;

// 序号是 1-2 位数字；3 位以上是年份或编号。
const ORDINAL_NO = String.raw`\d{1,2}`;

// 分隔符之后的空白，不影响判定。
const GAP = String.raw`[ \t]*`;

// 序号分隔符：`. ) ） : ： 、`。
const ORDINAL_MARK = String.raw`[.)）:：、]`;

// 分隔符后紧跟数字时是小数或日期，不是序号。
const NOT_DECIMAL = String.raw`(?![ \t]*\d)`;

// 序号后的空白一并剥掉。
const AFTER_MARK = String.raw`[ \t]*`;

const LEAD_ORDINAL = new RegExp(LEAD_SPACE + ORDINAL_NO + GAP + ORDINAL_MARK + NOT_DECIMAL + AFTER_MARK);

export class TextUtils {


  /**
   * 压成单行并限长。连续空白折叠为一个半角空格，去首尾空格，按码点切分。
   *
   * 用于表格单元格、标题、按钮、日志一行等只能容纳一行的位置。`max <= 0` 返回 `""`；
   * `max` 默认不限长，`ellipsis` 默认 `count`（省略号计入上限）。
   */
  static oneLine(
    text: unknown,
    max = Number.POSITIVE_INFINITY,
    opts?: { ellipsis?: EllipsisMode },
  ): string {
    const s = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!(max > 0)) return "";
    // UTF-16 长度 ≤ max 时码点数必然 ≤ max，不必展开。
    if (s.length <= max) return s;
    const chars = Array.from(s);
    if (chars.length <= max) return s;
    const mode = opts?.ellipsis ?? "count";
    return mode === "free" ? `${chars.slice(0, max).join("")}…` : `${chars.slice(0, max - 1).join("")}…`;
  }

  /**
   * 仅限长。保留原有换行与空白，超出上限时截断并补省略号。
   *
   * 用于日志片段、正文预览这类多行内容，折叠空白会损失可读性。
   */
  static clipText(text: string, max: number): string {
    if (text.length <= max) return text;
    return `${text.slice(0, max)}…`;
  }

  // 去掉查询串，只留路径。看板鉴权与路由匹配共用同一规则，两处各写一份会漏改。
  static pathname(url: string): string {
    const q = url.indexOf("?");
    return q < 0 ? url : url.slice(0, q);
  }

  // 正文比较键：去掉附件行与空白、转小写。只用于判同，不用于展示。
  static bodyKey(text: unknown): string {
    return String(text ?? "")
      .replace(/^\[附件\][^\n]*$/gm, "")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  /**
   * 取错误消息。非 `Error` 值按字符串处理，避免上层各写一份 instanceof 判断。
   *
   * `null` / `undefined` 返回 `""`；`Error` 的 `message` 为空时退到 `name`，再退到 `"Error"`；
   * 超长时按码点截到 `max` 以内并补省略号（默认 300）。不折叠空白、不拼 `cause`：
   * 需要单行输出的调用点使用 `oneLine(errText(err), n)`。
   */
  static errText(err: unknown, max = 300): string {
    let s: string;
    if (typeof err === "string") s = err;
    else if (err instanceof Error) s = err.message || err.name || "Error";
    else if (err === null || err === undefined) s = "";
    else s = String(err);
    if (!(max > 0)) return "";
    if (s.length <= max) return s;
    const chars = Array.from(s);
    // 码点数不超上限时不算超长：一个 emoji 占两个 UTF-16 单元，按长度判会多补一个省略号。
    if (chars.length <= max) return s;
    return `${chars.slice(0, max - 1).join("")}…`;
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 去掉**首个非空行**的行首列表序号，其余行原样保留。
   *
   * 序号是书写格式，不是内容。只处理行首：正文里“第 1 张派单”的数字是语义，去掉后变成“第张派单”，指代随之丢失。
   */
  static stripListMark(text: string): string {
    const s = String(text ?? "");
    const lines = s.split(/\r?\n/);
    const i = lines.findIndex((l) => l.trim());
    if (i < 0) return s;
    const hit = LEAD_ORDINAL.exec(lines[i] ?? "");
    if (!hit) return s;
    lines[i] = (lines[i] ?? "").slice(hit[0].length);
    return lines.join("\n");
  }

  /**
   * 去掉派单正文开头的列表序号；整段每行均带序号时视为分步清单，不动。
   *
   * 一条消息派多个派单时，模型常将“第几条”写入每个派单正文（`2. 盘点 web/src 下所有含中文的文件`）。派单按条分发，各进程上下文隔离，仅拿到 `2.` 的进程无法确认其余派单是否已下发。
   *
   * 整段每行均带序号的是该派单自己的分步清单，属于内容，保留。
   */
  static stripLeadOrdinal(text: string): string {
    const s = String(text ?? "");
    const lines = s.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length >= 2 && lines.every((l) => LEAD_ORDINAL.test(l))) return s;
    return TextUtils.stripListMark(s);
  }
}

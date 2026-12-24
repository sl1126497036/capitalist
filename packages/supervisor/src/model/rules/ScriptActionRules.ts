/** 脚本正文的破坏性动作判定：先剥离字符串与注释得到代码骨架，在骨架上按守卫的规则表定位调用形状，
 *  再回溯到实参提取目标，执行一次赋值回溯，得出放行、拒绝或送审。
 *  字符串里的同名文本（测试断言、示例命令）不视为调用；实参里的删除命令与 SQL 关键字才视为证据。
 *  本模块仅读取传入的文本，不访问磁盘。 */

import {homedir} from "node:os";

import {LocalGuardRules} from "./LocalGuardRules";
import {PathsModel} from "../record/PathsModel";
import {ScriptShellRules} from "./ScriptShellRules";
import type {CompiledScriptRule} from "../policy/PolicyModel";
import type {ScriptHit, ScriptScan, ScriptKind} from "../../kernel/Types";


/**
 * 一条脚本最多检查的调用数。上限按检查次数计，不按命中数计：良性调用同样消耗预算，若按命中数计，
 * 前若干条无害调用就会耗尽预算，后面的越界删除无从检查。超出上限即停止扫描。
 */
const MAX_CALLS = 1000;

/**
 * 赋值回溯的搜索窗口（字符）。回溯只覆盖常见写法：长函数里相隔几千字符的赋值按“无法确定”送审，
 * 既不必从调用处向前扫描完整份正文，也符合只接受同函数就近赋值的规则。
 */
const ASSIGN_WINDOW = 8 * 1024;

// 一处脚本最多记录的命中数。只影响说明文案与审核载荷，不影响判定：判定扫描到拒绝为止。
const MAX_HITS = 10;

// 用 `#` 作行注释的语言。其余语言只认 `//`：Rust 的 `#` 是属性、JS 的 `#` 是私有字段。
const HASH_COMMENT_LANGS: readonly string[] = [
  "py", "python", "rb", "ruby", "pl", "perl", "sh", "bash", "zsh", "dash", "ksh", "fish",
  "yml", "yaml", "toml", "conf", "ini", "r", "ps1", "pwsh",
];

// 字符串字面量（含转义）。在代码骨架上原长替换，保证下标能对回原文。
const STRING_RX = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;

// 带前缀的字符串整体形态（Python 的 `f'…'`、`r'…'`）。带插值时不能视为字面量目标。
const STRING_EXPR_RX = /^([A-Za-z]*)(['"`])([\s\S]*)\2$/;

// 目标里出现下列字符即无法静态解析：变量、插值、通配符。
const UNRESOLVED_RX = /[$*?{}]/;

// 构建产物目录：目标不可解析但片段落在下列目录名上时，按可重建处理，不进入审核。
const ARTIFACT_SEGMENTS: readonly string[] = ["tmp", "temp", "cache", "dist", "build", "out"];

// 缺省免判目录。下列位置不承载需要保护的数据，是渗透与清理类任务的主要噪声来源。
export const DEFAULT_ALLOW_PATHS: readonly string[] = ["/tmp", "/var/tmp"];

// 命中类型对应的说明文案。
const KIND_LABEL: Readonly<Record<ScriptKind, string>> = {
  delete: "删除本机内容",
  command: "执行删除或改写命令",
  sql: "破坏性 SQL",
};

// 一条规则编译出的调用形状。
interface Matcher {
  rule: CompiledScriptRule;
  rx: RegExp;
  // 短名须由接收者类型佐证；限定名不需要。
  typed: boolean;
  // 本次扫描里记下的下一个可用命中与“已耗尽”标记，避免重复扫描剩余正文。
  next?: MatchFound | null;
  done?: boolean;
}

// 单条规则的一处可用命中。
interface MatchFound {
  call: string;
  receiver: string;
  start: number;
  open: number;
  bare: boolean;
}

// 一次调用命中的位置信息。
interface CallSite {
  rule: CompiledScriptRule;
  call: string;
  // 接收者变量名；限定名调用与裸函数调用为空串。
  receiver: string;
  line: number;
  // 调用起点，用于回溯同函数里较早的赋值。
  start: number;
  // 实参起点：带括号的调用是左括号位置，裸调用是名称之后的位置。
  open: number;
  // 是否按无括号的调用定位（Perl 的 `unlink "/etc/x";`）。
  bare: boolean;
}

// 目标的来源。`literal` 是字面量，`assigned` 是同函数一次赋值回溯的结果，`expr` 无法确定。
interface TargetGuess {
  raw: string;
  how: "literal" | "assigned" | "expr";
}

// 判定所需的上下文。
interface ScanCtx {
  root: string | null;
  text: string;
  code: string;
  file: string;
  hash: string;
  allowPaths: readonly string[];
}

// 扫描入参。
interface ScanOpts {
  root: string | null;
  lang: string;
  rules: readonly CompiledScriptRule[];
  allowPaths?: readonly string[];
  hash?: string;
}


export class ScriptActionRules {
  private static instance: ScriptActionRules | null = null;

  static of(): ScriptActionRules {
    return (ScriptActionRules.instance ??= new ScriptActionRules());
  }

  /**
   * 扫描一段脚本正文。`file` 写入命中记录，`opts.lang` 只影响注释识别（Python 的 `#` 与 `//` 不通用）；
   * `opts.rules` 是守卫的规则表，`opts.allowPaths` 是免判目录，`opts.hash` 写入命中供批复绑定。
   */
  scan(text: string, file: string, opts: ScanOpts): ScriptScan {
    const src = String(text ?? "");
    const code = ScriptActionRules.of().blanked(src, opts.lang);
    const matchers = ScriptActionRules.of().matchersOf(opts.rules, opts.lang);
    const ctx: ScanCtx = {
      root: opts.root,
      text: src,
      code,
      file,
      hash: opts.hash ?? "",
      allowPaths: opts.allowPaths ?? DEFAULT_ALLOW_PATHS,
    };

    const hits: ScriptHit[] = [];
    let from = 0;
    for (let calls = 0; calls < MAX_CALLS; calls += 1) {
      const call = ScriptActionRules.of().callFrom(code, matchers, from);
      if (!call) break;
      from = call.open + 1;
      const args = call.bare
        ? ScriptActionRules.of().lineRest(src, call.open)
        : ScriptActionRules.of().argsAt(src, code, call.open);
      const hit = ScriptActionRules.of().judge(call, args, ctx);
      // 出现拒绝即可定案，不再检查后面的调用；良性调用只计检查次数，不留记录。
      if (hit.decision === "deny") {
        hits.push(hit);
        break;
      }
      if (hit.decision === "review" && hits.length < MAX_HITS) hits.push(hit);
    }
    hits.push(...ScriptActionRules.of().shellHits(src, code, opts.lang, ctx));
    const deny = hits.some((h) => h.decision === "deny");
    const review = hits.some((h) => h.decision === "review");
    return {decision: deny ? "deny" : review ? "review" : "allow", hits};
  }

  // 代码骨架：字符串换等长占位、行尾注释清除，下标与原文一一对应。
  private blanked(text: string, lang: string): string {
    return text.split("\n").map((line) => ScriptActionRules.of().blankLine(line, lang)).join("\n");
  }

  /**
   * 单行的骨架。字符串内容替换成空格，引号字符本身保留、长度不变。
   * 保留原引号字符是必要的：反引号在 Ruby/Perl 里既是字符串也是执行通道，替换成其他字符便无法区分。
   */
  private blankLine(line: string, lang: string): string {
    const blank = line.replace(STRING_RX, (m) => (m.length > 2 ? `${m[0]}${" ".repeat(m.length - 2)}${m[0]}` : m));
    const at = ScriptActionRules.of().commentAt(blank, lang);
    return at >= 0 ? `${blank.slice(0, at)}${" ".repeat(blank.length - at)}` : blank;
  }

  /**
   * 行内注释起点。`#` 只在支持 `#` 作为注释的语言里是注释：Python、Ruby、Perl、shell、YAML 等；
   * Rust 的 `#` 是属性、JS 的 `#` 是私有字段，按注释清除会把后面的删除调用一并清除。
   */
  private commentAt(line: string, lang: string): number {
    const hash = HASH_COMMENT_LANGS.includes(String(lang ?? "").toLowerCase()) ? ["#"] : ["//"];
    for (const token of hash) {
      const at = line.indexOf(token);
      if (at >= 0) return at;
    }
    return -1;
  }

  // 规则表编译成调用形状。短名带接收者约束，是否成立在命中时按同文件类型标注核对。
  private matchersOf(rules: readonly CompiledScriptRule[], lang: string): Matcher[] {
    const out: Matcher[] = [];
    const key = String(lang ?? "").toLowerCase();
    for (const rule of rules) {
      if (rule.langs && rule.langs.length > 0 && !rule.langs.includes(key)) continue;
      for (const name of rule.names ?? []) {
        out.push({rule, rx: ScriptActionRules.of().nameRegex(name, rule.bare === true), typed: (rule.receivers ?? []).length > 0});
      }
    }
    return out;
  }

  /**
   * 调用形状的正则。
   * 限定名（`shutil.rmtree`、`std::fs::remove_dir_all`）按分隔符拆开，各段之间允许空白；
   * 短名（`delete`、`execSync`）允许带接收者，接收者由 {@link typedReceiver} 另行核对；
   * 裸调用（`bare`）不要求括号，实参读取至行尾。
   */
  private nameRegex(name: string, bare: boolean): RegExp {
    const parts = String(name ?? "").trim().split(/::|\./).map((x) => x.trim()).filter(Boolean);
    if (parts.length === 0) return /$^/g;
    const body = parts.map((x) => ScriptActionRules.of().esc(x)).join("\\s*(?:::|\\.)\\s*");
    if (bare) return new RegExp(`\\b${body}\\b`, "g");
    if (parts.length > 1) return new RegExp(`\\b${body}\\s*\\(`, "g");
    return new RegExp(`(?:\\b(\\w+)\\s*(?:::|\\.)\\s*)?\\b${body}\\s*\\(`, "g");
  }

  // 骨架里最靠前的一次调用。各条规则各自从起始位置查找，取起点最小的一条。
  private callFrom(code: string, matchers: readonly Matcher[], from: number): CallSite | null {
    let best: CallSite | null = null;
    for (const m of matchers) {
      const found = ScriptActionRules.of().peek(m, code, from);
      if (!found) continue;
      if (best && found.start >= best.start) continue;
      best = {
        rule: m.rule,
        call: found.call,
        receiver: found.receiver,
        line: ScriptActionRules.of().lineOf(code, found.start),
        start: found.start,
        open: found.open,
        bare: found.bare,
      };
    }
    return best;
  }

  /**
   * 每条规则只记住“下一个命中”，位置未被越过的直接复用，扫描完毕的标记为耗尽。
   * 否则每条不再命中的规则都要在每次迭代里重新扫描剩余正文，几千次调用就会退化成平方级开销。
   */
  private peek(m: Matcher, code: string, from: number): MatchFound | null {
    if (m.done) return null;
    if (m.next && m.next.start >= from) return m.next;
    m.next = ScriptActionRules.of().firstMatchOf(m, code, from);
    if (!m.next) m.done = true;
    return m.next;
  }

  // 单条规则在此位置之后的第一处可用命中。类型不成立的短名不视为命中，继续向后查找。
  private firstMatchOf(m: Matcher, code: string, from: number): MatchFound | null {
    m.rx.lastIndex = from;
    const bare = m.rule.bare === true;
    for (let hit = m.rx.exec(code); hit; hit = m.rx.exec(code)) {
      const receiver = String(hit[1] ?? "");
      if (m.typed && !ScriptActionRules.of().receiverIsPath(code, receiver, hit.index, m.rule.receivers ?? [])) continue;
      const end = hit.index + hit[0].length;
      return {
        call: String(hit[0]).replace(/\($/, "").replace(/\s+/g, ""),
        receiver,
        start: hit.index,
        // 带括号的调用从括号起提取实参；裸调用从名称末尾起读取至行尾。
        open: bare ? end : end - 1,
        bare,
      };
    }
    return null;
  }

  /**
   * 接收者是否是路径对象：有接收者时核对类型标注，无接收者时核对调用前是否紧跟一次构造
   * （`new File(…)`、`Path(…)`、`Paths.get(…)`）。
   * 短名与 `StringBuilder.delete(int, int)`、`Map.delete` 同名，只有下列两条途径能证明该调用是文件删除。
   */
  private receiverIsPath(code: string, receiver: string, at: number, types: readonly string[]): boolean {
    if (receiver) return ScriptActionRules.of().typedReceiver(code, receiver, types);
    return ScriptActionRules.of().constructedAt(code, at);
  }

  // 调用前紧邻的构造写法。骨架里字符串已替换成空格，括号与类型名仍在，形状判断不受影响。
  private constructedAt(code: string, at: number): boolean {
    const head = code.slice(Math.max(0, at - 120), at);
    return /(?:^|[^\w$])(?:new\s+)?(?:Path|File|Paths?\s*\.\s*(?:get|of))\s*\(\s*[^()]{0,100}\)\s*\.?\s*$/.test(head);
  }

  /**
   * 接收者是否被同一文件声明为路径类型。
   * 只接受同文件的类型标注与构造写法（`File f`、`p: Path`、`new File(…)`、`Paths.get(…)`），
   * 不做跨文件、泛型与继承推导。该上限为有意设定：再推导一层，误判与维护成本都高于收益。
   */
  private typedReceiver(code: string, receiver: string, types: readonly string[]): boolean {
    if (!receiver) return false;
    const t = types.map((x) => ScriptActionRules.of().esc(x)).join("|");
    const r = ScriptActionRules.of().esc(receiver);
    const patterns = [
      `\\b(?:${t})\\b\\s*(?:<[^<>]*>)?\\s+${r}\\b`, // Java/Kotlin/C# 的字段与参数标注
      `\\b${r}\\s*:\\s*(?:${t})\\b`, // Kotlin/TS 的 `p: Path`
      `\\b${r}\\s*=\\s*new\\s+(?:${t})\\b`, // `const f = new File(…)`
      `\\b${r}\\s*=\\s*(?:Paths?\\s*\\.\\s*(?:get|of))\\s*\\(`, // `p = Paths.get(…)`
    ];
    return patterns.some((p) => new RegExp(p).test(code));
  }

  // 该位置的行号（从 1 起）。
  private lineOf(code: string, at: number): number {
    return code.slice(0, at).split("\n").length;
  }

  // 从 `(` 起按括号配平取实参文本；括号配平失败时只取其后 400 字符，避免把整份文件当参数。
  private argsAt(text: string, code: string, open: number): string {
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
      const ch = code[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return text.slice(open, i + 1);
      }
    }
    return text.slice(open, Math.min(text.length, open + 400));
  }

  // 按规则的动作语义分流：删除判定目标，命令与 SQL 判定实参内容。
  private judge(call: CallSite, args: string, ctx: ScanCtx): ScriptHit {
    // 表达式取调用起点到实参末尾，用于审核请求与拦截说明。
    const expr = ctx.text.slice(call.start, call.open + args.length).slice(0, 160);
    if (call.rule.kind === "delete") return ScriptActionRules.of().judgeDelete(call, args, ctx, expr);
    return ScriptActionRules.of().judgeContent(call, args, ctx, expr);
  }

  // 删除调用：先解析目标，再按免判目录、产物目录与任务根归属判定。
  private judgeDelete(call: CallSite, args: string, ctx: ScanCtx, expr: string): ScriptHit {
    /**
     * 实参为空时目标即为接收者：`path.delete()` 删除对象是接收者指向的文件。
     * 接收者也不存在时（`new File("/etc/x").delete()`），回溯紧邻的构造调用取字面量目标。
     */
    const subject = ScriptActionRules.of().argExpr(args) || call.receiver || ScriptActionRules.of().precedingTarget(call, ctx);
    const guess = ScriptActionRules.of().guessOf(subject, ctx, call.start);
    const parts = ScriptActionRules.of().verdictOfTarget(guess, ctx);
    return ScriptActionRules.of().hit(call, ctx, {...parts, expr});
  }

  // 实参里的第一个参数。删除类调用只有第一个参数是目标，其余是选项；Perl 的语句以分号收尾。
  private argExpr(args: string): string {
    let s = String(args ?? "").trim().replace(/;\s*$/, "");
    if (s.startsWith("(")) s = s.slice(1).replace(/\)\s*$/, "").trim();
    const comma = ScriptActionRules.of().topLevelComma(s);
    return comma >= 0 ? s.slice(0, comma).trim() : s;
  }

  /**
   * 紧邻调用之前的构造写法里的字面量目标：`new File("/etc/x").delete()`、`Path("/etc/x").unlink()`。
   * 返回带引号的原文，交给统一的字面量解析。
   */
  private precedingTarget(call: CallSite, ctx: ScanCtx): string {
    const head = ctx.text.slice(Math.max(0, call.start - 120), call.start);
    const m = /(?:^|[^\w$])(?:new\s+)?(?:Path|File)\s*\(\s*([^()]{0,100})\s*\)\s*\.?\s*$/.exec(head);
    return m ? String(m[1] ?? "").trim() : "";
  }

  // 命令与 SQL 调用：将实参中的字面量拼接后命中破坏性写法才判定，没有字面量则无从核对。
  private judgeContent(call: CallSite, args: string, ctx: ScanCtx, expr: string): ScriptHit {
    const rule = call.rule;
    const joint = ScriptActionRules.of().literalsOf(args).join(" ").trim();
    if (!joint) {
      // SQL 的空实参（createStatement()、execute()）没有语句可判定，不视为证据；写成变量的仍送审。
      if (rule.kind === "sql" && ScriptActionRules.of().inner(args) === "") {
        return ScriptActionRules.of().hit(call, ctx, {decision: "allow", target: "", why: "", expr});
      }
      return ScriptActionRules.of().hit(call, ctx, {
        decision: "review",
        target: "（实参里没有字面量）",
        why: "命令或语句由变量拼接而成，静态判定无法识别内容",
        expr,
      });
    }
    if (rule.content && rule.content.test(joint)) {
      // 删除类命令交给命令行判据：同一条 `rm` 在 shell 正文与实参里要得出同一个结论。
      if (rule.kind === "command" && LocalGuardRules.of().detectAction(joint) === "delete") {
        const shell = ScriptShellRules.of().judge(joint, {root: ctx.root, allowPaths: ctx.allowPaths});
        return ScriptActionRules.of().hit(call, ctx, {
          decision: shell.decision,
          target: (shell.target || joint).slice(0, 160),
          why: shell.why,
          expr,
        });
      }
      return ScriptActionRules.of().hit(call, ctx, {decision: "deny", target: joint.slice(0, 160), why: "", expr});
    }
    if (rule.soft && rule.soft.test(joint)) {
      return ScriptActionRules.of().hit(call, ctx, {
        decision: "review",
        target: joint.slice(0, 160),
        why: "语句会改写数据，需确认库与环境",
        expr,
      });
    }
    return ScriptActionRules.of().hit(call, ctx, {decision: "allow", target: "", why: "", expr});
  }

  // 实参括号内的原文，用于判断调用是否未携带任何参数。
  private inner(args: string): string {
    const s = String(args ?? "").trim();
    if (!s.startsWith("(")) return s;
    return s.replace(/^\(/, "").replace(/\)\s*$/, "").trim();
  }

  // 从某位置读取至行尾，供裸调用提取实参。
  private lineRest(text: string, at: number): string {
    const end = text.indexOf("\n", at);
    return text.slice(at, end < 0 ? text.length : end);
  }

  /**
   * 语言自带的反引号与 `%x{}` 执行通道。`blanked` 把字符串内容替换成空格但保留引号字符，
   * 因此骨架里仍留有反引号的就是执行通道；字符串里“提到”命令的写法在骨架里已是空格，不会被误判为执行。
   */
  private shellHits(text: string, code: string, lang: string, ctx: ScanCtx): ScriptHit[] {
    if (!/^(?:rb|ruby|pl|perl)$/i.test(String(lang ?? ""))) return [];
    const out: ScriptHit[] = [];
    for (const span of ScriptActionRules.of().shellSpans(code)) {
      const body = text.slice(span.start, span.end);
      const verdict = ScriptShellRules.of().judge(body, {root: ctx.root, allowPaths: ctx.allowPaths});
      if (verdict.decision === "allow") continue;
      // 记录条数只约束送审：越界删除仍然记录，其结论不受前面的送审条数影响。
      if (verdict.decision !== "deny" && out.length >= MAX_HITS) continue;
      const line = ScriptActionRules.of().lineOf(code, span.open);
      const call: CallSite = {
        rule: {id: "CMD-SHELL", kind: "command", confidence: "high", names: []},
        call: "`…`",
        receiver: "",
        line,
        start: span.open,
        open: span.start,
        bare: false,
      };
      out.push(ScriptActionRules.of().hit(call, ctx, {
        decision: verdict.decision,
        target: verdict.target.slice(0, 160),
        why: verdict.why,
        expr: ctx.text.slice(span.open, span.close).slice(0, 160),
      }));
    }
    return out;
  }

  // 反引号与 `%x{}` 的跨度：`open` 起始为定界符，`start`/`end` 是其中的命令文本，`close` 到右定界符之后。
  private shellSpans(code: string): {open: number; start: number; end: number; close: number}[] {
    const out: {open: number; start: number; end: number; close: number}[] = [];
    const patterns = [/`([^`\n]*)`/g, /%x\{([^}\n]*)\}/g, /qx\{([^}\n]*)\}/g];
    for (const rx of patterns) {
      for (let m = rx.exec(code); m; m = rx.exec(code)) {
        const body = String(m[1] ?? "");
        // 反引号的定界符是一个字符，`%x{`/`qx{` 是两个加左花括号，命令文本都从定界符之后开始。
        const brace = m[0].indexOf("{");
        const offset = brace >= 0 ? brace + 1 : 1;
        const start = m.index + offset;
        out.push({open: m.index, start, end: start + body.length, close: start + body.length + 1});
      }
    }
    return out;
  }

  // 顶层逗号的位置；括号与字面量里的逗号不视为顶层逗号。
  private topLevelComma(s: string): number {
    let depth = 0;
    let quote = "";
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i] ?? "";
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === "\"" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
      else if (ch === "," && depth === 0) return i;
    }
    return -1;
  }

  // 目标的来源：单个字面量 → 同函数一次赋值回溯 → 无法确定。
  private guessOf(expr: string, ctx: ScanCtx, at: number): TargetGuess {
    const lit = ScriptActionRules.of().singleLiteral(expr);
    if (lit !== null) return {raw: lit, how: "literal"};

    const name = ScriptActionRules.of().identOf(expr);
    if (name) {
      const assigned = ScriptActionRules.of().assignedValue(name, ctx, at);
      if (assigned !== null) return {raw: assigned, how: "assigned"};
      return {raw: name, how: "expr"};
    }
    return {raw: ScriptActionRules.of().anyLiteral(expr) ?? "", how: "expr"};
  }

  // 整个表达式就是一个字面量时返回其内容；带拼接、运算符或函数调用时返回 null。
  private singleLiteral(expr: string): string | null {
    const m = STRING_EXPR_RX.exec(String(expr ?? "").trim());
    return m ? String(m[3] ?? "") : null;
  }

  // 表达式里的第一个字面量，用于说明送审对象。
  private anyLiteral(expr: string): string | null {
    STRING_RX.lastIndex = 0;
    const m = STRING_RX.exec(String(expr ?? ""));
    return m ? String(m[0]).slice(1, -1) : null;
  }

  // 单个标识符（可带属性访问）的写法。
  private identOf(expr: string): string | null {
    const s = String(expr ?? "").trim();
    return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(s) ? s : null;
  }

  /**
   * 同函数一次赋值回溯：取调用之前最近的一次赋值，右侧是字面量或带字面量的构造时才采信。
   * 值从原文取值，而非骨架：骨架里字符串已被抹平，取出后只剩空格。只回溯一层，
   * 继续向下回溯会把“看似解析”的链条当成确定结论。
   * 搜索范围限制在调用所属代码块内、且不早于 {@link ASSIGN_WINDOW}：大文件里逐次向前扫描全文是平方级的开销。
   */
  private assignedValue(name: string, ctx: ScanCtx, at: number): string | null {
    const r = ScriptActionRules.of().esc(name);
    const scope = ScriptActionRules.of().scopeStart(ctx.code, at);
    const begin = Math.max(scope, at - ASSIGN_WINDOW);
    // 允许带类型标注：`Path p = …`。
    const rx = new RegExp(`\\b${r}\\s*(?::\\s*[^=\\n]{0,40})?=(?![=>])\\s*([^\\n;]{1,200})`, "g");
    rx.lastIndex = begin;
    let rhs: string | null = null;
    for (let m = rx.exec(ctx.code); m && m.index < at; m = rx.exec(ctx.code)) {
      const tail = String(m[1] ?? "");
      const start = m.index + m[0].length - tail.length;
      rhs = ctx.text.slice(start, start + tail.length);
    }
    return rhs === null ? null : ScriptActionRules.of().literalInside(rhs);
  }

  /**
   * 本次调用所属代码块的起点：向上找到第一条缩进更小的非空行。
   * 该判定是“同函数”的近似——缩进更小的定义行（`def f():`、`void f() {`）就是函数边界。
   * 判断不明确时只是把赋值排除在外、落到送审，不会把不确定的值当成放行依据。
   */
  private scopeStart(code: string, at: number, indent = ScriptActionRules.of().indentOf(code, at)): number {
    let cursor = code.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
    while (cursor > 0) {
      const end = cursor - 1;
      const start = code.lastIndexOf("\n", Math.max(0, end - 1)) + 1;
      const line = code.slice(start, end);
      const lead = /^[ \t]*/.exec(line)?.[0].length ?? 0;
      if (line.trim() && lead < indent) return start;
      if (start >= cursor) break;
      cursor = start;
    }
    return 0;
  }

  // 该位置所在行的缩进宽度。
  private indentOf(code: string, at: number): number {
    const start = code.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
    const lead = /^[ \t]*/.exec(code.slice(start, at));
    return lead ? lead[0].length : 0;
  }

  // 赋值右侧的写法里取出字面量：直接是字面量，或是 `Path("…")` / `new File("…")` 等单参构造。
  private literalInside(expr: string): string | null {
    const s = String(expr ?? "").trim();
    const direct = ScriptActionRules.of().singleLiteral(s);
    if (direct !== null) return direct;
    const call = /^(?:new\s+)?[A-Za-z_$][\w$.]*\s*\(([\s\S]*)\)$/.exec(s);
    return call ? ScriptActionRules.of().singleLiteral(String(call[1] ?? "").trim()) : null;
  }

  /**
   * 目标判定。
   * 顺序与设计一致：目标可解析的路径按实际归属判定（任务根内放行、根外拒绝）；不可解析的才用产物目录
   * 启发与变量名兜底，其余进入审核。目标可解析的路径不依据目录名——`/etc/build` 不会因为目录名是 build 而放行。
   */
  private verdictOfTarget(guess: TargetGuess, ctx: ScanCtx): {decision: ScriptHit["decision"]; target: string; why: string} {
    const raw = String(guess.raw ?? "").trim();
    if (!raw) return {decision: "review", target: "（未给出字面目标）", why: "实参里没有可核对的目标"};

    const expanded = ScriptActionRules.of().expandEnv(raw);
    const unresolved = guess.how === "expr" || UNRESOLVED_RX.test(expanded);
    if (unresolved) {
      const artifact = ScriptActionRules.of().artifactOf(expanded) || ScriptActionRules.of().artifactOf(raw);
      if (artifact) return {decision: "allow", target: "", why: ""};
      const why = guess.how === "expr" ? "变量或表达式，没有同函数字面赋值" : "含变量、插值或通配符";
      return {decision: "review", target: raw.slice(0, 160), why};
    }

    const np = LocalGuardRules.of().normLocal(expanded, ctx.root);
    if (!np) return {decision: "review", target: raw.slice(0, 160), why: "路径无法归一"};

    for (const dir of ctx.allowPaths) {
      const allowed = LocalGuardRules.of().normLocal(dir);
      if (allowed && PathsModel.of().isInside(np, allowed)) return {decision: "allow", target: "", why: ""};
    }

    const taskRoot = ctx.root ? LocalGuardRules.of().normLocal(ctx.root) : "";
    if (taskRoot !== "" && PathsModel.of().isInside(np, taskRoot)) return {decision: "allow", target: "", why: ""};
    return {decision: "deny", target: raw.slice(0, 160), why: "目标落在任务根外"};
  }

  // 展开临时目录与家目录变量。其余变量无法静态取值，仍按不可解析处理。
  private expandEnv(text: string): string {
    const vars: Record<string, string> = {TMPDIR: process.env.TMPDIR ?? "", HOME: process.env.HOME ?? homedir()};
    return text.replace(/(?:\$\{?(\w+)\}?|%(\w+)%)/g, (whole: string, braced: string | undefined, bare: string | undefined) => {
      const value = vars[String(braced ?? bare ?? "").toUpperCase()];
      return value ? value : whole;
    });
  }

  // 目标片段里是否有构建产物目录名。
  private artifactOf(text: string): boolean {
    const segments = String(text ?? "")
      .split(/[^\w./-]+/)
      .flatMap((x) => x.split("/"))
      .map((x) => x.replace(/^\.+/, "").toLowerCase())
      .filter(Boolean);
    return segments.some((x) => ARTIFACT_SEGMENTS.includes(x));
  }

  // 取出实参里的字符串字面量；转义序列保留，只去除两侧引号。
  private literalsOf(args: string): string[] {
    const text = String(args ?? "");
    const out: string[] = [];
    STRING_RX.lastIndex = 0;
    let m = STRING_RX.exec(text);
    while (m) {
      const raw = String(m[0] ?? "");
      out.push(raw.length > 1 ? raw.slice(1, -1) : raw);
      m = STRING_RX.exec(text);
    }
    return out;
  }

  // 正则字面量的转义。
  private esc(s: string): string {
    return String(s ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // 组装一条命中。片段取命中所在行的原文，便于直接定位。
  private hit(
    call: CallSite,
    ctx: ScanCtx,
    parts: {decision: ScriptHit["decision"]; target: string; why: string; expr: string},
  ): ScriptHit {
    const lines = ctx.text.split("\n");
    const line = lines[call.line - 1] ?? "";
    return {
      file: ctx.file,
      line: call.line,
      kind: call.rule.kind,
      ruleId: call.rule.id,
      confidence: call.rule.confidence,
      label: KIND_LABEL[call.rule.kind],
      call: call.call,
      expr: parts.expr,
      target: parts.target,
      decision: parts.decision,
      shape: `${call.rule.id}|${call.call}`,
      hash: ctx.hash,
      why: parts.why,
      snippet: String(line.trim()).slice(0, 120),
    };
  }
}

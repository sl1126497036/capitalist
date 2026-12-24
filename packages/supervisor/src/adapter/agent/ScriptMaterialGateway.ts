/** 执行前的脚本正文判定：从命令定位会执行的脚本、源目录与包脚本，读取正文后交给规则层，
 *  得出放行、拒绝或送审。本闸只做材料判定，不建申请；审核请求由 guardGate 统一登记。 */

import fs from "node:fs";
import {join, relative, resolve} from "node:path";

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LocalGuardRules} from "../../model/rules/LocalGuardRules";
import {PathsModel} from "../../model/record/PathsModel";
import {PolicyGateRules} from "../../model/rules/PolicyGateRules";
import {DEFAULT_ALLOW_PATHS, ScriptActionRules} from "../../model/rules/ScriptActionRules";
import {ScriptShellRules} from "../../model/rules/ScriptShellRules";
import {ScriptTargetRules} from "../../model/rules/ScriptTargetRules";
import type {Policy} from "../../model/policy/PolicyModel";
import type {ScriptHit, ScriptKind, ScriptTarget, ScriptVerdict} from "../../kernel/Types";


// 单个脚本的读取上限。超过该体积的通常是生成物或打包产物，扫描正文既慢又无意义。
const DEFAULT_MAX_BYTES = 512 * 1024;

// 一次判定最多记录的命中数，用于说明；拦截只取第一条。
const MAX_HITS = 3;

// 源目录最多读取的文件数与目录深度。将整棵源码树加载进 hook 既慢又无必要。
const MAX_DIR_FILES = 40;
const MAX_DIR_DEPTH = 3;

// 判据缓存条数上限。命中同一批文件的重复执行直接复用上一次判定的结论。
const MAX_CACHE = 200;

// 目录扫描时整片跳过的目录名：依赖与构建产物。
const SKIP_DIRS: readonly string[] = [
  "node_modules", "dist", "build", "out", "target", "coverage", "__pycache__", "venv", ".venv",
];

// 正文本身是命令的脚本：按扩展名、命令头或 shebang 识别。
const SHELL_EXTS: readonly string[] = ["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "bat", "ps1"];
const SHELL_HEADS: readonly string[] = ["bash", "sh", "zsh", "dash", "ksh", "fish", "source", "cmd", "powershell"];
const SHEBANG_RX = /^#!.*\b(?:bash|sh|zsh|dash|ksh|fish|pwsh)\b/i;

// 判定所需的入参。
interface InspectArgs {
  root: string | null;
  policy: Policy;
  cmd: string;
}

// 包脚本的正文来源，只取 scripts 表。
interface PackageJson {
  scripts?: Record<string, string>;
}

// 一个文件的读取上下文。
interface ScanMeta {
  display: string;
  head: string;
  maxBytes: number;
  args: InspectArgs;
  allowPaths: readonly string[];
}

// 一处命中所需的字段。
interface HitParts {
  file: string;
  line: number;
  text: string;
  call: string;
  ruleId: string;
  kind: ScriptKind;
  label: string;
  decision: ScriptHit["decision"];
  target: string;
  why: string;
  hash: string;
}

// 逻辑行：续行拼接后的文本与起始行号。
interface LogicalLine {
  line: number;
  text: string;
}

export class ScriptMaterialGateway {
  private static instance: ScriptMaterialGateway | null = null;

  // 同一文件在同样判据下不重复读取；键含 mtime 与体积，文件改动后即失效。
  private readonly cache = new Map<string, ScriptHit[]>();
  // 规则表签名按守卫对象缓存，守卫热加载后自动生成新对象。
  private readonly sigs = new WeakMap<Policy, string>();

  static of(): ScriptMaterialGateway {
    return (ScriptMaterialGateway.instance ??= new ScriptMaterialGateway());
  }

  /**
   * 判定一条命令要执行的脚本正文：`deny` 命中且目标可解析，`review` 命中但目标不可解析，`pass` 放行。
   * @param args `root` 是任务根，`policy` 取脚本闸配置，`cmd` 是命令原文。
   */
  inspect(args: InspectArgs): ScriptVerdict {
    const cfg = args.policy.scriptGuard;
    if (!cfg || cfg.enabled === false) return {decision: "pass", hits: []};
    // 没有规则表就无从判定：守卫未声明 script_rules 时本闸不生效。
    if (args.policy.scriptRules.length === 0) return {decision: "pass", hits: []};

    const maxBytes = cfg.max_bytes && cfg.max_bytes > 0 ? cfg.max_bytes : DEFAULT_MAX_BYTES;
    const allowPaths = cfg.allow_paths ?? DEFAULT_ALLOW_PATHS;
    // 判定覆盖全部目标：命中条数只影响说明与载荷，不决定是否继续扫描。
    const hits: ScriptHit[] = [];
    for (const target of ScriptTargetRules.of().targets(args.cmd, args.root)) {
      hits.push(...this.judgeTarget(target, {display: "", head: target.head, maxBytes, args, allowPaths}));
    }

    const decision: ScriptVerdict["decision"] = hits.some((h) => h.decision === "deny")
      ? "deny"
      : hits.some((h) => h.decision === "review")
        ? "review"
        : "pass";
    return {decision, hits};
  }

  /**
   * 拒绝时给工作进程的说明。只给出命中的位置与写法，不提供替代脚本。
   *
   * @param verdict {@link inspect} 的结果。
   */
  notice(verdict: ScriptVerdict): string {
    const head = verdict.hits.find((h) => h.decision === "deny");
    if (!head) return "";
    const lines = verdict.hits
      .filter((h) => h.decision === "deny")
      .slice(0, MAX_HITS)
      .map((h) => `${h.file}:${h.line} ${h.label} → ${h.target}`);
    return `【脚本正文拦截】即将执行的脚本里有破坏性写法：\n${lines.join("\n")}\n` +
      `${head.file}:${head.line} ${head.snippet}\n` +
      "删除与改写只允许落在任务根内，且目标要写成字面量路径；执行删除命令或破坏性 SQL 的动作需交回用户确认。";
  }

  // 单个目标：文件读取正文，源目录读取其中源码，包脚本取 scripts 表。
  private judgeTarget(target: ScriptTarget, meta: ScanMeta): ScriptHit[] {
    if (target.kind === "package") return this.packageHits(target, meta);
    if (target.kind === "dir") return this.dirHits(target, meta);
    return this.fileHits(target, meta);
  }

  // 包脚本：正文是命令，交给逐行判定。
  private packageHits(target: ScriptTarget, meta: ScanMeta): ScriptHit[] {
    const pkg = JsonFileUtils.of().readJson<PackageJson>(resolve(target.base, "package.json"), {});
    const body = pkg.scripts?.[target.name];
    if (!body) return [];
    const file = `${target.base}/package.json`;
    return this.bodyHits(String(body), {...meta, display: file, head: target.head});
  }

  // 脚本文件：仅读取任务根内、体积上限内、不含二进制内容（NUL）的文件。
  private fileHits(target: ScriptTarget, meta: ScanMeta): ScriptHit[] {
    const np = this.insideOf(target, meta.args.root);
    if (!np) return [];
    return this.scanFile(np, {...meta, display: target.name, head: target.head});
  }

  // 源目录：按扩展名收集源码，逐个扫描正文。目录与文件数都有上限。
  private dirHits(target: ScriptTarget, meta: ScanMeta): ScriptHit[] {
    const np = this.insideOf(target, meta.args.root);
    if (!np) return [];
    const hits: ScriptHit[] = [];
    for (const file of this.sourceFiles(np, target.exts ?? [])) {
      const display = relative(target.base, file);
      hits.push(...this.scanFile(file, {...meta, display, head: target.head}));
    }
    return hits;
  }

  // 目标归一后必须落在任务根内，否则不读取正文。
  private insideOf(target: ScriptTarget, root: string | null): string {
    const np = LocalGuardRules.of().normLocal(target.name, target.base);
    const taskRoot = root ? LocalGuardRules.of().normLocal(root) : "";
    if (!np || taskRoot === "" || !PathsModel.of().isInside(np, taskRoot)) return "";
    return np;
  }

  /**
   * 目录下的源码文件，按路径排序；跳过隐藏目录、依赖目录与构建产物目录。
   * 产物目录里是编译结果，扫描该目录既慢、结论又不可靠：其中的删除调用并不是本次要执行的代码。
   */
  private sourceFiles(dir: string, exts: readonly string[]): string[] {
    const out: string[] = [];
    const walk = (cur: string, depth: number): void => {
      if (out.length >= MAX_DIR_FILES || depth > MAX_DIR_DEPTH) return;
      let names: string[];
      try {
        names = fs.readdirSync(cur).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (out.length >= MAX_DIR_FILES) return;
        if (name.startsWith(".") || SKIP_DIRS.includes(name)) continue;
        const full = join(cur, name);
        let isDir = false;
        try {
          isDir = fs.statSync(full).isDirectory();
        } catch {
          continue;
        }
        if (isDir) {
          walk(full, depth + 1);
          continue;
        }
        if (exts.some((ext) => name.toLowerCase().endsWith(ext))) out.push(full);
      }
    };
    walk(dir, 0);
    return out;
  }

  // 读取一个文件的正文并判定。命中结果按 mtime 与体积缓存，重复执行不再读盘。
  private scanFile(np: string, meta: ScanMeta): ScriptHit[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(np);
    } catch {
      return [];
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > meta.maxBytes) return [];

    const key = `${np}|${meta.display}|${meta.head}|${stat.mtimeMs}|${stat.size}|${this.sigOf(meta)}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    let text = "";
    try {
      text = fs.readFileSync(np, "utf8");
    } catch {
      return [];
    }
    const hits = text.includes("\u0000") ? [] : this.contentHits(np, text, meta, (stat.mode & 0o111) !== 0);
    if (this.cache.size >= MAX_CACHE) this.cache.clear();
    this.cache.set(key, hits);
    return hits;
  }

  // 正文判定：正文本身是命令的，按命令行判定；其余按规则表定位调用形状。
  private contentHits(np: string, text: string, meta: ScanMeta, executable: boolean): ScriptHit[] {
    if (this.isShell(np, meta.head, text, executable)) return this.bodyHits(text, meta);
    const lang = this.extOf(np);
    const scan = ScriptActionRules.of().scan(text, meta.display, {
      root: meta.args.root,
      lang,
      rules: meta.args.policy.scriptRules,
      allowPaths: meta.allowPaths,
      hash: PolicyGateRules.of().hashContent(text),
    });
    return scan.hits.filter((h) => h.decision !== "allow");
  }

  /**
   * 正文是否按命令行判定：命令头、扩展名、shebang 三者任意成立即可；无扩展名的可执行文件同样按命令判定，
   * 否则 `bash` 语法里的 `rm -rf` 在代码路径上没有可匹配的调用形状。
   */
  private isShell(np: string, head: string, text: string, executable: boolean): boolean {
    const ext = this.extOf(np);
    if (SHELL_HEADS.includes(String(head ?? "").toLowerCase())) return true;
    if (SHELL_EXTS.includes(ext)) return true;
    if (ext === "" && executable) return true;
    return SHEBANG_RX.test(text.slice(0, 80));
  }

  /**
   * 正文本身就是命令（shell 脚本、包脚本）：逐行套用已配置的硬红线与删除判定。
   * 删除目标可解析时判定归属，含变量或通配符时送审，与代码路径同一套结论。
   * 逐行扫描后再定结论：命中记录条数有上限，判定结论没有上限，前几行的送审不会掩盖后面的越界删除。
   */
  private bodyHits(text: string, meta: ScanMeta): ScriptHit[] {
    const hits: ScriptHit[] = [];
    const hash = PolicyGateRules.of().hashContent(text);
    for (const logical of this.logicalLines(text)) {
      const gate = PolicyGateRules.of().evaluate(meta.args.policy, logical.text);
      const redline = gate.hits.find((h) => !h.defer);
      if (gate.decision === "BLOCK" && redline) {
        // 红线命中的目标即为该行原文，不写规则 id：拦截文案要能定位到具体命令。
        hits.push(this.lineHit({
          file: meta.display, line: logical.line, text: logical.text, call: meta.head,
          ruleId: redline.id, kind: "command", label: redline.label,
          decision: "deny", target: "", why: "", hash,
        }));
        break;
      }
      if (LocalGuardRules.of().detectAction(logical.text) !== "delete") continue;
      const verdict = ScriptShellRules.of().judge(logical.text, {root: meta.args.root, allowPaths: meta.allowPaths});
      if (verdict.decision === "allow") continue;
      const hit = this.lineHit({
        file: meta.display, line: logical.line, text: logical.text, call: meta.head,
        ruleId: "CMD-DELETE", kind: "delete", label: "删除本机内容",
        decision: verdict.decision, target: verdict.target, why: verdict.why, hash,
      });
      // 越界删除一经出现即可定案，后面的行不再检查；送审命中只记到上限为止，不影响继续判定。
      if (hit.decision === "deny") {
        hits.push(hit);
        break;
      }
      if (hits.length < MAX_HITS) hits.push(hit);
    }
    return hits;
  }

  // 续行拼接：行尾的 `\` 与下一行合并，行号取起始行。
  private logicalLines(text: string): LogicalLine[] {
    const raw = String(text ?? "").split("\n");
    const out: LogicalLine[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      let line = String(raw[i] ?? "");
      let next = i + 1;
      while (line.endsWith("\\") && next < raw.length) {
        line = `${line.slice(0, -1)} ${String(raw[next] ?? "")}`;
        next += 1;
      }
      out.push({line: i + 1, text: line});
      i = next - 1;
    }
    return out;
  }

  // 组装一条命中。片段取命中行的原文，便于直接定位。
  private lineHit(parts: HitParts): ScriptHit {
    const text = String(parts.text).trim();
    return {
      file: parts.file,
      line: parts.line,
      kind: parts.kind,
      ruleId: parts.ruleId,
      confidence: "high",
      label: parts.label,
      call: parts.call,
      expr: text.slice(0, 160),
      target: String(parts.target || text).slice(0, 160),
      decision: parts.decision,
      shape: `${parts.ruleId}|${parts.call}`,
      hash: parts.hash,
      why: parts.why,
      snippet: text.slice(0, 120),
    };
  }

  /**
   * 判据签名：规则表整份序列化后取哈希，任一字段改动旧结论即失效。
   * 编译后的规则里 `content`/`soft` 是正则对象，`JSON.stringify` 会将正则对象序列化为 `{}`，
   * 只改 pattern 时签名不变，缓存就会沿用旧结论；本方法把正则还原成源码再参与序列化。
   */
  private sigOf(meta: ScanMeta): string {
    let base = this.sigs.get(meta.args.policy);
    if (base === undefined) {
      const json = JSON.stringify(meta.args.policy.scriptRules, (_key: string, value: unknown) =>
        value instanceof RegExp ? `${value.source}/${value.flags}` : value,
      );
      base = PolicyGateRules.of().hashContent(json);
      this.sigs.set(meta.args.policy, base);
    }
    return `${base}|${meta.args.root ?? ""}|${meta.allowPaths.join(",")}|${meta.head}`;
  }

  // 扩展名，用于决定正文按命令还是按代码扫描。
  private extOf(name: string): string {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name ?? ""));
    return m ? String(m[1] ?? "").toLowerCase() : "";
  }
}

/** 守卫加载与红线判定。`evaluate()` 与归档 Python 实现 `Policy.gate()` 的判定结果必须一致——两套实现读同一份守卫文件，
 *  判定分叉会让“换一套实现复现问题”失去意义。对齐点：`requires: "url"` 前置、大小写不敏感 `skip_if`、
 *  命中片段前后各 30 字符、带 `defer` 的命中不计严重度、次序 BLOCK > NEED_USER > WARN。 */

import {existsSync, mkdirSync, readdirSync, readFileSync, statSync} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {TextUtils} from "../../kernel/util/TextUtils";
import {PolicyGateRules} from "../rules/PolicyGateRules";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config as configLoc, locks as locksLoc} from "../record/PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import type {
  PolicyData,
  GateResult,
  LocalGuardConfig,
  Redline,
  RedlineHit,
  SearchGuardConfig,
  ScriptGuardConfig,
  ScriptKind,
  ScriptRule,
} from "../../kernel/Types";

/**
 * 守卫文件的文件名约定：`<名>.policy.json`；`.contract.json` 同样识别，避免旧任务根的文件不被识别而无法启动。
 * 恰名为 `policy.json` / `contract.json` 的由 `BARE_POLICY_NAMES` 单独判断：该名不带前缀，无法与后缀规则共用一个正则。
 */
const POLICY_BASENAME = /\.(policy|contract)\.json$/i;
// 文件名恰为这两个的也是守卫（无前缀形态）。
const BARE_POLICY_NAMES: readonly string[] = Object.freeze(["policy.json", "contract.json"]);

// 规则对应的动作语义。取值非法时该条规则丢弃。
const SCRIPT_KINDS: readonly ScriptKind[] = ["delete", "command", "sql"];

/**
 * 编译后的脚本规则：守卫原文加上用于判定实参内容的正则。
 * `content` 是命中即拒绝的写法，`soft` 是命中后送审的写法；两者只对 `command` 与 `sql` 存在，
 * 下列两类判定的不是路径，而是实参里的命令或语句。
 */
export interface CompiledScriptRule extends ScriptRule {
  content?: RegExp;
  soft?: RegExp;
}

/**
 * 解析后的守卫策略，守卫裁决只依赖该结构。`failedRedlines` 非空表示有红线未生效，调用方须上报，不能当作规则齐备。
 */
export interface Policy {
  data: PolicyData;
  file: string;
  name: string;
  domain: string;
  redlines: Redline[];
  localGuard: LocalGuardConfig;
  // 搜索范围判定配置；未声明时按默认规则生效（开启、主目录纳入管控）。
  searchGuard: SearchGuardConfig;
  // 执行脚本的正文判定配置；未声明时按默认规则生效（开启、512 KB 上限）。
  scriptGuard: ScriptGuardConfig;
  // 脚本正文的判定规则表；未声明时为空，脚本闸不判定任何调用。
  scriptRules: CompiledScriptRule[];
  // 编译好的正则，按红线 id 索引。
  compiled: Map<string, RegExp>;
  /**
   * 编译失败的红线 id。上述红线不生效，记录在此供调用方上报，
   * 避免规则缺失而无从察觉。
   */
  failedRedlines: string[];
}

// 红线级别的严格度排序，用于“多条命中取最严”。
const LEVEL_RANK: Record<string, number> = {BLOCK: 3, NEED_USER: 2, WARN: 1};

// 守卫元信息：用于 policy_reload 事件的前后对比。
export interface PolicyMeta {
  redlineCount: number;
}

// reloadPolicy 的返回：包含上一份（prev）与当前一份（next）的元信息。
export interface HotPolicy {
  policy: Policy;
  file: string;
  mtimeMs: number;
  hash: string;
  // 与 prev 相比是否发生变化（mtime 或内容哈希任一不同即视为变化）。
  changed: boolean;
  // 解析失败时存在：说明沿用了上一份可用守卫。
  error?: string;
  prev?: PolicyMeta | undefined;
  next?: PolicyMeta | undefined;
}

/**
 * 守卫文件的读盘与解析结果。`ok` 为 false 时 `error` 给出可展示的原因。
 */
export type PolicySource =
  | { ok: true; file: string; raw: string; policy: Policy; mtimeMs: number }
  | { ok: false; error: string };

export class PolicyModel {
  private static instance: PolicyModel | null = null;

  static of(): PolicyModel {
    return (PolicyModel.instance ??= new PolicyModel());
  }

  // 本包自带的守卫目录：从 `dist/model/policy` 向上三级到包根，再进 `policies/`。
  private packagePoliciesDir(): string | undefined {
    const dir = resolve(__dirname, "..", "..", "..", "policies");
    return existsSync(dir) ? dir : undefined;
  }

  /**
   * 递归收集守卫文件。深度上限 3 层，跳过 `node_modules`、`.git` 与以 `.` 开头的目录。
   *
   * @returns 收集到的守卫文件绝对路径。目录不可读时返回空数组。
   */
  private collectPolicies(dir: string, depth = 3): string[] {
    const out: string[] = [];
    if (depth <= 0 || !existsSync(dir)) return out;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of entries) {
      if (name === "node_modules" || name === ".git" || name.startsWith(".")) continue;
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        out.push(...this.collectPolicies(full, depth - 1));
      } else if (POLICY_BASENAME.test(name) || BARE_POLICY_NAMES.includes(basename(name).toLowerCase())) {
        out.push(full);
      }
    }
    return out;
  }

  /**
   * 将守卫中的正则转换为 JS RegExp。守卫来自 Python 生态，可能带 `(?i)` 行内标志，JS 会直接抛错；
   * 失败一律返回 null，由上层计入 `Policy.failedRedlines` 上报，避免红线无声失效。
   * @returns 编译成功返回正则；标志无法翻译或正则非法时返回 null。
   */
  private compilePattern(pattern: string, ignoreCase?: boolean): RegExp | null {
    let src = pattern;
    const flags = new Set<string>();
    if (ignoreCase) flags.add("i");

    const inline = /^\(\?([imsx]+)\)/.exec(src);
    if (inline) {
      const raw = inline[1] ?? "";
      if (raw.includes("i")) flags.add("i");
      if (raw.includes("m")) flags.add("m");
      if (raw.includes("s")) flags.add("s");
      if (raw.includes("x")) return null; // JS 无详细模式，无法等价翻译
      src = src.slice(inline[0].length);
    }

    try {
      return new RegExp(src, [...flags].join(""));
    } catch {
      return null;
    }
  }

  /**
   * 编译全部红线的正则。
   *
   * @returns 编译成功的 id -> 正则映射，以及编译失败的 id 列表。
   */
  private compileRedlines(redlines: Redline[]): { map: Map<string, RegExp>; failed: string[] } {
    const map = new Map<string, RegExp>();
    const failed: string[] = [];
    for (const r of redlines) {
      if (!r.id || typeof r.pattern !== "string") continue;
      const rx = this.compilePattern(r.pattern, r.ignore_case);
      if (rx) map.set(r.id, rx);
      else failed.push(r.id);
    }
    return {map, failed};
  }

  /**
   * 编译脚本规则表。
   * 逐条校验，不合格的一条直接丢弃：规则表按条声明，缺一条只影响该条覆盖的写法，
   * 与红线整体失效不同，不需要汇总上报。丢弃的情形有三类——没有调用形状（无法定位）、
   * 中置信却既无接收者类型也无语言限定（判据无从核对）、`pattern` 正则非法（命中恒假）。
   */
  private compileScriptRules(raw: unknown): CompiledScriptRule[] {
    if (!Array.isArray(raw)) return [];
    const out: CompiledScriptRule[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const r = item as Partial<ScriptRule>;
      const id = typeof r.id === "string" ? r.id.trim() : "";
      if (!id) continue;
      if (!SCRIPT_KINDS.includes(r.kind as ScriptKind)) continue;
      if (r.confidence !== "high" && r.confidence !== "medium") continue;
      if (r.decision !== undefined && r.decision !== "deny") continue;

      const names = PolicyModel.of().stringList(r.names);
      const receivers = PolicyModel.of().stringList(r.receivers);
      const langs = PolicyModel.of().stringList(r.langs);
      if (names.length === 0) continue;
      // 中置信的判据是接收者类型或语言限定；两者均无时无从核对，按缺规则处理。
      if (r.confidence === "medium" && receivers.length === 0 && langs.length === 0) continue;

      const rule: CompiledScriptRule = {
        id,
        kind: r.kind as ScriptKind,
        confidence: r.confidence,
        names,
        ...(receivers.length > 0 ? {receivers} : {}),
        ...(langs.length > 0 ? {langs: langs.map((x) => x.toLowerCase())} : {}),
        ...(r.bare === true ? {bare: true} : {}),
      };

      const pattern = typeof r.pattern === "string" ? r.pattern : "";
      if (pattern) {
        const rx = this.compilePattern(pattern);
        if (!rx) continue;
        rule.content = rx;
      } else if (rule.kind !== "delete") {
        // 命令与 SQL 靠 pattern 判定破坏性内容；缺少该正则时无法判定命中内容，按缺规则处理。
        continue;
      }

      const soft = typeof r.softPattern === "string" ? r.softPattern : "";
      const softRaw = (item as unknown as Record<string, unknown>)["soft_pattern"];
      const softText = soft || (typeof softRaw === "string" ? softRaw : "");
      if (softText) {
        const rx = this.compilePattern(softText);
        if (rx) rule.soft = rx;
      }
      out.push(rule);
    }
    return out;
  }

  // 读取字符串数组，去掉空白项与非字符串项。
  private stringList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((x) => (typeof x === "string" ? x.trim() : "")).filter((x) => x !== "");
  }

  /**
   * 将守卫原始数据转换为 {@link Policy}。
   *
   * 缺 `name` 时取文件所在目录名，`redlines` 不是数组时按空数组处理。
   */
  private toPolicy(data: PolicyData, file: string): Policy {
    const redlines = Array.isArray(data.redlines) ? data.redlines : [];
    const {map, failed} = this.compileRedlines(redlines);
    return {
      data,
      file,
      name: typeof data.name === "string" && data.name ? data.name : basename(dirname(file)),
      domain: typeof data.domain === "string" ? data.domain : "",
      redlines,
      localGuard: (data.local_guard ?? {}) as LocalGuardConfig,
      searchGuard: (data.search_guard ?? {}) as SearchGuardConfig,
      scriptGuard: (data.script_guard ?? {}) as ScriptGuardConfig,
      scriptRules: this.compileScriptRules(data.script_rules),
      compiled: map,
      failedRedlines: failed,
    };
  }

  /**
   * 可用守卫名清单，按字典序返回。供报错时列出可选项。
   *
   * @param searchDirs 额外的搜索目录，含义同 {@link iterPolicies}。
   */
  policyNames(searchDirs: readonly string[] = []): string[] {
    const names = new Set<string>();
    for (const file of this.iterPolicies(searchDirs)) {
      const d = JsonFileUtils.of().readJson<PolicyData | null>(file, null);
      if (!d) continue;
      names.add(d.name || basename(dirname(file)));
    }
    return [...names].sort();
  }

  /**
   * 该字符串是否视为“文件路径”（而非守卫名）：任意 `.json` 后缀。
   *
   * 路径形态的 spec 直接作为文件读取；其余按守卫名 / 末级目录名在搜索目录中查找。
   */
  private looksLikePath(spec: string): boolean {
    return /\.json$/i.test(spec);
  }

  /**
   * 按名字或路径定位守卫文件，不读内容。名字形态遍历 `iterPolicies` 匹配 `name` 或所在目录名；
   * `loadPolicy` 与 `readPolicyFile` 共用这份解析，避免“同名守卫谁优先”出现两种结论。
   */
  private locatePolicy(spec: string, searchDirs: readonly string[]): string | null {
    const s = String(spec ?? "").trim();
    if (!s) return null;
    if (this.looksLikePath(s)) return s;

    const wanted = s.toLowerCase();
    for (const file of this.iterPolicies(searchDirs)) {
      const d = JsonFileUtils.of().readJson<PolicyData | null>(file, null);
      if (!d) continue;
      const byName = String(d.name ?? "").toLowerCase();
      const byDir = basename(dirname(file)).toLowerCase();
      if (byName === wanted || byDir === wanted) return file;
    }
    return null;
  }

  /**
   * 按名字或路径加载守卫。找不到或无法读取时返回 null，由调用方决定报错还是改用默认。
   * @param spec 守卫名、文件路径，或 `minimal`（通用默认守卫）
   * @param searchDirs 额外的搜索目录（宿主 skills/ 等），由顶层传入
   */
  loadPolicy(spec: string, searchDirs: readonly string[] = []): Policy | null {
    const file = this.locatePolicy(spec, searchDirs);
    if (!file) return null;
    const d = JsonFileUtils.of().readJson<PolicyData | null>(file, null);
    return d ? this.toPolicy(d, file) : null;
  }

  metaOf(policy: Policy): PolicyMeta {
    return {redlineCount: policy.redlines.length};
  }

  /**
   * 解析守卫文件。读盘与 JSON 解析分两步返回错误，调用方据此在热加载时保留上一份可用守卫。
   * @param spec 守卫名或文件路径；`searchDirs` 是额外的搜索目录，含义同 `iterPolicies`。
   */
  readPolicyFile(spec: string, searchDirs: readonly string[] = []): PolicySource {
    const file = this.locatePolicy(spec, searchDirs);
    if (!file) {
      return {
        ok: false,
        error: this.looksLikePath(String(spec ?? "").trim())
          ? `读不到守卫文件：${String(spec ?? "").trim()}`
          : `找不到守卫：${spec}`,
      };
    }

    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      return {ok: false, error: `读不到守卫文件：${file}${code ? `（${code}）` : ""}`};
    }

    let data: PolicyData;
    try {
      data = JSON.parse(raw) as PolicyData;
    } catch (e) {
      return {ok: false, error: `守卫 JSON 解析失败：${TextUtils.errText(e)}`};
    }

    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    return {ok: true, file, raw, policy: this.toPolicy(data, file), mtimeMs};
  }

  /**
   * 列出被放宽的红线：被删除的，或级别下调的。放宽属于操作者的显式决定，这里只报告不阻断。
   */
  weakenedRedlines(prev: PolicyData, next: PolicyData): string[] {
    const before = Array.isArray(prev.redlines) ? prev.redlines : [];
    const after = new Map((Array.isArray(next.redlines) ? next.redlines : []).map((r) => [r.id, r]));
    const out: string[] = [];
    for (const r of before) {
      const now = after.get(r.id);
      if (!now) {
        out.push(`${r.id} 已删除`);
        continue;
      }
      const was = LEVEL_RANK[String(r.level)] ?? 0;
      const is = LEVEL_RANK[String(now.level)] ?? 0;
      if (is < was) out.push(`${r.id} 由 ${r.level} 降为 ${now.level}`);
    }
    return out;
  }

  private prevPolicyPath(root: string): string {
    return configLoc.policyPrev(root);
  }

  savePrevPolicy(root: string, data: PolicyData): void {
    JsonFileUtils.of().writeJson(this.prevPolicyPath(root), data);
  }

  readPrevPolicy(root: string): PolicyData | null {
    return JsonFileUtils.of().readJson<PolicyData | null>(this.prevPolicyPath(root), null);
  }

  /**
   * 将守卫数据原子写回文件（回滚与监工自行调整编排层时使用）。
   *
   * @throws 落盘失败时抛出。
   */
  writePolicyFile(file: string, data: PolicyData): void {
    JsonFileUtils.of().writeJson(file, data);
  }

  /**
   * 分片级模型优先级链：分片 model -> 守卫 default_model -> 命令行 --worker-model -> 宿主默认。
   * 返回去重后的非空候选，末尾追加一个 undefined 作为最终默认值；`resolveShardModel` 取首项，`resolveShardModelFallback` 取次项。
   * @param cliModel 命令行指定的模型；为 undefined 时不参与该来源。
   */
  shardModelChain(
    shard: { model?: string | undefined },
    policy: Policy,
    cliModel?: string | undefined,
  ): (string | undefined)[] {
    const raw = [
      shard?.model,
      (policy.data as { default_model?: string }).default_model,
      cliModel,
    ];
    const chain: (string | undefined)[] = [];
    for (const m of raw) {
      if (m === undefined) continue;
      if (chain[chain.length - 1] !== m) chain.push(m);
    }
    chain.push(undefined); // 末尾 undefined = 宿主默认，作为最终默认值
    return chain;
  }

  /**
   * 实际选用的模型：优先级链的第一档。
   *
   * @returns 模型名；链上无候选时返回 undefined，表示使用宿主默认。
   */
  resolveShardModel(
    shard: { model?: string | undefined },
    policy: Policy,
    cliModel?: string | undefined,
  ): string | undefined {
    return this.shardModelChain(shard, policy, cliModel)[0];
  }

  /**
   * 启动即失败时的回退模型：优先级链的下一档。
   *
   * @returns 模型名；无下一档时返回 undefined，表示使用宿主默认。
   */
  resolveShardModelFallback(
    shard: { model?: string | undefined },
    policy: Policy,
    cliModel?: string | undefined,
  ): string | undefined {
    const c = this.shardModelChain(shard, policy, cliModel);
    return c.length > 1 ? c[1] : undefined;
  }

  /**
   * 按优先级产出守卫文件路径：本包自带的在前，随后是按传入顺序的调用方目录（宿主的 `skills/`，由 `HostPaths` 解析），
   * 用户安装的领域守卫因此不会因同名而遮蔽自带守卫。搜索目录由调用方传入，本模块不查询：宿主配置目录名属于宿主层信息。
   * @param searchDirs 额外的搜索目录。
   * @returns 守卫文件绝对路径；同一文件可能在两组目录各出现一次，调用方需自行去重。
   */
  * iterPolicies(searchDirs: readonly string[] = []): Generator<string> {
    const pkg = this.packagePoliciesDir();
    if (pkg) yield* this.collectPolicies(pkg);
    for (const base of searchDirs) {
      yield* this.collectPolicies(base);
    }
  }
}

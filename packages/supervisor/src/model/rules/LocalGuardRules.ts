/** 本机文件系统边界：判定一次动作碰到的路径，不写申请、不写入磁盘。
 *  顺序即优先级：敏感路径或文件名（拒绝，不接受理由）→ 任务根内 / `allow_roots`（放行）→ 只读白名单（限读）→ 转申请。
 *  是否批准只依据申请记录，不看写入方给出的理由。 */
import {existsSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, join, resolve} from "node:path";


import type {Policy} from "../policy/PolicyModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {PathsModel} from "../record/PathsModel";
import {ledger as ledgerLoc} from "../record/PathLayoutModel";
import {ShellSyntaxRules} from "./ShellSyntaxRules";
import type {ActionKind, LocalDecision, LocalHit} from "../../kernel/Types";


// 本机边界判定结果。`hits` 给出拒绝或放行的具体依据。
export interface LocalCheckResult {
  decision: LocalDecision;
  hits: LocalHit[];
}


/**
 * 判定的额外输入。由上层（agent / cli）注入，core 不反向依赖宿主注册表。
 *
 * 技能根按宿主配置目录展开，只有上层知道当前装了哪些宿主；本模块只接收结果。
 */
export interface LocalCheckExtra {
  // 各宿主 `skills/` 目录：其下任意文件的只读访问均放行。
  skillRoots?: string[];
  // 各宿主插件缓存目录：其下须位于含 `SKILL.md` 的技能包内才放行。
  skillCacheRoots?: string[];
}


/**
 * 即便落在技能目录里也不放行的文件名。
 *
 * 凭据不属于“资料”。这条不依赖守卫配置：默认守卫未列敏感名时，白名单也不能将技能包里
 * 一起打包进来的 `.env` 或私钥读取出来。
 */
const HARD_SECRET_RX =
  /^(?:\.env(?:\.[\w.-]+)?|\.netrc|\.npmrc|\.pgpass|id_[rd]sa|id_ecdsa|id_ed25519|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;


// 敏感名判定结果：`deny` 不可申请，`soft` 需说明用途。
interface SensitiveVerdict {
  kind: "deny" | "soft";
  why: string;
}


/**
 * 写动作粗判。删除动作由命令位置解析，避免把上报文本里引用的删除命令当成真实调用。
 */
const WRITE_RX =
  /(?:>{1,2}\s*\S|tee\s|touch\s|mkdir\s|cp\s|mv\s|write_text|\.write\(|Set-Content|Out-File)/i;

// 不落盘的重定向：丢弃输出（>/dev/null、&>/dev/null）、复制或关闭文件描述符（2>&1、2>&-）。
// 这些写法仅改变输出去向，不写文件，不能据此判定为 write；其余指向真实文件的重定向（含 &>file，
// 等价 >file 2>&1）仍由 WRITE_RX 判定。
const HARMLESS_REDIRECT_RX =
  /(?:\d*>&\d+|\d*>&-|\d*>\s*\/dev\/null|&\s*>\s*\/dev\/null)/g;

// 说明类参数的值：capitalist 的 --note / --evidence 是备注与产出物描述，其中提及的路径不是本机访问目标。
// 仅在确认命令段为 capitalist 时使用（见 stripPatternArgs），不得全局剥离。
const TEXT_OPT_RX = /--(?:note|evidence)\b[= ]+(?:"[^"]*"|'[^']*'|[^\s'";|&)]+)/g;

// grep 族的模式参数值：-e / --regexp 后是正则模式，不是被读取的文件。仅在 grep/rg 命令段内使用，
// 避免 node -e / ruby -e / perl -e 的内联代码被误作 grep 模式剥离而漏掉其中的文件访问。
const GREP_E_RX = /(?:^|[\s;|&])(?:-e|--regexp)\b[= ]+(?:"[^"]*"|'[^']*'|[^\s'";|&)]+)/g;

const DELETE_COMMAND_RX = /^(?:rm|rmdir|del|erase|remove-item|unlink)$/i;

const WINDOWS_DELETE_RX = /^(?:del|erase|rmdir)$/i;

const DELETE_API_RX = /\b(?:shutil\.rmtree|os\.remove|os\.unlink)\s*\(\s*([^)]*)/gi;

const DELETE_API_HEAD_RX = /^(?:shutil\.rmtree|os\.remove|os\.unlink)\s*\(/i;

const SHELL_INTERPRETER_RX = /^(?:bash|sh|zsh|dash|ksh|fish|cmd)$/i;

const PYTHON_INTERPRETER_RX = /^(?:python|python2|python3|py)$/i;

const CODE_EVAL_RX = /^(?:node|nodejs|ruby|perl)$/i;

const SHELL_CODE_OPTION_RX = /^(?:-[A-Za-z]*c|\/c)$/i;

const PYTHON_CODE_OPTION_RX = /^-[A-Za-z]*c$/;

const EVAL_CODE_OPTION_RX = /^-[A-Za-z]*e$/;

const POWERSHELL_RX = /^(?:powershell|pwsh)$/i;

const POWERSHELL_CODE_OPTION_RX = /^(?:-command|-c)$/i;

const SHELL_CONTROL_WORD_RX = /^(?:if|then|else|elif|do|while|until|!|\{|\})$/i;

// 目标里出现此类字符就无法确认具体路径：通配符、变量、大括号展开、家目录简写。
const DEL_UNSAFE_RX = /[*?[\]$%{}~]/;


// URL 先整段剥离：远端路径不是本机路径。与归档的 Python 实现 `_URL_RX` 同源。
const URL_RX = /[A-Za-z][A-Za-z0-9+.\-]*:\/\/[^\s'";|&)]+/g;


// 引号里以 `~` / `/` / 盘符开头的串整体取出。
const QUOTED_RX = /(['"])((?:~|\/|[A-Za-z]:[\\/])[^'"]*)\1/g;


/**
 * 裸路径。前置字符集与归档的 Python 实现 `_PATH_RX` 逐字一致，两边不一致会让同一条命令
 * 提取出不同的路径集合，`local_check` 随之给出不同结论。
 */
const PATH_RX =
  /(?:^|[\s'"=:(\[,])(~[\\/][^\s'";|&)]*|[A-Za-z]:[\\/][^\s'";|&)]*|\/[^\s'";|&)]+)/g;

// shell 中反斜杠转义的空格（如 `/Library/Internet\ Plug-Ins/...`）属于路径本身。提取前先替换为占位符，
// 否则 PATH_RX 在空白处截断，只取到 `/Library/Internet\`；提取成路径后再还原为空格。占位符不是空白字符。
const ESCAPED_SPACE = "\u0000";


/**
 * 内核伪文件系统与设备节点。`/dev/null` 一类的写入重定向在命令行里极常见，此类路径不是任务数据，
 * 也不存在“先登记理由”的余地：这类路径永远在任务根之外，按越界处理会让正常命令全部停在
 * 判定环节。
 */
const PSEUDO_PATH_RX = /^\/(?:dev|proc|sys)(?:\/|$)/i;


/**
 * 双斜杠开头且只有一段的写法是命令行开关（`tasklist //FI`），不是 UNC 路径。
 * UNC 形如 `//server/share`，至少三段。
 */
const SWITCH_LIKE_RX = /^\/\/[^/]+$/;

export class LocalGuardRules {
  private static instance: LocalGuardRules | null = null;

  static of(): LocalGuardRules {
    return (LocalGuardRules.instance ??= new LocalGuardRules());
  }

  // 理由登记文件的绝对路径：`<root>/.capitalist/ledger/justify.jsonl`。
  justifyPath(root: string): string {
    return ledgerLoc.justify(root);
  }

  /**
   * 消除 `.` 与 `..` 段，`..` 不越过根。
   *
   * 边界判定全部建立在字符串前缀比较上，未消点的路径会让 `任务根/../../../etc/passwd`
   * 以任务根开头而被判成根内。相对路径由 `resolve` 消点，绝对路径必须在本处消点。
   * 只做字符串运算，不访问文件系统，因此不存在“与实际文件不一致”的中间态。
   *
   * @returns 消点后的路径；输入为空时返回空串。
   */
  private collapseDots(s: string): string {
    // UNC 与盘符的根段长度不同，先分离出来，其余按段处理。
    const unc = /^\/\/[^/]+\/[^/]+\/?/.exec(s);
    const drive = /^([A-Za-z]:)\/?/.exec(s);

    let root = "";
    let rest = s;
    if (unc) {
      root = unc[0].replace(/\/+$/, "");
      rest = s.slice(unc[0].length);
    } else if (drive) {
      root = `${drive[1]}/`;
      rest = s.slice(drive[0].length);
    } else if (s.startsWith("/")) {
      root = "/";
      rest = s.slice(1);
    }

    const out: string[] = [];
    for (const seg of rest.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        out.pop();
        continue;
      }
      out.push(seg);
    }

    const joined = out.join("/");
    if (!joined) return root;
    if (!root) return joined;
    return root.endsWith("/") ? `${root}${joined}` : `${root}/${joined}`;
  }

  /**
   * 规范成小写正斜杠的绝对路径，供比较使用。处理 Git Bash 的 `/d/work`（须还原成 `d:/work`，否则永远和守卫里写的
   * `D:/...` 对不上）、`~` 开头、相对路径（按任务根解析）、含 `.` / `..` 的绝对路径。这是路径归属判定的唯一归一入口：
   * 判定方各自调用 `isInside` 比较，两个串均由本模块产出，消点仅在此处做一次。
   * @param base 相对路径的解析基准，默认取当前工作目录。@returns 归一后的路径；输入为空时返回空串。
   */
  normLocal(p: string, base?: string | null): string {
    let s = String(p ?? "").trim().replace(/\\/g, "/");
    if (!s) return "";

    const drive = /^\/([A-Za-z])\//.exec(s);
    if (drive) s = `${drive[1]}:/${s.slice(3)}`;

    if (s.startsWith("~")) {
      s = `${homedir().replace(/\\/g, "/")}${s.slice(1)}`;
    } else if (!s.startsWith("/") && !/^[A-Za-z]:\//.test(s)) {
      s = resolve(base ?? process.cwd(), s).replace(/\\/g, "/");
    }
    return PathsModel.of().normalizeForCompare(LocalGuardRules.of().collapseDots(s));
  }

  /**
   * 该路径（或其上级、下级）是否存在仍在有效期内的理由登记。
   *
   * @param ttlDefault 登记未写 `ttl` 时用的默认有效期，单位秒。
   */
  hasJustification(root: string, path: string, ttlDefault = 300): boolean {
    const now = Date.now() / 1000;
    const target = LocalGuardRules.of().normLocal(path, root);
    if (!target) return false;

    for (const rec of JsonFileUtils.of().readJsonl<Record<string, unknown>>(LocalGuardRules.of().justifyPath(root))) {
      const ttl = Number(rec.ttl ?? ttlDefault) || ttlDefault;
      const at = Number(rec.at_ts ?? 0);
      if (!at || now - at > ttl) continue;

      const jp = LocalGuardRules.of().normLocal(String(rec.path ?? ""), root);
      if (!jp) continue;
      // 双向包含：登记的目录覆盖其子项，精确匹配的文件同样计入
      if (target === jp || target.startsWith(`${jp}/`) || jp.startsWith(`${target}/`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 该路径是否位于插件缓存里的技能包内。
   *
   * 缓存目录下不全是技能（还有连接器、其他插件），整目录放行会将无关内容也一并放行。
   * 判据是向上找到 `SKILL.md`：技能包的内容文件均在自己的包目录内。
   *
   * @param cacheRoots 已归一化的缓存根。
   */
  private insideSkillPackage(np: string, cacheRoots: string[]): boolean {
    for (const c of cacheRoots) {
      if (!PathsModel.of().isInside(np, c)) continue;
      // 从路径本身开始向上查找，最多 6 级，即缓存/市场/插件/版本/文件的层数上限。
      let cur = np;
      for (let i = 0; i < 6; i += 1) {
        if (existsSync(join(cur, "SKILL.md"))) return true;
        const parent = dirname(cur);
        if (parent === cur || !PathsModel.of().isInside(parent, c)) break;
        cur = parent;
      }
    }
    return false;
  }

  private baseNameOf(np: string): string {
    return np.split("/").pop() ?? "";
  }

  /**
   * 文件名 glob 匹配：`*` 匹配任意串，`?` 匹配单个字符。
   *
   * `sensitive_names` 与 `sensitive_globs` 共用这一份实现：旧写法中名字列表只按后缀特例处理、
   * globs 列表完全不生效，现已废弃；同一类配置保留两种规则会互相矛盾。
   * 守卫里两类写法均按 glob 解释，精确名就是不含通配符的 glob。
   */
  private matchName(base: string, pattern: string): boolean {
    const p = String(pattern ?? "").trim();
    if (!p || !base) return false;
    const body = p
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp(`^${body}$`, "i").test(base);
  }

  /**
   * 敏感路径与敏感文件名判定：敏感路径无论在哪均拒绝；敏感文件名分两种——任务根内的属于项目自身凭据，转申请，
   * 根外的一律拒绝。判定顺序与拒绝文案在本处决定，调用方只按 kind 分派。
   * @param np 已由 `normLocal` 归一的路径。@param inRoot 是否落在任务根内。
   * @param sensPaths 已归一的敏感路径。@param namePatterns 敏感文件名与 glob，两类已合并。
   */
  private sensitiveHitOf(
    np: string,
    inRoot: boolean,
    sensPaths: string[],
    namePatterns: string[],
  ): SensitiveVerdict | null {
    for (const sp of sensPaths) {
      if (sp && PathsModel.of().isInside(np, sp)) return {kind: "deny", why: `命中敏感路径 ${sp}`};
    }

    const base = LocalGuardRules.of().baseNameOf(np);
    for (const pat of namePatterns) {
      if (!LocalGuardRules.of().matchName(base, pat)) continue;
      if (inRoot) return {kind: "soft", why: `项目内凭据 ${pat}，需要说明用途`};
      const word = /[*?]/.test(pat) ? "敏感文件类型" : "敏感文件名";
      return {kind: "deny", why: `${word} ${pat}`};
    }
    return null;
  }

  /**
   * 只读白名单判定：技能目录与显式放行路径。
   *
   * 只对读生效。写入、删除不因命中白名单而放行：技能是资料，不是可写区。
   */
  private inReadAllowlist(
    np: string,
    cfg: { skillRoots: string[]; skillCacheRoots: string[]; paths: string[] },
  ): boolean {
    // 凭据文件优先拦截：显式放行路径也要经过检查。
    const base = LocalGuardRules.of().baseNameOf(np);
    if (HARD_SECRET_RX.test(base)) return false;
    if (cfg.paths.some((p) => PathsModel.of().isInside(np, p))) return true;
    if (cfg.skillRoots.some((p) => PathsModel.of().isInside(np, p))) return true;
    return LocalGuardRules.of().insideSkillPackage(np, cfg.skillCacheRoots);
  }

  /**
   * 本机边界判定，行为与归档的 Python 实现 `local_check()` 逐条对齐：敏感文件名（`.env`、`id_rsa` 等）
   * 在任务根内的允许提交申请、由监工按路径与用途判断（不含内容），根外一律拒绝；敏感路径（`~/.ssh` 等）无论在哪均拒绝。
   * @param policy 提供 `local_guard` 配置；无该配置时直接放行。
   * @param root 任务根。为 null 时不存在“根内”这一免判区域，所有路径按越界处理。
   * @param paths 待判定的路径列表，为空时直接放行。@param action 动作类型，决定删除类判定是否生效。
   */
  localCheck(
    policy: Policy,
    root: string | null,
    paths: string[],
    action: ActionKind = "read",
    extra: LocalCheckExtra = {},
  ): LocalCheckResult {
    const cfg = policy.localGuard;
    if (!cfg || Object.keys(cfg).length === 0 || paths.length === 0) {
      return {decision: "allow", hits: []};
    }

    const allowRoots = (cfg.allow_roots ?? []).map((x) => LocalGuardRules.of().normLocal(x));
    const sensPaths = (cfg.sensitive_paths ?? []).map((x) => LocalGuardRules.of().normLocal(x));
    // 精确名与通配两类写法合并，交给同一份 glob 匹配，避免两套规则并存。
    const namePatterns = [...(cfg.sensitive_names ?? []), ...(cfg.sensitive_globs ?? [])].map((x) =>
      String(x).trim(),
    );
    const taskRoot = root ? LocalGuardRules.of().normLocal(root) : "";

    // 根内命中的敏感文件名：不拒绝，转为需要申请。
    const soft: LocalHit[] = [];

    for (const p of paths) {
      const np = LocalGuardRules.of().normLocal(p, root);
      const inRoot = taskRoot !== "" && PathsModel.of().isInside(np, taskRoot);
      const hit = LocalGuardRules.of().sensitiveHitOf(np, inRoot, sensPaths, namePatterns);
      if (!hit) continue;
      if (hit.kind === "deny") {
        return {decision: "deny", hits: [{kind: "sensitive", path: p, why: hit.why}]};
      }
      soft.push({kind: "sensitive", path: p, why: hit.why});
    }

    /*
     * 删除不再按“根内 / 根外”区分处理：根外的删除也改为提交申请，由监工判断影响。
     * 目标不明确的删除（通配符、未给目标）仍由 localDeleteCheck 直接拒绝。
     */

    /*
     * 越界一律转申请，不再查理由文件。理由由监工裁决，不由写入理由的一方决定；
     * 判据是申请记录里的批准记录，见 core/guard/requests.ts。
     */
    /*
     * 只读白名单。
     *
     * 派单时已将技能文件的完整路径写进派单内容，工作进程按该路径取资料属于执行派单本身，
     * 不应再次等待授权；否则每读一次技能均要监工放行一次。
     *
     * 三条边界：只对读生效（写入与删除仍走原规则）；敏感路径与敏感文件名在上面已判过，
     * 不会被技能目录放行绕过；插件缓存只认含 `SKILL.md` 的技能包，不整目录放行。
     */
    const readOnly = action === "read";
    const skillsOn = readOnly && cfg.allow_read_skills !== false;
    const readAllow = {
      skillRoots: skillsOn ? (extra.skillRoots ?? []).map((x) => LocalGuardRules.of().normLocal(x)).filter(Boolean) : [],
      skillCacheRoots: skillsOn
        ? (extra.skillCacheRoots ?? []).map((x) => LocalGuardRules.of().normLocal(x)).filter(Boolean)
        : [],
      paths: readOnly ? (cfg.allow_read_paths ?? []).map((x) => LocalGuardRules.of().normLocal(x)).filter(Boolean) : [],
    };

    const outside: string[] = [];
    for (const p of paths) {
      const np = LocalGuardRules.of().normLocal(p, root);
      if (PathsModel.of().isInside(np, taskRoot)) continue;
      if (allowRoots.some((r) => PathsModel.of().isInside(np, r))) continue;
      if (LocalGuardRules.of().inReadAllowlist(np, readAllow)) continue;
      outside.push(p);
    }
    if (outside.length === 0) {
      return soft.length > 0 ? {decision: "justify", hits: soft} : {decision: "allow", hits: []};
    }

    const scope = (cfg.allow_roots ?? []).join(" / ") || "（未设）";
    return {
      decision: "justify",
      hits: [
        ...outside.map((p) => ({
          kind: "outside" as const,
          path: p,
          why: `超出允许范围（${scope}）与任务根`,
        })),
        ...soft,
      ],
    };
  }

  /**
   * 将本机判定按权限模式收紧。plan 模式下写与删一律拒绝，读不受影响。
   *
   * @param decideFn 模式判定函数，签名同 `permission.decide`。
   */
  tightenLocal(
    mode: string,
    decision: LocalDecision,
    kind: ActionKind,
    decideFn: (mode: string, requested: string, kind: ActionKind) => string,
  ): LocalDecision {
    if (decision === "deny") return "deny";
    const requested = decision === "justify" || decision === "allow_outside" ? "ask" : "allow";
    return decideFn(mode, requested, kind) === "deny" ? "deny" : decision;
  }

  /**
   * 从命令文本粗判动作类型。
   *
   * @returns `delete`、`write` 或 `read`。
   */
  detectAction(text: string): ActionKind {
    const s = String(text ?? "");
    if (LocalGuardRules.of().parseDelete(s).matched) return "delete";
    // 先剔除不落盘的重定向，再判定写入：`./mvnw -v 2>&1 | head`、`ls 2>/dev/null` 这类只读探测
    // 不应因输出重定向被误判为 write，否则只读白名单无法生效。
    const stripped = s.replace(HARMLESS_REDIRECT_RX, " ");
    if (WRITE_RX.test(stripped)) return "write";
    return "read";
  }

  /**
   * 提取删除目标。三种结果语义不同，不能合并：`rm -rf a/b c/d` 目标明确，逐个判断是否在任务根内；
   * `rm -rf *` 目标不确定，直接拒绝（无法说明删除目标即无法界定范围）；`rm -rf` 未给目标，同样拒绝。
   *
   * 解析按命令位置进行，上报参数或说明文字里引用的删除命令不会被当成真实调用。解释器的内联脚本
   * （如 `bash -c`）会递归解析，避免多行脚本绕过外层命令的换行识别。
   * @returns 目标路径列表与是否含无法确认的目标；`unsafe` 为 true 时目标列表不可用。
   */
  extractDeleteArgs(text: string): { targets: string[]; unsafe: boolean } {
    const parsed = LocalGuardRules.of().parseDelete(String(text ?? ""));
    return {targets: parsed.targets, unsafe: parsed.unsafe};
  }

  // 删除命令的静态解析结果。
  private parseDelete(text: string, depth = 0): { matched: boolean; targets: string[]; unsafe: boolean } {
    const result = {matched: false, targets: [] as string[], unsafe: false};
    const src = String(text ?? "");
    if (depth > 3 || !src.trim()) return result;

    for (const segment of ShellSyntaxRules.of().segments(src)) {
      const tokens = ShellSyntaxRules.of().tokens(segment);
      const headIndex = LocalGuardRules.of().commandHeadIndex(tokens);
      if (headIndex < 0) continue;

      const head = tokens[headIndex] ?? "";
      const name = ShellSyntaxRules.of().baseName(head);
      if (DELETE_COMMAND_RX.test(name)) {
        result.matched = true;
        LocalGuardRules.of().collectCommandTargets(name, tokens.slice(headIndex + 1), result);
      }

      const inlineCode = LocalGuardRules.of().inlineCode(name, tokens, headIndex);
      if (inlineCode) {
        const nested = LocalGuardRules.of().parseDelete(inlineCode, depth + 1);
        result.matched ||= nested.matched;
        result.unsafe ||= nested.unsafe;
        result.targets.push(...nested.targets);
      }

      if (DELETE_API_HEAD_RX.test(head)) {
        result.matched = true;
        LocalGuardRules.of().collectApiTargets(segment, result);
      }
    }

    return result;
  }

  // 跳过环境变量赋值与 shell 控制词，找到本段第一个实际命令名。
  private commandHeadIndex(tokens: readonly string[]): number {
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        i += 1;
        continue;
      }
      if (SHELL_CONTROL_WORD_RX.test(token)) {
        i += 1;
        continue;
      }
      break;
    }
    return i < tokens.length ? i : -1;
  }

  // 收集 rm、del、Remove-Item 等命令的位置参数。选项值本身就是目标，因此只跳过选项词。
  private collectCommandTargets(
    name: string,
    args: readonly string[],
    result: {targets: string[]; unsafe: boolean},
  ): void {
    let optionsEnded = false;
    for (const raw of args) {
      if (!optionsEnded && raw === "--") {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && LocalGuardRules.of().isDeleteOption(name, raw)) continue;
      if (DEL_UNSAFE_RX.test(raw)) {
        result.unsafe = true;
        continue;
      }
      if (raw) result.targets.push(raw);
    }
  }

  private isDeleteOption(name: string, token: string): boolean {
    if (token.startsWith("-") && token !== "-") return true;
    return WINDOWS_DELETE_RX.test(name) && /^\/[A-Za-z]{1,2}$/.test(token);
  }

  // 找到解释器 `-c`、`-e` 等参数后的内联代码。只处理明确的代码选项，不扫描普通字符串参数。
  private inlineCode(name: string, tokens: readonly string[], headIndex: number): string {
    for (let i = headIndex + 1; i < tokens.length; i += 1) {
      const option = tokens[i] ?? "";
      const code = tokens[i + 1] ?? "";
      if (!code) continue;

      if (SHELL_INTERPRETER_RX.test(name) && SHELL_CODE_OPTION_RX.test(option)) return code;
      if (PYTHON_INTERPRETER_RX.test(name) && PYTHON_CODE_OPTION_RX.test(option)) return code;
      if (CODE_EVAL_RX.test(name) && EVAL_CODE_OPTION_RX.test(option)) return code;
      if (POWERSHELL_RX.test(name) && POWERSHELL_CODE_OPTION_RX.test(option)) return code;
    }
    return "";
  }

  // 收集 Python 删除 API 的第一个实参。其余关键字参数不是删除目标。
  private collectApiTargets(
    code: string,
    result: {targets: string[]; unsafe: boolean},
  ): void {
    DELETE_API_RX.lastIndex = 0;
    for (let m = DELETE_API_RX.exec(code); m; m = DELETE_API_RX.exec(code)) {
      const firstArg = LocalGuardRules.of().firstCallArgument(m[1] ?? "");
      if (!firstArg.trim()) continue;

      const target =
        ShellSyntaxRules.of().tokens(firstArg)[0] ??
        firstArg.trim().replace(/^[("']+/, "").replace(/[)"']+$/, "");
      if (!target) continue;

      if (DEL_UNSAFE_RX.test(target)) result.unsafe = true;
      else result.targets.push(target);
    }
  }

  // 按顶层逗号截取第一个实参，跳过引号、括号和泛型中的逗号。
  private firstCallArgument(args: string): string {
    let depth = 0;
    let quote = "";
    const text = String(args ?? "");

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i] as string;
      if (quote) {
        if (ch === "\\" && quote === '"') i += 1;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
      else if (ch === "," && depth === 0) return text.slice(0, i);
    }
    return text;
  }

  /**
   * 删除动作判定：目标必须能确认在任务根内。
   *
   * 与红线层的分工：红线只看“是不是删除命令”，本函数看删除的具体目标。
   * 因此删除类红线在守卫里均标了 `defer`，由本函数给出最终结论。
   *
   * @param root 任务根。为 null 时所有目标均判为根外，删除一律拒绝。
   * @param text 命令原文；目标含通配符 / 变量或未给目标时同样拒绝。
   */
  localDeleteCheck(
    policy: Policy,
    root: string | null,
    text: string,
  ): LocalCheckResult {
    const cfg = policy.localGuard;
    if (!cfg || cfg.never_delete_outside_task_root === false) {
      return {decision: "allow", hits: []};
    }

    const {targets, unsafe} = LocalGuardRules.of().extractDeleteArgs(text);
    const taskRoot = root ? LocalGuardRules.of().normLocal(root) : "";

    if (unsafe) {
      return {
        decision: "deny",
        hits: [
          {
            kind: "delete",
            path: "（通配符、变量）",
            why: "删除目标不是具体路径，无法确认不会删除任务根以外的内容",
          },
        ],
      };
    }
    if (targets.length === 0) {
      return {
        decision: "deny",
        hits: [{kind: "delete", path: "（未指定目标）", why: "删除命令未给出可核对的目标路径"}],
      };
    }

    const out: LocalHit[] = [];
    for (const t of targets) {
      if (!PathsModel.of().isInside(LocalGuardRules.of().normLocal(t, root), taskRoot)) {
        out.push({kind: "delete", path: t, why: "禁止删除任务根以外的本机内容"});
      }
    }
    return out.length > 0 ? {decision: "deny", hits: out} : {decision: "allow", hits: []};
  }

  // 剥离“非访问参数”：grep 族的模式参数与 capitalist 的说明参数。这些参数中的路径是正则或说明文字，
  // 并非本机访问目标。按命令段识别命令名后再剥离，避免 node -e / ruby -e / perl -e 的内联代码被误作
  // grep 模式剥离，从而漏掉其中的文件访问。
  private stripPatternArgs(text: string): string {
    const segs = ShellSyntaxRules.of().segments(String(text ?? ""));
    if (segs.length === 0) return String(text ?? "");
    return segs
      .map((seg) => {
        const tokens = ShellSyntaxRules.of().tokens(seg);
        const headIndex = LocalGuardRules.of().commandHeadIndex(tokens);
        if (headIndex < 0) return seg;
        const name = ShellSyntaxRules.of().baseName(tokens[headIndex] ?? "");
        if (/^(?:grep|rg|egrep|fgrep)$/.test(name)) return seg.replace(GREP_E_RX, " ");
        if (name === "capitalist") return seg.replace(TEXT_OPT_RX, " ");
        return seg;
      })
      .join(" ");
  }

  // 从命令文本里提取本机路径，供边界判定。
  extractLocalPaths(text: string, root: string | null): string[] {
    const restoreSpaces = (v: string): string => v.split(ESCAPED_SPACE).join(" ");
    const raw = String(text ?? "").replace(URL_RX, " ").replace(/\\ /g, ESCAPED_SPACE);
    const s = LocalGuardRules.of().stripPatternArgs(raw);
    const cands: string[] = [];

    QUOTED_RX.lastIndex = 0;
    for (let m = QUOTED_RX.exec(s); m; m = QUOTED_RX.exec(s)) {
      const v = restoreSpaces(String(m[2] ?? "")).trim();
      if (v.length >= 2) cands.push(v);
    }

    const rest = s.replace(QUOTED_RX, " ");
    PATH_RX.lastIndex = 0;
    for (let m = PATH_RX.exec(rest); m; m = PATH_RX.exec(rest)) {
      const p = restoreSpaces(String(m[1] ?? "")).replace(/[.,)\]}]+$/, "");
      // 右邻是管道或正则元字符时，该串属于表达式而不是路径：正则里的分支 `/12153|Offline/`
      // 会被 PATH_RX 截出 `/12153`，该串不可能是真实路径，纳入只会误拦整条命令。
      // 真实路径的右邻是空白、引号、行尾或标点，不会是此类运算符。
      const after = rest[m.index + m[0].length] ?? "";
      if (/[|&^$*?]/.test(after)) continue;
      if (p.length >= 2 && p !== "//" && p !== "/") cands.push(p);
    }

    const out: string[] = [];
    const seen = new Set<string>();
    for (const p of cands) {
      if (/[\^$*?[\]{}()|<>`]/.test(p)) continue;
      if (PSEUDO_PATH_RX.test(p)) continue;
      if (SWITCH_LIKE_RX.test(p)) continue;
      const n = LocalGuardRules.of().normLocal(p, root);
      if (!n || seen.has(n)) continue;
      // 以 `/` 开头且自身与父目录均不存在时按非本机路径丢弃（URL 片段、正则字面量）；删除动作另由 `localDeleteCheck` 判定。
      if (p.startsWith("/") && !existsSync(n) && !existsSync(LocalGuardRules.of().parentDirOf(n))) continue;
      seen.add(n);
      out.push(p);
    }
    return out;
  }

  /**
   * 父目录。盘符根（`d:`）补成 `d:/`，否则 `existsSync` 恒为假。
   */
  private parentDirOf(p: string): string {
    const i = p.lastIndexOf("/");
    if (i < 0) return p;
    const head = p.slice(0, i);
    if (/^[a-z]:$/i.test(head)) return `${head}/`;
    return head || "/";
  }
}

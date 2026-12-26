// 搜索范围规则：识别工作进程从文件系统根、盘符根、用户主目录或不可静态确认的变量起点发起的递归搜索，
// 以及 locate、mdfind 一类没有范围概念的全盘索引工具。
// 本模块只做静态文本判定，不访问文件系统、不写申请；是否批准由守卫记录与守卫裁决决定。
// 任务根与 allow_roots 内的起点放行；根外具体目录按超范围搜索处理，敏感路径由 LocalGuardRules 兜底硬拒。
// 规则按“宁严勿漏”设计：命中后转入申请流程而非直接拒绝，误拦可由监工或用户批准，
// 漏拦则可能再次出现整盘搜索长时间卡死工作进程。

import type {Policy} from "../policy/PolicyModel";
import {LocalGuardRules} from "./LocalGuardRules";
import {PathsModel} from "../record/PathsModel";
import {ShellSyntaxRules} from "./ShellSyntaxRules";


// 命中类别。`outside` 是任务根与允许根之外的具体起点（含 `..` 越界），其余为范围不可控的根形态。
export type SearchScopeKind =
  | "fs_root"
  | "drive_root"
  | "unc_root"
  | "home"
  | "outside"
  | "unresolved"
  | "index";


// 一次搜索范围命中。`roots` 用于申请绑定与看板展示，`evidence` 是命中的命令段或结构化参数摘要。
export interface SearchScopeHit {
  kind: SearchScopeKind;
  roots: string[];
  tool: string;
  evidence: string;
  // 起点含变量、位置参数等无法静态确认范围的成分。
  unresolved: boolean;
  // 来自宿主内置 Glob/Grep：按既定规则跳过监工模型裁决，直接转用户裁决。
  hostTool: boolean;
}


// 判定所需的策略上下文，由 policy 与任务根一次性换算，避免每个入口重复读配置。
export interface SearchScopeContext {
  enabled: boolean;
  root: string;
  allowRoots: string[];
  blockHome: boolean;
}


// 天然递归或以整盘为搜索范围的工具：出现超范围起点即命中，不要求显式递归标志。
const NATURAL_RECURSIVE_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(["find", "fd", "fdfind", "rg", "ag", "ack"]),
);

// grep 族：第一个位置参数是匹配模式，其后才是搜索起点；是否递归取决于标志。
const GREP_FAMILY_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(["grep", "egrep", "fgrep", "findstr"]),
);

// 全盘索引工具：自身没有起点参数，调用即覆盖全盘索引库。
const INDEX_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(["locate", "mdfind", "es", "everything", "everything64"]),
);

// 递归列目录、目录树与位置查询：需要递归标志或显式根参数才构成大范围搜索。
const LISTING_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(["ls", "dir", "gci", "get-childitem", "tree", "where"]),
);

// 命令头之前允许跳过的前缀：权限、环境与计时包装器。
const HEAD_PREFIX_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set(["sudo", "command", "env", "nohup", "time", "nice", "xargs"]),
);

// 前缀命令的带值短选项：跳过选项时连同其值一起跳过，避免把值误认成命令头。
const PREFIX_VALUE_OPTIONS: ReadonlySet<string> = Object.freeze(
  new Set(["-u", "-g", "-c", "-r", "-t", "-U", "-n", "--user", "--group", "--chroot"]),
);

// 内核伪文件系统：重定向目标 `/dev/null` 等不是搜索起点。
const PSEUDO_ROOT_RX = /^\/(?:dev|proc|sys)(?:\/|$)/i;

// 主目录变量写法。裸主目录变量受 `block_home` 开关控制；带具体子路径的变量归不可确认。
const HOME_VAR_RX = /^(?:\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%USERPROFILE%)[\\/]?$/i;

// 任意 shell / cmd 变量与位置参数。
const ANY_VAR_RX = /\$(?:\{[A-Za-z_]\w*(?::-[^}]*)?\}?|[A-Za-z_]\w*|[@*#?])|%[A-Za-z_]\w*%/;

// Windows 开关形态：`/s`、`/r`、`/f`、`/a:h` 等；仅在 Windows 工具族内按开关处理，避免与 MSYS 盘根 `/c` 混淆。
const WINDOWS_SWITCH_RX = /^\/[A-Za-z?][\w:.-]*$/;

// 重定向操作符（可能与目标连写）。
const REDIRECT_OP_RX = /^(?:\d?>>?|&>>?)$/;
const REDIRECT_PREFIX_RX = /^\d?>>?|^&>>?/;


export class SearchScopeRules {
  private static instance: SearchScopeRules | null = null;

  static of(): SearchScopeRules {
    return (SearchScopeRules.instance ??= new SearchScopeRules());
  }

  /**
   * 从守卫配置换算判定上下文。`search_guard.allow_roots` 缺省时回退 `local_guard.allow_roots`：
   * 已允许读写的根目录默认一并允许搜索，避免两份根名单不一致。
   */
  contextOf(policy: Policy, root: string): SearchScopeContext {
    const search = policy.searchGuard ?? {};
    const local = policy.localGuard ?? {};
    const allowRoots =
      Array.isArray(search.allow_roots) && search.allow_roots.length > 0
        ? search.allow_roots
        : (local.allow_roots ?? []);
    return {
      enabled: search.enabled !== false,
      root,
      allowRoots: [...allowRoots],
      blockHome: search.block_home !== false,
    };
  }

  /**
   * 判定一条 shell 命令是否包含超范围搜索。按分隔符逐段识别，解释器内联代码（`bash -c`、
   * `powershell -Command`、`cmd /c`）解包后递归判定，避免用引号包裹的整段脚本绕过。
   */
  inspectShell(cmd: string, ctx: SearchScopeContext): SearchScopeHit | null {
    if (!ctx.enabled) return null;
    return SearchScopeRules.of().walkShell(String(cmd ?? ""), ctx, 0);
  }

  /**
   * 判定宿主内置 Glob/Grep 的结构化入参。Glob 的 pattern 可自带文件系统根或盘符根前缀，
   * 无 path 时也要检查；Grep 的 pattern 是正则，不作为路径推断，只检查 path。
   */
  inspectFileTool(
    tool: string,
    input: Record<string, unknown>,
    ctx: SearchScopeContext,
  ): SearchScopeHit | null {
    if (!ctx.enabled) return null;
    const name = String(tool ?? "");
    if (name !== "Glob" && name !== "Grep") return null;

    const path = String(input.path ?? input.file_path ?? "").trim();
    const pattern = name === "Glob" ? String(input.pattern ?? "").trim() : "";
    const roots: string[] = [];
    let kind: SearchScopeKind = "outside";
    let unresolved = false;

    const collect = (token: string, fromPattern: boolean): void => {
      const c = SearchScopeRules.of().classifyStart(token, ctx, "unix", {globPattern: fromPattern});
      if (!c) return;
      roots.push(c.root);
      kind = c.kind;
      unresolved = unresolved || c.unresolved;
    };

    if (path) collect(path, false);
    // path 合法但 pattern 自带绝对根前缀时，Glob 仍可能从根发起，故两者都检查。
    if (pattern) collect(pattern, true);

    if (roots.length === 0) return null;
    return {
      kind,
      roots: [...new Set(roots)],
      tool: name,
      evidence: `${name} ${JSON.stringify({path: path || undefined, pattern: pattern || undefined}).slice(0, 180)}`,
      unresolved,
      hostTool: true,
    };
  }

  // 递归遍历命令文本：先逐段直接识别，再解包解释器内联代码。
  private walkShell(text: string, ctx: SearchScopeContext, depth: number): SearchScopeHit | null {
    if (depth > 3 || !text.trim()) return null;
    for (const seg of ShellSyntaxRules.of().segments(text)) {
      const direct = SearchScopeRules.of().inspectSegment(seg, ctx);
      if (direct) return direct;
      const code = SearchScopeRules.of().inlineCode(seg);
      if (code) {
        const nested = SearchScopeRules.of().walkShell(code, ctx, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }

  // 判定单个命令段。
  private inspectSegment(seg: string, ctx: SearchScopeContext): SearchScopeHit | null {
    const tokens = ShellSyntaxRules.of().tokens(seg);
    const head = SearchScopeRules.of().headOf(tokens);
    if (!head) return null;
    const name = head.name;

    if (INDEX_TOOLS.has(name)) {
      return {
        kind: "index",
        roots: [name],
        tool: name,
        evidence: seg.trim().slice(0, 200),
        unresolved: false,
        hostTool: false,
      };
    }

    const family = SearchScopeRules.of().familyOf(name, tokens);
    const recursiveByFlag = SearchScopeRules.of().hasRecurseFlag(tokens, family);
    const natural = NATURAL_RECURSIVE_TOOLS.has(name);
    const listing = LISTING_TOOLS.has(name);

    // 列目录类工具必须带递归标志（tree 天然递归展示）；普通 `ls /`、`dir C:\` 只列一层，不按全盘搜索处理。
    if (listing && name !== "tree" && !recursiveByFlag) return null;
    if (!natural && !GREP_FAMILY_TOOLS.has(name) && !listing && name !== "tree") return null;

    const args = SearchScopeRules.of().positionals(tokens, head.index, family);
    // grep 族与 fd 的第一个位置参数是匹配模式，不是起点；find 与列目录工具没有模式位。
    const startArgs = SearchScopeRules.of().patternComesFirst(name) ? args.slice(1) : args;

    // grep 族未带递归标志时，只拦截强根形态；根外具体文件交给本机边界判定，避免把读文件误收成搜索申请。
    const strongOnly = GREP_FAMILY_TOOLS.has(name) && !recursiveByFlag;

    const roots: string[] = [];
    let kind: SearchScopeKind = "outside";
    let unresolved = false;
    for (const arg of startArgs) {
      const c = SearchScopeRules.of().classifyStart(arg, ctx, family, {strongOnly});
      if (!c) continue;
      roots.push(c.root);
      kind = c.kind;
      unresolved = unresolved || c.unresolved;
    }
    if (roots.length === 0) return null;

    return {
      kind,
      roots: [...new Set(roots)],
      tool: name,
      evidence: seg.trim().slice(0, 200),
      unresolved,
      hostTool: false,
    };
  }

  /**
   * 定位段首实际命令：跳过环境变量赋值与 sudo/env 等包装前缀。
   * 前缀的带值选项连同其值跳过，避免把 `-u root` 中的 root 误认成命令头。
   */
  private headOf(tokens: readonly string[]): {name: string; index: number} | null {
    let i = 0;
    let prefix = false;
    while (i < tokens.length) {
      const token = tokens[i] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        i += 1;
        continue;
      }
      if (/^(?:if|then|else|elif|do|while|until|!|\{|\})$/i.test(token)) {
        i += 1;
        continue;
      }
      const base = ShellSyntaxRules.of().baseName(token);
      if (HEAD_PREFIX_TOOLS.has(base)) {
        prefix = true;
        i += 1;
        continue;
      }
      if (prefix && token.startsWith("-")) {
        if (PREFIX_VALUE_OPTIONS.has(token)) i += 2;
        else i += 1;
        continue;
      }
      return {name: base, index: i};
    }
    return null;
  }

  // 此类工具的第一个位置参数是匹配模式而非搜索起点，搜索起点从其后一个参数开始。
  private patternComesFirst(name: string): boolean {
    return (
      GREP_FAMILY_TOOLS.has(name) ||
      name === "rg" ||
      name === "ag" ||
      name === "ack" ||
      name === "fd" ||
      name === "fdfind"
    );
  }

  // 工具族：决定 `/s` 一类斜杠开头 token 按 Windows 开关还是 MSYS 盘根解释。
  private familyOf(name: string, tokens: readonly string[]): "unix" | "windows" {
    if (name === "where" || name === "tree" || name === "get-childitem" || name === "gci") return "windows";
    if (name === "dir") {
      if (tokens.some((t) => t.toLowerCase() === "-recurse" || t.toLowerCase() === "/s")) return "windows";
      return process.platform === "win32" ? "windows" : "unix";
    }
    if (name === "ls" && tokens.some((t) => t.toLowerCase() === "-recurse")) return "windows";
    return "unix";
  }

  // 递归标志：Unix 短选项簇（-r、-R、-rn）、长选项与 PowerShell/cmd 写法分别识别。
  private hasRecurseFlag(tokens: readonly string[], family: "unix" | "windows"): boolean {
    for (const raw of tokens) {
      const t = String(raw ?? "");
      const lower = t.toLowerCase();
      if (lower === "--recursive" || lower === "-recurse" || lower.startsWith("-recurse:")) return true;
      // PowerShell 参数支持唯一前缀缩写，`-rec` 是 `-Recurse` 的最短无歧义前缀，需与全名同样识别。
      if (family === "windows" && (lower === "/s" || lower === "/r" || lower.startsWith("-rec"))) return true;
      if (family === "unix" && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(t)) return true;
    }
    return false;
  }

  /**
   * 收集位置参数：跳过选项与重定向操作符及其目标。选项值不主动跳过——普通值经起点分类器后
   * 不会命中根形态，而根形态的值本身就应被视为起点，少跳一层反而避免漏判。
   */
  private positionals(tokens: readonly string[], from: number, family: "unix" | "windows"): string[] {
    const out: string[] = [];
    let skipNext = false;
    for (let i = from + 1; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (token === "--") {
        for (let j = i + 1; j < tokens.length; j += 1) out.push(tokens[j] ?? "");
        break;
      }
      if (REDIRECT_OP_RX.test(token)) {
        skipNext = true;
        continue;
      }
      if (REDIRECT_PREFIX_RX.test(token)) continue;
      if (token.startsWith("-")) continue;
      if (family === "windows" && WINDOWS_SWITCH_RX.test(token)) continue;
      out.push(token);
    }
    return out;
  }

  // 判定单个起点 token。strongOnly 为 true 时只接受强根形态与不可确认变量，根外具体目录不命中，
  // 用于无递归标志的 grep；globPattern 为 true 时 token 来自 Glob pattern，允许 `**` 递归通配后缀。
  private classifyStart(
    raw: string,
    ctx: SearchScopeContext,
    family: "unix" | "windows",
    opts: {strongOnly?: boolean; globPattern?: boolean} = {},
  ): {root: string; kind: SearchScopeKind; unresolved: boolean} | null {
    const strongOnly = opts.strongOnly === true;
    const globPattern = opts.globPattern === true;
    const rawToken = String(raw ?? "").trim().replace(/^['"]+|['"]+$/g, "");
    /*
     * Unix 命令族先还原反斜杠转义：`\-exec ... \;` 残留的 `\`、`\.` 等不是路径分隔符；
     * 盘符与 UNC 形态保持原样，交由后续判定处理。
     */
    const token =
      family === "unix" && !/^(?:[A-Za-z]:|\\\\)/.test(rawToken)
        ? SearchScopeRules.of().unixUnescape(rawToken)
        : rawToken;
    if (!token || token === "." || token === "./" || token === "-") return null;

    // 变量先于路径归一识别：`$HOME` 不能交给 resolve 当成普通相对目录。
    if (HOME_VAR_RX.test(token)) {
      return ctx.blockHome ? {root: "~", kind: "home", unresolved: false} : null;
    }
    if (ANY_VAR_RX.test(token)) {
      return {root: token, kind: "unresolved", unresolved: true};
    }

    // 归属判定：任务根与允许根内的起点一律放行。normLocal 只做字符串归一，不访问文件系统。
    const np = LocalGuardRules.of().normLocal(token, ctx.root);
    const rootNorm = LocalGuardRules.of().normLocal(ctx.root);
    if (np && rootNorm && PathsModel.of().isInside(np, rootNorm)) return null;
    for (const allow of ctx.allowRoots) {
      const allowNorm = LocalGuardRules.of().normLocal(allow, ctx.root);
      if (np && allowNorm && PathsModel.of().isInside(np, allowNorm)) return null;
    }
    if (np && PSEUDO_ROOT_RX.test(np)) return null;

    const root = SearchScopeRules.of().rootPrefix(token, family, globPattern);
    if (root) {
      if (root.kind === "home" && !ctx.blockHome) return null;
      return {root: root.root, kind: root.kind, unresolved: false};
    }

    // 非强根形态的根外路径：无递归标志的 grep 不受理，交本机边界判定。
    if (strongOnly) return null;
    // normLocal 会把折叠到 POSIX 裸根的路径（/、/./、/a/..）归一为空串；强根识别未命中时在此兜底，
    // 不能静默放行，避免点段变体绕过。
    if (!np) return {root: "/", kind: "fs_root", unresolved: false};
    return {root: token, kind: "outside", unresolved: false};
  }

  // 还原 Unix shell 的反斜杠转义：`\x` 取 `x`，行尾孤立的 `\` 丢弃。
  private unixUnescape(token: string): string {
    let out = "";
    for (let i = 0; i < token.length; i += 1) {
      const ch = token[i] as string;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const next = token[i + 1];
      if (next !== undefined) {
        out += next;
        i += 1;
      }
    }
    return out;
  }

  // 折叠起点中的 . 与 .. 段，得到词法上的有效段：/./、/a/.. 都回到根，避免点段变体绕过根识别。
  // 纯词法处理，不访问文件系统；根之上的 .. 直接丢弃。
  private collapseRootSegs(segs: readonly string[]): string[] {
    const out: string[] = [];
    for (const seg of segs) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") {
        out.pop();
        continue;
      }
      out.push(seg);
    }
    return out;
  }

  /**
   * 识别强根形态：文件系统根、盘符根、UNC 共享根、主目录根。
   * 先折叠 `.`、`..` 点段，使 `/./`、`/etc/..` 这类等价于根的写法仍被识别；
   * 根之后存在具体名称段（如 `/etc`、`C:\Users`、`~/Documents`）时返回 null，交由根外路径分支处理。
   */
  private rootPrefix(
    token: string,
    family: "unix" | "windows",
    globPattern: boolean,
  ): {root: string; kind: SearchScopeKind} | null {
    // Glob pattern 的末段常是文件名通配（如 `*.ts`），含通配元字符即视为模式段而非具体目录；
    // shell 路径不做此放宽，避免把 `/etc` 目录下的 `.conf` 通配这类“具体目录加通配”误判成整盘根。
    const globSeg = (seg: string): boolean =>
      seg === "*" || seg === "**" || (globPattern && /[*?[\]{}]/.test(seg));

    // 主目录：裸 `~`，或折叠点段后只剩通配段。
    if (token === "~" || /^~[\\/]+.*$/.test(token)) {
      const rest = this.collapseRootSegs(token.slice(1).split(/[\\/]/).filter(Boolean));
      if (rest.every(globSeg)) return {root: "~", kind: "home"};
      return null;
    }

    // 盘符根：C:、C:\、C:/，以及盘符根后仅跟点段或通配段的形态。
    const drive = /^([A-Za-z]:)(?:[\\/]+(.*))?$/.exec(token);
    if (drive) {
      const rest = this.collapseRootSegs(String(drive[2] ?? "").split(/[\\/]/).filter(Boolean));
      if (rest.every(globSeg)) return {root: `${drive[1]}/`, kind: "drive_root"};
      return null;
    }

    // UNC 共享根：`\\server\share` 或 `//server/share`，其后只允许点段或通配段。
    const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(?:[\\/]+(.*))?$/.exec(token);
    if (unc) {
      const rest = this.collapseRootSegs(String(unc[3] ?? "").split(/[\\/]/).filter(Boolean));
      if (rest.every(globSeg)) return {root: `\\\\${unc[1]}\\${unc[2]}`, kind: "unc_root"};
      return null;
    }

    // POSIX 根与 MSYS 盘符挂载点。
    if (token.startsWith("/")) {
      const rest = this.collapseRootSegs(token.slice(1).split("/").filter(Boolean));
      if (rest.length === 1 && /^[A-Za-z]$/.test(rest[0] ?? "")) {
        return {root: `${(rest[0] ?? "").toUpperCase()}:/`, kind: "drive_root"};
      }
      if (rest.every(globSeg)) return {root: "/", kind: "fs_root"};
      return null;
    }

    // Windows 当前盘根：`\`、`\*`。
    if (family === "windows" && /^\\(?:\*+)?$/.test(token)) {
      return {root: "\\", kind: "drive_root"};
    }
    return null;
  }

  /**
   * 从命令段中提取解释器内联代码：`bash -c`、`cmd /c`、`powershell -Command`。
   * 只解包 shell 系解释器；Python/Node 内联脚本中的遍历属于脚本审核通道，不在本规则的静态识别范围。
   */
  private inlineCode(seg: string): string {
    const tokens = ShellSyntaxRules.of().tokens(seg);
    const head = SearchScopeRules.of().headOf(tokens);
    if (!head) return "";
    const name = head.name;
    const shellLike = /^(?:bash|sh|zsh|dash|ksh)$/.test(name);
    const cmdLike = name === "cmd";
    const powerShellLike = /^(?:powershell|pwsh)$/.test(name);
    if (!shellLike && !cmdLike && !powerShellLike) return "";

    for (let i = head.index + 1; i < tokens.length; i += 1) {
      const option = (tokens[i] ?? "").toLowerCase();
      const code = tokens[i + 1] ?? "";
      if (!code) continue;
      if (shellLike && /^(?:-[a-z]*c|--command)$/.test(option)) return code;
      if (cmdLike && option === "/c") return code;
      if (powerShellLike && (option === "-command" || option === "-c")) return code;
    }
    return "";
  }
}

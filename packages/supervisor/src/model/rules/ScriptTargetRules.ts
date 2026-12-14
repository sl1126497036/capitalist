/** 执行脚本的定位：只认正文在文件里的写法。`-c`、`-e`、`-m` 与 heredoc 的正文在命令里，命令红线已经覆盖；
 *  本模块只解析命令文本，不读取文件、不判定内容，是否存在与能否读取由调用方判断。 */

import {CmdParseRules} from "./CmdParseRules";
import {LocalGuardRules} from "./LocalGuardRules";
import {PathsModel} from "../record/PathsModel";
import type {ScriptTarget} from "../../kernel/Types";


// 解释器：位置参数是脚本路径。
const INTERPRETERS: readonly string[] = [
  "python", "python3", "py", "node", "nodejs", "tsx", "ts-node", "bash", "sh", "zsh", "dash", "ksh", "fish",
  "perl", "ruby", "php", "lua", "rscript", "source", ".",
];

// 包管理器：`run <脚本名>` 与 `npm test` 等裸子命令都指向 package.json 的脚本。
const PACKAGE_HEADS: readonly string[] = ["npm", "yarn", "pnpm", "bun"];

// 包管理器里不执行项目代码的子命令。
const PACKAGE_NO_SCRIPT: readonly string[] = [
  "install", "i", "ci", "add", "remove", "uninstall", "publish", "pack", "view", "info", "audit", "config", "init",
];

// 前置运行器：其后的程序才是实际执行的命令。
const RUNNERS: readonly string[] = ["timeout", "env", "nice", "nohup", "command", "exec", "time"];

/**
 * 编译源入口：读取源码，不读取编译产物。`dir` 是该命令的源目录（相对基准目录），其余参数是程序参数。
 * `defaultDir` 是没有位置参数时读取的目录，用于 `pytest`、`node --test` 等自动查找用例的命令。
 */
const COMPILE_SOURCES: Readonly<Record<string, {exts: string[]; dir?: string; defaultDir?: string}>> = Object.freeze({
  javac: {exts: [".java"]},
  java: {exts: [".java"]},
  kotlinc: {exts: [".kt"]},
  go: {exts: [".go"]},
  cargo: {exts: [".rs"], dir: "src"},
  dotnet: {exts: [".cs"], dir: "."},
  pytest: {exts: [".py"], defaultDir: "."},
  gradlew: {exts: [".java", ".kt"], dir: "src"},
  gradle: {exts: [".java", ".kt"], dir: "src"},
  mvn: {exts: [".java", ".kt"], dir: "src"},
});

// 只在执行类子命令下运行项目代码的构建工具：`go run` / `go test` 执行，`go build` 不执行。
const RUN_SUBCOMMANDS: readonly string[] = ["go", "cargo", "dotnet"];

// 下列子命令会执行项目代码。
const EXEC_SUBCOMMANDS: readonly string[] = ["run", "test", "bench"];

// 带值的编译开关：其后一个词是参数而不是源码路径。
const COMPILE_VALUE_FLAGS: readonly string[] = [
  "-d", "-cp", "-classpath", "-p", "--module-path", "--source", "--release", "-target", "-source",
  "-encoding", "-processor", "-Xmx", "-Xms", "-buildvcs",
];

// Python 的测试入口：`python -m pytest` 执行的是项目用例，与 `-c` 的内联代码不同。
const PY_TEST_MODULES: readonly string[] = ["pytest", "unittest", "nose2", "nose", "tox"];

// 带值的开关：其后一个词是参数而不是脚本路径。
const VALUE_FLAGS: readonly string[] = [
  "-r", "--require", "-i", "--import", "--loader", "--env-file", "-C", "--prefix", "--conditions",
];

// 脚本扩展名：含路径的命令头按脚本文件处理。
const SCRIPT_EXT_RX = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|lua)$/i;

// 系统目录里的可执行文件不是工作进程写的脚本，不读取正文。
const SYSTEM_BIN_RX = /(?:^|\/)(?:bin|sbin|usr\/bin|usr\/sbin|usr\/local\/bin|opt\/homebrew\/bin|opt\/local\/bin)\//;

export class ScriptTargetRules {
  private static instance: ScriptTargetRules | null = null;

  static of(): ScriptTargetRules {
    return (ScriptTargetRules.instance ??= new ScriptTargetRules());
  }

  /**
   * 列出命令里会执行脚本文件的位置。段内写明的 `cd` 决定后续段的解析目录；
   * `node --test a.js b.js` 取全部测试文件，正文写在命令行里的写法不产出目标。
   */
  targets(cmd: string, root: string | null): ScriptTarget[] {
    const out: ScriptTarget[] = [];
    const segments = CmdParseRules.of().segments(String(cmd ?? ""));
    let base = root && root !== "" ? root : process.cwd();
    for (const seg of segments) {
      const next = ScriptTargetRules.of().cdTarget(seg, base, root);
      if (next) {
        base = next;
        continue;
      }
      out.push(...ScriptTargetRules.of().segmentTargets(seg, base));
    }
    return out;
  }

  // `cd x` 决定后续段的目录；目标越出任务根或写法无法确定时返回 null，按原基准继续。
  private cdTarget(seg: string, base: string, root: string | null): string | null {
    const tokens = CmdParseRules.of().tokens(seg);
    if (tokens.length !== 2) return null;
    const head = ScriptTargetRules.of().baseName(tokens[0] as string);
    if (head !== "cd" && head !== "pushd") return null;
    const dir = String(tokens[1] ?? "");
    if (!dir || /[*?[\]{}$~]/.test(dir)) return null;
    const np = LocalGuardRules.of().normLocal(dir, base);
    if (!np) return null;
    if (root && !PathsModel.of().isInside(np, LocalGuardRules.of().normLocal(root))) return null;
    return np;
  }

  // 单段命令的脚本目标：包脚本、解释器脚本、路径形态的可执行文件。
  private segmentTargets(seg: string, base: string): ScriptTarget[] {
    const tokens = CmdParseRules.of().tokens(seg);
    const at = ScriptTargetRules.of().skipPrefix(tokens);
    const headRaw = String(tokens[at] ?? "");
    if (!headRaw) return [];
    const head = ScriptTargetRules.of().baseName(headRaw);
    if (PACKAGE_HEADS.includes(head)) return ScriptTargetRules.of().packageTarget(head, tokens.slice(at + 1), base);
    if (INTERPRETERS.includes(head)) return ScriptTargetRules.of().interpreterTargets(head, tokens.slice(at + 1), base);
    if (COMPILE_SOURCES[head]) return ScriptTargetRules.of().compileTargets(head, tokens.slice(at + 1), base);
    const file = ScriptTargetRules.of().pathTarget(headRaw);
    return file ? [{kind: "file", head, name: file, base}] : [];
  }

  /**
   * 编译源入口的目标。
   * `javac *.java` 与 `go run ./...` 的通配写法按目录读取；`cargo run`、`dotnet run` 读取源目录里的全部源码。
   * 编译产物与 `java -cp` 一律无法读取正文，不产出目标。
   */
  private compileTargets(head: string, args: readonly string[], base: string): ScriptTarget[] {
    const spec = COMPILE_SOURCES[head];
    if (!spec) return [];

    const rest = ScriptTargetRules.of().execArgs(head, args);
    if (!rest) return [];

    const dirTarget = (name: string): ScriptTarget => ({kind: "dir", head, name, base, exts: spec.exts});
    // 源目录已覆盖整个项目时，其余参数是程序自身的参数，不当作路径。
    if (spec.dir !== undefined) return [dirTarget(spec.dir)];

    const out: ScriptTarget[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = String(rest[i] ?? "");
      if (!arg || arg === "--") break;
      if (COMPILE_VALUE_FLAGS.includes(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (/^\*\.?[A-Za-z]+$/.test(arg)) {
        out.push(dirTarget("."));
        continue;
      }
      if (spec.exts.some((ext) => arg.toLowerCase().endsWith(ext))) {
        out.push({kind: "file", head, name: arg, base});
        continue;
      }
      if (ScriptTargetRules.of().isSourceDir(arg)) {
        out.push(dirTarget(arg.replace(/\/?\.\.\.$/, "") || "."));
        continue;
      }
      // 测试入口的位置参数通常是目录或 `path::case` 形态，按目录读取。
      if (spec.defaultDir !== undefined) out.push(dirTarget(arg.replace(/::.*$/, "")));
    }
    // 没有位置参数的命令（`pytest`、`node --test`）自动查找用例，按默认目录读取。
    if (out.length === 0 && spec.defaultDir !== undefined) out.push(dirTarget(spec.defaultDir));
    return out;
  }

  // 执行子命令之后的参数；命令不执行项目代码时返回 null。
  private execArgs(head: string, args: readonly string[]): readonly string[] | null {
    if (!RUN_SUBCOMMANDS.includes(head)) return args;
    const at = args.findIndex((x) => EXEC_SUBCOMMANDS.includes(String(x ?? "")));
    return at < 0 ? null : args.slice(at + 1);
  }

  // 参数是否指向源码目录：`.`、`./cmd/app`、`./...` 等写法。
  private isSourceDir(arg: string): boolean {
    const a = String(arg ?? "");
    if (!a || /[*?[\]{}$~]/.test(a.replace(/\.{2,}/g, ""))) return false;
    return a === "." || a.startsWith("./") || a.startsWith("../") || a.endsWith("/");
  }

  // 跳过赋值前缀与运行器，返回命令头的位置。运行器自身的位置参数（秒数、优先级）一并跳过。
  private skipPrefix(tokens: readonly string[]): number {
    let i = 0;
    while (i < tokens.length) {
      const token = String(tokens[i] ?? "");
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        i += 1;
        continue;
      }
      const head = ScriptTargetRules.of().baseName(token);
      if (!RUNNERS.includes(head)) break;
      i += 1;
      if (head === "timeout" || head === "nice" || head === "env") {
        while (i < tokens.length && (/^-/.test(String(tokens[i] ?? "")) || /^\d/.test(String(tokens[i] ?? "")))) i += 1;
      }
      if (head === "env") {
        while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(String(tokens[i] ?? ""))) i += 1;
      }
    }
    return i;
  }

  // 解释器的脚本目标。命令行内代码不产出文件目标；`-m` 只有测试入口才读取项目源码。
  private interpreterTargets(head: string, args: readonly string[], base: string): ScriptTarget[] {
    if (ScriptTargetRules.of().inlineAt(head, args) >= 0) return [];
    const mod = /^python/i.test(head) ? ScriptTargetRules.of().moduleOf(args) : null;
    if (mod !== null) {
      if (!PY_TEST_MODULES.includes(mod)) return [];
      const at = args.findIndex((x) => x === "-m" || x === "--module");
      return ScriptTargetRules.of().compileTargets("pytest", args.slice(at + 2), base);
    }
    const at = ScriptTargetRules.of().firstPositional(args);
    const out: ScriptTarget[] = [];
    if (at >= 0) {
      for (const name of ScriptTargetRules.of().scriptArgs(head, args, at)) {
        if (ScriptTargetRules.of().looksLikeFile(name)) out.push({kind: "file", head, name, base});
      }
    }
    // `node --test` 不带文件时自动查找用例，按项目根读取源码。
    if (out.length === 0 && /^node/i.test(head) && args.includes("--test")) {
      out.push({kind: "dir", head, name: ".", base, exts: [".js", ".mjs", ".cjs", ".ts"]});
    }
    return out;
  }

  // `python -m <模块>` 里的模块名；没有该开关时返回 null。
  private moduleOf(args: readonly string[]): string | null {
    for (let i = 0; i < args.length; i += 1) {
      const token = String(args[i] ?? "");
      if (token === "-m" || token === "--module") return String(args[i + 1] ?? "");
      if (!token.startsWith("-")) return null;
    }
    return null;
  }

  /**
   * 包脚本名。`npm run clean` 取 clean，`npm test` 取 test；安装类子命令不执行项目脚本。
   * `bun run x.ts` 等写法里，第二段是文件而不是脚本名。
   */
  private packageTarget(head: string, args: readonly string[], base: string): ScriptTarget[] {
    const sub = String(args[0] ?? "");
    const name = sub === "run" || sub === "run-script" ? String(args[1] ?? "") : sub;
    if (!name || name.startsWith("-")) return [];
    if (PACKAGE_NO_SCRIPT.includes(sub) || PACKAGE_NO_SCRIPT.includes(name)) return [];
    if (name.includes("/") || SCRIPT_EXT_RX.test(name)) return [{kind: "file", head, name, base}];
    return [{kind: "package", head, name, base}];
  }

  // 路径形态的命令头：`./deploy.sh`、`/opt/tool/x.py`、`scripts/run.mjs`。
  private pathTarget(head: string): string {
    const p = head.replace(/\\/g, "/");
    if (/^(?:\.{1,2}\/|\/)/.test(p)) return SYSTEM_BIN_RX.test(p) ? "" : head;
    if (p.includes("/") && SCRIPT_EXT_RX.test(p)) return head;
    return "";
  }

  // 命令行内代码的位置：只检查第一个位置参数之前的开关，脚本自身参数里的 `-c` 不视为命令行内代码。
  private inlineAt(head: string, args: readonly string[]): number {
    const letters = ScriptTargetRules.of().inlineLetters(head);
    if (!letters) return -1;
    let i = 0;
    while (i < args.length) {
      const token = String(args[i] ?? "");
      if (!token.startsWith("-")) return -1;
      if (ScriptTargetRules.of().inlineToken(token, letters)) return i;
      if (VALUE_FLAGS.includes(token)) i += 1;
      i += 1;
    }
    return -1;
  }

  // 该解释器把代码写在命令行里的短开关字母。
  private inlineLetters(head: string): string {
    if (head === "python" || head === "python3" || head === "py") return "c";
    if (head === "node" || head === "nodejs" || head === "tsx" || head === "ts-node") return "ep";
    if (head === "bash" || head === "sh" || head === "zsh" || head === "dash" || head === "ksh" || head === "fish") return "c";
    if (head === "perl" || head === "ruby" || head === "lua" || head === "rscript") return "e";
    if (head === "php") return "r";
    return "";
  }

  // 单个开关是否把代码写在命令行里。合并短参（`-lc`、`-ne`）按字母逐个判断。
  private inlineToken(token: string, letters: string): boolean {
    if (/^--(eval|print|command)$/.test(token)) return true;
    if (!/^-[A-Za-z]+$/.test(token)) return false;
    return [...token.slice(1)].some((ch) => letters.includes(ch));
  }

  // 第一个位置参数的下标；带值开关的取值一并跳过。
  private firstPositional(args: readonly string[]): number {
    let i = 0;
    while (i < args.length) {
      const token = String(args[i] ?? "");
      if (!token.startsWith("-")) return i;
      if (VALUE_FLAGS.includes(token)) i += 1;
      i += 1;
    }
    return -1;
  }

  // 需要读取的脚本参数。`node --test` 后面可以跟多个测试文件，其余解释器只取第一个。
  private scriptArgs(head: string, args: readonly string[], at: number): string[] {
    const rest = args.slice(at);
    if (head === "node" || head === "nodejs") {
      const testAt = args.indexOf("--test");
      if (testAt >= 0) return rest.filter((a) => !String(a).startsWith("-"));
    }
    return rest.length > 0 ? [String(rest[0] ?? "")] : [];
  }

  // 形态上像脚本文件：含目录分隔符或带脚本扩展名，排除通配符与变量写法。
  private looksLikeFile(name: string): boolean {
    const n = String(name ?? "").trim();
    if (!n || n.startsWith("-") || n.startsWith("<<")) return false;
    if (/[*?[\]{}$~`]/.test(n)) return false;
    return n.includes("/") || n.includes("\\") || SCRIPT_EXT_RX.test(n);
  }

  // 路径最后一段，统一正斜杠并转小写。
  private baseName(p: string): string {
    const s = String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    const i = s.lastIndexOf("/");
    return (i < 0 ? s : s.slice(i + 1)).toLowerCase();
  }
}

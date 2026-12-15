/** 路径原语：任务根与 `.capitalist` 目录，以及比较用与实际访问磁盘用两类辅助函数（宿主派生路径在 `adapter/agent/HostPaths.ts`）。
 *  `normalizeForCompare` 的结果只能比较、不得回传给 fs；`expandHome` / `absolutize` 才返回真实路径——混用是本模块跨平台缺陷的主因。 */

import {copyFileSync, existsSync, rmSync} from "node:fs";
import {homedir} from "node:os";
import {isAbsolute, join, resolve} from "node:path";


// 任务根标记目录。
export const CAPITALIST_DIR = ".capitalist";

export class PathsModel {
  private static instance: PathsModel | null = null;

  static of(): PathsModel {
    return (PathsModel.instance ??= new PathsModel());
  }

  /**
   * 用于比较的路径归一：正斜杠、小写、末尾无斜杠。不得回传给 fs。
   *
   * @returns 小写、正斜杠分隔的路径，仅可用于比较。
   */
  normalizeForCompare(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  /**
   * 将 `~` 展开成家目录，其余原样。
   *
   * @returns 展开后的路径；输入为空时原样返回。
   */
  expandHome(p: string): string {
    if (!p) return p;
    if (p === "~") return homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
    return p;
  }

  /**
   * 将 Git Bash 风格的 `/d/work` 还原成 `d:/work`（仅 Windows）。hook 的 `cwd` 通常来自宿主的原生路径，
   * 但用户手工调用或宿主在 Git Bash 下启动时会传入 POSIX 写法，而 Windows 的 fs 会将其当作当前盘符下的 `\d\work`，
   * 于是“任务根存在却报未纳管”。这类失败极难从现象反推原因，必须在入口处消除。
   * @returns 非 Windows 平台或不符合上述写法时原样返回。
   */
  toNativePath(p: string): string {
    if (process.platform !== "win32") return p;
    const m = /^\/([A-Za-z])\/(.*)$/.exec(p);
    if (m) return `${(m[1] ?? "").toUpperCase()}:/${m[2] ?? ""}`;
    return p;
  }

  /**
   * 向上查找任务根：返回最近一个含 `.capitalist/.root` 标记的祖先目录。
   *
   * 判定依据是祖先目录下存在 `.root` 标记文件，不只看 `.capitalist/` 目录。标记文件
   * 由 `createRoot` 建立；只剩 `.capitalist` 目录残留、无标记，不构成任务根。
   *
   * @param start 起始目录，默认取当前工作目录。
   * @returns 任务根路径；找不到时返回 null。
   */
  findRoot(start?: string): string | null {
    let cur: string;
    try {
      cur = resolve(PathsModel.of().toNativePath(start ?? process.cwd()));
    } catch {
      return null;
    }
    for (; ;) {
      if (existsSync(join(cur, CAPITALIST_DIR, ".root"))) return cur;
      const parent = join(cur, "..");
      const next = resolve(parent);
      if (next === cur) return null;
      cur = next;
    }
  }

  // 任务根下的 `.capitalist` 目录。
  supervisorDir(root: string): string {
    return join(root, CAPITALIST_DIR);
  }

  /**
   * 路径是否落在某个 `.capitalist` 目录内，按路径段比较：工具入参与日志里拿不到任务根，
   * 而 `.capitalist` 是固定目录名，出现完整一段即算；整段比较也排除了 `foo.capitalist/x.ts`。
   */
  inCapitalistDir(p: string): boolean {
    return p
      .replace(/\\/g, "/")
      .split("/")
      .some((seg) => seg.toLowerCase() === CAPITALIST_DIR);
  }

  /**
   * 绝对化并展开 `~`；相对路径按给定基准解析。
   *
   * @param base 相对路径的解析基准，默认取当前工作目录。
   * @returns 真实路径，可直接交给 fs。
   */
  absolutize(p: string, base?: string): string {
    const expanded = PathsModel.of().expandHome(p);
    if (isAbsolute(expanded)) return resolve(expanded);
    return resolve(base ?? process.cwd(), expanded);
  }

  /**
   * 判断 child 是否落在 parent 之内（含相等）。用归一化比较，避免分隔符差异。
   *
   * @returns parent 为空串时恒为 false（无可归属的边界，不能视为“全在内”）。
   */
  isInside(child: string, parent: string): boolean {
    // 小写归一只在大小写不敏感的平台成立（Windows、macOS 默认 APFS）。Linux 上仅大小写
    // 不同的两个目录是两个目录，一律小写化会把根外的兄弟目录判成根内，属于方向性错误，
    // 所以 Linux 也只归一分隔符。
    const fold = (p: string): string =>
      process.platform === "linux" ? p.replace(/\\/g, "/").replace(/\/+$/, "") : PathsModel.of().normalizeForCompare(p);
    const c = fold(child);
    const p = fold(parent);
    if (!p) return false;
    return c === p || c.startsWith(`${p}/`);
  }

  /**
   * 目录或文件是否存在。
   *
   * Service 不直接访问 fs（规则 16），“路径是否存在”这类基本判断由此提供。
   */
  pathExists(p: string): boolean {
    return existsSync(p);
  }

  // 复制单个文件，成功返回 true。失败不抛：调用方据此保留原路径。
  copyFileTo(src: string, dest: string): boolean {
    try {
      copyFileSync(src, dest);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 删除单个文件，成功或本来就不存在均返回 true。
   *
   * 与 `copyFileTo` 同样不抛：调用方按返回值决定答复措辞，不将 fs 异常视为命令失败。
   */
  removeFile(p: string): boolean {
    try {
      rmSync(p, {force: true});
      return true;
    } catch {
      return false;
    }
  }
}

/** 归档目录路径：`.capitalist_<时间戳>`，与 `.capitalist` 同级。
 *  `stamp` 由界面在打开弹窗时生成，展示的目录名即最终目录名；这里只拼接路径，不校验或改写时间戳。
 *  归档目录不在现有读写路径内；默认数据写入失败时，由重建流程尝试回滚。 */
export const archivedSupervisorDir = (root: string, stamp: string): string =>
  `${PathsModel.of().supervisorDir(root)}_${stamp}`;

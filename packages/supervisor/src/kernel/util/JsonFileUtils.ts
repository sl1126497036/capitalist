/** JSON 与 JSONL 保存：整份写入走临时文件加 rename。多个进程会同时写同一个任务根（每次工具调用一个 hook 进程、
 *  监工、CLI），写到一半的文件解析为非法 JSON，调用方会视为“文件缺失”而静默丢弃状态。JSONL 只追加，无需此机制。 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import {basename, dirname, join} from "node:path";
import {FsCacheUtils} from "./FsCacheUtils";
// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({
  // 一次启动最多清多少个历史残留。
  pruneMaxPerRun: 400,
  // 小文件读缓存有效期：轮询间隔 2 秒，200 ms 不会让界面看起来滞后。
  readCacheTtlMs: 300,
});
// 本模块的可变状态。模块外不可见。
const state = {
  readCache: new Map<string, { at: number; value: unknown }>(),
};
// 原子写的临时文件统一落在该子目录名下（与被写文件同级）。
const TMP_DIRNAME = ".tmp";

export class JsonFileUtils {
  private static instance: JsonFileUtils | null = null;

  static of(): JsonFileUtils {
    return (JsonFileUtils.instance ??= new JsonFileUtils());
  }

  /**
   * 丢弃一个文件的读缓存。
   *
   * 只对“不经过 {@link writeJson} 的删除”必要：直接 `unlink` 之后缓存仍在有效期内，
   * 读到的是旧值。暂停文件正是这样删除的，恢复调度若命中旧值，调度层会认为仍处暂停状态，
   * 从而重新写入刚清理的标记。
   */
  forgetJson(file: string): void {
    state.readCache.delete(file);
  }

  /**
   * 读 JSON。同一个文件在一轮请求里常由多个模块读取（上下文窗口配置、任务编号表、积分记录），每次均是同步读盘，
   * 故按路径缓存解析结果；写入路径统一经 {@link writeJson} 处理，缓存会立即失效，所以“写完马上读”仍看到新值。
   * @param fallback 文件缺失、内容损坏或不是合法 JSON 时返回的值。
   * @returns 解析结果；解析失败一律返回 `fallback`，不抛出异常。
   */
  readJson<T>(file: string, fallback: T): T {
    const hit = state.readCache.get(file);
    if (hit && Date.now() - hit.at < LIMITS.readCacheTtlMs) return hit.value as T;
    let value: T;
    try {
      value = JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      // 文件不存在与内容损坏同样处理：均视为无值。省去一次 existsSync。
      value = fallback;
    }
    if (state.readCache.size >= 4_096) state.readCache.clear();
    state.readCache.set(file, {at: Date.now(), value});
    return value;
  }

  /**
   * 原子写文本：临时文件 + rename。
   *
   * 供逐行改写这类无法交给 `writeJson` 的场景使用（改写期间要保留解析不了的行）。
   * 日常读写优先用 {@link writeJson} / {@link writeJsonl}，相关方法会一并失效读缓存。
   */
  writeAtomic(file: string, text: string): void {
    // 临时文件放进同级的 `.tmp/` 子目录，而不是与被写文件并排。
    //
    // 并排时启动清理要遍历整个目录才能找出 `.tmp`，而 `.capitalist/` 里同时有几百个
    // 正常文件；一旦残留堆积，读目录本身就成了瓶颈。集中到子目录之后，启动时对该
    // 子目录整体删除，成本与残留数量无关。rename 仍在同一卷内，原子性不变。
    const tmpDir = join(dirname(file), TMP_DIRNAME);
    const tmp = join(
      tmpDir,
      `${basename(file)}.${process.pid}.${Date.now().toString(36)}.${Math.random()
        .toString(36)
        .slice(2, 8)}.tmp`,
    );
    mkdirSync(tmpDir, {recursive: true});

    try {
      writeFileSync(tmp, text, "utf8");
      try {
        renameSync(tmp, file);
        return;
      } catch {
        // rename 失败（如跨设备 EXDEV）时改为直接写入：放弃原子性，保证写入成功
      }
      writeFileSync(file, text, "utf8");
    } finally {
      // rename 成功后 tmp 已不存在；回退成功或中途抛错时该文件仍在，一律删除。
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // 即使删除失败也不能让写操作失败：留下的是可由 pruneTempFiles 清理的残留
      }
    }
  }

  /**
   * 原子写 JSON。目录不存在会自动建。缩进 2 空格、中文不转义，便于人工排查。
   *
   * @throws 保存失败时抛出。
   */
  writeJson(file: string, value: unknown): void {
    this.writeAtomic(file, JSON.stringify(value, null, 2));
    FsCacheUtils.of().invalidatePath(file);
    state.readCache.delete(file);
  }

  /**
   * 整文件覆盖写 JSONL。
   *
   * 只用于就地修改已有记录（标记 resolved 之类）：纯追加走 {@link appendJsonl}，
   * 覆盖写会丢掉并发进程刚追加的行。
   *
   * @throws 保存失败时抛出。
   */
  writeJsonl(file: string, rows: readonly unknown[]): void {
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    this.writeAtomic(file, rows.length > 0 ? `${body}\n` : "");
    FsCacheUtils.of().invalidatePath(file);
    state.readCache.delete(file);
  }

  /**
   * 追加一行 JSONL。单行写入在 O_APPEND 下原子，不会与其他进程交错。
   *
   * @returns 写入成功返回 true；失败返回 false，不抛出异常。
   */
  appendJsonl(file: string, record: unknown): boolean {
    try {
      mkdirSync(dirname(file), {recursive: true});
      appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
      FsCacheUtils.of().invalidatePath(file);
      state.readCache.delete(file);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 读 JSONL。坏行跳过而不是整体失败，一行脏数据不该让整份记录不可用。
   *
   * @param limit 最多返回的行数，0 表示不限。
   */
  readJsonl<T = Record<string, unknown>>(file: string, limit = 0): T[] {
    if (!existsSync(file)) return [];
    const out: T[] = [];
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const s = line.trim();
        if (!s) continue;
        try {
          out.push(JSON.parse(s) as T);
        } catch {
          continue;
        }
        if (limit > 0 && out.length >= limit) break;
      }
    } catch {
      return out;
    }
    return out;
  }

  // 清理原子写留下的临时文件。
  pruneTempFiles(
    dirs: readonly string[],
    maxAgeMs = 600_000,
    maxRemove = LIMITS.pruneMaxPerRun,
  ): { removed: number; truncated: boolean; samples: string[] } {
    const samples: string[] = [];
    let removed = 0;
    let truncated = false;
    const now = Date.now();
    const budget = {left: maxRemove};

    // 计数：达到上限就置 truncated 并停止继续处理。
    const take = (file: string): boolean => {
      if (budget.left <= 0) {
        truncated = true;
        return false;
      }
      budget.left -= 1;
      removed += 1;
      if (samples.length < 5) samples.push(file);
      return true;
    };

    for (const dir of dirs) {
      // 新式布局：整个子目录一次删除。里面只会有临时文件，没有需要保留的东西。
      try {
        rmSync(join(dir, TMP_DIRNAME), {recursive: true, force: true});
      } catch {
        // 删除失败可忽略：留待下次启动清理，不影响主流程
      }

      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".tmp")) continue;
        if (budget.left <= 0) {
          truncated = true;
          break;
        }
        const file = join(dir, name);
        try {
          if (now - statSync(file).mtimeMs < maxAgeMs) continue;
          unlinkSync(file);
          take(file);
        } catch {
          // 删除失败则留待下一次启动
        }
      }
      if (budget.left <= 0) {
        truncated = true;
        break;
      }
    }
    return {removed, truncated, samples};
  }
}

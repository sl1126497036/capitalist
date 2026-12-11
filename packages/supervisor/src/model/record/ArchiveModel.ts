/** 归档原语：建归档目录、移动工作进程目录、移除索引项、迁移派单记录行、写入归档中的组副本。每个函数单独失败均不会留下半套状态。
 *  哪些记录该移走、组何时跟着走、归档前先折叠哪条 lane，均是编排，在 `service/context/archive`。 */

import {existsSync, mkdirSync, renameSync} from "node:fs";
import {join} from "node:path";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DispatchModel} from "./DispatchModel";
import {archive, rootIndex, workers} from "./PathLayoutModel";
import {WorkersModel} from "./WorkersModel";
import {Dispatch} from "./DispatchReadsModel";
import type {Group} from "./GroupsModel";

/**
 * 要移走的记录：派单 id 与工作进程 id 两个集合，其余记录不改动。
 *
 * 集合由调用方从会话视图取得，只包含会话引用的派单与工作进程。“清空某个桶”
 * 等同于清空界面上对应桶显示的内容，各桶互不影响。
 */
export interface ArchiveScope {
  dispatchIds?: Iterable<string>;
  workerIds?: Iterable<string>;
}

export class ArchiveModel {
  private static instance: ArchiveModel | null = null;

  static of(): ArchiveModel {
    return (ArchiveModel.instance ??= new ArchiveModel());
  }

  // 归档目录的绝对路径：`<root>/.capitalist/archive/cleared-<stamp>`。
  archiveDir(root: string, stamp: string): string {
    return archive.cleared(root, stamp);
  }

  /**
   * 建归档目录里的 `workers/` 子目录。
   *
   * `rename` 不会自动创建父目录，移动第一个工作进程前该目录必须已存在。
   */
  ensureArchiveWorkerDir(dir: string): void {
    mkdirSync(join(dir, "workers"), {recursive: true});
  }

  /**
   * 将一个工作进程目录整体移入归档（`record`/`output`/`brief` 一并移出）。
   *
   * @returns 记录是否已不在工作目录中，即能否移除索引项。无法移动的记录保留在原处，留待下次归档处理。
   */
  moveWorkerDir(root: string, dir: string, id: string): boolean {
    const from = workers.of(root, id);
    if (!existsSync(from)) return true;
    try {
      renameSync(from, join(dir, "workers", id));
    } catch {
      // 无法移动的记录保留在原处，留待下次归档处理
    }
    return !existsSync(workers.record(root, id));
  }

  // 将已移走的 id 从工作进程索引中移除，并使列表缓存失效。
  dropWorkerIndexRows(root: string, drop: ReadonlySet<string>): void {
    const index = rootIndex.worker(root);
    try {
      const rows = JsonFileUtils.of().readJsonl<{ id?: string }>(index);
      const kept = rows.filter((r) => !drop.has(String(r.id ?? "")));
      if (kept.length !== rows.length) JsonFileUtils.of().writeJsonl(index, kept);
    } catch {
      // 索引读取失败时，listWorkers 会跳过多出的空条目。
    }
    WorkersModel.of().invalidateWorkersCache();
  }

  /**
   * 将记录中满足条件的派单移入归档文件。迁移、裁剪与 `onMoved` 回调都在同一个记录锁内完成，归档文件的写入也在锁内，
   * 避免其他写入覆盖部分移入的中间态。`onMoved` 是留给调用方的临界区钩子；组记录采用整份覆盖写入，不带锁，
   * 组记录的裁剪必须在同一个记录锁内完成，否则并发建组会覆盖已写入的组记录。
   * @returns 移入前的整份记录、保留的行、移走的行；未移走任何行时 `moved` 为空，不写入记录与归档目录。
   */
  takeDispatchRows(
    root: string,
    dir: string,
    movesIn: (d: Dispatch) => boolean,
    onMoved?: (before: readonly Dispatch[], keep: readonly Dispatch[], moved: readonly Dispatch[]) => void,
  ): { before: Dispatch[]; keep: Dispatch[]; moved: Dispatch[] } {
    let before: Dispatch[] = [];
    let keep: Dispatch[] = [];
    let moved: Dispatch[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      before = rows.slice();
      moved = rows.filter(movesIn);
      if (moved.length === 0) {
        keep = rows.slice();
        return null;
      }
      JsonFileUtils.of().writeJsonl(join(dir, "dispatch.jsonl"), moved);
      keep = rows.filter((d) => !movesIn(d));
      onMoved?.(before, keep, moved);
      return keep;
    });
    return {before, keep, moved};
  }

  // 写归档目录中的组记录副本，与移走的派单同目录存放。
  writeArchivedGroups(dir: string, groups: readonly Group[]): void {
    JsonFileUtils.of().writeJsonl(join(dir, "groups.jsonl"), groups);
  }
}

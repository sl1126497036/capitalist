import {existsSync, readdirSync, rmSync, statSync} from "node:fs";
import {WorkerNoState, WorkerRecord, WorkersModel} from "./WorkersModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {FsCacheUtils} from "../../kernel/util/FsCacheUtils";
import {workers, rootIndex, ledger} from "./PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {TasksModel} from "./TasksModel";
import {IdMapModel} from "./IdMapModel";

interface WorkerReserveRow {
  worker?: string;
  state?: WorkerNoState;
  at?: string;
}

export class WorkerDirModel {
  private static instance: WorkerDirModel | null = null;

  static of(): WorkerDirModel {
    return (WorkerDirModel.instance ??= new WorkerDirModel());
  }

  // `.capitalist/workers/` 下的所有目录名（即工作进程标识），不校验合法性。无法读取时返回空数组。
  listWorkerDirIds(root: string): string[] {
    try {
      return readdirSync(WorkersModel.of().workersDir(root), {withFileTypes: true})
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      // 尚无 workers 目录：视为无工作进程
      return [];
    }
  }

  // worker 目录的 mtime（毫秒）。记录缺失时回收用目录的 mtime 作为启动时间；无法读取时返回 0。
  workerDirMtime(root: string, id: string): number {
    try {
      return statSync(workers.of(root, id)).mtimeMs;
    } catch {
      return 0;
    }
  }

  // 删除一个 worker 目录。无法删除的留待下一次回收，不抛异常。
  dropWorkerDir(root: string, id: string): void {
    try {
      rmSync(workers.of(root, id), {recursive: true, force: true});
    } catch {
      // 无法删除的留待下一次回收，不影响主流程
    }
  }

  // 从工作进程索引移除指定 id，其余原样保留。索引无法读取时不改动。
  trimWorkerIndex(root: string, drop: ReadonlySet<string>): void {
    try {
      const index = rootIndex.worker(root);
      const rows = JsonFileUtils.of().readJsonl<{ id?: string }>(index);
      const kept = rows.filter((r) => !drop.has(String(r.id ?? "")));
      if (kept.length !== rows.length) JsonFileUtils.of().writeJsonl(index, kept);
    } catch {
      // 索引无法读取时留待下次再移除：文件已经删除，listWorkers 会跳过多出的空条目
    }
  }
}

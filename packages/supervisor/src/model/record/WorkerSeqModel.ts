import {existsSync, readdirSync, rmSync, statSync} from "node:fs";
import {WorkerNoState, WorkerRecord, WorkersModel} from "./WorkersModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {FsCacheUtils} from "../../kernel/util/FsCacheUtils";
import {workers, rootIndex, ledger} from "./PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {TasksModel} from "./TasksModel";
import {IdMapModel} from "./IdMapModel";

const WORKER_NO_STATE = Object.freeze({
  held: "held",
  committed: "committed",
  released: "released",
} as const);

interface WorkerReserveRow {
  worker?: string;
  state?: WorkerNoState;
  at?: string;
}

export class WorkerSeqModel {
  private static instance: WorkerSeqModel | null = null;

  static of(): WorkerSeqModel {
    return (WorkerSeqModel.instance ??= new WorkerSeqModel());
  }

  // 读进程号占位：同一个号以最后一行为准。
  private workerReserveMap(root: string): Map<string, WorkerNoState> {
    const out = new Map<string, WorkerNoState>();
    try {
      for (const r of JsonFileUtils.of().readJsonl<WorkerReserveRow>(ledger.workerReserve(root))) {
        const id = String(r?.worker ?? "");
        const st = String(r?.state ?? "");
        if (
          id &&
          (st === WORKER_NO_STATE.held || st === WORKER_NO_STATE.committed || st === WORKER_NO_STATE.released)
        )
          out.set(id, st as WorkerNoState);
      }
    } catch {
      // 无占位文件时：按所有进程号均未占用处理。
    }
    return out;
  }


  // 记录进程号占位状态。追加写，跨进程安全。
  markWorkerNo(root: string, workerNo: string, state: WorkerNoState): void {
    const id = String(workerNo ?? "").trim();
    if (!id) return;
    try {
      JsonFileUtils.of().appendJsonl(ledger.workerReserve(root), {worker: id, state, at: new Date().toISOString()});
    } catch {
      // 占位写入失败只影响并发判重，不影响本次启动。
    }
  }

  // 启动失败：释放进程号，下次仍可分配（派单失败时进程号不 +1）。
  releaseWorkerNo(root: string, workerNo: string): void {
    this.markWorkerNo(root, workerNo, "released");
  }

  /**
   * 任务已经占用的进程号集合（`1`、`2`…）。数据从四处取并集：worker 索引、编号关系表、workers 目录、进程号占位表——
   * 索引可能因并发写丢条目，关系表可能因旧记录缺失，占位表补齐“已领走但尚未登记”的区间。
   * 不扫描派单的 `worker` 字段（派单可能启动失败，进程号不应被永久占用），也不使用 `listWorkers`（那里有 1 秒缓存，取号必须在锁内看到最新写入）。
   */
  usedWorkerSeqs(root: string, taskNo: number): Set<number> {
    const used = new Set<number>();
    const take = (id: unknown): void => {
      const m = new RegExp(`^${taskNo}-P(\\d+)$`).exec(String(id ?? ""));
      if (m) used.add(Number(m[1]));
    };
    try {
      for (const row of JsonFileUtils.of().readJsonl<{ id?: string }>(rootIndex.worker(root))) take(row?.id);
    } catch {
      // 索引无法读取时由关系表、目录与占位表兜底。
    }
    try {
      for (const id of Object.keys(IdMapModel.of().readIdMap(root).workers)) take(id);
    } catch {
      // 关系表损坏时由索引与目录兜底。
    }
    for (const [id, state] of this.workerReserveMap(root)) {
      if (state === "held" || state === "committed") take(id);
    }
    try {
      for (const name of readdirSync(WorkersModel.of().workersDir(root))) take(name);
    } catch {
      // 尚无 workers 目录：视为所有进程号均未占用。
    }
    return used;
  }
}

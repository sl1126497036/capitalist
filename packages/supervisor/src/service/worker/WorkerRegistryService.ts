/** 工作进程取号与回收：各有一套“读多处 → 判定 → 写多处”的编排。取号要看索引、编号关系表、占位表与 workers 目录四处并写占位与游标；
 *  回收按启动时间筛、删目录、摘索引。fs 动作仍由 Model 原语承担，本文件不 import `node:fs`（规则 16）。 */

import {WorkerSeqModel} from "../../model/record/WorkerSeqModel";
import {WorkerDirModel} from "../../model/record/WorkerDirModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {meta} from "../../model/record/PathLayoutModel";
import {IdLockModel} from "../../model/record/IdLockModel";
import {TasksModel} from "../../model/record/TasksModel";
import {LIMITS, WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";


// 回收参数。
export interface PruneWorkersOptions {
  /** 按启动时间保留最近多少条（不论状态）。默认 {@link LIMITS.defaultKeepRecentWorkers}。 */
  keepRecent?: number | undefined;
  // 启动时间早于“当前时刻减去该毫秒数”才进入候选。默认 24 小时。
  maxAgeMs?: number | undefined;
  // 当前时刻，测试可注入。
  now?: number | undefined;
}

export class WorkerRegistryService {
  private static instance: WorkerRegistryService | null = null;

  static of(): WorkerRegistryService {
    return (WorkerRegistryService.instance ??= new WorkerRegistryService());
  }

  /**
   * 生成进程号：从派单号派生任务号，再按任务已拉起的进程数递增，写入形式 `2-P1`（不带 `#`）。
   *
   * 锁键带任务号（`worker-2`）：同一任务串行取号，不同任务互不排队。锁内完成“计算编号”，
   * 调用方紧接着用所得编号 `claimDispatch`，两者在同一临界区内看到的是同一份记录，
   * 不会出现两个进程同时拿到 `2-P1`。
   *
   * @param dispatchId 工作进程领取的派单号（`2-2`）。
   */
  newWorkerId(root: string, dispatchId: string): string {
    const taskNo = TasksModel.of().taskNoOfDispatchId(String(dispatchId ?? ""));
    if (taskNo > 0) {
      return IdLockModel.of().withNoLock(root, `worker-${taskNo}`, () => {
        const used = WorkerSeqModel.of().usedWorkerSeqs(root, taskNo);
        const maxSeq = used.size > 0 ? Math.max(...used) : 0;
        const id = `${taskNo}-P${maxSeq + 1}`;
        // 先占位再返回：号码在离开临界区前已占用，并发取号不会取到同一个。
        WorkerSeqModel.of().markWorkerNo(root, id, "held");
        return id;
      });
    }
    // 取不到任务号（旧 `D-` 派单）时回退到旧的自增 id，仅作为后备方案。
    const file = meta.workerNo(root);
    const data = JsonFileUtils.of().readJson<{ next?: number }>(file, {});
    let n = Math.max(1, Number(data?.next ?? 1) || 1);
    for (let i = 0; i < 200; i += 1) {
      const id = String(n);
      if (!WorkersModel.of().workerExists(root, id)) {
        JsonFileUtils.of().writeJson(file, {next: n + 1});
        return id;
      }
      n += 1;
    }
    return `${Date.now().toString(36)}`;
  }

  /**
   * 回收 `.capitalist/workers/` 里的历史记录。
   *
   * 保留规则三条：运行中的、最近 `keepRecent` 条、`maxAgeMs` 内启动的，均不回收。
   * 目录删除之后才移除索引：先删目录再移除条目，中途失败只会留下 `listWorkers` 跳过的空条目。
   */
  pruneWorkers(root: string, opts: PruneWorkersOptions = {}): { removed: number; kept: number } {
    const keepRecent = Math.max(0, opts.keepRecent ?? LIMITS.defaultKeepRecentWorkers);
    const maxAgeMs = opts.maxAgeMs ?? LIMITS.defaultWorkerRecordMaxAgeMs;
    const now = opts.now ?? Date.now();

    const entries: { id: string; startedTs: number; alive: boolean }[] = [];
    for (const id of WorkerDirModel.of().listWorkerDirIds(root)) {
      if (!WorkersModel.of().isSafeWorkerId(id)) continue;
      const rec = WorkersModel.of().loadWorker(root, id);
      let startedTs = 0;
      if (rec) {
        const parsed = Date.parse(rec.started_at);
        startedTs = Number.isFinite(parsed) ? parsed : rec.heartbeat_ts * 1000;
      } else {
        // 记录缺失或损坏时回退到目录时间；无可读内容的条目一律按最早时间处理。
        startedTs = WorkerDirModel.of().workerDirMtime(root, id);
      }
      const alive = rec?.status === WORKER_STATUS.starting || rec?.status === WORKER_STATUS.running;
      entries.push({id, startedTs, alive});
    }
    if (entries.length === 0) return {removed: 0, kept: 0};

    // 按启动时间倒序排列，保留窗口内前 keepRecent 条。
    entries.sort((a, b) => b.startedTs - a.startedTs);

    const drop = new Set<string>();
    entries.forEach((e, i) => {
      if (e.alive) return;
      if (i < keepRecent) return;
      if (now - e.startedTs < maxAgeMs) return;
      drop.add(e.id);
    });
    if (drop.size === 0) return {removed: 0, kept: entries.length};

    for (const id of drop) WorkerDirModel.of().dropWorkerDir(root, id);
    WorkerDirModel.of().trimWorkerIndex(root, drop);

    return {removed: drop.size, kept: entries.length - drop.size};
  }
}

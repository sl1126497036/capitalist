/** 折叠的保留策略：按代次、时长与预算淘汰旧代，归档到 archive，避免 history 无限增长。 */

import {TextUtils} from "../../kernel/util/TextUtils";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {
  LIMITS,
  FOLD_VERSION,
  type FoldIndexRow,
  type FoldItem,
  type FoldItemType,
  type FoldKind,
  type FoldRecord,
  type FoldRef,
  type FoldResult,
  type IndexState,
  type Row,
  type SourceEnv,
  FoldModel
} from "../../model/record/FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {LedgerModel} from "../../model/record/LedgerModel";

export class FoldRetention {
  private static instance: FoldRetention | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): FoldRetention {
    return (FoldRetention.instance ??= new FoldRetention());
  }

  tombstone(root: string, row: FoldIndexRow, reason: "gens" | "age" | "budget" | "archived", movedTo = ""): void {
    const line: FoldIndexRow = {
      fold_id: row.fold_id,
      lane: row.lane,
      gen: row.gen,
      ...(typeof row.next_gen === "number" ? {next_gen: row.next_gen} : {}),
      evicted: true,
      evicted_at: new Date().toISOString(),
      ...(movedTo ? {moved_to: movedTo} : {}),
    };
    FoldModel.of().appendIndex(root, line);
    LedgerModel.of().recordEvent(root, "history_evicted", {fold_id: row.fold_id, reason});
  }

  // L1 淘汰：先写墓碑再删除文件。顺序为同 lane 超 8 代 → 超 30 天 → 总字节超 8 MB 回落至 6 MB；
  // 传 lane 时只收尾本 lane，字节预算仍按全局判断。
  enforceRetention(root: string, lane?: string): number {
    let evicted = 0;
    try {
      const state = FoldModel.of().readIndexState(root);
      const now = Date.now();
      const byLane = new Map<string, FoldIndexRow[]>();
      for (const row of state.latest.values()) {
        if (FoldModel.of().isTombstone(row)) continue;
        const l = String(row.lane ?? "");
        if (!l || (lane && l !== lane)) continue;
        const list = byLane.get(l) ?? [];
        list.push(row);
        byLane.set(l, list);
      }

      for (const [, rows] of byLane) {
        rows.sort((a, b) => Number(b.gen) - Number(a.gen));
        const victims: { row: FoldIndexRow; reason: "gens" | "age" }[] = [];
        rows.forEach((row, i) => {
          const at = Date.parse(String(row.at ?? ""));
          const aged = Number.isFinite(at) && now - at > LIMITS.keepDays * 86_400_000;
          if (i >= LIMITS.keepGens) victims.push({row, reason: "gens"});
          else if (aged) victims.push({row, reason: "age"});
        });
        for (const v of victims) {
          this.tombstone(root, v.row, v.reason);
          FoldModel.of().removeFoldFiles(root, v.row.lane, v.row.gen);
          evicted += 1;
        }
      }

      const {total, files} = FoldModel.of().historyBytes(root);
      if (total > LIMITS.totalBudgetBytes) {
        const groups = new Map<string, { lane: string; gen: number; size: number; mtimeMs: number }>();
        for (const f of files) {
          const key = LaneUtils.foldIdOf(f.lane, f.gen);
          const cur = groups.get(key);
          if (!cur || f.size > cur.size) groups.set(key, f);
        }
        const ordered = Array.from(groups.values()).sort((a, b) => a.mtimeMs - b.mtimeMs);
        let size = total;
        for (const f of ordered) {
          if (size <= LIMITS.totalTargetBytes) break;
          const row = state.latest.get(LaneUtils.foldIdOf(f.lane, f.gen));
          if (!row || FoldModel.of().isTombstone(row)) continue;
          this.tombstone(root, row, "budget");
          FoldModel.of().removeFoldFiles(root, f.lane, f.gen);
          size -= f.size;
          evicted += 1;
        }
      }
    } catch {
      // 淘汰失败不影响折叠结果
    }
    return evicted;
  }

  /**
   * 归档联动：将某 lane 的摘要移入 `archive/cleared-<stamp>/history/`，并追加墓碑。
   *
   * 调用方负责先折叠该 lane 当前代；本函数仅搬运已存在的摘要。
   */
  archiveHistory(root: string, lane: string, stamp: string): void {
    if (!LaneUtils.isHistoryLane(lane)) return;
    const movedTo = FoldModel.of().historyToArchive(root, lane, stamp);
    if (!movedTo) return;

    const state = FoldModel.of().readIndexState(root);
    for (const row of state.latest.values()) {
      if (row.lane === lane && !FoldModel.of().isTombstone(row)) this.tombstone(root, row, "archived", movedTo);
    }

    // 索引行随摘要搬入归档目录：`--include-archived` 从中读回该 lane。
    const rows = Array.from(state.latest.values()).filter((row) => row.lane === lane);
    if (rows.length > 0) FoldModel.of().appendArchiveIndex(root, stamp, rows, movedTo);
  }
}

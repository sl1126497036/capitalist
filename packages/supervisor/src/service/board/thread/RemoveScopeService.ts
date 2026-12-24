/**
 * 清空范围：将桶或会话键展开为要清除的派单、工作进程与会话。范围以界面显示的会话为准。
 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";


import {ThreadsService, type TaskBucket} from "./ThreadsService";
import type {ThreadSummary} from "../message/MessageSnapshotService";


export interface RemoveScope {
  // 命中的会话键，与界面卡片一一对应。
  keys: string[];
  // 这些会话引用的派单 id。
  dispatches: string[];
  // 这些会话引用的进程 id。
  workers: string[];
  // 命中的会话对象，调用方据此取状态、标题与派单。
  threads: ThreadSummary[];
}

export class RemoveScopeService {
  private static instance: RemoveScopeService | null = null;

  static of(): RemoveScopeService {
    return (RemoveScopeService.instance ??= new RemoveScopeService());
  }

  private collect(threads: readonly ThreadSummary[]): RemoveScope {
    const keys: string[] = [];
    const dispatches: string[] = [];
    const workers: string[] = [];
    const seenD = new Set<string>();
    const seenW = new Set<string>();
    for (const t of threads) {
      keys.push(t.id);
      for (const id of [t.dispatch ?? "", ...(t.dispatches ?? [])]) {
        const s = String(id ?? "");
        if (!s || seenD.has(s)) continue;
        seenD.add(s);
        dispatches.push(s);
      }
      for (const id of [t.worker ?? "", ...(t.workers ?? [])]) {
        const s = String(id ?? "");
        if (!s || seenW.has(s)) continue;
        seenW.add(s);
        workers.push(s);
      }
    }
    return {keys, dispatches, workers, threads: threads.slice()};
  }

  // 某一类别的全部会话。`all` 表示当前列表里的所有任务卡。
  removeScopeOfBucket(root: string, bucket: TaskBucket | "all"): RemoveScope {
    const threads = ThreadsService.of().buildThreads(root).filter((t) => bucket === "all" || t.bucket === bucket);
    return RemoveScopeService.of().expandByLane(root, RemoveScopeService.of().collect(threads));
  }

  // 单张任务卡。键不存在时返回空范围，调用方返回 404。
  removeScopeOfKey(root: string, key: string): RemoveScope {
    const hit = ThreadsService.of().buildThreads(root).filter((t) => t.id === key);
    return RemoveScopeService.of().expandByLane(root, RemoveScopeService.of().collect(hit));
  }

  /**
   * 按会话键补齐整条 lane 的派单与进程记录。
   *
   * 会话视图的 `dispatches` / `workers` 只带 20 条引用（界面用），长任务反复重派后
   * 超出部分仍是这张卡的内容：只按引用搬移会将相关内容留在记录里，清空后又被调度重新拉起。
   * 会话键与调度层同源（{@link laneKeyOf}），按同一键回查，范围才与按桶清理一致。
   */
  private expandByLane(root: string, scope: RemoveScope): RemoveScope {
    if (scope.keys.length === 0) return scope;
    const keys = new Set(scope.keys);
    const dispatches = new Set(scope.dispatches);
    const workers = new Set(scope.workers);

    const lineageOf = new Map<string, string>();
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      const id = String(d.id ?? "");
      const lane = String((d as { lineage?: string }).lineage ?? "");
      lineageOf.set(id, lane);
      if (!keys.has(DirectiveRefRules.of().laneKeyOf({shard: d.shard, lineage: lane}))) continue;
      if (id) dispatches.add(id);
    }
    for (const w of WorkersModel.of().listWorkers(root)) {
      const id = String(w.id ?? "");
      if (!id) continue;
      const lane = lineageOf.get(String(w.dispatch ?? "")) ?? "";
      if (!keys.has(DirectiveRefRules.of().laneKeyOf({shard: w.shard, lineage: lane}))) continue;
      workers.add(id);
    }
    return {keys: scope.keys, dispatches: [...dispatches], workers: [...workers], threads: scope.threads};
  }
}

// “立即执行”的插队租约（`.capitalist/meta/preempt.json`）。

import {DispatchTreeRules} from "../rules/DispatchTreeRules";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DispatchModel} from "../record/DispatchModel";
import {meta as metaLoc} from "../record/PathLayoutModel";
import {DISPATCH_STATUS} from "../record/DispatchStatusModel";
import {DispatchReadsModel, type Dispatch} from "../record/DispatchReadsModel";


// 一份插队租约：记录正在立即执行的派单及为其让位的派单。
export interface PreemptLease {
  // 正在立即执行的派单 id。
  dispatch: string;
  // 该派单的工作进程 id；尚未启动时为空串。
  worker: string;
  // 租约建立的时刻（ISO）。
  at: string;
  /**
   * 被让位的派单 id，按让位前的队列顺序。
   *
   * 恢复顺序依照这份清单，因此“按原顺序恢复”不依赖记录行序，也不依赖领取先后。
   */
  yielded: string[];
}

export class PreemptModel {
  private static instance: PreemptModel | null = null;

  static of(): PreemptModel {
    return (PreemptModel.instance ??= new PreemptModel());
  }

  // 租约文件路径。
  preemptPath(root: string): string {
    return metaLoc.preempt(root);
  }

  /**
   * 读租约。
   *
   * 结构不完整时按“无租约”处理：无法解析的租约若被当作有效，监工会一直误判为
   * 已有立即执行在运行，从此不再插队，也不会恢复被让位的派单。
   */
  readPreemptLease(root: string): PreemptLease | null {
    const raw = JsonFileUtils.of().readJson<PreemptLease | null>(PreemptModel.of().preemptPath(root), null);
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.dispatch !== "string" || !raw.dispatch) return null;
    const yielded = Array.isArray(raw.yielded) ? raw.yielded.map((x) => String(x ?? "")).filter(Boolean) : [];
    return {
      dispatch: raw.dispatch,
      worker: String(raw.worker ?? ""),
      at: String(raw.at ?? ""),
      yielded,
    };
  }

  savePreemptLease(root: string, lease: PreemptLease): void {
    JsonFileUtils.of().writeJson(PreemptModel.of().preemptPath(root), lease);
  }

  // 结束租约：写入空记录等于“无立即执行在运行”（读取方按 null 处理）。
  clearPreemptLease(root: string): void {
    JsonFileUtils.of().writeJson(PreemptModel.of().preemptPath(root), {});
  }

  /**
   * 判断派单是否为“立即执行”。
   *
   * 只认 `promoted_at`：该时间是用户在队列行上按下“立即执行”留下的事实。
   * `urgent` 是创建派单时自带的插队语义（`capitalist dispatch` / 修复派单），按约定只排到队首、
   * 不腾槽，否则每创建一个插队派单都要挂起一个正在运行的进程，导致正常执行的进程被反复中断。
   */
  isImmediate(d: Pick<Dispatch, "promoted_at">): boolean {
    return Boolean(String(d.promoted_at ?? "").trim());
  }

  leaseEnded(lease: PreemptLease, rows: readonly Dispatch[]): boolean {
    const cur = rows.find((d) => d.id === lease.dispatch);
    if (!cur) return true;
    return cur.status !== DISPATCH_STATUS.claimed;
  }

  // 让位候选：当前所有未结束的派单，按当前队列顺序排列。
  yieldOrder(rows: readonly Dispatch[], immediateId: string): Dispatch[] {
    return rows
      .map((d, i) => ({d, i}))
      .filter((x) => x.d.id !== immediateId && (x.d.status === DISPATCH_STATUS.open || x.d.status === DISPATCH_STATUS.claimed))
      .sort((a, b) => DispatchTreeRules.of().compareQueueOrder(a.d, b.d, a.i, b.i))
      .map((x) => x.d);
  }

  /**
   * 为一批派单添加让位标记并退回排队，三件事一次落盘，避免留下不完整状态：`claimed` 退回 `open`
   * （先改记录再结束进程，退出回调据此判定已非进行中、不按失败结束）；写 `yielded_at` / `yielded_by`
   * 供界面标「已让位」；写 `yield_rank`（按传入顺序）供恢复时还原先后。
   * @returns 实际被改动的派单 id。
   */
  markYielded(
    root: string,
    ids: readonly string[],
    by: string,
    at = new Date().toISOString(),
  ): string[] {
    const want = new Map<string, number>();
    ids.forEach((id, i) => {
      if (!want.has(id)) want.set(id, i);
    });
    const changed: string[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      for (const d of rows) {
        const rank = want.get(d.id);
        if (rank === undefined) continue;
        if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
        d.status = DISPATCH_STATUS.open;
        d.yielded_at = at;
        d.yielded_by = by;
        d.yield_rank = rank;
        changed.push(d.id);
      }
      return changed.length > 0 ? rows : null;
    });
    return changed;
  }

  /**
   * 恢复：清除某张立即执行的派单留下的让位标记。
   *
   * 未像 `markYielded` 那样将 `yield_rank` 一并清除，因为恢复不是“回到记录顺序”，
   * 而是“回到让位前的位置”，顺序信息要保留到该派单被实际领取（`claimDispatch` 会清除）。
   *
   * @returns 被恢复的派单，按恢复后的队列顺序。
   */
  releaseYielded(root: string, by: string): Dispatch[] {
    const restored: Dispatch[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      for (const d of rows) {
        if (String(d.yielded_by ?? "") !== by) continue;
        delete d.yielded_at;
        delete d.yielded_by;
        restored.push(d);
      }
      return restored.length > 0 ? rows : null;
    });
    return restored
      .map((d, i) => ({d, i}))
      .sort((a, b) => DispatchTreeRules.of().compareQueueOrder(a.d, b.d, a.i, b.i))
      .map((x) => x.d);
  }

  /**
   * 记录里所有仍带让位标记的派单。
   *
   * 租约文件是唯一权威；该函数只服务一种情况：租约文件被外部删除或损坏，而标记
   * 仍留在记录上。此时按“无租约”收尾，清除标记，避免这些派单一直显示“已让位”。
   */
  yieldedDispatches(root: string): Dispatch[] {
    return DispatchReadsModel.of().readDispatches(root).filter((d) => Boolean(String(d.yielded_by ?? "").trim()));
  }
}

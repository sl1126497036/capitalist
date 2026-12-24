/**
 * 调度查询：只读记录，判断是否存在未结派单、是否需要冻结、当前运行中的派单数量。
 */

import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {PauseModel} from "../../model/record/PauseModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import type {TaskState} from "../../kernel/Types";
import {InboxService} from "./InboxService";
import {LIVE_DISPATCH_STATUS} from "./VerdictService";


/**
 * 启动时将上次退出时未完成的派单标记为暂停。
 *
 * 覆盖全部未结状态：`claimed` / `reported` 在重启后无进程接续，判定失败回收时不应自动重新运行。
 * 标记落在派单上而不只在内存中，判定失败后的重派闸据此继续拦截这条派单，直到用户唤醒。
 *
 * @returns 新写入标记的派单数量。
 */

// 本文件的阈值；调整参数仅在此处修改。
export const LIMITS = Object.freeze({
  // 通道不可用提示的节流窗口。
  channelNoticeMs: 60_000,
});


// 任务根 -> 上次提示时刻。

export class LoopQueriesService {
  private static instance: LoopQueriesService | null = null;

  static of(): LoopQueriesService {
    return (LoopQueriesService.instance ??= new LoopQueriesService());
  }

  holdLegacyDispatches(root: string): number {
    return PauseModel.of().pauseLiveDispatches(root, "startup", "监工启动：调度暂停，恢复后按原状态继续").marked;
  }

  /**
   * 任务根是否还有待办。
   *
   * “无任务”只有一种：无未了结的派单、无待裁决的问题、无阻塞登记。其余情形均视为
   * 有待办。待命分支据此决定是否执行调度轮询。
   *
   * 与 `step` 的差别：这里只判定是否存在待办，不派单、不写记录。
   */
  hasPendingWork(root: string, state: TaskState): boolean {
    if (LoopQueriesService.of().hasLiveWork(root)) return true;
    if (LoopQueriesService.of().hasFailureRecovery(root)) return true;

    // 待裁决问题与阻塞均需用户回复，归入待处理状态。
    if (InboxService.of().openAsks(root).length > 0) return true;
    if ((Array.isArray(state.blockers) ? state.blockers.length : 0) > 0) return true;

    return false;
  }

  /**
   * 失败裁决和退避补派仍在进行时，不能把任务根视为空闲。
   * RetryService 反向依赖本服务，这里在方法内加载以断开模块初始化环。
   */
  hasFailureRecovery(root: string): boolean {
    const {RetryService} = require("./phases/scheduling/RetryService") as typeof import("./phases/scheduling/RetryService");
    return RetryService.of().hasPendingRecovery(root);
  }

  // 暂停标记只在未了结的派单上有意义：已了结的派单即使带标记也不应拦截调度。
  isHeldUnsettled(d: Dispatch): boolean {
    return DispatchReadsModel.of().dispatchPaused(d) && !DispatchStatusModel.of().isSettled(String(d.status ?? ""));
  }

  // 冻结现场用的未了结集合：含 reported / review，与 activeDispatches 不同（后者不含 review）。
  needsFreeze(d: Dispatch): boolean {
    return (
      d.status === DISPATCH_STATUS.open ||
      d.status === DISPATCH_STATUS.claimed ||
      d.status === DISPATCH_STATUS.reported ||
      d.status === DISPATCH_STATUS.review ||
      LoopQueriesService.of().isHeldUnsettled(d)
    );
  }

  /**
   * 链上是否已有结果或仍在运行，用于判断这条链是否还能从旧失败单补派。
   *
   * 排队（open）、进行中（claimed / reported / review）与已了结（done / canceled）都算“已被接住”：
   * 只有 failed 是补派的触发源。reported 是已申报待裁决的进行中派单，漏掉该状态会在申报后、裁决前
   * 把该链误判成无活单，进而从旧失败单重复派生。状态分类统一走 {@link DispatchStatusModel}，
   * 不再在此另维护一份状态字面量集合，避免新增状态时再次漏改。
   */
  chainHasOutcomeOrLive(x: Dispatch): boolean {
    const status = DispatchStatusModel.of().canonical(String(x.status ?? ""));
    const states = DispatchStatusModel.of();
    return states.isRunnable(status) || states.isInFlight(status) || states.isSettled(status);
  }

  /**
   * 是否有需要冻结的现场：存活的工作进程，或未结（含带暂停标记）的派单。
   *
   * 启动时是否写入暂停文件取决于此处：空任务根无可冻结的派单，若写入暂停会导致新建的根启动后立即停在 paused。
   */
  hasLiveWork(root: string): boolean {
    const live = WorkersModel.of().listWorkers(root).filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting);
    if (live.length > 0) return true;

    // 存在暂停中的派单时不派单，监工也不转入待命状态，否则队列显示为空。
    return DispatchReadsModel.of().readDispatches(root).some((d) => LoopQueriesService.of().needsFreeze(d));
  }

  // 仍在进行中的派单：已派出但尚未结束（暂停中的派单仍是 `open`，算作进行中）。
  liveDispatches<T extends { status?: unknown }>(rows: readonly T[]): T[] {
    return rows.filter((d) => LIVE_DISPATCH_STATUS.has(String(d.status ?? "")));
  }
}

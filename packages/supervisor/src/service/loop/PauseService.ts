/** 暂停与恢复的唯一编排入口：暂停一处（单任务）、一批（批量）、全部（暂停调度）均走 {@link pauseDispatches}。
 *  跨三份文件的顺序（停进程 → 写暂停标记 → 写全局暂停文件 → 事件）仅在此处确定，单点读写保留在 Model。 */

import {LedgerModel} from "../../model/record/LedgerModel";
import {type ClearPauseMarks, type PauseMarks, PauseModel} from "../../model/record/PauseModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, type Dispatch, type PauseScope} from "../../model/record/DispatchReadsModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {ActionLogService} from "./actions/shared/ActionLogService";
import {LoopWorkerTerminateService} from "./worker/LoopWorkerTerminateService";


/**
 * 暂停调度的三种结果，供提示选用文案：
 * `marked` 已冻结未结派单；`idle` 本次写下门闩但当前无未结派单；`again` 调用前已在暂停态。
 */
export type PausePhase = "marked" | "idle" | "again";


// 暂停动作的结果：写入全局暂停文件的时刻与派单标记的覆盖情况。
export interface PauseOutcome extends PauseMarks {
  at: string;
  reason: string;
  phase: PausePhase;
}


// 恢复调度的结果：清除的派单数与保留的派单数。
export interface ResumeOutcome extends ClearPauseMarks {
  // 删除暂停文件是否成功；文件原本不存在时也为 true。
  ok: boolean;
  error?: string;
}


// 一组暂停/唤醒的参数：由调用方提供动作来源与原因。
export interface PauseDispatchOptions {
  by: string;
  reason: string;
  since?: string | undefined;
  /** 为进行中的派单保留一个并发名额：会话面板暂停时保留名额，恢复后立即启动。 */
  holdSlot?: boolean;
  /** 是否立即停止进程。调度暂停由主循环在每轮中停止进程，避免请求内等待进程退出。 */
  stopWorkers?: boolean;
  /** 即使派单已退回排队，也为人工等待保留并发名额。 */
  reserveSlot?: boolean;
  /** 覆盖 claimed 退回 open 时写入的说明。 */
  note?: string | undefined;
  /** 标记来源，决定谁能解除：不传按调度暂停处理，随门闩一起恢复。 */
  scope?: PauseScope | undefined;
}


// 单任务暂停/唤醒的结果：命令层只负责提示，规则判断均由服务层负责。
export interface PauseOneResult {
  ok: boolean;
  why?: string | undefined;
  dispatch?: Dispatch | undefined;
}

export class PauseService {
  private static instance: PauseService | null = null;

  static of(): PauseService {
    return (PauseService.instance ??= new PauseService());
  }

  /**
   * 暂停一批派单：先停止这些派单上的进程，再写入暂停标记。三种暂停共用此处——单任务传一个 id，
   * 批量传多个，暂停调度传 null；顺序不能颠倒，否则进程退出时的收尾会将本次退出记为失败。
   */
  pauseDispatches(root: string, ids: readonly string[] | null, opts: PauseDispatchOptions): PauseMarks {
    if (opts.stopWorkers !== false) {
      LoopWorkerTerminateService.of().stopLiveWorkers(root, ActionLogService.of().detail, ids ? new Set(ids) : undefined);
    }
    return PauseModel.of().pauseLiveDispatches(root, opts.by, opts.reason, {
      since: opts.since,
      only: ids,
      holdSlot: opts.holdSlot === true,
      reserveSlot: opts.reserveSlot === true,
      scope: opts.scope,
      ...(opts.note ? {note: opts.note} : {}),
    });
  }

  /**
   * 暂停调度：写入全局暂停文件（阻挡新派单，新派单写入时即暂停）后调用 {@link pauseDispatches} 传入全部未结派单。
   * 全局暂停文件与有无未结派单无关：无派单期间暂停，要阻止的正是下一条尚未建立的派单。启动接管是否写入全局暂停文件由
   * `BootService.settleStartupPause` 判定有无未结派单后再调用，本函数不承担该策略。重复调用按新的暂停处理。
   */
  pauseAll(root: string, by: string, reason: string): PauseOutcome {
    const already = PauseModel.of().readPause(root) !== null;
    const gate = PauseModel.of().setPauseGate(root, by, reason);
    const marks = PauseService.of().pauseDispatches(root, null, {
      by,
      reason: gate.reason,
      since: gate.at,
      stopWorkers: false,
      scope: "all",
    });
    const phase: PausePhase = marks.marked > 0 ? "marked" : already ? "again" : "idle";
    return {...marks, at: gate.at, reason: gate.reason, phase};
  }

  /**
   * 暂停单个派单（会话面板的“暂停”）：保留一个并发名额，恢复后立即启动。
   * 已结束的派单无可冻结状态；可见窗口的进程由用户管理，停止后也无法关闭窗口，恢复时会导致重复运行，因此直接拒绝。
   */
  pauseDispatch(root: string, id: string, by: string, reason: string): PauseOneResult {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    if (!d) return {ok: false, why: "未找到这条派单：请刷新后重试"};
    if (DispatchReadsModel.of().dispatchPaused(d)) return {ok: true, dispatch: d};
    if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return {ok: false, why: "这条派单已结束，不能暂停"};
    const w = WorkersModel.of()
      .listWorkers(root)
      .find(
        (x) =>
          String(x.dispatch ?? "") === id &&
          (x.status === WORKER_STATUS.running || x.status === WORKER_STATUS.starting),
      );
    if (w && w.mode === "visible") return {ok: false, why: "这是可见窗口的工作进程，请先结束进程，再暂停"};

    PauseService.of().pauseDispatches(root, [id], {by, reason, holdSlot: true, scope: "dispatch"});
    const after = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    LedgerModel.of().recordEvent(root, "dispatch_paused", {dispatch: id, by, reason});
    return {ok: true, dispatch: after};
  }

  /** 唤醒一个暂停的派单：清除暂停标记与保留的名额，回到原队列位置等待调度。 */
  wakeDispatch(
    root: string,
    id: string,
    by: string,
  ): (PauseOneResult & { from?: string | undefined; to?: string | undefined; gateAt?: string }) | null {
    const r = DispatchWriteModel.of().wakeDispatch(root, id);
    if (!r) return null;
    const gate = PauseModel.of().readPause(root);
    LedgerModel.of().recordEvent(root, "dispatch_wake", {
      dispatch: r.id,
      from: r.from,
      to: r.to,
      by,
      ...(gate ? {step_gate_at: gate.at} : {}),
    });
    return {ok: true, from: r.from, to: r.to, ...(gate ? {gateAt: gate.at} : {})};
  }

  /**
   * 恢复调度：删除门闩并只解除调度暂停的标记。进程未退出的运行中派单保留暂停并写明原因，
   * 直接放回调度会与残留进程同时改同一份产出；用户的单条暂停与问题挂起各有解除入口，不在此处解除。
   */
  resumeAll(root: string, by: string): ResumeOutcome {
    const removed = PauseModel.of().removePauseFile(root);
    if (!removed.ok) {
      return {ok: false, ...(removed.error === undefined ? {} : {error: removed.error}), cleared: 0, kept: []};
    }
    SupervisorRecordModel.of().clearStopFlag(root);
    LedgerModel.of().recordEvent(root, "pause_cleared", {by});
    const marks = PauseModel.of().clearPauseMarks(root, {onlyGate: true});
    if (marks.kept.length > 0) {
      LedgerModel.of().recordEvent(root, "pause_kept", {
        by,
        kept: marks.kept.map((k) => ({dispatch: k.id, reason: k.reason})),
      });
    }
    return {ok: true, ...marks};
  }

  /**
   * 主循环每轮的补偿处理：无暂停文件但仍有调度暂停留下的标记时清除，手工删除 `pause.json` 后同样能恢复调度。
   * 用户单条暂停与问题挂起的标记不在此解除——两者不依赖门闩，门闩消失不代表这两类暂停已解除。
   * 仅在存在调度暂停标记时写盘，常态下无额外开销。
   */
  resumeDanglingMarks(root: string, by: string): number {
    if (PauseModel.of().readPause(root)) return 0;
    if (DispatchReadsModel.of().pausedDispatches(root).length === 0) return 0;
    const marks = PauseModel.of().clearPauseMarks(root, {onlyGate: true});
    if (marks.cleared > 0) {
      LedgerModel.of().recordEvent(root, "pause_cleared", {by, via: "dangling"});
    }
    return marks.cleared;
  }
}

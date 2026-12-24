/** 接管、交还、结束、置顶四条命令的编排：均为「改接管文件或派单记录 → 记事件」，部分命令还需同步修改工作进程记录。
 *  单点读写保留在 `TakeoverModel` 与 `DispatchModel`，此处仅负责串联执行顺序。 */

import {DispatchTreeRules} from "../../model/rules/DispatchTreeRules";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {LedgerModel} from "../../model/record/LedgerModel";
import {ACTOR, DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {PreemptModel} from "../../model/dispatch/PreemptModel";
import {TakeoverModel, type TakeoverItem} from "../../model/dispatch/TakeoverModel";
import {WORKER_STATUS, WorkersModel, type WorkerRecord} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {WorkerProcessService} from "../worker/WorkerProcessService";
import {DirectivesService} from "./DirectivesService";
import {GuardLifecycleService} from "../guard/GuardLifecycleService";


export interface CancelTaskResult {
  dispatch: string;
  shard: string;
  worker: string | null;
  pid: number;
  // 是否实际发出了 SIGTERM（排队中的派单为 false）
  killed: boolean;
  from: string;
  note: string;
  // 取消后是否同时冻结该分片（不再自动重派）
  held: boolean;
}


// 手动插队的结果。
export interface PromoteTaskResult {
  dispatch: string;
  shard: string;
  ahead: number;
  already: boolean;
  /**
   * 派单能否实际插队（挂起一个运行中的进程腾出槽位）。
   *
   * 只有“当前无其他立即执行的派单在运行”时才为 true。答复须与事实一致：若答复称已腾出槽位而实际未腾出，
   * 用户查看队列即可发现该派单仍在等待，比不置顶更损害信任。
   */
  preempt: boolean;
  // 已有立即执行任务运行时，排在前面的派单 id；否则为空串。
  behind: string;
}

export class TakeoverService {
  private static instance: TakeoverService | null = null;

  static of(): TakeoverService {
    return (TakeoverService.instance ??= new TakeoverService());
  }

  /**
   * 接管指定分片（`shard` 为空表示整个任务根）。
   *
   * 重复接管同一分片时更新原因与时间，不叠加条目：一次 release 若留下另一条仍生效的接管记录，用户会看到
   * “已交还却还在被接管”。接管只改变监工行为，不终止已运行的进程；如需停止进程，请使用
   * `WorkerControlService` 的 `stopWorker`。
   *
   * @returns 写入的接管条目。
   */
  takeoverShard(
    root: string,
    input: { shard?: string | null; reason: string; by?: string },
  ): TakeoverItem {
    const shard = input.shard && input.shard !== "all" ? input.shard : null;
    const items = TakeoverModel.of().readTakeover(root).items.filter((i) => i.active && i.shard !== shard);
    const rec: TakeoverItem = {
      shard,
      at: new Date().toISOString(),
      reason: input.reason || "用户手动接管",
      by: input.by ?? "user",
      active: true,
      released_at: null,
    };
    items.push(rec);
    TakeoverModel.of().writeTakeover(root, items);
    LedgerModel.of().recordEvent(root, "takeover", {shard: shard ?? "*", reason: rec.reason, by: rec.by});
    return rec;
  }

  /**
   * 交还接管。
   *
   * @returns 本次被交还的范围，`"*"` 表示整个任务根。
   */
  releaseShard(root: string, shard?: string | null): { released: string[] } {
    const want = shard && shard !== "all" ? shard : null;
    const t = TakeoverModel.of().readTakeover(root).items;
    const hit: string[] = [];
    for (const i of t) {
      if (!i.active) continue;
      if (want !== null && i.shard !== want) continue;
      i.active = false;
      i.released_at = new Date().toISOString();
      hit.push(i.shard ?? "*");
    }
    TakeoverModel.of().writeTakeover(root, t);
    if (hit.length > 0) LedgerModel.of().recordEvent(root, "release", {shard: hit.join(",")});
    return {released: hit};
  }

  /**
   * 取消：将派单置为终态并停止重派。先写记录再发信号；顺序颠倒时，进程退出回调会先看到一个仍在执行的派单。
   * 分片无其他未结束的派单时一并冻结，否则监工下一轮会重新建派单并派发。
   */
  cancelTask(
    root: string,
    target: string,
    opts: { reason?: string; by?: string } = {},
  ): CancelTaskResult | null {
    const hit = TakeoverModel.of().openDispatchOf(root, target);
    if (!hit) return null;
    const {d, worker} = hit;
    const reason = (opts.reason ?? "").trim();

    const done = DispatchWriteModel.of().cancelDispatch(root, d.id, reason || "已取消", opts.by ?? ACTOR.user);
    if (!done) return null;

    const {killed, pid} = worker
      ? TakeoverService.of().stopWorkerForCancel(root, worker, reason)
      : {killed: false, pid: 0};

    // 指向该派单、尚未被消费的追加内容一并作废。保留下来，下一轮调度会判定“目标已收尾、追加未投递”，
    // 把刚取消的派单重新置为 open 以补投递，用户会看到取消后自行恢复执行。

    DirectivesService.of().dropDirectivesFor(root, String(d.id), reason || "已取消，追加内容不再投递");

    // 同一重试链上已完成或已取消的旧派单可能残留未答问题（旧版本曾允许 ask 后 report 被裁决通过）。
    // 只清理终态尝试，不碰仍可能被失败重试使用的 failed 行；用户取消当前派单后，这条链不再等待答复。
    const chainKey = PrerequisitesRules.of().lineageOf(done.lineage ? done : d);
    const askScopeIds = new Set<string>([String(done.id)]);
    for (const x of DispatchReadsModel.of().readDispatches(root)) {
      const sameChain = PrerequisitesRules.of().lineageOf(x) === chainKey;
      const settled = x.status === DISPATCH_STATUS.done || x.status === DISPATCH_STATUS.canceled;
      if (sameChain && settled) askScopeIds.add(String(x.id));
    }

    // 问题与未落地答复一并作废：派单终结后监工仍可能补出问句（消息在取消前入队），
    // 用户答复又会沿“答复后恢复执行”重开一张派单。问题关掉、答复作废，该回路才彻底断开。
    let asks = 0;
    let answers = 0;
    for (const dispatchId of askScopeIds) {
      asks += InboxModel.of().closeAsks(root, {dispatch: dispatchId}, reason || "派单已取消");
      answers += InboxModel.of().dropAnswersFor(root, dispatchId, reason || "派单已取消");
    }
    // 同一链上待用户裁决的权限申请随派单结束作废：残留的 escalated 会永久阻塞该任务号并弹出授权窗。
    const guards = GuardLifecycleService.of().closeEscalated(root, [...askScopeIds], reason || "派单已取消");

    const held = TakeoverService.of().freezeIdleShard(root, d.shard, reason, opts.by ?? ACTOR.user);

    LedgerModel.of().recordEvent(root, "dispatch_canceled", {
      dispatch: d.id,
      shard: d.shard ?? "",
      worker: worker?.id ?? "",
      from: d.status,
      killed,
      reason: reason || "已取消",
      by: opts.by ?? ACTOR.user,
      asks_closed: asks,
      answers_dropped: answers,
      guards_voided: guards,
    });

    return {
      dispatch: d.id,
      shard: d.shard ?? "",
      worker: worker?.id ?? null,
      pid,
      killed,
      from: d.status,
      note: reason,
      held,
    };
  }

  // 取消时结束进程：对已退出的进程不再发送信号，仅将记录改为 exited，避免 pid 被其他进程复用。
  private stopWorkerForCancel(
    root: string,
    worker: WorkerRecord,
    reason: string,
  ): { killed: boolean; pid: number } {
    const pid = worker.pid;
    const alreadyTerminal =
      worker.status === WORKER_STATUS.exited ||
      worker.status === WORKER_STATUS.failed ||
      worker.status === WORKER_STATUS.done;
    const killed = !alreadyTerminal && pid > 0 && ProcessStore.of().pidAlive(pid)
      ? WorkerProcessService.of().terminatePid(pid)
      : false;
    WorkersModel.of().saveWorker(root, {
      ...worker,
      status: WORKER_STATUS.exited,
      exit_code: worker.exit_code ?? (killed ? 0 : undefined),
      stop_reason: reason || "用户取消",
    });
    return {killed, pid};
  }

  // 分片上已无其他未结束的派单时冻结这条分片：仅将当前派单改为 `canceled`，监工下一轮会按分片重新建派单并派发。
  // 仍有其他派单在运行时不得冻结，以免误伤。
  private freezeIdleShard(root: string, shard: string | undefined, reason: string, by: string): boolean {
    if (!shard) return false;
    const live = DispatchReadsModel.of().readDispatches(root).some(
      (x) =>
        (x.shard ?? "") === shard &&
        (x.status === DISPATCH_STATUS.open || x.status === DISPATCH_STATUS.claimed || x.status === DISPATCH_STATUS.review),
    );
    if (live) return false;
    TakeoverService.of().takeoverShard(root, {shard, reason: reason || "已取消", by});
    return true;
  }

  /**
   * 手动插队：将排队中的派单提升至队首。
   *
   * 只有排队中的派单可以置顶：已领单、等待确认、终态各有相应处理路径，答复应按状态说明原因。
   */
  promoteTask(
    root: string,
    target: string,
    opts: { by?: string } = {},
  ): (PromoteTaskResult & { ok: true }) | { ok: false; reason: string } | null {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const hit = TakeoverModel.of().openDispatchOf(root, target);
    if (!hit) return null;
    const {d} = hit;
    if (d.status !== DISPATCH_STATUS.open) {
      const why =
        d.status === DISPATCH_STATUS.claimed
          ? "这条派单已在执行（进程已领取派单），无需置顶"
          : d.status === DISPATCH_STATUS.review
            ? "这条派单正在等待结束确认，不在排队中"
            : `这条派单已处于终态 ${d.status}，重新执行请使用 capitalist retry 或发送消息唤醒`;
      return {ok: false, reason: why};
    }
    const self = rows.findIndex((x) => x.id === d.id);
    const ahead = rows.filter(
      (x, i) =>
        x.status === DISPATCH_STATUS.open && x.id !== d.id && DispatchTreeRules.of().compareQueueOrder(x, d, i, self < 0 ? 0 : self) < 0,
    ).length;
    const already = Boolean(d.promoted_at);
    // 能否实际插队：检查是否有另一个立即执行的派单仍占用租约。
    const lease = PreemptModel.of().readPreemptLease(root);
    const behind = lease && lease.dispatch !== d.id && !PreemptModel.of().leaseEnded(lease, rows) ? lease.dispatch : "";
    const next = DispatchWriteModel.of().promoteDispatch(root, d.id, opts.by ?? "user");
    if (!next) return {ok: false, reason: "置顶写入失败，记录未变更"};
    LedgerModel.of().recordEvent(root, "dispatch_promoted", {
      dispatch: d.id,
      shard: d.shard ?? "",
      ahead,
      by: opts.by ?? "user",
      preempt: !behind,
      ...(behind ? {behind} : {}),
    });
    return {
      ok: true,
      dispatch: d.id,
      shard: d.shard ?? "",
      ahead,
      already,
      preempt: !behind,
      behind,
    };
  }
}

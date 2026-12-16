/** 会话行组装：将派单、工作进程与指令记录合成为一行，供 threads 排序与分页。 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {ThreadSummary, MessageSnapshotService} from "../message/MessageSnapshotService";
import {WORKER_STATUS, WorkerRecord} from "../../../model/record/WorkersModel";
import {Dispatch, DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {DispatchActorModel} from "../../../model/record/DispatchActorModel";
import {GroupOpsModel} from "../../../model/dispatch/GroupOpsModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {TakeoverModel} from "../../../model/dispatch/TakeoverModel";
import {PauseModel} from "../../../model/record/PauseModel";
import {StatsService} from "../view/StatsService";
import {SourcesService} from "../message/SourcesService";
import {UsageService} from "../../usage/UsageService";
import type {ThreadContext} from "../message/ThreadMessageProjection";


// 取消/作废的派单在列表里的保留时长。
const KEEP_CANCELED_MS = 24 * 3600 * 1000;


// 会话视图的装配上下文：一轮构建内共享的只读快照与判定函数。
export interface ThreadCtx {
  root: string;
  mctx: ThreadContext;
  workers: WorkerRecord[];
  dispatches: Dispatch[];
  dispatchById: Map<string, Dispatch>;
  threads: Map<string, ThreadSummary>;
  gidx: ReturnType<GroupOpsModel["groupIndexFrom"]>;
  capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]>;
  capacity: number;
  running: number;
  isHeld: (shard?: string | null) => boolean;
  threadStatusOf: (d: Dispatch) => string;
}

export class ThreadRowsService {
  private static instance: ThreadRowsService | null = null;

  static of(): ThreadRowsService {
    return (ThreadRowsService.instance ??= new ThreadRowsService());
  }

  // 派单所在泳道的键：分片 + 会话链，缺链时按空串。
  laneKeyOfDispatch(shard: string | undefined, d: Dispatch | undefined): string {
    return DirectiveRefRules.of().laneKeyOf({
      shard,
      lineage: String((d as { lineage?: string } | undefined)?.lineage ?? "")
    });
  }

  buildThreadCtx(root: string, mctx: ThreadContext): ThreadCtx {
    const workers = mctx.workers;
    const dispatches = mctx.dispatches;
    /*
     * 前置判定要看组：组前置的满足条件是“整组完成”。缺索引时组号在记录里查不到，
     * 会被始终判定为未满足。组已取消或已全部完成，左栏仍显示“等待 #G1”。
     */
    const gidx = GroupOpsModel.of().groupIndexFrom(root, dispatches);
    const capitalist = SupervisorRecordModel.of().loadSupervisor(root);
    const capacity = capitalist?.max_workers ?? 0;
    const running = workers.filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting).length;
    const hold = TakeoverModel.of().activeTakeover(root);
    const isHeld = (shard?: string | null): boolean =>
      hold.all || (Boolean(shard) && hold.shards.includes(String(shard)));
    /**
     * 派单对应的会话状态。暂停优先：暂停的派单既不等待槽位，也不在运行，
     * 界面需与“排队”“运行中”区分，以显示该派单处于等待唤醒状态。
     */
    const threadStatusOf = (d: Dispatch): string => {
      if (DispatchReadsModel.of().dispatchPaused(d)) return "paused";
      return d.status === DISPATCH_STATUS.claimed ? "running" : "queued";
    };
    const dispatchById = new Map<string, Dispatch>();
    for (const d of dispatches) dispatchById.set(d.id, d);
    return {
      root,
      mctx,
      workers,
      dispatches,
      dispatchById,
      threads: new Map<string, ThreadSummary>(),
      gidx,
      capitalist,
      capacity,
      running,
      isHeld,
      threadStatusOf
    };
  }

  // 第二轮：已取消的派单补一行。谁发起只影响显示词与能否自动重派，不改行本身。
  addEndedRows(ctx: ThreadCtx): void {
    const {threads, dispatches, isHeld} = ctx;
    for (const d of dispatches) {
      if (d.status !== DISPATCH_STATUS.canceled) continue;
      const ended = "canceled";
      const closedAt = Date.parse(String(d.done_at ?? d.at ?? ""));
      if (Number.isFinite(closedAt) && Date.now() - closedAt > KEEP_CANCELED_MS) continue;

      const own = [...threads.values()].find((th) => th.dispatch === d.id);
      if (own) {
        own.status = ended;
        own.by = DispatchActorModel.of().actorOf(d);
        continue;
      }

      const key = ThreadRowsService.of().laneKeyOfDispatch(d.shard, d);
      const taken = threads.get(key);
      if (taken) {
        if (!taken.dispatch) {
          taken.status = ended;
          taken.by = DispatchActorModel.of().actorOf(d);
        }
        continue;
      }

      threads.set(key, ThreadRowsService.of().archivedThread(key, d, ended, isHeld(d.shard)));
    }
  }

  // 排队原因：暂停 > 让位 > 人工接管 > 不派进程 > 名额满 > 有空位待派。
  private queuedReasonOf(ctx: ThreadCtx, d: Dispatch): string {
    if (DispatchReadsModel.of().dispatchPaused(d)) return String(d.paused_reason ?? "").trim() || "上次中断未完成，等待唤醒";
    const gateAt = PauseModel.of().readPause(ctx.root)?.at;
    if (PauseModel.of().releasedForGate(d, gateAt)) return "已单步放行，等待调度启动";
    if (gateAt) return "全局调度暂停中，可单步执行";
    if (d.yielded_at) return ThreadRowsService.of().yieldedReason(d);
    if (ctx.isHeld(d.shard)) return "人工接管中，监工不自动派单";
    if (ctx.capacity <= 0) return "等待外部领单（--no-spawn）";
    if (ctx.running >= ctx.capacity) return `并发名额已满（${ctx.running}/${ctx.capacity}），等待空位`;
    return "等待派发（有空闲并发名额）";
  }

  // 已领取但无进程记录的行。
  private claimedRow(ctx: ThreadCtx, key: string, d: Dispatch): ThreadSummary {
    return {
      id: key,
      no: "",
      stuck_on: "",
      stuck_on_no: "",
      shard: d.shard ?? "",
      status: ctx.threadStatusOf(d),
      model: SourcesService.of().dispatchModel(d),
      worker: d.worker ?? "",
      last_at: "",
      last_role: "",
      last: "",
      unread: 0,
      held: ctx.isHeld(d.shard),
      started_at: d.at,
      dispatch: d.id,
      title: MessageSnapshotService.of().dispatchTitle(d),
      output_bytes: 0,
      duration_sec: 0,
      spawn_count: StatsService.of().spawnCountFor(key, ctx.dispatches),
      usage: UsageService.of().noUsage(d.at, SourcesService.of().dispatchModel(d)),
    };
  }

  // 排队中的行：带排队原因与置顶/让位标记。
  private queuedRow(ctx: ThreadCtx, key: string, d: Dispatch): ThreadSummary {
    return {
      id: key,
      no: "",
      stuck_on: "",
      stuck_on_no: "",
      shard: d.shard ?? "",
      status: ctx.threadStatusOf(d),
      queued_reason: ThreadRowsService.of().queuedReasonOf(ctx, d),
      ...(d.promoted_at ? {promoted_at: d.promoted_at} : {}),
      ...(d.urgent ? {urgent: true} : {}),
      ...ThreadRowsService.of().yieldedOf(d),
      model: SourcesService.of().dispatchModel(d),
      worker: "",
      last_at: "",
      last_role: "",
      last: "",
      unread: 0,
      held: ctx.isHeld(d.shard),
      started_at: d.at,
      dispatch: d.id,
      title: MessageSnapshotService.of().dispatchTitle(d),
      output_bytes: 0,
      duration_sec: 0,
      spawn_count: StatsService.of().spawnCountFor(key, ctx.dispatches),
      usage: UsageService.of().noUsage(d.at, SourcesService.of().dispatchModel(d)),
    };
  }

  // 同一任务再次派单：更新既有行，不再另立一行。
  private updateRowFromDispatch(ctx: ThreadCtx, prev: ThreadSummary, d: Dispatch): void {
    const prevTerminal =
      prev.status !== "queued" &&
      prev.status !== WORKER_STATUS.running &&
      prev.status !== WORKER_STATUS.starting;
    if (d.status === DISPATCH_STATUS.open && prevTerminal) {
      prev.status = ctx.threadStatusOf(d);
      prev.dispatch = d.id;
      prev.title = MessageSnapshotService.of().dispatchTitle(d) || prev.title;
      prev.model = SourcesService.of().dispatchModel(d);
      prev.usage = UsageService.of().noUsage(d.at, SourcesService.of().dispatchModel(d));
      prev.started_at = d.at;
      prev.duration_sec = 0;
      prev.held = ctx.isHeld(d.shard);
    } else if (d.status === DISPATCH_STATUS.claimed && prevTerminal) {
      prev.status = ctx.threadStatusOf(d);
      prev.dispatch = d.id;
      prev.title = MessageSnapshotService.of().dispatchTitle(d) || prev.title;
      prev.started_at = d.at;
      prev.held = ctx.isHeld(d.shard);
    } else if (d.status === DISPATCH_STATUS.open) {
      /*
       * 同一任务再次派单：更新既有行，不再另立一行。
       * 一个任务一行、一个任务号；该任务派过几次由 `dispatches` 汇总，不靠行数体现。
       * 已有进程运行时保留运行态，避免将正在执行的任务显示成排队。
       */
      const running = prev.status === WORKER_STATUS.running || prev.status === WORKER_STATUS.starting;
      if (!running) {
        prev.status = ctx.threadStatusOf(d);
        prev.dispatch = d.id;
        prev.title = MessageSnapshotService.of().dispatchTitle(d) || prev.title;
        prev.model = SourcesService.of().dispatchModel(d);
        prev.started_at = d.at;
        prev.duration_sec = 0;
      }
      prev.held = ctx.isHeld(d.shard);
    }
  }

  // 第四轮：无进程的进行中派单成行（或并入同泳道的既有行）。
  addQueuedRows(ctx: ThreadCtx): void {
    for (const d of ctx.dispatches) {
      if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
      const hasWorker = ctx.workers.some((w) => w.dispatch === d.id);
      if (hasWorker) continue;
      const key = ThreadRowsService.of().laneKeyOfDispatch(d.shard, d);
      const prev = ctx.threads.get(key);
      if (prev) {
        ThreadRowsService.of().updateRowFromDispatch(ctx, prev, d);
        continue;
      }
      ctx.threads.set(key, d.status === DISPATCH_STATUS.claimed ? ThreadRowsService.of().claimedRow(ctx, key, d) : ThreadRowsService.of().queuedRow(ctx, key, d));
    }
  }

  // 第五轮：最新派单的状态回写已有行（仅在无运行进程时），并刷新排队原因。
  refreshRowsFromDispatches(ctx: ThreadCtx): void {
    for (const d of ctx.dispatches) {
      if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
      const key = ThreadRowsService.of().laneKeyOfDispatch(d.shard, d);
      const t = ctx.threads.get(key);
      if (!t) continue;
      if (t.status === WORKER_STATUS.running || t.status === WORKER_STATUS.starting) continue;
      // 让位行允许改写：工作进程记录停在 suspended，不能按启动时刻更晚就跳过。
      const suspendedRow = t.status === WORKER_STATUS.suspended;
      if (String(t.started_at ?? "") > String(d.at ?? "") && !suspendedRow) continue;
      // 判定“该派单是否已有进程运行”依据派单 id：同分片可能有先后两个派单，按分片比较会误判为已有进程。
      const live = ctx.workers.some(
        (w) => (w.dispatch ?? "") === d.id && (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
      if (live) continue;
      t.status = ctx.threadStatusOf(d);
      t.dispatch = d.id;
      t.worker = d.worker ?? "";
      if (d.promoted_at) t.promoted_at = d.promoted_at;
      else delete t.promoted_at;
      if (d.urgent) t.urgent = true;
      else delete t.urgent;
      if (d.yielded_at) {
        t.yielded_at = d.yielded_at;
        if (d.yielded_by) t.yielded_by = d.yielded_by;
      } else {
        delete t.yielded_at;
        delete t.yielded_by;
      }
      if (d.status === DISPATCH_STATUS.open) t.queued_reason = ThreadRowsService.of().queuedReasonOf(ctx, d);
    }
  }

  // 每行挂上最近的工作进程与派单引用（各留 20 条，供前端跳转）。
  attachThreadRefs(ctx: ThreadCtx): void {
    const refs = new Map<string, { workers: string[]; dispatches: string[] }>();
    const addRef = (key: string, workerId?: string | null, dispatchId?: string | null): void => {
      let h = refs.get(key);
      if (!h) {
        h = {workers: [], dispatches: []};
        refs.set(key, h);
      }
      const w = String(workerId ?? "");
      const d = String(dispatchId ?? "");
      if (w && h.workers.length < 20 && !h.workers.includes(w)) h.workers.push(w);
      if (d && h.dispatches.length < 20 && !h.dispatches.includes(d)) h.dispatches.push(d);
    };
    for (const w of ctx.workers) {
      const d = w.dispatch ? ctx.dispatchById.get(w.dispatch) : undefined;
      addRef(DirectiveRefRules.of().laneKeyOf({shard: w.shard, lineage: String(d?.lineage ?? "")}), w.id, w.dispatch);
    }
    for (const d of ctx.dispatches) {
      addRef(DirectiveRefRules.of().laneKeyOf({shard: d.shard, lineage: String(d.lineage ?? "")}), d.worker, d.id);
    }
    for (const t of ctx.threads.values()) {
      const h = refs.get(t.id);
      if (!h) continue;
      t.workers = h.workers;
      t.dispatches = h.dispatches;
    }
  }

  yieldedOf(d: Dispatch): { yielded_at?: string; yielded_by?: string } {
    if (!d.yielded_at) return {};
    return {yielded_at: d.yielded_at, ...(d.yielded_by ? {yielded_by: d.yielded_by} : {})};
  }

  yieldedReason(d: Dispatch): string {
    const by = String(d.yielded_by ?? "").trim();
    return by
      ? `已让位给立即执行的派单 ${by}，原派单结束后按原顺序恢复`
      : "已让位给立即执行的派单，原派单结束后按原顺序恢复";
  }

  /**
   * 归档态占位会话：取消与作废的派单无工作进程，只按派单记录生成一行。
   * 两种状态的字段完全一致，差别只在 status，因此共用一个构造函数；字段顺序与合并前一致，键序不变。
   * @param held 分片是否被人工接管，由调用方传入。
   */
  private archivedThread(
    key: string,
    d: Dispatch,
    status: "canceled",
    held: boolean,
  ): ThreadSummary {
    return {
      id: key,
      no: "",
      stuck_on: "",
      stuck_on_no: "",
      shard: d.shard ?? "",
      lineage: PrerequisitesRules.of().lineageOf(d),
      status,
      by: DispatchActorModel.of().actorOf(d),
      model: SourcesService.of().dispatchModel(d),
      worker: "",
      last_at: "",
      last_role: "",
      last: "",
      unread: 0,
      held,
      started_at: d.at,
      dispatch: d.id,
      title: MessageSnapshotService.of().dispatchTitle(d),
      output_bytes: 0,
      duration_sec: 0,
      spawn_count: 0,
      usage: UsageService.of().noUsage(d.at, SourcesService.of().dispatchModel(d)),
    };
  }
}

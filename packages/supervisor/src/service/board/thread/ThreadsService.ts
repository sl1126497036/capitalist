/**
 * 会话列表：按派单与工作进程记录还原会话行，计算分桶与计数。结果按任务根缓存一秒。
 */

import {ThreadBucketService} from "./ThreadBucketService";
import {ThreadPageService} from "./ThreadPageService";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {WorkerLivenessUsecase} from "../../../domain/worker/WorkerLivenessUsecase";
import {statSync} from "node:fs";
import {
  ThreadSummary,
  ThreadAttempt,
  MessageSnapshotService,
  LIMITS as SNAPSHOT_LIMITS
} from "../message/MessageSnapshotService";
import {WorkerAction, WorkerLogService} from "../../worker/WorkerLogService";
import {WorkerDoing, ActivityService} from "../../worker/ActivityService";
import {MessageLogsService} from "../message/MessageLogsService";
import {
  WORKER_STATUS,
  WorkersModel,
  WorkerRecord,
  LIMITS as SUPERVISOR_LIMITS
} from "../../../model/record/WorkersModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {PrerequisitesRules, GroupGraphRules} from "../../../model/rules/GroupGraphRules";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {DependencyRules} from "../../../model/rules/DependencyRules";
import {GroupOpsModel} from "../../../model/dispatch/GroupOpsModel";
import {NodeRefRules} from "../../../model/rules/NodeRefRules";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {TASK_STATE, TasksModel} from "../../../model/record/TasksModel";
import {ThreadRowsService, type ThreadCtx} from "./ThreadRowsService";
import {MessageStreamService} from "../message/MessageStreamService";
import {TakeoverModel} from "../../../model/dispatch/TakeoverModel";
import {StatsService} from "../view/StatsService";
import {SourcesService} from "../message/SourcesService";
import {UsageService} from "../../usage/UsageService";
import {MessageRenderService} from "../message/MessageRenderService";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {ThreadNoService} from "../../usage/ThreadNoService";


import {ThreadStateService} from "./ThreadStateService";


// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  taskCountsTtlMs: 3000,
  canceledKeepMs: 24 * 3600 * 1000,
  workerActionTailBytes: 256 * 1024,
  threadsPageTtlMs: 1_000,
});


/**
 * 看板会话视图层：会话列表、消息流、任务分桶与已读水位。
 *
 * 这里只做读盘与组装视图对象，不发 HTTP、不写记录。HTTP 与路由留在 `api/board/routes/`，
 * 命令执行在 commands 层，三者不互相引用，避免形成环。
 */
// 本模块的可变状态。模块外不可见。


/**
 * 取消判定的默认说明。
 *
 * 只作为保存时的默认 note，不再作为判定条件：用户在取消时填写的理由会覆盖默认说明，
 * 按 note 文案判定会让填了理由的取消被归为已完成。
 */
export const CANCEL_NOTE = "用户手动结束";


export {ThreadRowsService} from "./ThreadRowsService";


// ---- 分桶与计数 ----

export type TaskBucket = "run" | "queue" | "review" | "paused" | "bad" | "done" | "canceled";


// 与界面筛选项同一套词，避免同一状态出现两种叫法。
export const TASK_BUCKET_WORD: Record<TaskBucket, string> = {
  run: "运行中",
  queue: "排队",
  review: "待裁决",
  paused: "暂停中",
  bad: "异常",
  done: "已完成",
  canceled: "已取消",
};


// 界面筛选与按桶清空共用的状态全集，顺序与筛选菜单一致。
export const TASK_BUCKETS: readonly TaskBucket[] = [
  "run",
  "queue",
  "review",
  "paused",
  "bad",
  "done",
  "canceled",
];


/*
 * 状态到分桶的映射。同一状态只出现一处；`exited` 取决于派单是否结束，不纳入映射表。
 * 用 Map 而不用对象字面量：状态值来自记录，`__proto__` 之类的键不能让查表回退到原型。
 */

export interface TaskCounts {
  total: number;
  running: number;
  // 进程已退出但仍为人工提问保留的并发槽。
  held: number;
  queued: number;
  // 待裁决：进程已上报、等监工结论。与排队分开计，两者等待的对象不同。
  review: number;
  paused: number;
  failed: number;
  done: number;
  canceled: number;
  accepted: number;
  ended: number;
}

export class ThreadsService {
  private static instance: ThreadsService | null = null;

  // 日志指纹到动作的进程内缓存：同一段日志反复渲染时不必重新解析。
  private readonly workerActionCache = new Map<string, { key: string; action: WorkerAction | null | undefined }>();

  static of(): ThreadsService {
    return (ThreadsService.instance ??= new ThreadsService());
  }

  // 第一轮：有工作进程的会话按进程记录成行，同一任务留最近启动的那次。
  initThreadRows(ctx: ThreadCtx): void {
    const {threads, dispatchById, workers, capitalist, isHeld} = ctx;
    for (const w of workers) {
      const d = w.dispatch ? dispatchById.get(w.dispatch) : undefined;
      const key = ThreadRowsService.of().laneKeyOfDispatch(w.shard, d);
      const prev = threads.get(key);
      // 同一任务重派多次时留最近启动的那次为当前执行者。
      if (prev && String(prev.started_at ?? "") >= String(w.started_at ?? "")) continue;
      const cost = StatsService.of().costRowOf(w, ctx.dispatches, Date.now() / 1000, ctx.root);
      // 判活综合心跳与日志，任一在阈值内更新即为存活。
      const live = WorkerLivenessUsecase.of().probe(w, {
        heartbeatSec: capitalist?.worker_timeout_sec ?? 900,
        logStallSec: capitalist?.stuck_sec ?? SUPERVISOR_LIMITS.defaultLogStallSec,
      });
      // 可见窗口模式的存活只认自身写回的 report。
      const alive = w.mode === "visible" ? true : live.alive;
      const doing = ThreadsService.of().threadDoingOf(d, w, alive);
      threads.set(key, {
        id: key,
        no: "",
        stuck_on: "",
        stuck_on_no: "",
        shard: w.shard ?? "",
        lineage: String((d as { lineage?: string } | undefined)?.lineage ?? w.dispatch ?? w.id),
        /*
         * 暂停优先于进程状态：进程已按暂停停止，仍按 `exited` 会显示为“待重派”，
         * 与无进程记录的暂停派单出现两种表述。
         */
        status: d && DispatchReadsModel.of().dispatchPaused(d) ? "paused" : w.status,
        model: SourcesService.of().dispatchModel(d),
        worker: w.id,
        last_at: "",
        last_role: "",
        last: "",
        unread: 0,
        held: isHeld(w.shard),
        started_at: w.started_at,
        heartbeat_age_sec: MessageSnapshotService.of().ageSec(w.heartbeat_ts),
        alive,
        log_idle_sec: live.log_idle_sec,
        ...(doing ? {doing} : {}),
        ...(w.stuck ? {stuck: w.stuck} : {}),
        dispatch: w.dispatch ?? "",
        title: d ? MessageSnapshotService.of().dispatchTitle(d) : "",
        output_bytes: cost.output_bytes,
        duration_sec: cost.duration_sec,
        spawn_count: cost.spawn_count,
        usage: cost.usage,
      });
    }
  }

  workerActionOf(log: string): WorkerAction | null | undefined {
    if (!log) return undefined;
    let key = "";
    try {
      const st = statSync(log);
      key = `${st.mtimeMs}:${st.size}`;
      const hit = this.workerActionCache.get(log);
      if (hit && hit.key === key) return hit.action;
      const size = st.size;
      const start = Math.max(0, size - LIMITS.workerActionTailBytes);
      const range = MessageLogsService.of().readLogRange(log, start, size);
      const parts = WorkerLogService.of().parseWorkerLog(range.text.split("\n"), {stream: true});
      const action = parts.lastAction;
      if (this.workerActionCache.size >= 512) this.workerActionCache.clear();
      this.workerActionCache.set(log, {key, action});
      return action;
    } catch {
      return this.workerActionCache.get(log)?.action;
    }
  }

  threadDoingOf(d: Dispatch | undefined, worker: WorkerRecord, alive: boolean): WorkerDoing | "" {
    if (d?.status === DISPATCH_STATUS.reported) return "report";
    if (!alive) return "";
    return ActivityService.of().doingOfAction(ThreadsService.of().workerActionOf(worker.log));
  }

  buildThreads(root: string): ThreadSummary[] {
    return ThreadPageService.of().buildThreadsPage(root, Number.MAX_SAFE_INTEGER).threads;
  }

  // 全部会话补消息摘要并回填上下文窗口，只对最终要返回的那批做排序与截断。
  collectThreadRows(ctx: ThreadCtx): ThreadSummary[] {
    const clearedMarks = ThreadStateService.of().readClearedMarks(ctx.root);
    const all: ThreadSummary[] = [];
    for (const t of ctx.threads.values()) {
      if (clearedMarks[t.id] && (ThreadStateService.of().threadStatusTerminal(t.status) || ThreadStateService.of().threadStatusAbnormal(t.status))) continue;
      const msgs = MessageStreamService.of().threadMessages(ctx.mctx, t.id, t.shard, {
        limit: 40,
        logTailBytes: SNAPSHOT_LIMITS.threadPeekTailBytes
      }).messages;
      const last = msgs[msgs.length - 1];
      if (last) {
        t.last_at = last.at;
        t.last_role = last.role;
        t.last = TextUtils.oneLine(last.text, 160, {ellipsis: "free"});
      }
      t.unread = msgs.filter((m) => SourcesService.of().atTs(m.at) > ThreadStateService.of().threadSeenAt(ctx.root, t.id)).length;
      all.push(t);
    }
    StatsService.of().fillContextWindow(all, ctx.root, (t) => String(t.worker ?? ""));
    return all;
  }

  /*
   * 任务号只有一个发行方：任务记录。派单号前缀就是任务号，界面直接取前缀，
   * 不再按列表顺序另发一套流水号。
   * 旧格式派单（`D-` 前缀）无任务号，回查历史编号表仅用于展示回退，且只读不发号。
   */
  assignTaskNos(root: string, all: ThreadSummary[]): void {
    for (const t of all) {
      t.no =
        ThreadNoService.of().taskNoOfRef(String(t.dispatch ?? "")) ||
        ThreadNoService.of().taskNoOfRef(String(t.lineage ?? "")) ||
        ThreadNoService.of().threadNoOf(root, t.id);
    }
  }

  /**
   * 结局与分桶在这里一次算定：列表、状态计数与按桶清空均读 `t.end` 与 `t.bucket`，不各自按 status 推导。
   * `end` 只读这一行的派单记录：进程状态说明进程如何退出，记录才说明派单是什么结局。
   */
  markSettledAndBuckets(ctx: ThreadCtx, all: ThreadSummary[]): Map<string, string> {
    for (const t of all) {
      const own = ctx.dispatchById.get(String(t.dispatch || ""));
      const end = ThreadBucketService.of().endKindOf(own, String(t.status || ""));
      if (end) t.end = end;
      const why = ThreadBucketService.of().endReasonOf(own, end);
      if (why) t.end_reason = why;
      // `settled` 只保留“结束”这一层含义，供按桶清空与保留时长判断沿用。
      t.settled = end === "done" || end === "canceled";
      t.bucket = ThreadBucketService.of().bucketOfEnd(end) || ThreadBucketService.of().bucketOfStatus(t.status);
      const attempts = this.attemptsOf(ctx, t, end);
      if (attempts.length) t.attempts = attempts;
    }
    const noOfDispatch = new Map<string, string>();
    for (const t of all) {
      if (!t.no) continue;
      for (const id of [t.dispatch, ...(t.dispatches ?? [])]) {
        const key = String(id ?? "");
        if (key && !noOfDispatch.has(key)) noOfDispatch.set(key, t.no);
      }
    }
    return noOfDispatch;
  }

  // 这一行派过的每一次派发，按派发序排列。
  //
  // 派单号只认新格式 id（`3-3` 即裸编号）：查号表要重读整份派单记录，看板每次轮询均会调到这里，
  // 为一列标签付出这份代价并不值得；旧格式 id 的号留空，界面只显示结局。
  private attemptsOf(ctx: ThreadCtx, t: ThreadSummary, curEnd: string): ThreadAttempt[] {
    const ids = [String(t.dispatch ?? ""), ...(t.dispatches ?? []).map((x) => String(x ?? ""))]
      .filter((id, i, arr) => id && arr.indexOf(id) === i);
    const out: ThreadAttempt[] = [];
    for (const id of ids) {
      const d = ctx.dispatchById.get(id);
      const cur = id === String(t.dispatch ?? "");
      const end = (cur ? curEnd : ThreadBucketService.of().endKindOf(d, "")) as ThreadAttempt["end"];
      const a: ThreadAttempt = {no: /^\d+-\d+$/.test(id) ? id : ""};
      if (end) a.end = end;
      const why = ThreadBucketService.of().endReasonOf(d, end ?? "");
      if (why) a.reason = why;
      const by = String(d?.by ?? "");
      if (by) a.by = by;
      out.push(a);
    }
    return out.sort((x, y) => this.attemptSeqOf(x.no) - this.attemptSeqOf(y.no));
  }

  // 派发序：`3-2` 取 2；无号时按 0 处理，排序稳定即可。
  private attemptSeqOf(no: string): number {
    const m = /^\d+-(\d+)$/.exec(String(no ?? ""));
    return m ? Number(m[1]) : 0;
  }

  // 前置说明与卡点：卡点是组时按组上报，编号位留空，前端走“等待 #G02”。
  attachParentAndStuck(ctx: ThreadCtx, all: ThreadSummary[], noOfDispatch: Map<string, string>): void {
    for (const t of all) {
      const d = t.dispatch ? ctx.dispatchById.get(t.dispatch) : undefined;
      if (!d) continue;
      const p = PrerequisitesRules.of().parentOf(d);
      if (p) t.parent = p;
      const why = String(d.parent_reason ?? "").trim();
      /*
       * 前置说明是监工填写的自由文本，可能包含进程号。该字段不属于消息对象，
       * 经散文本出口 {@link maskBoardText} 改写；消息正文由 maskThreadMessage 处理，两者规则同源。
       */
      if (why) t.parent_reason = MessageRenderService.of().maskBoardText(why, noOfDispatch);
      const stuck = DependencyRules.of().firstBlocker(d, ctx.dispatches, ctx.gidx);
      // 多散列前置的剩余总数；单前置、组与屏障返回 0，界面分别走各自文案。
      const waitCount = DependencyRules.of().waitCountOf(d, ctx.dispatches, ctx.gidx);
      /*
       * 屏障无具名卡点，数量单独给：队列行据此写“等待其余 N 个任务”，
       * 用户点“立即执行”时也据此说明该派单排在几个任务之后。
       */
      const barrier = PrerequisitesRules.of().barrierOf(d, ctx.dispatches);
      if (!stuck && barrier.alive > 0) {
        t.stuck_barrier = {alive: barrier.alive, running: barrier.running, queued: barrier.queued};
      }
      /*
       * 卡点是组时按组上报：落地写 `#G2` 形态，编号位留空，前端走“等待 #G02”。
       * 组内首个未完成成员另放 `stuck_member_no`，只在需要细节时附注，
       * 不放在卡点字段里：成员号会让人以为只差这一个派单。
       */
      if (stuck && NodeRefRules.of().isGroupRef(stuck)) {
        t.stuck_on = NodeRefRules.of().label(stuck);
        t.stuck_on_no = "";
        const member = GroupGraphRules.of().groupSettled(stuck, ctx.dispatches, ctx.gidx).pending[0] ?? "";
        if (member) t.stuck_member_no = noOfDispatch.get(member) || ThreadNoService.of().threadNoOf(ctx.root, member);
      } else {
        t.stuck_on = stuck;
        t.stuck_on_no = stuck ? noOfDispatch.get(stuck) || ThreadNoService.of().threadNoOf(ctx.root, stuck) : "";
        // 编号会随前置逐个完成向前跳动，附上剩余总数才能看出这是同一批等待、还剩几项。
        if (waitCount > 0) t.stuck_wait_count = waitCount;
      }
    }
  }

  // 运行中的排前面，其余按最后消息时间倒序。
  sortThreadRows(all: ThreadSummary[]): void {
    all.sort((a, b) => {
      const live = (x: ThreadSummary): number =>
        x.status === WORKER_STATUS.running || x.status === WORKER_STATUS.starting ? 0 : 1;
      return live(a) - live(b) || SourcesService.of().atTs(b.last_at) - SourcesService.of().atTs(a.last_at);
    });
  }

  // 统计在全量上算完再截断，分页不影响数字。
  threadTotals(all: ThreadSummary[]): {
    total_duration_sec: number;
    total_output_bytes: number;
    total_spawn_count: number;
    total_input_tokens: number | null;
    total_output_tokens: number | null;
    total_tokens: number | null;
    total_cache_read_tokens: number | null;
    usage_reported: number;
    usage_unreported: number;
    billing_unit: string;
    total_credit: number | null;
    credit_unit: string;
  } {
    const cost = StatsService.of().costTotals(
      all.map((t) => ({
        id: t.id,
        shard: t.shard,
        output_bytes: t.output_bytes,
        duration_sec: t.duration_sec,
        spawn_count: t.spawn_count,
      })),
    );
    return {...cost, ...StatsService.of().tokenTotals(all.map((t) => t.usage))};
  }
}

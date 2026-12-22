import {ThreadBucketService} from "./ThreadBucketService";
import {LIMITS, TaskCounts, TaskBucket, ThreadsService} from "./ThreadsService";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {statSync} from "node:fs";
import {ThreadSummary, MessageSnapshotService, LIMITS as SNAPSHOT_LIMITS} from "../message/MessageSnapshotService";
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
import {AskHoldService} from "../../loop/AskHoldService";
import {PauseModel} from "../../../model/record/PauseModel";

/**
 * 全局调度门状态：与排队行的“全局调度暂停中”原因、调度放行读同一份 pause 文件。
 * 顶层单独下发，是因为暂停时可能没有任何排队行（任务都在运行或列表为空），
 * 前端不能靠行文案判断暂停/恢复是否已反映到本页。
 */
export interface ThreadGateView {
  paused: boolean;
  // 门闩写入时刻（ISO）；未暂停为空串。
  at: string;
}

export class ThreadPageService {
  private static instance: ThreadPageService | null = null;

  // 整页结果的进程内缓存；记录只追加不改写，按 root 缓存一小段时间即可。
  private readonly threadsPageCache = new Map<string, {
    at: number;
    page: ReturnType<ThreadPageService["buildThreadsPageUncached"]>
  }>();

  static of(): ThreadPageService {
    return (ThreadPageService.instance ??= new ThreadPageService());
  }

  buildThreadsPage(root: string, limit: number): ReturnType<ThreadPageService["buildThreadsPageUncached"]> {
    const hit = this.threadsPageCache.get(root);
    const full =
      hit && Date.now() - hit.at < LIMITS.threadsPageTtlMs
        ? hit.page
        : (() => {
          const page = ThreadPageService.of().buildThreadsPageUncached(root, Number.MAX_SAFE_INTEGER);
          this.threadsPageCache.set(root, {at: Date.now(), page});
          return page;
        })();
    if (limit >= full.threads.length) return ThreadPageService.of().cloneThreadsPage({...full, truncated: false});
    return ThreadPageService.of().cloneThreadsPage({...full, threads: full.threads.slice(0, limit), truncated: true});
  }

  buildThreadsPageUncached(
    root: string,
    limit: number,
  ): {
    threads: ThreadSummary[];
    total: number;
    truncated: boolean;
    counts: TaskCounts;
    totals: ReturnType<ThreadsService["threadTotals"]>;
    gate: ThreadGateView;
  } {
    const ctx = ThreadRowsService.of().buildThreadCtx(root, MessageStreamService.of().context(root));
    ThreadsService.of().initThreadRows(ctx);
    ThreadRowsService.of().addEndedRows(ctx);
    ThreadRowsService.of().addQueuedRows(ctx);
    ThreadRowsService.of().refreshRowsFromDispatches(ctx);
    ThreadRowsService.of().attachThreadRefs(ctx);

    const all = ThreadsService.of().collectThreadRows(ctx);
    ThreadsService.of().assignTaskNos(root, all);
    const noOfDispatch = ThreadsService.of().markSettledAndBuckets(ctx, all);
    ThreadsService.of().attachParentAndStuck(ctx, all, noOfDispatch);
    ThreadPageService.of().attachAskHoldState(root, ctx, all);
    ThreadPageService.of().attachJudgeProgress(root, all);
    ThreadsService.of().sortThreadRows(all);

    const totals = ThreadsService.of().threadTotals(all);
    const counts = ThreadBucketService.of().rememberTaskCounts(root, ThreadBucketService.of().taskCountsOf(all, ThreadBucketService.of().acceptedThreadKeys(root, ctx.dispatches)));
    const {threads, total, truncated} = ThreadPageService.of().paginateThreads(all, limit);
    const pauseFile = PauseModel.of().readPause(root);
    const gate: ThreadGateView = {paused: pauseFile !== null, at: pauseFile?.at ?? ""};
    return {threads, total, truncated, counts, totals, gate};
  }

  /**
   * 回填人工提问挂起态。
   *
   * 槽位以派单上的 `slot_held` 为准；提问状态来自 inbox，答复判定期间也需要让界面显示
   * “正在续接”，而不是在旧问题关闭后立刻回跳成普通暂停。
   */
  private attachAskHoldState(root: string, ctx: ThreadCtx, threads: ThreadSummary[]): void {
    const askStates = AskHoldService.of().boardStatesByDispatch(root);
    for (const thread of threads) {
      // 终态派单上的残留问题由取消清理或结案扫描关闭，不计入等待槽位。
      if (thread.settled || thread.end) continue;
      const dispatch = ctx.dispatchById.get(String(thread.dispatch ?? ""));
      thread.slot_held = dispatch?.slot_held === true && Boolean(dispatch.paused_at);
      const askState = askStates.get(String(thread.dispatch ?? ""));
      if (askState) thread.ask_state = askState;
    }
  }

  /**
   * 回填监工判定进度。
   *
   * 判定模型长时间执行只读核查时，派单仍停在 reported/review，工作进程也可能已退出，
   * 只看状态码会显示静态“待裁决”甚至“进程已退出”。这里把 runtime 中的实时过程按派单挂上，
   * 前端在有进度时显示跳动的过程气泡；判定结束条目删除后自然回落到状态词。
   */
  private attachJudgeProgress(root: string, threads: ThreadSummary[]): void {
    const items = ActivityService.of().judgeProgressOf(root);
    if (items.length === 0) return;
    const byDispatch = new Map<string, (typeof items)[number]>();
    for (const it of items) {
      if (!it.dispatch) continue;
      const prev = byDispatch.get(it.dispatch);
      if (!prev || String(it.updated_at) > String(prev.updated_at)) byDispatch.set(it.dispatch, it);
    }
    for (const thread of threads) {
      // 已结案行不再挂过程气泡；judging/retry/failed 等未结案状态正是需要展示判定过程的场景，不能跳过。
      if (thread.settled) continue;
      const hit = byDispatch.get(String(thread.dispatch ?? ""));
      if (!hit) continue;
      thread.judge = {
        label: hit.label,
        ...(hit.detail ? {detail: hit.detail} : {}),
        ...(hit.lane ? {lane: hit.lane} : {}),
        at: hit.updated_at,
      };
    }
  }

  /**
   * 清会话列表与状态计数的读缓存。
   *
   * 两处均须清理：状态行的数字来自 taskCountsCache，缓存单独设有 3 秒 TTL，
   * 仅清理 threadsPageCache 会出现“卡片变了、顶部计数未变”。
   */
  clearThreadsCaches(): void {
    this.threadsPageCache.clear();
    ThreadBucketService.of().clearTaskCounts();
  }

  cloneThreadsPage(page: ReturnType<ThreadPageService["buildThreadsPageUncached"]>): ReturnType<ThreadPageService["buildThreadsPageUncached"]> {
    return {
      ...page,
      counts: {...page.counts},
      totals: {...page.totals},
      threads: page.threads.map((t) => ({...t, usage: {...t.usage}})),
    };
  }

  // 运行中的会话全部保留，可超过 limit；剩余名额按排序补齐。
  private paginateThreads(all: ThreadSummary[], limit: number): {
    threads: ThreadSummary[];
    total: number;
    truncated: boolean
  } {
    const want = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SNAPSHOT_LIMITS.threadPageLimit;
    const total = all.length;
    if (total <= want) return {threads: all, total, truncated: false};
    const live = all.filter((t) => t.status === WORKER_STATUS.running || t.status === WORKER_STATUS.starting);
    const rest = all.filter((t) => t.status !== WORKER_STATUS.running && t.status !== WORKER_STATUS.starting);
    const room = Math.max(0, want - live.length);
    const picked = new Set<string>([...live, ...rest.slice(0, room)].map((t) => t.id));
    const visible = all.filter((t) => picked.has(t.id));
    return {threads: visible, total, truncated: visible.length < total};
  }
}

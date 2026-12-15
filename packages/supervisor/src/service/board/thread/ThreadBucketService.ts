import {LIMITS, TaskCounts, TaskBucket} from "./ThreadsService";
import {ThreadPageService} from "./ThreadPageService";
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

/**
 * 结束码：派单是否有结局、是哪种结局。`judging` 与 `retry` 已停止运行但未结案：分别等待裁决、等待重派。
 */
export type EndKind = "done" | "canceled" | "failed" | "judging" | "retry";


/*
 * 结束码到分桶。待裁决单独一桶：该状态等的是监工结论，与排队等启动名额不是同一件事，
 * 混在“排队”里会让计数与卡片上的状态词互相矛盾。待重派仍归排队——该状态等下一轮调度领取。
 */
const BUCKET_OF_END: Readonly<Record<EndKind, TaskBucket>> = {
  done: "done",
  canceled: "canceled",
  failed: "bad",
  judging: "review",
  retry: "queue",
};


const BUCKET_OF_STATUS: ReadonlyMap<string, TaskBucket> = new Map([
  ["running", "run"], ["starting", "run"], ["claimed", "run"],
  ["queued", "queue"], ["open", "queue"],
  ["suspended", "queue"],
  ["paused", "paused"],
  ["done", "done"], ["finished", "done"],
  // 关闭、作废、撤回在新记录里均为 canceled；旧记录的 closed / superseded 由读取层归一。
  ["canceled", "canceled"],
]);

export class ThreadBucketService {
  private static instance: ThreadBucketService | null = null;

  // 任务计数按 root 缓存 3 秒：看板每几秒轮询一次，重复统计无意义。
  private readonly taskCountsCache = new Map<string, { at: number; val: TaskCounts }>();

  static of(): ThreadBucketService {
    return (ThreadBucketService.instance ??= new ThreadBucketService());
  }

  // 结束码的唯一计算点，只读这一行的派单记录。
  // 进程状态只说明进程如何退出（exited / failed），无法说明派单是完成、取消还是放弃重派；
  // 按结束码推断结局会让同一派单在列表、状态条和输入区出现不一致的表述。
  // `threadStatus` 只在派单未结时参与判断：进程已退出表示等待重派，已结束而派单未结表示等待验收。
  endKindOf(d: Dispatch | undefined, threadStatus: string): EndKind | "" {
    const s = String(d?.status ?? "");
    if (s === DISPATCH_STATUS.done) return "done";
    if (s === DISPATCH_STATUS.canceled) return "canceled";
    if (s === DISPATCH_STATUS.failed) {
      /*
       * 失败之后只有三种实际去向：判定为重试（等待重派）、放弃（失败收尾）、卡点未消除（hold）。
       * `pending` 是判定层尚未给出结论，确实在等待裁决；`hold` 是结论已经给了、不会自动重派，
       * 再报“待裁决”会让人误以为仍会有裁决。hold 按失败收尾，卡点写在理由里。
       */
      const v = String(d?.retry_verdict ?? "");
      if (v === "give_up" || v === "hold") return "failed";
      return v === "retry" || v === "respawned" ? "retry" : "judging";
    }
    // 暂停优先于记录里的中间态：暂停会冻结一个正在上报或正在运行的派单，派单记录仍停在
    // reported / claimed，此时报“待裁决”“待重派”会与左栏“暂停中”冲突；只有终态越过暂停。
    if (threadStatus === "paused") return "";
    // 已上报等监工答复：进程可能仍在运行，记录已停在裁决环节。
    if (s === DISPATCH_STATUS.reported || s === DISPATCH_STATUS.review) return "judging";
    // 派单还在活动态时，进程状态决定该派单是等重派还是等验收：两种情况均已停止运行、均未结案。
    if (s === DISPATCH_STATUS.open || s === DISPATCH_STATUS.claimed) {
      // 被打回重排、被重启打断或唤醒后尚未启动。
      if (threadStatus === WORKER_STATUS.exited || threadStatus === WORKER_STATUS.failed) return "retry";
      // 工作进程已宣告结束、派单仍待监工验收。
      if (threadStatus === WORKER_STATUS.done || threadStatus === "finished") return "judging";
    }
    return "";
  }

  // 结局说明：只给需要解释的两种——判定失败与等待重派，取监工写的理由。
  // 取消不取：取消派单的 note 只是“用户取消”“监工作废”这类操作人转写，已由 by 表达，再次拼接会显示为
  // “已取消（操作者：监工｜监工作废）”。等裁决也不取：note 是该派单的说明，可能来自上一轮的退回，
  // 接在“待裁决”后面会显示为“待裁决（上报后长时间无人裁决，退回排队）”，正是状态与说明相互冲突。
  endReasonOf(d: Dispatch | undefined, end: EndKind | ""): string {
    if (end !== "failed" && end !== "retry") return "";
    return (String(d?.retry_why ?? "").trim() || String(d?.note ?? "").trim());
  }

  // 结束码到分桶：界面筛选、状态计数、按桶清空三处均读这里。
  bucketOfEnd(end: EndKind | ""): TaskBucket | "" {
    return end ? BUCKET_OF_END[end] : "";
  }

  // 未结束的会话按进程与派单状态分桶。
  bucketOfStatus(status: unknown): TaskBucket {
    return BUCKET_OF_STATUS.get(String(status ?? "")) ?? "bad";
  }

  // 每条会话只计入一个分类，total 等于各分类之和。
  taskCountsOf(
    threads: ReadonlyArray<{
      id?: string | null;
      status?: string | null;
      bucket?: string | null;
      end?: EndKind | "";
      slot_held?: boolean | null;
      ask_state?: "waiting" | "answering" | null;
    }>,
    acceptedKeys?: ReadonlySet<string>,
  ): TaskCounts {
    const out: TaskCounts = {
      total: 0,
      running: 0,
      held: 0,
      queued: 0,
      review: 0,
      paused: 0,
      failed: 0,
      done: 0,
      canceled: 0,
      accepted: 0,
      ended: 0,
    };
    for (const t of threads) {
      const key = String(t.id ?? "");
      // 会话自带 bucket 时直接采用，避免同一批会话在计数与列表里落到两个桶。
      const b =
        (String(t.bucket ?? "") as TaskBucket) ||
        ThreadBucketService.of().bucketOfEnd(t.end ?? "") ||
        ThreadBucketService.of().bucketOfStatus(t.status);
      out.total += 1;
      if (b === "run") out.running += 1;
      else if (b === "queue") out.queued += 1;
      else if (b === "review") out.review += 1;
      else if (b === "paused") out.paused += 1;
      else if (b === "bad") out.failed += 1;
      else if (b === "canceled") out.canceled += 1;
      else {
        out.done += 1;
        if (acceptedKeys?.has(key)) out.accepted += 1;
      }
      if (t.slot_held === true || t.ask_state === "waiting" || t.ask_state === "answering") {
        out.held += 1;
      }
    }
    return out;
  }

  acceptedThreadKeys(root: string, dispatches: readonly Dispatch[]): Set<string> {
    const keys = new Set<string>();
    let rows: Array<{ state?: string; dispatch?: string }> = [];
    try {
      rows = TasksModel.of().readTasks(root);
    } catch {
      return keys;
    }
    if (rows.length === 0) return keys;
    const byId = new Map(dispatches.map((d) => [d.id, d] as const));
    for (const t of rows) {
      if (String(t.state ?? "") !== TASK_STATE.accepted) continue;
      const d = byId.get(String(t.dispatch ?? ""));
      if (!d) continue;
      keys.add(DirectiveRefRules.of().laneKeyOf({
        shard: d.shard,
        lineage: String((d as { lineage?: string }).lineage ?? "")
      }));
    }
    return keys;
  }

  rememberTaskCounts(root: string, val: TaskCounts): TaskCounts {
    this.taskCountsCache.set(root, {at: Date.now(), val});
    if (this.taskCountsCache.size > 32) {
      for (const [k, v] of this.taskCountsCache) if (Date.now() - v.at > 60_000) this.taskCountsCache.delete(k);
    }
    return val;
  }

  taskCounts(root: string): TaskCounts {
    const hit = this.taskCountsCache.get(root);
    if (hit && Date.now() - hit.at < LIMITS.taskCountsTtlMs) return {...hit.val};
    return ThreadPageService.of().buildThreadsPage(root, Number.MAX_SAFE_INTEGER).counts;
  }

  // 计数缓存有自己的 TTL，分页缓存清理时要连它一起清。
  clearTaskCounts(): void {
    this.taskCountsCache.clear();
  }
}

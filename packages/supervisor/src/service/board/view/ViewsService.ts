/** 看板视图聚合：根概览、告警、监工状态与指标。只读各模块投影。 */

import {ThreadBucketService} from "../thread/ThreadBucketService";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {BoardSnapshot, MessageSnapshotService} from "../message/MessageSnapshotService";
import {ThreadsService, TaskCounts} from "../thread/ThreadsService";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {MessageRenderService} from "../message/MessageRenderService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {MessageLogsService} from "../message/MessageLogsService";
import {SourcesService} from "../message/SourcesService";
import {InboxService} from "../../loop/InboxService";
import {SupervisorContextView, SupervisorContextService} from "../../context/SupervisorContextService";
import {ReloadStatus, ReloadContractService} from "../../context/ReloadContractService";
import {SupervisorActivityKind, SupervisorActivity, ActivityService} from "../../worker/ActivityService";
import {DirectService} from "../../channel/DirectService";
import {SUPERVISOR_STATUS, SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {ProcessStore} from "../../../domain/worker/ProcessStore";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {CustomPolicyRules} from "../../../model/rules/CustomPolicyRules";
import {StatsService, type UsageTotals, ThreadCostRow} from "./StatsService";
import {MqModel} from "../../../model/dispatch/MqModel";
import {BalanceService, BalanceView} from "../../usage/BalanceService";
import {AssetsService} from "../AssetsService";
import {SupervisorModelService} from "../../judge/SupervisorModelService";
import {DispatchMetaService} from "../../loop/actions/shared/DispatchMetaService";
import {PauseModel} from "../../../model/record/PauseModel";
import {AutoGapModel, type AutoGapSetting} from "../../../model/record/AutoGapModel";
import {type DispatchTally} from "../../../model/record/TasksModel";
import {ContextView, UsageService} from "../../usage/UsageService";
import {QuotaModel} from "../../../model/guard/QuotaModel";
import {SupervisorLogService} from "../message/SupervisorLogService";


/**
 * 看板只读视图：告警、监工状态、指标与全局概览。
 *
 * 全部由已有数据装配而成，不写盘、不发请求；HTTP 仅负责将其序列化输出。
 */

// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  alertTextChars: 160,
  alertLimitDefault: 50,
  alertLimitMax: 200,
  // 状态响应字节上限：超出时从最旧数据开始丢弃。
  stateMaxBytes: 20_000,
  // 告警响应字节上限：超出时从最旧一条开始丢弃，避免响应体过大拖慢前端。
  alertMaxBytes: 30_000,
});


export interface RootOverview {
  root: string;
  target: string;
  running: number;
  blocked: number;
  level: "ok" | "warn" | "bad";
  rev: string;
  doing: string;
  threads: number;
  // 监工态与 supervisor.json 同源；paused 取 .capitalist/pause.json，running 要求心跳在判活窗口内。
  status: "running" | "paused" | "stale" | "done";
  heartbeat_age_sec: number | null;
}


export type AlertLevel = "P0" | "P1" | "P2";


export interface AlertItem {
  id: string;
  level: AlertLevel;
  at: string;
  event: string;
  text: string;
}


// since 是 epoch 秒（也接受毫秒/ISO）或上一页最后一条告警的 id 游标。
export interface AlertQuery {
  level?: AlertLevel | undefined;
  limit?: number | undefined;
  since?: number | string | undefined;
}


export interface AlertPayload {
  level: AlertLevel | "all";
  since: number | string;
  limit: number;
  total: number;
  has_more: boolean;
  truncated: boolean;
  next_since: number;
  unread: Record<AlertLevel, number>;
  alerts: AlertItem[];
}


// online 要求 supervisor.json 存在、状态 running 且心跳在判活窗口内；heartbeat-timeout 表示记录存在但心跳超时。
export type SupervisorState = "online" | "stopped" | "heartbeat-timeout";


export interface SupervisorStatusView {
  status: SupervisorState;
  /**
   * 上一轮的收尾状态（done / exited / stopped 等），仅在 status 为 stopped 时有值。
   *
   * status 将所有非 running 状态归为 stopped，仅凭该字段无法区分“已执行完毕”和“从未启动”，
   * 两者对应不同操作：前者继续执行，后者需要启动监工。
   */
  last_status: string;
  pid: number;
  online: boolean;
  detail: string;
  heartbeat_age_sec: number;
  stale_sec: number;
  max_workers: number;
  running: number;
  queued: number;
  tasks: TaskCounts;
  parallel: number;
  inflight: number;
  tick: number;
  board_url: string;
  pending_asks: number;
  heartbeat_note: string;
  reload: ReloadStatus;
  usage: UsageTotals;
  context: SupervisorContextView;
  model: string;
  model_version: string;
  // 用户选定的监工模型；空串表示跟随宿主默认。
  supervisor_model: string;
  // 监工实际调用的模型：`supervisor_model` 为空时是平台默认模型的具体名称。
  supervisor_model_effective: string;
  next_model: string;
  // 自动补派模式：不补派 / 按指定轮次补派 / 无限制。
  auto_gap: AutoGapSetting;
  // 轮次上限：看板据此约束数字框；字段缺失时前端取默认值。
  auto_gap_max_rounds: number;
  effort: string;
  paused: boolean;
  activity: { kind: SupervisorActivityKind; action: SupervisorActivity | ""; detail?: string };
}


// 判定失败：进程被终止或死循环结束。
const KILLED_EVENTS = new Set(["worker_killed", "worker_looping_killed"]);

// 重派：孤儿、重试、强制收尾、重派封顶、停滞。
const REDISPATCH_EVENTS = new Set([
  "dispatch_orphan", "dispatch_retry", "dispatch_forced_finished", "redispatch_capped", "stalled",
]);


// 三种状态共用的底栏字段（进程数、任务计数、用量、上下文、模型等）。
type SupervisorBase = Omit<
  SupervisorStatusView,
  | "status"
  | "last_status"
  | "pid"
  | "online"
  | "detail"
  | "heartbeat_age_sec"
  | "stale_sec"
  | "max_workers"
  | "parallel"
  | "tick"
  | "running"
  | "queued"
>;


// 监工会话固定 id，左栏与 /api/capitalist-events 用同一个值。
export interface BoardMetrics {
  at: string;
  // 工作进程记录总数（含已退出）。
  total: number;
  done: number;
  tasks: DispatchTally;
  // 任务状态聚合（taskCountsOf），与 /api/threads.counts、/api/supervisor.tasks、/api/overview.tasks 同源。
  stats: TaskCounts;
  // 实际存活进程数由 pid 与进程表核对，不单看记录状态。
  alive: number;
  queued: number;
  // 配额余量取积分；不可读时为 null，原因见 credit_unavailable_reason。
  credit: number | null;
  credit_used: number | null;
  credit_left: number | null;
  credit_unit: string;
  credit_at: string;
  credit_source: string;
  // 本次未刷新成功时的说明；非空表示数字是上一次读到的。
  credit_stale: string;
  credit_unavailable_reason: string;
  balance: BalanceView;
  context: ContextView;
  usage: UsageTotals;
  paused: boolean;
  paused_since: string | null;
  threads: ThreadCostRow[];
  threads_total: number;
  total_duration_sec: number;
  total_output_bytes: number;
  total_spawn_count: number;
  quota: { exhausted: boolean; at: string; text: string };
}

export class ViewsService {
  private static instance: ViewsService | null = null;

  static of(): ViewsService {
    return (ViewsService.instance ??= new ViewsService());
  }

  buildTaskSummaries(roots: string[]): RootOverview[] {
    return roots.map((root) => {
      try {
        const snap = MessageSnapshotService.of().buildSnapshot(root);
        const capitalist = ViewsService.of().supervisorStateOf(root);
        const running = snap.workers.filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting).length;
        const liveWorker = snap.workers.filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting).pop();
        const doing = liveWorker
          ? `${liveWorker.id} 运行中${liveWorker.dispatch ? ` | ${liveWorker.dispatch}` : ""}`
          : snap.diagnosis.title;
        return {
          root,
          target: snap.target,
          running,
          blocked: snap.blockers.length,
          level: snap.diagnosis.level,
          rev: MessageSnapshotService.of().signature(root),
          doing,
          threads: snap.dispatches.length + snap.workers.length,
          status: capitalist.status,
          heartbeat_age_sec: capitalist.age,
        };
      } catch {
        return {
          root,
          target: "",
          running: 0,
          blocked: 0,
          level: "warn" as const,
          rev: "",
          doing: "读取失败",
          threads: 0,
          status: "stale" as const,
          heartbeat_age_sec: null,
        };
      }
    });
  }

  alertLevelOf(name: string): AlertLevel | null {
    switch (name) {
      case "worker_launch_failed":
      case "dispatch_failed":
      // 登录态不可用时需用户在宿主重新登录，不处理将无法派单，按最高级提示。
      case "dispatch_auth_blocked":
      // 宿主将请求模型解析为另一身份（如免费别名被解析为付费模型）时，需要用户更换模型；重试同一模型结果相同。
      case "dispatch_model_blocked":
      case "hook_error":
        return "P0";
      case "supervisor_advance":
      case "supervisor_done":
      case "dispatch_done":
      case "policy_change":
      case "dispatch_orphan":
      case "dispatch_retry":
        return "P1";
      case "dispatch_open":
      case "dispatch_canceled":
      // 旧记录里的写法，按同一级处理。
      case "dispatch_closed":
      case "dispatch_wake":
      case "dispatch_reaped":
      case "worker_start":
      case "worker_gone":
      case "tool":
        return "P2";
      default:
        return null;
    }
  }

  /*
   * 取尾部事件直到筛出足够的告警：空转流水多时，512 KB 窗口里可能一条告警都没有，
   * 面板会显示“没有异常”。窗口按四倍扩到 2 MB 为止，再远的历史不回溯。
   */
  private alertTailOf(root: string): Array<Record<string, unknown>> {
    const file = SourcesService.of().eventsFile(root);
    const minRows = LIMITS.alertLimitDefault;
    let rows: Array<Record<string, unknown>> = [];
    for (let window = 512_000; ; window *= 4) {
      rows = MessageLogsService.of().readJsonlFromTail(file, window);
      const hit = rows.filter((e) => ViewsService.of().alertLevelOf(String(e.event ?? e.kind ?? "")) !== null).length;
      if (hit >= minRows || window >= 2_000_000) return rows;
    }
  }

  buildAlerts(
    root: string,
    query: AlertQuery = {},
  ): { alerts: AlertItem[]; unread: Record<AlertLevel, number>; total: number; has_more: boolean; next_since: number } {
    const out: AlertItem[] = [];
    const seen = new Set<string>();
    const push = (a: AlertItem): void => {
      // 空文本条目不下发。
      if (a.text.trim() === "") return;
      if (seen.has(a.id)) return;
      seen.add(a.id);
      out.push(a);
    };

    const ledgerOnly = MessageSnapshotService.of().ledgerOnlyRoot(root);
    // 默认守卫下不描述守卫过程：按中性说法显示。
    const customPolicy = CustomPolicyRules.of().hasCustomPolicy(TaskStateModel.of().load(root)?.policy);
    /*
     * 告警正文与会话消息使用同一规则：`describeEvent` 会将执行进程写入括号，
     * ask 正文由工作进程填写，两处均可能包含进程号。
     */
    const nos = ThreadNoService.of().dispatchNoTable(root);
    const show = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    for (const e of MessageLogsService.of().readJsonlFromTail(SourcesService.of().eventsFile(root), 512_000)) {
      const name = String(e.event ?? e.kind ?? "");
      if (ledgerOnly && name === "supervisor_done") continue;
      const lvl = ViewsService.of().alertLevelOf(name);
      if (!lvl) continue;
      const at = String(e.at ?? "");
      const id = `evt:${name}:${at}:${String(e.dispatch ?? "")}:${String(e.worker ?? "")}`;
      push({
        id,
        level: lvl,
        at,
        event: name,
        text: TextUtils.clipText(show(MessageSnapshotService.of().describeEvent(e, {customPolicy})), LIMITS.alertTextChars)
      });
    }

    for (const q of InboxService.of().userAsks(root)) {
      const id = `ask:${q.id}`;
      push({
        id,
        level: "P0",
        at: String(q.at ?? ""),
        event: "ask",
        text: TextUtils.clipText(show(q.text), LIMITS.alertTextChars)
      });
    }

    out.sort((a, b) => SourcesService.of().atTs(b.at) - SourcesService.of().atTs(a.at));

    // since 双语义：数字按时间严格大于过滤，字符串按 id 游标仅返回更新的增量。
    const sinceRaw = query.since;
    let sinceTs = 0;
    let cursor = -1;
    if (typeof sinceRaw === "number") {
      if (Number.isFinite(sinceRaw) && sinceRaw > 0) sinceTs = sinceRaw;
    } else if (typeof sinceRaw === "string" && sinceRaw.trim() !== "") {
      const num = Number(sinceRaw.trim());
      if (Number.isFinite(num) && num > 0) sinceTs = num > 1e12 ? num / 1000 : num;
      else cursor = out.findIndex((a) => a.id === sinceRaw.trim());
    }
    const filtered =
      sinceTs > 0 ? out.filter((a) => SourcesService.of().atTs(a.at) > sinceTs) : cursor >= 0 ? out.slice(0, cursor) : out;

    // 游标只前进不后退，取过滤集（限长前）的最大时间戳。
    let nextSince = sinceTs;
    for (const a of filtered) {
      const ts = SourcesService.of().atTs(a.at);
      if (ts > nextSince) nextSince = ts;
    }

    const unread: Record<AlertLevel, number> = {P0: 0, P1: 0, P2: 0};
    for (const a of filtered) unread[a.level] += 1;

    const levelFiltered = query.level ? filtered.filter((a) => a.level === query.level) : filtered;
    const asked = Number.isFinite(query.limit) && query.limit && query.limit > 0 ? Math.floor(query.limit) : LIMITS.alertLimitDefault;
    const limit = Math.min(asked, LIMITS.alertLimitMax);
    const alerts = levelFiltered.slice(0, limit);
    return {
      alerts,
      unread,
      total: levelFiltered.length,
      has_more: levelFiltered.length > alerts.length,
      next_since: nextSince
    };
  }

  /**
   * 告警响应体：字节数超出上限时从最旧一条开始丢弃。
   *
   * 丢弃只影响本次响应，`total` 与 `has_more` 照实反映过滤后的总数，
   * 前端据此提示“还有更多”，不会误以为已读完。
   */
  alertsPayload(root: string, query: AlertQuery = {}): AlertPayload {
    const {alerts, unread, total, has_more, next_since} = ViewsService.of().buildAlerts(root, query);
    const payload: AlertPayload = {
      level: query.level ?? "all",
      since: query.since ?? 0,
      limit: query.limit ?? LIMITS.alertLimitDefault,
      total,
      has_more,
      truncated: total > alerts.length,
      next_since,
      unread,
      alerts,
    };
    while (Buffer.byteLength(JSON.stringify(payload), "utf8") > LIMITS.alertMaxBytes && payload.alerts.length > 0) {
      payload.alerts.pop();
      payload.truncated = true;
    }
    payload.has_more = payload.total > payload.alerts.length;
    return payload;
  }

  private heartbeatSummary(root: string, hours: number): string {
    const cutTs = hours > 0 ? Date.now() / 1000 - hours * 3600 : 0;
    let timeout = 0;
    let killed = 0;
    let redispatch = 0;
    const file = SourcesService.of().eventsFile(root);
    // 按统计区间回溯窗口：固定尾部窗口在空转流水多时只覆盖几十分钟，会把“近 N 小时”算少。
    const rows =
      cutTs > 0
        ? MessageLogsService.of().readJsonlSince(file, cutTs)
        : MessageLogsService.of().readJsonlFromTail(file, 2_000_000);
    for (const e of rows) {
      if (cutTs > 0 && (SourcesService.of().atTs(String(e.at ?? "")) || 0) < cutTs) continue;
      const name = String(e.event ?? e.kind ?? "");
      // 心跳超时单独判：只有 `worker_gone` 且 `stale === true` 才算，正常退出不计。
      if (name === "worker_gone" && e.stale === true) timeout += 1;
      else if (KILLED_EVENTS.has(name)) killed += 1;
      else if (REDISPATCH_EVENTS.has(name)) redispatch += 1;
    }
    const parts: string[] = [];
    if (timeout > 0) parts.push(`心跳超时 ${timeout}`);
    if (killed > 0) parts.push(`判定失败 ${killed}`);
    if (redispatch > 0) parts.push(`重派 ${redispatch}`);
    return parts.length ? `${parts.join(" | ")}（近 ${hours} 小时）` : "";
  }

  // 最近一条有工作进程记录的会话：按开始时间排序后取最后一条，监工行用末条记录显示模型。
  private lastModelThreadOf(
    threads: ReturnType<ThreadsService["buildThreads"]>,
  ): ReturnType<ThreadsService["buildThreads"]>[number] | undefined {
    const withModel = threads
      .filter((t) => t.usage.model)
      .sort((a, b) => String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")));
    return withModel[withModel.length - 1];
  }

  // 底栏：运行中进程数、待答问题、任务计数、用量与上下文、最近模型、补派模式。
  private supervisorBaseOf(
    root: string,
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]>,
    threads: ReturnType<ThreadsService["buildThreads"]>,
    taskStats: TaskCounts,
  ): SupervisorBase {
    const tokens = StatsService.of().tokenTotals(threads.map((t) => t.usage));
    const lastThread = ViewsService.of().lastModelThreadOf(threads);
    const dispatches = SourcesService.of().readDispatchesBoard(root);
    /*
     * 过期单保留 `reported` 是历史，不是待办：同一派生链被更晚尝试接续、或被重派单接替之后，
     * 过期派单不会有答复。若计入待答复，队列早已清空的气泡仍会一直显示“正在分析”。
     */
    const hasPendingReceipt =
      ViewsService.of().awaitingReceiptOf(dispatches) || MqModel.of().readPendingMq(root).messages.length > 0;
    // 待执行指令说明监工正在将已作出的决定落成动作；只取动作名，文案在 `ActivityService` 里定。
    const pendingDirectives = DirectService.of().pendingSupervisorDirectives(root).map((d) => String(d.action ?? ""));
    const reload = ReloadContractService.of().reloadStatus(root);
    // 判定通道的实时过程细节（可能关联某张派单，也可能是收尾复核等全局判定），挂到监工状态行。
    const judge = ActivityService.of().currentJudge(root);
    const activityDetail = judge ? (judge.detail ? `${judge.label}：${judge.detail}` : judge.label) : "";
    const activity = ActivityService.of().supervisorActivityOf({
      reloading: reload.active,
      action: ActivityService.of().currentSupervisorAction(),
      pendingDirectives,
      hasPendingReceipt,
    });
    return {
      inflight: ViewsService.of().inflightWorkersOf(root),
      tasks: taskStats,
      board_url: capitalist?.board_url ?? "",
      pending_asks: InboxService.of().userAsks(root).length,
      heartbeat_note: ViewsService.of().heartbeatSummary(root, 6),
      reload,
      // 单位回退取账号额度数值，理由见 stats.usageTotalsOf 的说明。
      usage: StatsService.of().usageTotalsOf(tokens, BalanceService.of().balanceView(root).credit_unit),
      context: SupervisorContextService.of().buildSupervisorContextView(root),
      /*
       * 最近一次派单的模型优先；无派单时用监工对话上一次实际使用的模型。
       * 前端据此将“宿主默认”标注到具体行，不再出现抽象的“宿主默认”条目。
       */
      model: lastThread?.usage.model ?? AssetsService.of().readSupervisorModelUsed(root),
      model_version: lastThread?.usage.model_version ?? "",
      supervisor_model: String(capitalist?.supervisor_model ?? "").trim(),
      supervisor_model_effective: SupervisorModelService.of().supervisorModelEffective(root),
      next_model: DispatchMetaService.of().readNextModel(root),
      auto_gap: AutoGapModel.of().read(root),
      auto_gap_max_rounds: AutoGapModel.MAX_ROUNDS,
      effort: String(capitalist?.effort ?? "").trim(),
      // 排空式停止的标志不算暂停：监工正在退出，指标条不应给出“恢复调度”。
      paused: PauseModel.of().readPause(root) !== null && PauseModel.of().readPause(root)?.drain !== true,
      activity: activityDetail ? {...activity, detail: activityDetail} : activity,
    };
  }

  // 运行中的工作进程数。visible 模式为用户在终端中运行的，进程表可能被宿主托管，按记录算。
  private inflightWorkersOf(root: string): number {
    return WorkersModel.of().listWorkers(root).filter(
      (w) =>
        (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) &&
        (w.mode === "visible" || ProcessStore.of().pidAlive(w.pid)),
    ).length;
  }

  // 是否真有等答复的派单：`reported` 且未被同链接续、未被接替。
  private awaitingReceiptOf(dispatches: ReturnType<SourcesService["readDispatchesBoard"]>): boolean {
    const replaced = DispatchReadsModel.of().chainReplacedIds(dispatches);
    const superseded = DispatchReadsModel.of().supersededIds(dispatches);
    return dispatches.some(
      (d) =>
        String(d.status ?? "") === DISPATCH_STATUS.reported &&
        !replaced.has(String(d.id)) &&
        !superseded.has(String(d.id)),
    );
  }

  private stoppedStatusOf(
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]>,
    taskStats: TaskCounts,
    base: SupervisorBase,
  ): SupervisorStatusView {
    return {
      status: "stopped",
      last_status: String(capitalist?.status ?? ""),
      pid: capitalist?.pid ?? 0,
      online: false,
      detail: capitalist ? `监工状态为 ${capitalist.status}` : "无 supervisor.json，监工从未启动或已退出",
      heartbeat_age_sec: capitalist ? MessageSnapshotService.of().ageSec(capitalist.heartbeat_ts) : -1,
      stale_sec: capitalist ? SupervisorRecordModel.of().supervisorStaleSec(capitalist) : 0,
      max_workers: capitalist?.max_workers ?? 0,
      parallel: capitalist?.max_workers ?? 0,
      tick: capitalist?.ticks ?? 0,
      running: taskStats.running,
      queued: taskStats.queued,
      ...base,
    };
  }

  private timeoutStatusOf(
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]> & {
      pid: number;
      heartbeat_ts: number;
      max_workers: number;
      ticks: number
    },
    age: number,
    stale: number,
    taskStats: TaskCounts,
    base: SupervisorBase,
  ): SupervisorStatusView {
    return {
      status: "heartbeat-timeout",
      last_status: "",
      pid: capitalist.pid,
      online: false,
      detail: `最后一次心跳 ${age} 秒前，超过判活时限 ${stale} 秒`,
      heartbeat_age_sec: age,
      stale_sec: stale,
      max_workers: capitalist.max_workers,
      parallel: capitalist.max_workers,
      tick: capitalist.ticks,
      running: taskStats.running,
      queued: taskStats.queued,
      ...base,
    };
  }

  private onlineStatusOf(
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]> & {
      pid: number;
      max_workers: number;
      ticks: number
    },
    age: number,
    stale: number,
    taskStats: TaskCounts,
    base: SupervisorBase,
  ): SupervisorStatusView {
    return {
      status: "online",
      last_status: "",
      pid: capitalist.pid,
      online: true,
      detail: `监工在线，最多 ${capitalist.max_workers} 个工作进程`,
      heartbeat_age_sec: age,
      stale_sec: stale,
      max_workers: capitalist.max_workers,
      parallel: capitalist.max_workers,
      tick: capitalist.ticks,
      running: taskStats.running,
      queued: taskStats.queued,
      ...base,
    };
  }

  buildSupervisorStatus(root: string): SupervisorStatusView {
    const capitalist = SupervisorRecordModel.of().loadSupervisor(root);
    const threads = ThreadsService.of().buildThreads(root);
    const statsDispatches = SourcesService.of().readDispatchesBoard(root);
    const taskStats = ThreadBucketService.of().taskCountsOf(
      threads,
      ThreadBucketService.of().acceptedThreadKeys(root, statsDispatches),
    );
    const base = ViewsService.of().supervisorBaseOf(root, capitalist, threads, taskStats);

    if (!capitalist || capitalist.status !== SUPERVISOR_STATUS.running) {
      return ViewsService.of().stoppedStatusOf(capitalist, taskStats, base);
    }
    const age = Math.max(0, Math.round(Date.now() / 1000 - capitalist.heartbeat_ts));
    const stale = SupervisorRecordModel.of().supervisorStaleSec(capitalist);
    if (age > stale) return ViewsService.of().timeoutStatusOf(capitalist, age, stale, taskStats, base);
    return ViewsService.of().onlineStatusOf(capitalist, age, stale, taskStats, base);
  }

  buildMetrics(root: string): BoardMetrics {
    // alive 要求记录为 running/starting 且 pid 真实存活。
    const workers = WorkersModel.of().listWorkers(root);
    const alive = workers.filter(
      (w) => (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) && ProcessStore.of().pidAlive(w.pid),
    ).length;

    // 派单记录一个接口只读一次，成本明细与统计共用。
    const dispatches = DispatchReadsModel.of().readDispatches(root);

    const costRows = StatsService.of().costRowsWith(workers, dispatches, root);
    const currentRows = StatsService.of().pickCurrentCostRows(costRows, workers, dispatches);

    const pause = PauseModel.of().readPause(root);
    // 余额照接口数值显示，不因额度耗尽判定而作废。
    const balance = BalanceService.of().balanceView(root);
    const quotaState = QuotaModel.of().readQuotaState(root);
    const tokens = StatsService.of().tokenTotals(costRows.map((r) => r.usage));
    // 任务统计只算一次，兼容字段 done/queued 也从该字段取。
    const stats = ThreadBucketService.of().taskCounts(root);
    return {
      at: new Date().toISOString(),
      total: workers.length,
      done: stats.done,
      tasks: SupervisorLogService.of().poolSummaryForMetrics(root),
      stats,
      alive,
      queued: stats.queued,
      credit: balance.credit,
      credit_used: balance.credit_used,
      credit_left: balance.credit,
      credit_unit: balance.credit_unit,
      credit_at: balance.at,
      credit_source: balance.source,
      credit_stale: balance.stale,
      credit_unavailable_reason: balance.reason,
      balance,
      context: UsageService.of().buildContextView(root),
      usage: StatsService.of().usageTotalsOf(tokens, balance.credit_unit),
      paused: pause !== null,
      paused_since: pause ? pause.at || null : null,
      threads: currentRows,
      threads_total: costRows.length,
      quota: quotaState,
      ...StatsService.of().costTotals(costRows),
    };
  }

  supervisorStateOf(root: string): { status: RootOverview["status"]; age: number | null } {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec) return {status: "done", age: null};
    const age = Math.max(0, Math.round(Date.now() / 1000 - rec.heartbeat_ts));
    if (PauseModel.of().readPause(root) !== null) return {status: "paused", age};
    if (rec.status === SUPERVISOR_STATUS.running) {
      return {status: age <= SupervisorRecordModel.of().supervisorStaleSec(rec) ? "running" : "stale", age};
    }
    if (rec.status === SUPERVISOR_STATUS.done) return {status: "done", age};
    return {status: "stale", age};
  }

  fitState(snap: BoardSnapshot): string {
    const body = {
      ...snap,
      serverTime: new Date().toISOString(),
      truncated: false,
      total: snap.workers_total,
      has_more: snap.workers.length < snap.workers_total,
    };
    let text = JSON.stringify(body);
    while (Buffer.byteLength(text, "utf8") > LIMITS.stateMaxBytes) {
      if (body.workers.length > 5) {
        body.workers = body.workers.slice(1);
      } else if (body.dispatches.length > 3) {
        body.dispatches = body.dispatches.slice(0, -1);
      } else if (body.feed.length > 0) {
        body.feed = body.feed.slice(0, -1);
      } else {
        break;
      }
      body.truncated = true;
      body.has_more = true;
      text = JSON.stringify(body);
    }
    return text;
  }
}

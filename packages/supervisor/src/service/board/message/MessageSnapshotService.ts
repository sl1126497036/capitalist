/**
 * 看板快照：将任务根下的派单、工作进程与事件记录整理成界面直接可用的结构。只读记录。
 */

import {WorkerLivenessUsecase} from "../../../domain/worker/WorkerLivenessUsecase";
import {
  WORKER_STATUS,
  WorkerStuckState,
  WorkersModel,
  WorkerRecord,
  LIMITS as SUPERVISOR_LIMITS
} from "../../../model/record/WorkersModel";
import {Dispatch, DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WorkerDoing} from "../../worker/ActivityService";
import {UsageFigures} from "../../usage/UsageService";
import {FsCacheUtils} from "../../../kernel/util/FsCacheUtils";
import {resolve} from "node:path";
import {ledger as ledgerLoc, runtime as runtimeLoc, inbox as inboxLoc} from "../../../model/record/PathLayoutModel";
import {MessageLogsService} from "./MessageLogsService";
import {DiagnosisService, type BoardDiagnosis} from "./DiagnosisService";
import {TailUtils} from "../../../kernel/util/TailUtils";
import {zh} from "./ZhService";
import type {TaskState} from "../../../kernel/Types";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {StatsService} from "../view/StatsService";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {CustomPolicyRules} from "../../../model/rules/CustomPolicyRules";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {SourcesService} from "./SourcesService";
import {DispatchTitleRules} from "../../../domain/dispatch/DispatchTitleRules";
import {InboxService} from "../../loop/InboxService";


// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  snapshotDispatchLimit: 8,
  threadPageLimit: 60,
  threadPeekTailBytes: 256 * 1024,
  notePreviewChars: 200,
  feedLimit: 20,
  snapshotWorkerLimit: 20,
  actionPreviewChars: 160,
  feedTextChars: 160,
  diagnoseLogBytes: 4_000,
});


export interface BoardSnapshot {
  root: string;
  at: string;
  target: string;
  // 生效的守卫名（未指定时为空串，按内置默认守卫处理）。
  policy: string;
  next_action: string;
  blockers: string[];
  diagnosis: BoardDiagnosis;
  supervisor: {
    pid: number;
    status: string;
    alive: boolean;
    ticks: number;
    heartbeat_age_sec: number;
    worker_host: string;
    // 宿主的显示名；未注册宿主为空串，前端改用 worker_host 显示。
    worker_host_label: string;
    max_workers: number;
    note: string;
  } | null;
  workers: BoardWorker[];
  workers_total: number;
  dispatches: BoardDispatch[];
  asks: BoardAsk[];
  feed: BoardEvent[];
}


export interface BoardWorker {
  id: string;
  status: string;
  host: string;
  pid: number;
  dispatch: string;
  mode: string;
  heartbeat_at: string;
  heartbeat_age_sec: number;
  log_idle_sec: number;
  alive: boolean;
  stuck?: WorkerStuckState;
  credential: string;
  note: string;
  output_bytes: number;
  duration_sec: number;
  spawn_count: number;
}


export interface BoardDispatch {
  id: string;
  status: string;
  shard: string;
  title: string;
  action: string;
  worker: string;
  note: string;
  at: string;
  done_at: string;
}


export interface BoardAsk {
  text: string;
  at: string;
  status: string;
}


export interface BoardEvent {
  at: string;
  event: string;
  text: string;
}


export type ThreadRole = "supervisor" | "worker" | "user";

export type ThreadKind = "dispatch" | "verdict" | "output" | "tool" | "say" | "thinking" | "engine" | "notice";


export interface ThreadMessage {
  /**
   * 消息 id。
   *
   * 真实消息取消息编号（`任务号-方向-毫秒`，见 `MsgIdModel`）；过程信息取过程号派生的块号
   * （`任务号-proc-毫秒[-序号]-段-块键`，见 `IdentityService`）。过程信息不是消息：不落盘原文、
   * 不带编号、不可引用，{@link view} 为 true 时界面不得显示编号。
   */
  id: string;
  at: string;
  role: ThreadRole;
  kind: ThreadKind;
  text: string;
  tool: string;
  cmd: string;
  status: string;
  thread: string;
  no?: string;
  duration_sec?: number;
  /**
   * 当前派单怎样算完成（`ACCEPTANCE:` 行原文），随派单卡下发。
   * 没有 ACCEPTANCE 行表示派单未声明判据，验收退回通用规则。
   */
  acceptance?: string;
  /**
   * 送达该派单、尚未给出结论的插话，随派单卡下发，供验收面板逐条核对。
   * `ref` 与 `capitalist report --outcome` 引用的是同一串编号。
   */
  open_directives?: Array<{ ref: string; text: string }>;
  idle_sec?: number;
  lines?: number;
  /**
   * 语义片段：流式日志按事件切出的一段正文。
   *
   * 片段长度由事件决定，不按行数折叠；旧日志的整段输出没有这个标记，仍按行数折叠。
   */
  seg?: boolean;
  // 工具结果：只随工具行下发，正文已截断；`result_at` 取结果事件的时刻，用于增量补发。
  result?: string;
  result_lines?: number;
  result_truncated?: boolean;
  result_at?: string;
  /** 这一块里被过滤掉的引擎调试行数（页面上要说明“已隐藏 N 行”，不能无提示地丢弃） */
  hidden?: number;
  debug?: string[];
  event?: string;
  /**
   * 申报的类型（`mq_message` 事件的 `kind`）：提问与回报共用同一条事件，方向段都是工作进程发出的 `W2S`，
   * 两者都是申报。监工对申报的答复另记 `mq_triage`，`mq_triage` 事件才是答复记录。
   */
  mqkind?: string;
  /**
   * 申报的答复消息编号。
   *
   * 申报卡尾标“已答复”按答复编号定位：点击即可查看监工答复的消息。多条答复取最后一条。
   */
  receipt?: string;
  /**
   * 这条发言的收件人。方向段缺失的老记录据此判断靠左还是靠右：
   * 发给工作进程的发言是监工对话，发给用户的才是监工对用户说的话。
   */
  audience?: "worker" | "user";
  // 附件路径只取本条记录写入时的值，缺失即无图，不回退到上一条或全局。
  atts?: string[];
  // 随带的技能名，气泡上按标签展示；缺失表示未选技能。
  skills?: string[];
  // id 必须与 buildThreadsPage 的会话 id 一致（分片名或 `x` 加派生链尾号，均未用 main）。
  jump?: { id: string; label: string };
  // 曝光层级由服务端按事件类型判定，前端不另判。
  tier?: "main" | "log";
  count?: number;
  first_at?: string;
  last_at?: string;
  action?: string;
  arg?: string;
  ok?: boolean;
  reason?: string;
  detail?: string;
  urgent?: boolean;
  link?: string;
  /**
   * 触发这条动作卡片的用户消息号（插话取记录 `msg_id`，派单取 `src_msg`）。
   *
   * 一轮监工对话的实时回复气泡按本轮用户消息号等待落成卡片，卡片带此字段即可让位；
   * 所有带 `msg_id` 的指令记录（含未消费、被拒绝、用户下发的指令）与带 `src_msg` 的派单卡都会带上，
   * 用户消息本身与监工纯对话回复不带。消息号是原值，前端按该字段精确匹配，不做编号替换。
   */
  turn?: string;
  /**
   * 该消息对应的派单。下发指令与裁决时携带，用于跳转到该派单的执行会话。
   * `no` 仅能定位到任务行：重派后编号不变、派单 id 变化，按编号找不到会话。
   */
  dispatch?: string;
  msg_id?: string;
  unhandled?: boolean;
  quote?: string;
  quote_text?: string;
  // 视图块标记：真相是日志切片或聚合结果，不是一条消息。界面不显示编号、不提供引用。
  view?: boolean;
  /**
   * 插话记录的送达状态。
   *
   * 只有用户发言据此出尾标：回答“我说的话到没到”。监工发言也带该字段（同一条插话记录的投递结果），
   * 但上述消息是监工的输出，界面上不出送达状态词；是否送达由答复卡说明。
   *
   * 界面按状态出词与配色，不解析 `status` 的文案：`status` 是给人看的句子，措辞随时会改，
   * 前端按字面比对在改词后整片失效。这里只给码。
   */
  delivery?: Delivery;
  // 用户已撤回这条指令：气泡尾标改为“已撤回”，撤回按钮隐藏。
  revoked?: boolean;
  // 消息仍可撤回：对话轮次进行中、指令尚未消费，或带出的派单未到终态。
  // 控制类指令、已结算的纯对话与已收尾的派单不提供入口。
  revocable?: boolean;
  // 消息已建出派单：撤回会作废对应派单，确认提示要写明。
  dispatched?: boolean;
  // 撤回影响类型：`dispatch` 会停止运行进程或移出排队派单；`pending` 只阻止后续派单。
  revoke_scope?: "dispatch" | "pending";
}


// 用户消息的送达状态：`ok` 已送达，`pending` 待送达，`bad` 未送达。
export type Delivery = "ok" | "pending" | "bad";


// 这一行派过的某一次派发。行上的 `end` 仅能说明最近一次：
// 一个任务反复重派时，前面几次的结局需要从派单记录回查。
export interface ThreadAttempt {
  // 派单号（裸编号如 `3-3`，显示层补 `#` 与补零）；老格式 id 查不到号时为空串。
  no: string;
  // 结束码，与行上的 `end` 同一个计算点；空串表示这一次尚未到结局。
  end?: "done" | "canceled" | "failed" | "judging" | "retry";
  // 结局说明：失败与待重派的理由。
  reason?: string;
  // 取消的操作人：`user` 是用户，`supervisor` 是监工。
  by?: string;
}

// 监工判定进度的看板视图：由 runtime/judge-progress.json 投影，字段可直接渲染；判定结束即不再下发。
export interface ThreadJudgeView {
  // 状态词：正在分析 / 正在执行核查命令 / 正在思考 …
  label: string;
  // 单行过程细节（命令、路径或思考片段），可空。
  detail?: string;
  // 判定会话基线名，用于区分申报裁决、重试判定等类型。
  lane?: string;
  // 最近更新时间（ISO）。
  at: string;
}


export interface ThreadSummary {
  id: string;
  no: string;
  shard: string;
  lineage?: string;
  status: string;
  // 操作人：`user` 显示“用户取消”，其余显示“已取消”。只在完成与取消时会写。
  by?: string;
  bucket?: "run" | "queue" | "review" | "paused" | "bad" | "done" | "canceled"; /* 由 bucketOfEnd / bucketOfStatus 算定，前端直接读 */
  /**
   * 结束码，只由派单记录算定：done / canceled / failed / judging / retry，空串表示尚未到结局。
   * 界面按码出词，不按 `status` 推导：进程状态分不出“上报后被回收”和“判定失败放弃重派”。
   */
  end?: "done" | "canceled" | "failed" | "judging" | "retry";
  // 结局说明：失败与等待重派的理由。取消不填，操作人已由 by 表达。
  end_reason?: string;
  settled?: boolean;
  queued_reason?: string;
  model: string;
  worker: string;
  last_at: string;
  last_role: ThreadRole | "";
  last: string;
  unread: number;
  held: boolean;
  // 人工提问挂起期间保留并发槽；看板并行数需要将其与存活进程一并计入。
  slot_held?: boolean;
  // waiting：等待用户答复；answering：答复已提交，监工正在判定落地方式。
  ask_state?: "waiting" | "answering";
  started_at?: string;
  heartbeat_age_sec?: number;
  alive?: boolean;
  log_idle_sec?: number;
  doing?: WorkerDoing;
  // 监工正在判定该派单时的实时过程；有值时前端显示跳动的过程气泡，优先级高于静态“待裁决”。
  judge?: ThreadJudgeView;
  stuck?: WorkerStuckState;
  promoted_at?: string;
  urgent?: boolean;
  yielded_at?: string;
  yielded_by?: string;
  dispatch: string;
  workers?: string[];
  dispatches?: string[];
  // 每次派发的结局，按派发序排列；最后一次是当前这一次。无派单的行不带该字段。
  attempts?: ThreadAttempt[];
  title: string;
  parent?: string;
  parent_reason?: string;
  // 等所有派单的 "*" 按空串处理。
  stuck_on: string;
  stuck_on_no: string;
  /**
   * 等 `"*"` 屏障时还有几个任务未到终态。
   *
   * 屏障无具名卡点，`stuck_on` 只能留空；队列行与“立即执行”的确认文案均靠这份计数
   * 说清“排在 N 个任务之后”，否则这一行只会显示“排队”，显示为随时可运行。
   */
  stuck_barrier?: { alive: number; running: number; queued: number } | undefined;
  /**
   * 卡点是组时，组内首个未完成成员的任务号（裸号）。
   *
   * 只作附注：卡点本身是组号，成员号写成卡点会让人以为只差这一个派单。
   */
  stuck_member_no?: string;
  /**
   * 同一批未完成的散列派单前置总数（含 `stuck_on_no` 指向的首个）。
   *
   * 仅多个派单前置时下发；单前置、组前置与 `"*"` 屏障不下发，界面沿用“等待 #N”、
   * “等待 #G（#m 未完成）”与“等待其余 N 个任务”。
   */
  stuck_wait_count?: number;
  output_bytes: number;
  duration_sec: number;
  spawn_count: number;
  // 与 /api/metrics 的 threads[].usage 由同一函数计算；无数值时 reported=false、数值为 null。
  usage: UsageFigures;
}


/**
 * 显示后需要能引用的裁决类事件：对申报的正式答复与流程结论。进程启停、心跳这类
 * 状态播报不在其中，此类消息无可引用的内容。两条消息流共用这份清单。
 */
export const REFUNDABLE_EVENTS = new Set([
  "mq_triage",
  "dispatch_done",
  "dispatch_failed",
  "dispatch_canceled",
  "dispatch_closed",
  "dispatch_retry",
  "dispatch_orphan",
  "dispatch_reaped",
  "stuck_detected",
  "stuck_cleared",
  "stuck_killed",
  "stuck_guidance_delivered",
  "supervisor_advance",
  "supervisor_done",
  // 上下文重载只留这一条：压缩与否写在折叠前后的字数里，气泡上的“压缩中”只在一瞬间。
  "supervisor_reload",
]);


export const FEED_EVENTS = new Set(["dispatch_open",
  "dispatch_done",
  "dispatch_failed",
  "dispatch_canceled",
  "dispatch_closed",
  "dispatch_wake",
  "dispatch_orphan",
  "dispatch_reaped",
  "dispatch_auth_blocked",
  "dispatch_model_blocked",
  "dispatch_reported_stale",
  "dispatch_failure_diagnosed",
  "dispatch_cascade_diagnosed",
  "dispatch_retry",
  "worker_start",
  "worker_gone",
  "worker_launch_failed",
  "stuck_detected",
  "stuck_guidance_delivered",
  "stuck_killed",
  "stuck_cleared",
  "supervisor_advance",
  "supervisor_done",
  // 上下文重载只留这一条：压缩与否写在折叠前后的字数里，气泡上的“压缩中”只在一瞬间。
  "supervisor_reload",
  "hook_error",
]);


export type {BoardDiagnosis} from "./DiagnosisService";

export class MessageSnapshotService {
  private static instance: MessageSnapshotService | null = null;

  static of(): MessageSnapshotService {
    return (MessageSnapshotService.instance ??= new MessageSnapshotService());
  }

  // 永不返回分片 id 作为标题：标题链见 `DispatchTitleRules.titleOf`。
  dispatchTitle(d: Dispatch): string {
    const v = (d as unknown as Record<string, unknown>).title;
    return DispatchTitleRules.of().titleOf({
      title: typeof v === "string" ? v : "",
      shard: d.shard,
      acceptance: d.acceptance,
      action: d.action,
    });
  }

  // 结构指纹只用于 /api/tasks 的 rev 字段。
  signature(root: string): string {
    // 走统一入口取绝对路径：目录重排后运行态在 runtime/，记录在 ledger/，不再按相对名拼。
    const parts = [runtimeLoc.state(root), runtimeLoc.supervisor(root), inboxLoc.dispatch(root)];
    let s = "";
    for (const file of parts) {
      try {
        s += `${file}:${FsCacheUtils.of().statCached(file)?.mtimeMs ?? "-"};`;
      } catch {
        s += `${file}:-;`;
      }
    }
    for (const w of WorkersModel.of().listWorkers(root)) {
      s += `${w.id}:${w.status}:${w.heartbeat_ts};`;
    }
    return s;
  }

  ageSec(ts: unknown): number {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return -1;
    return Math.max(0, Math.round(Date.now() / 1000 - n));
  }

  readTailText(file: string): string {
    return TailUtils.of().tailBytes(file, LIMITS.diagnoseLogBytes);
  }

  // 返回空串表示事件未含可读正文，调用方整条跳过。
  // 记录里可能夹着原始输出的字段：判定与重试理由由模型或子进程产出，容易将 stderr、PID、退出码、
  // JSON 片段整段复制进来。界面只留能判断下一步的那一句：取首行、去掉技术片段、超出上限截断。
  brief(value: unknown, max = 120): string {
    let t = String(value ?? "").split(/\r?\n/)[0] ?? "";
    t = t.replace(/\{[\s\S]*$/, "").replace(/\s+(PID|PPID|Stderr|Exit Code|rawResponse)\s*[=:][\s\S]*$/i, "");
    t = t.replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
  }

  /**
   * 事件的一句话说明。
   *
   * `customPolicy` 为 false 表示当前是引擎默认守卫：作废、跳步、门槛这类
   * 守卫过程对用户无含义，改为中性陈述，或不在面板显示。
   * 默认按 true 处理，历史记录与只读视图保持原样。
   */
  describeEvent(
    e: Record<string, unknown>,
    opts: { customPolicy?: boolean } = {},
  ): string {
    const name = String(e.event ?? e.kind ?? "");
    const d = String(e.dispatch ?? "");
    const shard = DispatchTitleRules.of().shardTitle(e.shard);
    const shardOf = (value: unknown): string => {
      const raw = String(value ?? "");
      if (!raw) return "";
      return DispatchTitleRules.of().shardTitle(raw) || "指定分片";
    };
    switch (name) {
      case "dispatch_open":
        /*
         * 不写任务树坐标：派单分别交由各自的进程执行，其在树中的位置对读者与执行方均无可执行含义，
         * 写出来只会被复述进申报（“第一层第二个节点：…”），读者还需回查任务树。
         */
        return `派发任务 ${d}${shard ? `（${shard}）` : ""}：${String(e.action ?? "")}`;
      case "dispatch_done":
        return `回报完成 ${d}：${MessageSnapshotService.of().brief(e.note) || "（无说明）"}`;
      case "dispatch_failed":
        return `回报失败 ${d}：${MessageSnapshotService.of().brief(e.note) || "（无说明）"}`;
      case "dispatch_canceled":
      // 旧记录写的是 dispatch_closed，读取时输出同一文案。
      case "dispatch_closed":
        return `取消 ${d}（原状态 ${zh.status(e.from) || "未知状态"}${e.worker ? "，执行中" : "，排队中"}${e.killed ? "，进程已结束" : ""}，操作者：${e.by === "user" ? "用户" : "监工"}）：${String(e.reason ?? "")}`;
      case "dispatch_wake":
        return e.step_gate_at
          ? `单步放行 ${d}（全局调度保持暂停，仅运行当前派单）`
          : `消息唤醒 ${d}（原状态 ${zh.status(e.from) || "未知状态"}）`;
      case "dispatch_retry": {
        const attempt = Number(e.attempt) || 1;
        const failed = Number(e.previous_failures) || 0;
        return `重派任务 ${d}（第 ${attempt} 次${failed > 0 ? `，累计失败 ${failed} 次` : ""}）`;
      }
      case "dispatch_orphan":
        return `派单 ${d} 判定失败，重新派发（进程状态：${zh.status(e.worker_status) || "未知状态"}）`;
      case "worker_start": {
        const host = String(e.host ?? "");
        return `开始执行 ${d}${host ? `（${host}）` : ""}`;
      }
      case "worker_gone":
        return `执行进程${d ? `（${d}）` : ""} ${e.stale ? "心跳超时" : "已退出"}，回收`;
      case "worker_stopped":
        return `执行进程被用户中断${e.killed ? "（已发送终止信号）" : ""}${d ? `，${d} 已取消` : ""}`;
      case "worker_launch_failed":
        return `进程启动失败：${MessageSnapshotService.of().brief(e.error)}`;
      case "dispatch_superseded":
        return `派单 ${d} 已取消：不属于当前编排`;
      case "dispatch_reaped": {
        // 回收仅表示进程已退出，结局依据裁决判定：放弃重派的派单写“等待重派”会与记录中的 give_up 不一致。
        // 旧事件未带裁决时不做推断，只写“已按失败结束”，由随后的 failure 消息给出结论。
        const verdict = String(e.verdict ?? "");
        const tail = verdict === "give_up" ? "，不再重派" : verdict ? "，等待重派" : "";
        return `回收执行进程：${d} 已按失败结束${tail}（退出码 ${String(e.exit_code ?? "?")}）${
          String(e.reason ?? "").trim() ? `｜${String(e.reason).slice(0, 80)}` : ""
        }`;
      }
      // 退回是这一轮循环做的动作，只在这里说一次：写入派单的 note 会随派单进入下一轮，
      // 再叠加“待裁决”就成了“待裁决（上报后长时间无人裁决，退回排队）”。
      case "dispatch_reported_stale": {
        const n = Number(e.sweeps ?? 0);
        return `上报后长时间无裁决${n > 0 ? `（第 ${n} 次退回）` : ""}：派单 ${d} 已退回队列等待重派。`;
      }
      case "supervisor_reload": {
        /*
         * 重载会替换会话上下文，需要提示“较早的内容已被折叠”。
         * 折叠前后字数是最直接的证据；三类去向分别有多少条也要写明，否则复盘时无法区分
         * 是“未执行”还是“已执行但被折叠”。
         */
        const before = Number(e.before_chars ?? 0);
        const after = Number(e.after_chars ?? 0);
        const gen = Number(e.gen ?? 0);
        const trig = String(e.trigger ?? "");
        const word = trig ? `（${trig}）` : "";
        const moved = [
          Number(e.skip ?? 0) ? `跳过 ${Number(e.skip)}` : "",
          Number(e.reverify ?? 0) ? `待复验 ${Number(e.reverify)}` : "",
          Number(e.pending ?? 0) ? `继续 ${Number(e.pending)}` : "",
        ].filter(Boolean).join("、");
        return `上下文重载第 ${gen} 代${word}：折叠 ${before} → ${after} 字${moved ? `，${moved}` : ""}。`;
      }
      case "dispatch_auth_blocked": {
        const why = MessageSnapshotService.of().brief(e.reason);
        return `登录态不可用${why ? `（${why}）` : ""}：派单 ${d} 判定失败，不再自动重派。在宿主上重新登录后再派单。`;
      }
      case "dispatch_model_blocked": {
        // 宿主将模型解析为另一身份时，主句使用固定的调度失败提示，请求值与实际值单独成句。
        const requested = String(e.requested ?? "");
        const actual = String(e.actual ?? "");
        const detail =
          requested || actual
            ? `请求模型“${requested || "未知"}”，宿主实际使用“${actual || "未知"}”；`
            : "";
        return `所选模型调度失败，请检查或更换模型。${detail}派单 ${d} 已判定失败，不再自动重派。`;
      }
      case "dispatch_failure_diagnosed":
      case "dispatch_cascade_diagnosed":
        return `${d ? `派单 ${d} ` : ""}失败原因：${String(e.cause ?? "未识别")}${
          String(e.summary ?? "").trim() ? `｜${String(e.summary).slice(0, 80)}` : ""
        }`;
      case "worker_reaped":
        return `执行进程已回收${d ? `（${d}）` : ""}`;
      case "worker_killed":
        return `中断执行进程${d ? `（${d}）` : ""}：${String(e.how ?? "收到结束信号")}${e.confirmed === false ? "，未确认" : ""}`;
      case "model_fallback":
        return `模型 ${String(e.from_model ?? "")} 启动失败，回退到 ${String(e.to_model ?? "")}`;
      case "takeover":
        return `转入人工接管：${String(e.shard ?? "*") === "*" ? "整个任务根" : shardOf(e.shard)}（${String(e.reason ?? "")}）`;
      case "release":
        return `交还监工：${String(e.shard ?? "") === "*" ? "整个任务根" : shardOf(e.shard)}，恢复自动裁定`;
      case "direct_inject":
        return `用户插话已登记（${shardOf(e.shard) || "等待归属"}）：${String(e.text ?? "")}`;
      case "direct_deliver":
        /*
         * 未开监工介入时的普通对话，投递结果由消息旁的“已送达”标签表达，这里不再单列一条
         * 记录：同一条消息出现两处答复，会使人误以为监工参与过这条对话。
         */
        return "";
      case "supervisor_done":
        return "任务完成";
      case "hook_error":
        return `钩子异常：${String(e.error ?? "")}`;
      case "dispatch_merged": {
        const into = String(e.into ?? d ?? "");
        const tag = String(e.tag ?? "");
        const text = String(e.text ?? "").trim();
        return [
          `同一批次的派单合并到 ${into}${tag ? `（批次 ${tag}）` : ""}`,
          text ? `：${text}` : "",
        ].join("");
      }
      case "directive_amended": {
        const text = String(e.text ?? "").trim();
        return `派单 ${d} 追加内容${text ? `：${text}` : "（未给出正文）"}`;
      }
      case "retry_allowed":
      case "retry_refused": {
        const verdict = name === "retry_allowed" ? "可以再试" : "不再重试";
        const why = MessageSnapshotService.of().brief(e.why);
        const attempts = Number(e.attempts);
        return `重试判定：${verdict}（第 ${Number.isFinite(attempts) ? attempts : "?"} 次失败）${why ? `：${why}` : ""}`;
      }
      case "stuck_detected": {
        const label = String(e.label ?? "卡点");
        const why = MessageSnapshotService.of().brief(e.why);
        const worker = String(e.worker ?? "");
        return `派单 ${d} 判为${label}${worker ? `（${worker}）` : ""}${why ? `：${why}` : ""}`;
      }
      case "stuck_guidance_delivered": {
        const label = String(e.label ?? "卡点");
        return `派单 ${d} 的${label}指导已送达工作进程`;
      }
      case "stuck_killed": {
        const label = String(e.label ?? "卡点");
        const attempts = Number(e.attempts);
        return `派单 ${d} 判卡死（${label}）：同类指导 ${Number.isFinite(attempts) ? attempts : "两"} 次未生效，已停进程并重开`;
      }
      case "stuck_cleared": {
        const label = String(e.label ?? "卡点");
        return `派单 ${d} 已恢复推进（${label}解除）`;
      }
      case "attachment_unbound": {
        const n = Number(e.count);
        return `这条追加含 ${Number.isFinite(n) && n > 0 ? n : "几"} 张图，但无归属，未带入派单：${String(e.text ?? "")}`;
      }
      default: {
        // 只用记录自带文本，事件名与默认标签均不作正文；无可读文本返回空串。
        return String(e.text ?? e.why ?? e.reason ?? e.note ?? "").trim();
      }
    }
  }

  // 文件缺失按空值处理；单条脏记录不影响整体投影。
  // 面板上的工作进程：只取最后 N 条，成本与存活状态就地算。
  private boardWorkersOf(
    allWorkers: WorkerRecord[],
    allDispatches: Dispatch[],
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]>,
  ): BoardWorker[] {
    return allWorkers.slice(-LIMITS.snapshotWorkerLimit).map((w: WorkerRecord) => {
      const cost = StatsService.of().workerCost(w, allDispatches);
      return {
        id: w.id,
        status: w.status,
        host: w.host,
        pid: w.pid,
        dispatch: w.dispatch,
        mode: w.mode ?? "background",
        heartbeat_at: w.heartbeat_at,
        heartbeat_age_sec: MessageSnapshotService.of().ageSec(w.heartbeat_ts),
        log_idle_sec: w.log ? Math.round(WorkerLivenessUsecase.of().logIdleSec(w.log)) : -1,
        alive:
          w.mode === "visible"
            ? true
            : WorkerLivenessUsecase.of().probe(w, {
              heartbeatSec: capitalist?.worker_timeout_sec ?? 900,
              logStallSec: capitalist?.stuck_sec ?? SUPERVISOR_LIMITS.defaultLogStallSec,
            }).alive,
        ...(w.stuck ? {stuck: w.stuck} : {}),
        credential: w.credential ?? "",
        note: w.exit_code === undefined ? "" : `exit ${w.exit_code}`,
        output_bytes: cost.output_bytes,
        duration_sec: cost.duration_sec,
        spawn_count: cost.spawn_count,
      };
    });
  }

  // 面板上的派单：取最后 N 条后倒序（最新的在前）。
  private boardDispatchesOf(allDispatches: Dispatch[]): BoardDispatch[] {
    return allDispatches
      .slice(-LIMITS.snapshotDispatchLimit)
      .reverse()
      .map((d: Dispatch) => ({
        id: d.id,
        status: d.status,
        shard: d.shard ?? "",
        title: MessageSnapshotService.of().dispatchTitle(d),
        action: TextUtils.clipText(d.action, LIMITS.actionPreviewChars),
        worker: d.worker ?? "",
        note: TextUtils.clipText(d.note ?? "", LIMITS.notePreviewChars),
        at: d.at,
        done_at: d.done_at ?? "",
      }));
  }

  // 待答问题：畸形记录（缺 id、空 text、status 越界）不显示在面板；等监工受理的问题也不显示。
  private openAsksOf(root: string): BoardAsk[] {
    return InboxService.of().userAsks(root).map((q) => ({
      text: String(q.text ?? ""),
      at: String(q.at ?? ""),
      status: String(q.status ?? ""),
    }));
  }

  /*
   * 取尾部事件直到筛出足够的关注项：空转流水多时，512 KB 窗口里可能一条关注事件都没有，
   * 面板会显示“最近没有事件”。窗口按四倍扩到 2 MB 为止，再远的历史不回溯。
   */
  private feedTailOf(root: string, minRows: number): Array<Record<string, unknown>> {
    const file = SourcesService.of().eventsFile(root);
    let rows: Array<Record<string, unknown>> = [];
    for (let window = 512_000; ; window *= 4) {
      rows = MessageLogsService.of().readJsonlFromTail(file, window);
      const hit = rows.filter((e) => FEED_EVENTS.has(String(e.event ?? e.kind ?? ""))).length;
      if (hit >= minRows || window >= 2_000_000) return rows;
    }
  }

  // 事件窗口需容纳 tool 事件，否则派单与回报事件会被挤出尾部窗口。
  private feedOf(root: string, state: TaskState | null, ledgerOnly: boolean): BoardEvent[] {
    // 默认守卫下，守卫过程按中性说法显示。
    const customPolicy = CustomPolicyRules.of().hasCustomPolicy(state?.policy);
    return this.feedTailOf(root, LIMITS.feedLimit)
      .filter((e) => FEED_EVENTS.has(String(e.event ?? e.kind ?? "")))
      // 静默事件（沿用原会话的退出、唤醒与启动）不进入看板动态流，恢复过程对用户不可见。
      .filter((e) => e.silent !== true)
      .filter((e) => !(ledgerOnly && String(e.event ?? e.kind ?? "") === "supervisor_done"))
      .slice(-LIMITS.feedLimit)
      .reverse()
      .map((e) => ({
        at: String(e.at ?? ""),
        event: String(e.event ?? e.kind ?? ""),
        text: TextUtils.clipText(MessageSnapshotService.of().describeEvent(e, {customPolicy}), LIMITS.feedTextChars),
      }));
  }

  // 最后一条工作日志的尾部（stdout 与 stderr 拼在一起），供诊断判断卡点位置。
  private lastLogTailOf(allWorkers: WorkerRecord[]): string {
    const lastWorker = allWorkers[allWorkers.length - 1];
    return lastWorker?.log
      ? `${MessageSnapshotService.of().readTailText(lastWorker.log)}\n${MessageSnapshotService.of().readTailText(`${lastWorker.log}.err`)}`.trim()
      : "";
  }

  // 顶栏的监工块；无监工记录时为 null。
  private supervisorBlockOf(
    root: string,
    capitalist: ReturnType<SupervisorRecordModel["loadSupervisor"]>,
    nowSec: number,
  ): BoardSnapshot["supervisor"] {
    if (!capitalist) return null;
    return {
      pid: capitalist.pid,
      status: capitalist.status,
      alive: SupervisorRecordModel.of().isSupervisorAlive(root, nowSec),
      ticks: capitalist.ticks,
      heartbeat_age_sec: MessageSnapshotService.of().ageSec(capitalist.heartbeat_ts),
      worker_host: capitalist.worker_host,
      /*
       * 宿主 id 用于逻辑判断，标签用于顶栏显示。
       * worker_host 记的是 `worker.key`，与实现 id（含曾用名）不一定同名，
       * 因此先按 id 查，再按 worker key 查；均未查到时留空，前端改用 id 显示。
       */
      worker_host_label: String(
        (
          AgentRegistry.of().byId(capitalist.worker_host) ??
          AgentRegistry.of().workerHosts().find((i) => i.worker?.key === capitalist.worker_host)
        )?.label ?? "",
      ).trim(),
      max_workers: capitalist.max_workers,
      note: capitalist.note ?? "",
    };
  }

  buildSnapshot(root: string): BoardSnapshot {
    const state = TaskStateModel.of().load(root);
    const capitalist = SupervisorRecordModel.of().loadSupervisor(root);
    const nowSec = Date.now() / 1000;
    const allWorkers = WorkersModel.of().listWorkers(root);
    const allDispatches = DispatchReadsModel.of().readDispatches(root);
    const workers = MessageSnapshotService.of().boardWorkersOf(allWorkers, allDispatches, capitalist);
    const dispatches = MessageSnapshotService.of().boardDispatchesOf(allDispatches);
    const asks = MessageSnapshotService.of().openAsksOf(root);
    const feed = MessageSnapshotService.of().feedOf(root, state, MessageSnapshotService.of().ledgerOnlyRoot(root));
    const active = DispatchReadsModel.of().activeDispatch(root);
    const blockers = Array.isArray(state?.blockers)
      ? state?.blockers.map((b) => String((b as { reason?: unknown }).reason ?? ""))
      : [];

    return {
      root,
      at: new Date().toISOString(),
      target: state?.target ?? "",
      policy: state?.policy ?? "",
      next_action: state?.next_action ?? "",
      blockers,
      diagnosis: DiagnosisService.of().diagnose({
        hasState: Boolean(state),
        supervisor: capitalist,
        alive: capitalist ? SupervisorRecordModel.of().isSupervisorAlive(root, nowSec) : false,
        workers,
        dispatches,
        blockers: Array.isArray(state?.blockers) ? state?.blockers.length : 0,
        blockerReasons: blockers,
        hasActive: Boolean(active),
        lastLogTail: MessageSnapshotService.of().lastLogTailOf(allWorkers),
      }),
      supervisor: MessageSnapshotService.of().supervisorBlockOf(root, capitalist, nowSec),
      workers,
      workers_total: allWorkers.length,
      dispatches,
      asks,
      feed,
    };
  }

  buildFeed(root: string, limit = 40): BoardEvent[] {
    const n = Math.max(1, Math.min(Math.floor(limit) || 40, 200));
    const ledgerOnly = MessageSnapshotService.of().ledgerOnlyRoot(root);
    const customPolicy = CustomPolicyRules.of().hasCustomPolicy(TaskStateModel.of().load(root)?.policy);
    return this.feedTailOf(root, n)
      .filter((e) => FEED_EVENTS.has(String(e.event ?? e.kind ?? "")))
      // 与 feedOf 口径一致：静默的进程调度事件不出现在动态流中。
      .filter((e) => e.silent !== true)
      .filter((e) => !(ledgerOnly && String(e.event ?? e.kind ?? "") === "supervisor_done"))
      .slice(-n)
      .reverse()
      .map((e) => ({
        at: String(e.at ?? ""),
        event: String(e.event ?? e.kind ?? ""),
        text: TextUtils.clipText(MessageSnapshotService.of().describeEvent(e, {customPolicy}), LIMITS.feedTextChars),
      }));
  }

  rootFromUrl(url: string, fallback: string): string {
    const q = url.indexOf("?");
    if (q < 0) return fallback;
    const want = new URLSearchParams(url.slice(q + 1)).get("root");
    if (!want) return fallback;
    const abs = resolve(want);
    return SourcesService.of().listTaskRoots(fallback).includes(abs) ? abs : fallback;
  }

  // 是否只有内置默认守卫：默认守卫的内容通用，界面按中性说法显示，不展开细节。
  ledgerOnlyRoot(root: string): boolean {
    return !CustomPolicyRules.of().hasCustomPolicy(TaskStateModel.of().load(root)?.policy);
  }
}

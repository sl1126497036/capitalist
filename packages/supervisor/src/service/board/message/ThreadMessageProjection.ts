/**
 * 一条会话的消息投影：将派单、指令、事件与工作进程输出整理为有序消息。
 *
 * 投影顺序即构造顺序，最后由 {@link finalize} 按时间与正文重排；
 * 各分支只负责将自身的记录转成消息，不处理编号与去重。
 */

import {LogChunkService} from "./LogChunkService";
import {MessageSnapshotService, ThreadMessage} from "./MessageSnapshotService";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {DIRECTIVE_OUTCOME, Directive, DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {MsgIdModel} from "../../../model/message/MsgIdModel";
import {MqModel} from "../../../model/dispatch/MqModel";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {TasksModel} from "../../../model/record/TasksModel";
import {WORKER_STATUS, WorkerRecord} from "../../../model/record/WorkersModel";
import {Dispatch} from "../../../model/record/DispatchReadsModel";
import {MessageLogsService, LIMITS as LOGS_LIMITS} from "./MessageLogsService";
import {MessageRenderService} from "./MessageRenderService";
import {MessageIncrementRules} from "./MessageIncrementRules";
import type {WorkerLogResult, WorkerLogStep} from "../../worker/WorkerLogService";
import {SourcesService, LIMITS as SOURCES_LIMITS} from "./SourcesService";
import {ThreadStateService} from "../thread/ThreadStateService";
import {RELAY_PREFIX} from "../../context/TermsService";
import {RoundScopeUsecase} from "../../../domain/worker/RoundScopeUsecase";
import {IdentityService, PROC_SEGMENTS, type ProcNoScope, type ProcSegment} from "./IdentityService";
import {statSync} from "node:fs";

/*
 * 验收面板的取材上限。判据原文与单条插话按字符截断，条数只取最近的几条：
 * 面板用于复核，不做插话全文的备份，完整正文在同一条会话的消息里。
 */
const ACCEPT_LIMITS = Object.freeze({
  acceptanceChars: 300,
  directiveChars: 120,
  directiveRows: 6,
});

// 工具结果在消息流里只作展开查看，超出部分截断；完整原文仍在工作进程日志里。
const RESULT_DISPLAY_CHARS = 2_000;

// 一条会话取数所需的共享上下文，由 MessageStreamService 组装一次给多条会话复用。
export interface ThreadContext {
  // 任务根：投影按会话读取折叠记录时传入。
  root: string;
  dispatches: Dispatch[];
  workers: WorkerRecord[];
  directives: Directive[];
  /*
   * 批次动作：键为 `批次|序号`，值是监工指令卡上写下的动作。
   * 早期插话记录没有 `action` 字段，按批次回查同一批指令卡补上，界面才不会将这类记录视为无动作的插话。
   */
  batchActions: Map<string, string>;
  /*
   * 事件按归属键取行，不整表载入：记录是全局追加文件，整段读进内存既受窗口限制
   * 又会随历史增长变慢。取到哪条由投影决定，交给记录索引按需读回。
   */
  eventsByDispatch: EventLookup;
  eventsByWorker: EventLookup;
  // 事件记录的 text 只留前 400 字，任务面板按申报 id 回查原文显示。
  mqById: Map<string, Record<string, unknown>>;
  triaged: Set<string>;
  // 派单 id 到任务编号只读一次编号表，与守卫同源。
  nos: Map<string, string>;
  // 用户是否自己写了守卫；默认守卫下不描述守卫过程。
  customPolicy: boolean;
}

// 事件查找：按派单 id 或进程 id 取对应归属下的全部事件，按记录顺序。
export interface EventLookup {
  get(key: string): Array<Record<string, unknown>>;
}

export interface ThreadMessageOptions {
  limit?: number;
  since?: number;
  logTailBytes?: number;
}

// 插话记录的一条记录。
type DirectiveRecord = ThreadContext["directives"][number];

/*
 * 批次键：`批次|序号`。
 *
 * 同一处追加在监工指令卡与下发给工作进程的插话上是同一组批次字段；
 * 早期插话没写动作，按该键回查指令卡。缺批次或序号时返回空串，不猜。
 */
export const batchKeyOf = (r: { batch_id?: unknown; batch_seq?: unknown }): string => {
  const batch = String(r.batch_id ?? "").trim();
  const seq = Number(r.batch_seq ?? 0);
  return batch && Number.isFinite(seq) && seq > 0 ? `${batch}|${Math.trunc(seq)}` : "";
};

// 同一次追加的匹配键，由目标派单和批次键组成。结构记录与插话气泡来自同一次追加，且都携带
// 目标派单和批次，可直接按键匹配，无需比较正文；缺少目标派单时返回空串，由调用方改用正文匹配。
export const amendKeyOf = (target: unknown, batchId: unknown, batchSeq: unknown): string => {
  const t = String(target ?? "").trim();
  if (!t) return "";
  return `${t}|${batchKeyOf({batch_id: batchId, batch_seq: batchSeq})}`;
};

// 工作进程视图块：占位说明、工具行、思考、输出与引擎记录共用的时间轴。
interface WorkerView {
  worker: WorkerRecord;
  events: ReturnType<MessageLogsService["readWorkerEvents"]>;
  lines: string[];
  // 过程信息归属的任务号：派单号与进程号都以任务号起头。
  taskNo: string;
  // 纯文本日志共用的过程号。日志没有事件边界，无法逐段取时刻，整段取进程起点一个号。
  procNo: string;
  t0: number;
  t1: number;
  span: number;
}

export class ThreadMessageProjection {
  private readonly ctx: ThreadContext;
  // 调用方传入的会话 id（保留原始大小写）。
  private readonly threadId: string;
  // 小写后的会话键，用于与进程键比对。
  private readonly wantKey: string;
  private readonly shard: string;
  // 消息上标注的会话：会话 id 为空时退回进程 id，再退回 `shard:<分片>`。
  private readonly tid: string;
  private readonly worker: WorkerRecord | undefined;
  private readonly nextMsgId: ReturnType<MsgIdModel["msgIdScope"]>;
  private readonly nextProcNo: ProcNoScope;
  private readonly opts: ThreadMessageOptions;
  private readonly msgs: ThreadMessage[] = [];
  // 过程块的块键分配：`过程号 + 段` 已用到的序号。块键必须是出现序而不是内容指纹，
  // 否则记录一增长，同一块就换号重新显示。
  private readonly segSeq = new Map<string, number>();
  // 有流式步骤的进程：工具行已按日志步骤显示，记录中的 tool 事件不再重复。
  private readonly streamToolsWorkers = new Set<string>();
  // 本会话待展示的追加要求：分别保存匹配键和正文键，用于结构记录去重。
  private readonly amendCards = new Set<string>();
  private readonly amendBodies: string[] = [];

  /**
   * 选出会话对应的进程。依次按进程 id、会话键、派生链尾号、同分片最近进程匹配。
   * threadId 本身就是进程 id 时，后面的键查找自然为空，不必先判断类型。
   */
  constructor(ctx: ThreadContext, threadId: string, shard: string, opts: ThreadMessageOptions = {}) {
    this.ctx = ctx;
    this.threadId = threadId;
    this.opts = opts;
    this.wantKey = threadId.trim().toLowerCase();
    const {shard: s, lineageTail} = ThreadStateService.of().parseThreadKey(
      threadId,
      shard,
      ctx.workers.map((w) => String(w.shard ?? "")),
    );
    this.shard = s;
    this.worker = this.pickWorker(s, lineageTail);
    this.tid = threadId || this.worker?.id || (s ? `shard:${s}` : "");
    this.nextMsgId = MsgIdModel.of().msgIdScope();
    this.nextProcNo = IdentityService.of().procNoScope();
  }

  /** 投影出这条会话的消息，按时间重排后交给出口改写。 */
  build(): { messages: ThreadMessage[]; total: number; next_since: number; live: boolean } {
    const rounds = RoundScopeUsecase.of();
    const lane = rounds.laneDispatches(this.ctx.dispatches, this.threadId, this.shard, this.ctx.workers);
    this.taskNo = rounds.taskNo(lane, this.worker);
    const related = new Set(lane.map((d) => String(d.id ?? "")));
    // 先收集待展示的追加要求；事件卡去重依赖该集合，收集顺序与卡片推送顺序无关。
    this.collectAmendCards();
    this.pushDispatchCards(related);
    this.pushSupersedeNotices(related);
    this.pushWorkerViewCards(related);
    this.pushEventCards(related);
    this.pushDirectiveCards();
    this.pushCompactedCards(lane);
    this.attachReceipts();
    return ThreadMessageProjection.finalize(this.ctx, this.msgs, this.opts, this.workerLive);
  }

  // 是否有工作进程仍在输出日志：运行中进程的尾部片段随增量重发，正文逐行增长。
  private workerLive = false;

  // 本会话所属的任务号，供事件与压缩记录标注归属。
  private taskNo = "";

  private pickWorker(shard: string, lineageTail: string | undefined): WorkerRecord | undefined {
    const workers = this.ctx.workers;
    const byKey = [...workers]
      .filter((w) => this.workerKey(w) === this.wantKey)
      .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
    const sameLineage = lineageTail
      ? [...workers]
        .filter((w) => {
          if (String(w.shard ?? "").trim()) return false;
          const d = w.dispatch ? this.ctx.dispatches.find((x) => x.id === w.dispatch) : undefined;
          const lin = String((d as { lineage?: string } | undefined)?.lineage ?? "");
          // 精确比尾号，不用 endsWith。
          return lin !== "" && lin.slice(-6) === lineageTail;
        })
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0]
      : undefined;
    return (
      workers.find((w) => w.id === this.threadId) ??
      byKey ??
      sameLineage ??
      (shard
        ? [...workers]
          .filter((w) => String(w.shard ?? "").toLowerCase() === shard.toLowerCase())
          .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0]
        : undefined)
    );
  }

  // 进程所属会话键：与会话创建处使用同一份实现（laneKeyOf），不另算一份。
  private workerKey(w: WorkerRecord): string {
    const d = w.dispatch ? this.ctx.dispatches.find((x) => x.id === w.dispatch) : undefined;
    return DirectiveRefRules.of().laneKeyOf({
      shard: w.shard,
      lineage: String((d as { lineage?: string } | undefined)?.lineage ?? "")
    });
  }

  private dispatchKey(d: Dispatch): string {
    return DirectiveRefRules.of().laneKeyOf({
      shard: d.shard,
      lineage: String((d as { lineage?: string }).lineage ?? "")
    });
  }

  // 本会话的进程：按所属派单归拢，按启动时间升序，与消息流的时间顺序一致。
  private roundWorkers(related: ReadonlySet<string>): WorkerRecord[] {
    return RoundScopeUsecase.of().workers(this.ctx.workers, related);
  }

  // 派单卡：一个派单一条。
  private pushDispatchCards(related: Set<string>): void {
    for (const d of this.ctx.dispatches) {
      if (!related.has(d.id)) continue;
      const dur = d.done_at ? Math.max(0, SourcesService.of().atTs(d.done_at) - SourcesService.of().atTs(d.at)) : undefined;
      const displayAction = DirectivesModel.of().displayAction(String(d.action ?? ""));
      const dAtts = SourcesService.of().attachmentsOf({atts: d.atts, text: displayAction});
      const dNo = this.ctx.nos.get(d.id) ?? "";
      /*
       * 验收面板的取材：判据原文与尚未给出结论的插话，均随派单卡下发，
       * 前端不再从正文解析编号条目，也不读 `/api/state` 里的检查项。
       */
      const acceptance = TextUtils.oneLine(String(d.acceptance ?? ""), ACCEPT_LIMITS.acceptanceChars, {ellipsis: "free"});
      // 派单终结后，未给结论的插话无法再由该派单给出结论，故不再作为待落实项展示于验收面板。
      const openDirectives = DispatchStatusModel.of().isTerminal(String(d.status ?? ""))
        ? []
        : DirectivesModel.of()
          .directivesOfDispatch(this.ctx.directives, d)
          .filter((r) => DirectiveRefRules.of().requiresOutcome(r) && DirectiveRefRules.of().isDirectiveOpen(r))
          .slice(-ACCEPT_LIMITS.directiveRows)
          .map((r) => ({
            ref: DirectiveRefRules.of().directiveShortRef(r),
            text: TextUtils.oneLine(
              AttachmentsRules.of().stripAttachments(String(r.text ?? "")),
              ACCEPT_LIMITS.directiveChars,
              {ellipsis: "free"},
            ),
          }));
      // 派单卡的身份是派单 id（`19-1`），不是消息编号：派单 id 代表一个派单，不代表一条消息。
      // 无消息号就不提供引用与复制，由前端按 `isMsgNo` 判定，这里不伪造消息号。
      const dispatchTurn = String(d.src_msg ?? "").trim();
      this.msgs.push({
        id: String(d.id),
        ...(dispatchTurn ? {turn: dispatchTurn} : {}),
        at: d.at,
        role: "supervisor",
        kind: "dispatch",
        text: displayAction,
        tool: "",
        cmd: displayAction,
        status: d.status,
        thread: this.tid,
        ...(dNo ? {no: dNo} : {}),
        ...(dAtts.length ? {atts: dAtts} : {}),
        ...(dur !== undefined ? {duration_sec: Math.round(dur)} : {}),
        ...(acceptance ? {acceptance} : {}),
        ...(openDirectives.length ? {open_directives: openDirectives} : {}),
      });
    }
  }

  /**
   * 接替通知：原派单被重派成新派单后，在原派单的会话里留一条记录。
   * 重派出来的是新派单，不与原派单共用派生链，原派单会话看不到接手方；接替关系已写在
   * `supersedes` 上，这里按记录派生，记录改挂或归档时通知随之消失。
   */
  private pushSupersedeNotices(related: Set<string>): void {
    for (const id of related) {
      const next = this.supersederOf(id);
      if (!next) continue;
      /*
       * 过程号归属原派单：这条通知挂在被接替的会话里，读的人关心的是原派单出了什么事。
       * 时刻取接替动作发生的时间，同一原派单被接替多次时各自成一条。
       */
      const ms = Math.round(SourcesService.of().atTs(String(next.at ?? "")) * 1000);
      const procNo = this.nextProcNo(this.taskNoOfRef(id), ms);
      this.msgs.push({
        id: this.blockOf(procNo, PROC_SEGMENTS.superseded),
        view: true,
        at: String(next.at ?? ""),
        role: "supervisor",
        kind: "verdict",
        text: `当前派单已重派给 ${String(next.id)} 执行`,
        tool: "",
        cmd: "",
        // 事件名供气泡标签取词（TermsService），与真实事件同一套取值。
        status: "dispatch_superseded_by",
        event: "dispatch_superseded_by",
        thread: this.tid,
      });
    }
  }

  // 接替原派单的新派单：同一目标被接替多次时取记录里最后一条，与组判定规则一致。
  private supersederOf(id: string): Dispatch | undefined {
    let out: Dispatch | undefined;
    for (const d of this.ctx.dispatches) {
      if (String(d.supersedes ?? "") === id) out = d;
    }
    return out;
  }

  // 工作进程相关的全部视图块：同一任务各轮次的过程按时间顺序各成一段。
  private pushWorkerViewCards(related: ReadonlySet<string>): void {
    const rounds = RoundScopeUsecase.of().viewRounds(this.roundWorkers(related), this.opts.logTailBytes);
    for (const {worker, logBytes, latest} of rounds) {
      const v = this.workerView(worker, logBytes);
      if (!v) continue;
      this.pushWorkerPlaceholder(v, latest);
      if (v.events.stream) {
        // 流式日志按事件片段投影，一条一段；工具调用回到正文之间。
        this.pushWorkerSteps(v);
      } else {
        // 纯文本日志没有事件边界，沿用按行切块的既有展示；工具信息在记录事件卡里。
        this.pushThinkingBlocks(v, this.thinkSayTimes(worker, v.t0));
        this.pushOutputBlocks(v);
      }
      this.pushEngineLines(v);
    }
  }

  /**
   * 任务号：派单号（`110-1`）与进程号（`110-P1`）都以任务号起头，取首段即可，不必先分辨是哪一种。
   * 取不到时返回空串，由过程号的发号入口统一补 `S0`。
   */
  private taskNoOfRef(ref: string): string {
    return /^(\d+)-/.exec(String(ref ?? "").trim())?.[1] ?? "";
  }

  // 过程块身份：过程号定归属与时刻，块键取该过程号内同段的出现序。
  private blockOf(procNo: string, seg: ProcSegment): string {
    const key = `${procNo}\u0000${seg}`;
    const n = (this.segSeq.get(key) ?? 0) + 1;
    this.segSeq.set(key, n);
    return IdentityService.of().blockId(procNo, seg, n);
  }

  // 工作进程视图：日志解析结果加时间窗，供各类块共用。
  private workerView(worker: WorkerRecord, logBytes?: number): WorkerView | null {
    const events = MessageLogsService.of().readWorkerEvents(worker.log, logBytes);
    if (events.stream && events.steps.some((s) => s.kind === "tool")) this.streamToolsWorkers.add(worker.id);
    const lines = events.text;
    const relatedDispatch = this.ctx.dispatches.find((d) => d.id === worker.dispatch);
    const taskNo = this.taskNoOfRef(String(worker.dispatch ?? "") || String(worker.id ?? ""));
    const t0 = SourcesService.of().atTs(worker.started_at) || SourcesService.of().atTs(relatedDispatch?.at) || Date.now() / 1000;
    const logTouched = ((): number => {
      try {
        return statSync(worker.log).mtimeMs / 1000;
      } catch {
        return 0;
      }
    })();
    const t1 = relatedDispatch?.done_at
      ? SourcesService.of().atTs(relatedDispatch.done_at)
      : logTouched > 0
        ? logTouched
        : SourcesService.of().atTs(worker.heartbeat_at) || t0 + lines.length;
    return {
      worker,
      events,
      lines,
      taskNo,
      procNo: this.nextProcNo(taskNo, Math.round(t0 * 1000)),
      t0,
      t1,
      span: Math.max(t1 - t0, 1)
    };
  }

  // 日志和工具行均无内容时展示占位，说明进程仍在运行或已经结束。
  // 非最新且已结束的历史轮次不补占位，避免增加无信息量的消息。
  private pushWorkerPlaceholder(v: WorkerView, latest: boolean): void {
    if (v.lines.length > 0 || v.events.tools.length > 0 || v.events.steps.length > 0) return;
    const live = v.worker.status === WORKER_STATUS.running || v.worker.status === WORKER_STATUS.starting;
    if (!latest && !live) return;
    const idle = LogChunkService.of().logIdleSec(v.worker.log);
    const fresh = Number.isFinite(idle) && idle < LOGS_LIMITS.freshLogSec;
    this.msgs.push({
      id: this.blockOf(v.procNo, PROC_SEGMENTS.empty),
      view: true,
      at: new Date(v.t1 * 1000).toISOString(),
      role: "worker",
      kind: "tool",
      text: live
        ? fresh
          ? "进程运行中，正在输出"
          : `进程运行中，日志 ${Math.round(idle)} 秒前更新`
        : "进程已结束，无输出文本，日志仅含宿主运行记录",
      tool: "",
      cmd: "",
      status: v.worker.status,
      thread: this.tid,
      lines: 0,
    });
  }

  /**
   * 流式日志的步骤投影：正文、思考、工具各一条，按日志顺序生成。时间取事件自带时刻，
   * 缺失时以进程起点加序号作为回退；工具结果挂到调用行上。块身份在这里统一分配：同一条
   * 事件的各段共用同一个过程号，段内再按出现序编号。
   */
  private pushWorkerSteps(v: WorkerView): void {
    // 进程状态决定是否补发尾部增量：多个轮次中只要有一个进程仍在运行，就重发尾部片段。
    if (v.worker.status === WORKER_STATUS.running || v.worker.status === WORKER_STATUS.starting) this.workerLive = true;
    const results = new Map<string, WorkerLogResult>();
    for (const r of v.events.results) if (r.toolId) results.set(r.toolId, r);
    // 同一事件切出的各段时刻相同，共用一个过程号；时刻一变就换下一条过程记录。
    let procNo = "";
    let lastMs = -1;
    v.events.steps.forEach((s: WorkerLogStep, i: number) => {
      const ms = s.at > 0 ? s.at : Math.round(v.t0 * 1000) + i + 1;
      if (ms !== lastMs) {
        lastMs = ms;
        procNo = this.nextProcNo(v.taskNo, ms);
      }
      const at = new Date(ms).toISOString();
      if (s.kind === "tool") {
        this.pushStepTool(v, s, at, this.blockOf(procNo, PROC_SEGMENTS.tool), results);
      } else {
        const seg = s.kind === "text" ? PROC_SEGMENTS.output : PROC_SEGMENTS.thinking;
        this.pushStepBody(v, s, at, this.blockOf(procNo, seg));
      }
    });
  }

  // 正文与思考：同一套字段，只有类型与块身份不同。
  private pushStepBody(v: WorkerView, s: WorkerLogStep, at: string, id: string): void {
    const kind = s.kind === "text" ? "output" : "thinking";
    const body = String(s.text ?? "");
    this.msgs.push({
      id,
      view: true,
      at,
      role: "worker",
      kind,
      text: body,
      tool: "",
      cmd: "",
      status: v.worker.status,
      thread: this.tid,
      lines: body.split("\n").filter((x) => x.trim() !== "").length,
      seg: true,
    });
  }

  // 工具行走单独字段；只在有结果时标状态，避免把被拒绝或仍在执行的工具行一律标成进行中。
  private pushStepTool(v: WorkerView, s: WorkerLogStep, at: string, id: string, results: Map<string, WorkerLogResult>): void {
    const r = s.toolId ? results.get(s.toolId) : undefined;
    // 编排物料的读取结果只留在工作进程日志里，正文不进界面。
    const result = !s.internal && r ? TextUtils.clipText(r.text, RESULT_DISPLAY_CHARS) : "";
    const resultAt = r && r.at > 0 ? new Date(r.at).toISOString() : "";
    this.msgs.push({
      id,
      view: true,
      at,
      role: "worker",
      kind: "tool",
      text: s.brief || s.tool || "工具调用",
      tool: s.tool ?? "",
      cmd: s.cmd ?? "",
      status: r ? (r.ok ? "ok" : "bad") : "",
      thread: this.tid,
      ...(result
        ? {
          result,
          result_lines: r!.lines,
          ...(resultAt ? {result_at: resultAt} : {}),
          ...(r!.truncated ? {result_truncated: true} : {}),
        }
        : {}),
    });
  }

  // 插话时刻：仅匹配指向本轮派单或当前进程的插话，用于切分思考块。
  private thinkSayTimes(worker: WorkerRecord, t0: number): number[] {
    return this.ctx.directives
      .filter((d) => {
        const target = String(d.target ?? "");
        const from = String(d.thread ?? "");
        if (target) return target === String(worker.dispatch ?? "") || target === String(worker.id ?? "");
        return Boolean(from) && from === String(worker.id ?? "");
      })
      .map((d) => d.at_ts)
      .filter((t) => t > t0)
      .sort((a, b) => a - b);
  }

  // 思考按“用户插话”切块：同一次插话区间内的推理合并，越过一次插话才另起一块。
  private pushThinkingBlocks(v: WorkerView, sayTimes: number[]): void {
    if (v.events.thinking.length === 0) return;
    const blocks: { at: number; body: string[] }[] = [];
    v.events.thinking.forEach((body, i) => {
      // 思考段无时间戳，按段序号在 t0..t1 之间插值；首段晚于 t0，让“启动进程”稳定排在前。
      const at = v.t0 + (v.span * (i + 1)) / (v.events.thinking.length + 1);
      // 已经越过几次插话，就属于第几块。
      const idx = sayTimes.filter((t) => t < at).length;
      while (blocks.length <= idx) blocks.push({at, body: []});
      const block = blocks[idx]!;
      if (block.body.length === 0) block.at = at;
      block.body.push(body);
    });
    blocks.forEach((block) => {
      if (block.body.length === 0) return;
      const body = block.body.join("\n");
      // 思考块不是消息：身份由过程号加段与块序组成，界面不显示编号、不提供引用。
      // 块序由插话切分的位置决定，只随插话增加而增长；块上插值出来的 `at` 随日志长度变化，
      // 用插值时刻当身份会让同一块在每次重建时换号。
      this.msgs.push({
        id: this.blockOf(v.procNo, PROC_SEGMENTS.thinking),
        view: true,
        at: new Date(block.at * 1000).toISOString(),
        role: "worker",
        kind: "thinking",
        text: body,
        tool: "",
        cmd: "",
        status: v.worker.status,
        thread: this.tid,
        lines: body.split("\n").length,
      });
    });
  }

  // 输出块：按行切块后投影，块序即切块结果的顺序。
  private pushOutputBlocks(v: WorkerView): void {
    const chunks = LogChunkService.of().chunkWorkerLines(v.lines);
    let offset = 0;
    for (const block of chunks) {
      const at = v.t0 + (v.span * (offset + block.length)) / (v.lines.length + 1);
      // 输出块不是消息：身份由过程号加段与块序组成。块序取切块结果的位置而非块首行偏移：
      // 日志只追加不改写，前面各块的行数固定，块序因此可复现，编号也读得出来。
      this.msgs.push({
        id: this.blockOf(v.procNo, PROC_SEGMENTS.output),
        view: true,
        at: new Date(at * 1000).toISOString(),
        role: "worker",
        kind: "output",
        text: block.join("\n"),
        tool: "",
        cmd: "",
        status: v.worker.status,
        thread: this.tid,
        lines: block.length,
      });
      offset += block.length;
    }
  }

  // 引擎记录：宿主的调试行，默认折叠。整段只有一块，块键恒为 1。
  private pushEngineLines(v: WorkerView): void {
    if (v.events.debug.length === 0) return;
    this.msgs.push({
      id: this.blockOf(v.procNo, PROC_SEGMENTS.engine),
      view: true,
      at: new Date(v.t1 * 1000).toISOString(),
      role: "worker",
      kind: "engine",
      text: v.events.debug.join("\n"),
      tool: "",
      cmd: "",
      status: v.worker.status,
      thread: this.tid,
      lines: v.events.debug.length,
      hidden: v.events.hidden,
    });
  }

  // 事件归属任务号：申报答复按对应申报记录取，其余按携带的派单或当前轮次派单取。
  private eventTaskNo(e: Record<string, unknown>): string {
    const fromMsg = MsgIdModel.of().msgTaskNo(String(e.msg ?? ""));
    if (fromMsg) return fromMsg;
    const d = String(e.dispatch ?? e.target ?? "");
    const byNo = this.ctx.nos.get(d);
    if (byNo) return String(byNo);
    const direct = TasksModel.of().taskNoOfDispatchId(d);
    if (direct) return String(direct);
    return this.taskNo || "S0";
  }

  // 事件卡：工具事件单独成条，其余按裁决文本投影，无文本的丢弃。
  private pushEventCards(related: Set<string>): void {
    const picked = new Set<Record<string, unknown>>();
    for (const id of related) {
      for (const e of this.ctx.eventsByDispatch.get(id) ?? []) picked.add(e);
    }
    for (const w of this.roundWorkers(related)) {
      for (const e of this.ctx.eventsByWorker.get(w.id) ?? []) picked.add(e);
    }
    // 回报正文与申报正文是同一份内容的两种记录；申报已显示时不再单列回报。
    const reported = [...picked]
      .filter((e) => String(e.event ?? e.kind ?? "") === "mq_message")
      .map((e) => TextUtils.bodyKey(e.text ?? ""))
      .filter((b) => b !== "");
    // 申报消息号：回报事件携带消息编号时按身份对账，不必比正文。
    const reportedIds = new Set(
      [...picked]
        .filter((e) => String(e.event ?? e.kind ?? "") === "mq_message")
        .map((e) => String(e.id ?? ""))
        .filter((id) => id !== ""),
    );
    // 已显示的插话正文：答复事件与插话可能记录同一份内容，按正文去重，避免重复展示。
    const said = new Set(
      this.ctx.directives
        .filter((r) => this.directiveShown(r))
        .map((r) => TextUtils.bodyKey(r.text ?? ""))
        .filter((b) => b !== ""),
    );
    for (const e of picked) {
      const name = String(e.event ?? e.kind ?? "");
      if (name === "tool") {
        // 流式日志里的工具调用（含结果）已经按步骤显示，记录事件只作守卫记录，不再重复。
        if (!this.streamToolsWorkers.has(String(e.worker ?? ""))) this.pushToolEvent(e);
        continue;
      }
      if (name === "dispatch_open") continue;
      // 提问答复后的进程续接保留审计事件，但不在会话流里显示“启动进程”卡片。
      if (e.silent === true) continue;
      if (this.reportEchoed(e, reported, reportedIds)) continue;
      if (this.answerEchoed(e, said)) continue;
      // 同一次追加已有插话气泡时，不再单独展示结构记录。
      if (this.amendEchoed(e)) continue;
      this.pushVerdictEvent(e, name);
    }
  }

  // 记录里的工具事件：只有纯文本日志会走到这里。
  private pushToolEvent(e: Record<string, unknown>): void {
    const t = MessageRenderService.of().toolSummary(e);
    const ms = Math.round(SourcesService.of().atTs(String(e.at ?? "")) * 1000);
    const procNo = this.nextProcNo(this.eventTaskNo(e), ms);
    this.msgs.push({
      id: this.blockOf(procNo, PROC_SEGMENTS.tool),
      view: true,
      at: String(e.at ?? ""),
      role: "worker",
      kind: "tool",
      text: t.text,
      tool: String(e.tool ?? ""),
      cmd: t.cmd,
      status: String(e.decision ?? ""),
      thread: this.tid,
    });
  }

  /**
   * 回报已被同一次上报的申报覆盖时不再显示。
   *
   * 优先按身份：上报时入队取得消息号，回报事件携带消息编号（`msg`），命中即丢，与正文是否一致无关。
   * 旧记录没有 `msg` 字段，退回正文键前缀比对——申报事件的正文落盘只留 400 字（见
   * `MqService.recordMqMessage`），长回报的键只剩前半段，截断侧才是前缀；只判一个方向在
   * 正文超过 400 字时必然落空，两个方向都判，与截断长度解耦。
   */
  private reportEchoed(
    e: Record<string, unknown>,
    reported: string[],
    reportedIds: Set<string>,
  ): boolean {
    if (String(e.event ?? e.kind ?? "") !== "dispatch_reported") return false;
    const msg = String(e.msg ?? "");
    if (msg) return reportedIds.has(msg);
    const note = TextUtils.bodyKey(e.note ?? e.text ?? "");
    if (note.length < 30) return false;
    return reported.some((b) => b.length >= 30 && (b.startsWith(note) || note.startsWith(b)));
  }

  // 同一次答复有两条记录：一条是投递给工作进程的插话，一条是受理时落的 `ask_answered`。
  // 两条正文相同，插话已显示时不再单列事件卡，否则同一句答复会出现两次。
  private answerEchoed(e: Record<string, unknown>, said: Set<string>): boolean {
    if (String(e.event ?? e.kind ?? "") !== "ask_answered") return false;
    const body = TextUtils.bodyKey(e.text ?? "");
    return body !== "" && said.has(body);
  }

  // 同一次追加已有插话气泡时，不再展示结构记录。先按目标派单和批次键匹配：
  // 转告前缀、附件行和 300 字截断都不影响匹配；旧记录缺少批次字段时，改用正文前缀比较。
  // 事件正文截断为 300 字（见 AmendAction），长度只会短于气泡，单向比较即可。
  private amendEchoed(e: Record<string, unknown>): boolean {
    if (String(e.event ?? e.kind ?? "") !== "directive_amended") return false;
    const key = amendKeyOf(e.dispatch, e.batch_id, e.batch_seq);
    if (key && this.amendCards.has(key)) return true;
    const body = TextUtils.bodyKey(e.text ?? "");
    return body.length >= 8 && this.amendBodies.some((b) => b.startsWith(body));
  }

  // 裁决卡：身份与监工事件流同源，自带消息号优先，可引用事件补号，其余按过程块。
  private pushVerdictEvent(e: Record<string, unknown>, name: string): void {
    const text = MessageRenderService.of().verdictText(e, this.ctx.mqById, this.ctx.nos, {customPolicy: this.ctx.customPolicy});
    if (!text.trim()) return;
    const ref = IdentityService.of().eventRef(e, {
      taskNo: this.eventTaskNo(e),
      nextId: this.nextMsgId,
      nextProcNo: this.nextProcNo,
    });
    /*
     * 方向按事件来源定：申报与完成回报都是工作进程写的，归工作进程一侧；其余事件是监工自己的
     * 裁决与播报。申报带编号，仍按方向段 `W2S` 复核一次；回报没有编号，来源即方向。
     */
    const inbound =
      (name === "mq_message" && MsgIdModel.of().msgDirection(String(e.id ?? "")) === "W2S") ||
      name === "dispatch_reported";
    // 答复先记住所答的申报，申报卡的尾标按答复编号回指（见 attachReceipts）。
    if (name === "mq_triage" && String(e.msg ?? "") !== "") {
      this.receiptsOf.set(String(e.msg), ref.id);
    }
    this.msgs.push({
      id: ref.id,
      ...(ref.view ? {view: true} : {}),
      at: String(e.at ?? ""),
      role: inbound ? "worker" : "supervisor",
      kind: "verdict",
      text,
      tool: "",
      cmd: "",
      // 申报带受理状态；其余事件的状态码由各自字段表达，不在这里重复事件名。
      status: name === "mq_message" ? this.mqStatus(e) : "",
      event: name,
      // 申报的类型（`question` / `done` 等）：同一条 `mq_message` 既承载提问也承载回报，
      // 两者都是工作进程的申报，类型只作抬头标签，不改变方向。
      ...(name === "mq_message" ? {mqkind: String(e.kind ?? "")} : {}),
      thread: this.tid,
    });
  }

  // 申报 id -> 答复消息编号；同一申报有多条答复时以后到的为准。
  private readonly receiptsOf = new Map<string, string>();

  /*
   * 把答复编号挂到申报卡上。
   *
   * 答复与申报分属两个事件，投影时先产出答复再回头补号：申报先显示也不会丢指向。
   */
  private attachReceipts(): void {
    if (this.receiptsOf.size === 0) return;
    for (const m of this.msgs) {
      if (m.event !== "mq_message") continue;
      const receipt = this.receiptsOf.get(m.id);
      if (receipt) m.receipt = receipt;
    }
  }

  // 申报的受理状态：规则在模型层，与监工面板同一规则。
  private mqStatus(e: Record<string, unknown>): string {
    return MqModel.of().receiptState(e, this.ctx.triaged.has(String(e.id ?? "")));
  }

  // 一条插话可能归属的会话键：分片、会话 id 与目标派单的派生链均算。
  private directiveKeys(r: { thread?: unknown; shard?: unknown; target?: unknown; lineage?: unknown }): Set<string> {
    const keys = new Set<string>();
    const thread = String(r.thread ?? "").trim();
    const target = String(r.target ?? "").trim();
    const lineage = String(r.lineage ?? "").trim();
    const rshard = String(r.shard ?? "").trim();
    if (rshard) keys.add(`shard:${rshard.toLowerCase()}`);
    if (thread) {
      keys.add(thread);
      const w = this.ctx.workers.find((x) => x.id === thread);
      if (w) keys.add(this.workerKey(w));
    }
    if (!target && !lineage && !rshard) return keys;
    for (const d of this.ctx.dispatches) {
      const dl = String((d as { lineage?: string }).lineage ?? "");
      if (target && target !== d.id && target !== String(d.worker ?? "")) continue;
      if (lineage && lineage !== dl) continue;
      if (rshard && String(d.shard ?? "") !== rshard) continue;
      keys.add(this.dispatchKey(d));
      if (d.worker) keys.add(String(d.worker));
    }
    if (rshard) {
      for (const d of this.ctx.dispatches) {
        if (String(d.shard ?? "") === rshard) keys.add(this.dispatchKey(d));
      }
      // 分片上可能暂时无在册派单，会话键仍要能认领落在该分片上的插话。
      keys.add(DirectiveRefRules.of().laneKeyOf({shard: rshard}));
    }
    return keys;
  }

  /**
   * 气泡上的状态文案。状态与文案同源：状态决定气泡上的短词，文案只作悬停提示；
   * 两者分头计算会让一条已送达的记录带上一句待送达的原因。
   */
  private deliveryLabel(r: DirectiveRecord): string {
    const delivery = IdentityService.of().directiveDelivery(r);
    if (delivery === "bad") return "未投递，所属派单已终结";
    if (delivery === "ok") {
      const base = String(r.consumed_via ?? "") === "hook" ? "已送达执行中的进程" : "已并入派单";
      const outcome = String(r.outcome ?? "");
      const tail =
        outcome === DIRECTIVE_OUTCOME.done
          ? " | 已执行"
          : outcome === DIRECTIVE_OUTCOME.not_mine
            ? " | 不属于本任务"
            : outcome === DIRECTIVE_OUTCOME.blocked
              ? " | 卡住"
              : r.delivered === true
                ? " | 待完结"
                : "";
      return base + tail;
    }
    const targetId = String(r.target ?? "");
    const td = targetId ? this.ctx.dispatches.find((x) => String(x.id) === targetId) : undefined;
    const ts = String(td?.status ?? "");
    if (!td) return "已登记，随所属派单带入";
    if (ts === DISPATCH_STATUS.open) return "随派单启动带入";
    if (ts === DISPATCH_STATUS.claimed || ts === DISPATCH_STATUS.reported || ts === DISPATCH_STATUS.review)
      return "已登记，进程下一次动作时送达";
    return "待补投递";
  }

  // 收集本会话待展示的追加要求。结构记录和插话气泡来自同一次追加，同时展示会形成两条记录。
  // 去重需要判断气泡是否属于当前会话，因此使用与 pushDirectiveCards 相同的归属条件预先收集，不依赖推送顺序。
  private collectAmendCards(): void {
    for (const r of this.ctx.directives) {
      if (this.actionOf(r) !== "amend") continue;
      if (!this.directiveShown(r)) continue;
      if (String(r.text ?? "").trim()) this.amendBodies.push(TextUtils.bodyKey(r.text));
      const key = amendKeyOf(r.target, r.batch_id, r.batch_seq);
      if (key) this.amendCards.add(key);
    }
  }

  // 判断插话是否归属本会话：分片、会话 id 或目标派单派生链任一匹配即可；均不匹配时不展示。
  private directiveShown(r: { thread?: unknown; shard?: unknown; target?: unknown; lineage?: unknown }): boolean {
    const keys = this.directiveKeys(r);
    if (keys.size === 0) return false;
    return keys.has(this.threadId) || keys.has(this.wantKey) || keys.has(this.tid);
  }

  // 动作取自记录自身字段；早期记录未写入该字段时，按批次回查同批监工指令卡。
  private actionOf(r: { action?: unknown; batch_id?: unknown; batch_seq?: unknown }): string {
    return String(r.action ?? "") || this.ctx.batchActions.get(batchKeyOf(r)) || "";
  }

  // 监工自动裁决的批准通知：越界或脚本审核获准的 direct 记录（notice=guard、audience=worker，且正文为批准）。
  // 此类通知无需用户操作，逐条投影为气泡会形成信息噪音，故按派单聚合；拒绝通知不在此列，仍逐条显示。
  private isGuardApproval(r: DirectiveRecord): boolean {
    if (String(r.notice ?? "") !== "guard") return false;
    if (r.audience !== "worker") return false;
    const body = String(r.text ?? "");
    return body.startsWith("【权限已批准】") || body.startsWith("【脚本审核已批准】");
  }

  // 批准通知的聚合键：同一条链（重派共用链首 lineage）的批准合并为一条，缺少链首时按发起派单。
  private guardApprovalKey(r: DirectiveRecord): string {
    return String(r.lineage ?? "").trim() || String(r.target ?? "").trim();
  }

  // 插话气泡：收件人为工作进程、且确实送达的发言改写为转告表述，用户发言与未送达的保留原文。
  private pushDirectiveCards(): void {
    // 监工自动裁决的批准通知按派单聚合成单条摘要，不逐条投影为气泡；拒绝通知仍逐条显示。
    const approvals = new Map<string, {target: string; at: string; sec: number; count: number}>();
    for (const r of this.ctx.directives) {
      if (!this.directiveShown(r)) continue;
      if (this.isGuardApproval(r)) {
        const key = this.guardApprovalKey(r);
        const sec = SourcesService.of().atTs(String(r.at ?? "")) || Number(r.at_ts ?? 0);
        const cur = approvals.get(key);
        if (cur) cur.count += 1;
        else approvals.set(key, {target: String(r.target ?? ""), at: String(r.at ?? ""), sec, count: 1});
        continue;
      }
      const took = r.consumed === true ? String((r as { consumed_by?: unknown }).consumed_by ?? "").trim() : "";
      const tookNo = took ? this.ctx.nos.get(took) ?? "" : "";
      // 收件人为工作进程的发言是调度指令，不直接展示，界面改为转告表述。
      // 用户发言（audience 默认）保留原文，改写会失真。
      const toWorker = r.audience === "worker";
      const body = String(r.text ?? "");
      const delivery = IdentityService.of().directiveDelivery(r);
      // 身份按来源取：监工记录用自身编号（`id`，方向 `S`），用户发言使用对应的用户消息编号
      // （`msg_id`，方向 `U2W` / `U2S`）。两者均须为消息编号形态；旧记录两者均不合规
      // 时按过程块处理，界面不显示编号、不提供引用，避免将内容指纹当作消息编号。
      const dirMsgId = [String(r.id ?? "").trim(), String(r.msg_id ?? "").trim()].find((x) => MsgIdModel.of().isMsgNo(x)) ?? "";
      const dirQuote = String((r as { quote?: unknown }).quote ?? "").trim();
      const dirQuoteText = String((r as { quote_text?: unknown }).quote_text ?? "").trim();
      const atts = SourcesService.of().attachmentsOf(r);
      // 技能名单随发送时落盘，气泡按所选名单出标签；正文里的技能行不参与展示。
      const skills = Array.isArray(r.skills) ? r.skills.map((s) => String(s)).filter(Boolean) : [];
      // 动作取自记录自身的字段；早期记录未写入该字段，按批次回查同一批监工指令卡。
      const action = this.actionOf(r);
      // 缺号的旧记录按过程块处理：归属取所指向的派单，取不到时归监工面板。
      let id = dirMsgId;
      if (!id) {
        // 缺时刻的老记录取 0，过程号照常稳定。
        const sec = SourcesService.of().atTs(String(r.at ?? "")) || Number(r.at_ts ?? 0);
        id = this.blockOf(this.nextProcNo(this.taskNoOfRef(String(r.target ?? "")), Math.round(sec * 1000)), PROC_SEGMENTS.say);
      }
      // 触发这条插话的用户消息号：实时回复气泡按本轮身份等待卡片落成，卡片带此字段即可让位。
      const dirTurn = String(r.msg_id ?? "").trim();
      this.msgs.push({
        id,
        ...(dirTurn ? {turn: dirTurn} : {}),
        ...(dirMsgId ? {} : {view: true}),
        ...(dirQuote ? {quote: dirQuote} : {}),
        ...(dirQuote && dirQuoteText ? {quote_text: dirQuoteText} : {}),
        at: String(r.at ?? ""),
        role: (r as { via?: unknown }).via === "capitalist" ? "supervisor" : "user",
        kind: "say",
        /*
         * 转告口吻只用于确实送达工作进程的记录。被判未送达（所属派单已终结、无人领取）的插话
         * 仍写“已转告工作进程”，会让读者以为工作进程收到了答复，实际上没有；未送达的插话按原文显示，
         * 未送达由状态码说明。
         */
        text: toWorker && delivery !== "bad" ? `${RELAY_PREFIX}${body}` : body,
        tool: "",
        cmd: "",
        status: this.deliveryLabel(r),
        delivery,
        audience: toWorker ? "worker" : "user",
        ...(action ? {action} : {}),
        ...(tookNo ? {no: tookNo} : {}),
        thread: this.tid,
        ...(atts.length ? {atts} : {}),
        ...(skills.length ? {skills} : {}),
      });
    }
    // 按派单聚合并投影批准摘要：每条派单仅生成一条，避免用户逐条阅读自动裁决通知。
    for (const g of approvals.values()) {
      this.msgs.push({
        id: this.blockOf(this.nextProcNo(this.taskNoOfRef(g.target), Math.round(g.sec * 1000)), PROC_SEGMENTS.say),
        view: true,
        at: g.at,
        role: "supervisor",
        // 自动批准汇总不是监工在对话层的消息，按事件卡投影，避免误标为“对话层”气泡。
        kind: "verdict",
        text: `本派单已自动批准 ${g.count} 次权限申请，明细见看板权限记录。`,
        tool: "",
        cmd: "",
        status: "guard_auto_approved",
        event: "guard_auto_approved",
        thread: this.tid,
      });
    }
  }

  // 上下文压缩留痕：旧轮次已折叠或清理时，将折叠摘要加入消息流。
  private pushCompactedCards(lane: readonly Dispatch[]): void {
    for (const row of RoundScopeUsecase.of().compactedRows(this.ctx.root, lane, this.taskNo)) {
      this.msgs.push({
        id: this.blockOf(this.nextProcNo(this.taskNo, Math.round(SourcesService.of().atTs(row.at) * 1000)), PROC_SEGMENTS.say),
        view: true,
        at: row.at,
        role: "supervisor",
        kind: "verdict",
        text: row.text,
        tool: "",
        cmd: "",
        status: "context_compacted",
        event: "context_compacted",
        thread: this.tid,
      });
    }
  }

  // 收尾：排序、去重、筛空、按游标取增量、截断上限，再统一过一遍出口改写。
  private static finalize(
    ctx: ThreadContext,
    msgs: ThreadMessage[],
    opts: ThreadMessageOptions,
    live: boolean,
  ): { messages: ThreadMessage[]; total: number; next_since: number; live: boolean } {
    // 时间取真实事件时刻；同一毫秒的片段按生成顺序排列，不用正文比较决定先后。
    const order = new Map(msgs.map((m, i) => [m, i] as const));
    msgs.sort((a, b) => SourcesService.of().atTs(a.at) - SourcesService.of().atTs(b.at) || (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nonEmpty = msgs.filter((m) => m.text.trim() !== "");
    const total = nonEmpty.length;
    const sinceTs = opts.since !== undefined && Number.isFinite(opts.since) && opts.since > 0 ? opts.since : 0;
    // 增量裁剪与游标推进统一走 MessageIncrementRules，与单会话取数保持同一套规则。
    const fresh = MessageIncrementRules.of().visibleOf(nonEmpty, {since: sinceTs, live});
    const limit = Math.min(Math.max(opts.limit ?? 400, 1), 2000);
    const limited = fresh.length > limit ? fresh.slice(fresh.length - limit) : fresh;
    // 所有消息对象统一交给 maskThreadMessage 改写一次，字段规则集中在一处维护。
    // 上游分支只负责构造消息，不各自处理编号。
    const messages = limited.map((m) => MessageRenderService.of().maskThreadMessage(m, ctx.nos));
    // 游标只前进不后退，无新增时停在调用方传入的 since。
    const nextSince = MessageIncrementRules.of().cursorOf(messages, sinceTs);
    return {messages, total, next_since: nextSince, live};
  }
}

/**
 * 监工日志：从指令、派单与事件记录还原监工时间线。只统计监工自身动作，不含进程输出。
 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {MQ_NEEDS, MQ_SEVERITY, MqModel} from "../../../model/dispatch/MqModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {TASK_STATE, TasksModel, type DispatchTally} from "../../../model/record/TasksModel";
import {ChatSettleService} from "../chat/ChatSettleService";
import {DirectService, SupervisorDirective} from "../../channel/DirectService";
import {MsgViewService} from "./MsgViewService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {MessageLogsService} from "./MessageLogsService";
import {MQ_KIND_LABEL, MessageRenderService} from "./MessageRenderService";
import {RevokedMessageService} from "./RevokedMessageService";
import {ThreadRole, ThreadMessage, MessageSnapshotService} from "./MessageSnapshotService";
import {SourcesService} from "./SourcesService";
import {DELIVERED, IdentityService, PROC_SEGMENTS, type ProcNoScope} from "./IdentityService";
import {MsgIdModel} from "../../../model/message/MsgIdModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {CustomPolicyRules} from "../../../model/rules/CustomPolicyRules";
import {zh} from "./ZhService";
import {AskAnswerRules} from "../../../domain/ask/AskAnswerRules";
import {statSync} from "node:fs";
import {DispatchTitleRules} from "../../../domain/dispatch/DispatchTitleRules";

/**
 * 监工日志视图：将监工自身的事件流整理成前端可读的时间线。
 *
 * 与会话消息流不同源：这里读的是监工通道日志，不掺工作进程输出。
 */

export const CAPITALIST_THREAD_ID = "capitalist:main";
// tool 不进监工流，监工无工具调用。
const CAPITALIST_LOG_EVENTS: readonly string[] = Object.freeze([
  "dispatch_failed",
  "worker_launch_failed",
  "supervisor_done",
  "supervisor_answer",
  "supervisor_chat_ask",
  "supervisor_reply",
  "context_compacted",
  "mq_message",
  "tree_rebuilt",
  "ask_answered",
  "ask_dismissed",
  "answer_judged",
])
// 这张表是心跳链路事件不进监工消息流的唯一过滤条件。
const HEARTBEAT_EVENTS: readonly string[] = Object.freeze([
  "supervisor_tick",
  "tick_window",
  "dispatch_retry", // 重派
  "dispatch_forced_finished", // 超时强制结束
  "redispatch_capped", // 重派达到上限（重派链路，不是单次失败）
  "worker_gone", // 心跳超时判定退出 / 进程退出回收
  "worker_killed",
  "worker_looping_killed",
  "worker_heartbeat_rescued", // 心跳恢复
  "worker_reaped",
  "stalled", // 进行中超时：看门狗按心跳窗口判的
  "dispatch_orphan", // 判定失败后重派：状态行已交代结论
  "dispatch_reaped", // 回收无主派单
]);
const CAPITALIST_BAD_EVENTS: readonly string[] = Object.freeze([
  "dispatch_failed",
  "worker_launch_failed",
]);
const CAPITALIST_DECISION_EVENTS: readonly string[] = Object.freeze([
  "retry_held", // 重派审查：卡点未消除时暂不重派。
  "retry_refused", // 裁决放弃重派：需让用户知悉监工已停止重试及原因。
  "retry_respawned", // 裁决换一种做法：新建了哪个派单、放弃了哪个派单。
  "dispatch_failure_diagnosed",
  "dispatch_cascade_diagnosed",
  "supervisor_followup", // 补救后仍未成功：交由用户裁决。
  "supervisor_recover", // 被拒指令换做法重试：需让用户知悉监工正在尝试其他做法。
]);
const CAPITALIST_CONCLUSION_EVENTS: readonly string[] = Object.freeze(["supervisor_done"]);
type LogCtx = {
  cutTs: number;
  floorTs: number;
  limit: number;
  hours: number;
  fresh: (at: unknown) => boolean;
  olderThanWindow: (at: unknown) => boolean;
  ledgerOnly: boolean;
  customPolicy: boolean;
  nos: Map<string, string>;
  dispatchRows: ReturnType<SourcesService["readDispatchesBoard"]>;
  narrationLeftover: Map<string, string>;
  directiveNo: Map<string, string>;
  // 对话层已经用指令卡交代过的派单派发链：同一链上的派单不再单独出卡，避免同一信息重复输出。
  directed: Set<string>;
  triagedMsgs: Set<string>;
  unhandledIds: Set<string>;
  nextMsgId: ReturnType<MsgIdModel["msgIdScope"]>;
  // 过程号发号器：一轮重建共用一个，同一记录每轮必须取得同一个号。
  nextProcNo: ProcNoScope;
};
// 同一类过程事件在窗口内合并成一条，count 记次数；窗口按绝对时间分桶。
const LOG_AGG_SEC = 600;

// 监工日志视图：与工作进程会话同形，另带分层计数与“还有更早”。
interface SupervisorLogView {
  thread: string;
  total: number;
  since_hours: number;
  main: number;
  log: number;
  // 时间窗之外、仍属于当前会话代的事件存在时为真；界面据此决定是否提供“展开更早的消息”。
  has_older: boolean;
  messages: ThreadMessage[];
}

export class SupervisorLogService {
  // /api/capitalist-events 结果缓存：键含文件指纹、参数与 root，避免多根切换串数据。
  private supervisorLogCache: { root: string; key: string; value: SupervisorLogView } | null = null;

  private static instance: SupervisorLogService | null = null;

  static of(): SupervisorLogService {
    return (SupervisorLogService.instance ??= new SupervisorLogService());
  }

  /**
   * 事件是否进入监工消息流。放行条件统一在此判断，归入哪一层由 `supervisorTierOf` 决定。
   */
  private isMessageEvent(name: string): boolean {
    if (HEARTBEAT_EVENTS.includes(name)) return false;
    return CAPITALIST_LOG_EVENTS.includes(name) || CAPITALIST_DECISION_EVENTS.includes(name);
  }

  private supervisorTierOf(name: string, e: Record<string, unknown>): "main" | "log" {
    if (name === "supervisor_chat_ask" || name === "supervisor_reply" || name === "supervisor_answer") return "main";
    if (name === "ask_answered") return "main";
    if (name === "context_compacted") return "main";
    if (name === "mq_message") return "main";
    if (CAPITALIST_BAD_EVENTS.includes(name)) return "main";
    if (CAPITALIST_DECISION_EVENTS.includes(name)) return "main";
    if (CAPITALIST_CONCLUSION_EVENTS.includes(name)) return "main";
    if (name === "supervisor_cmd") return e.ok === false ? "main" : "log";
    return "log";
  }

  // 申报跳转的会话 id 必须与 buildThreadsPage 的 taskKey 逐字一致。
  private jumpOf(e: Record<string, unknown>): { jump?: { id: string; label: string } } {
    const shard = String(e.shard ?? "").trim();
    const lineage = String(e.lineage ?? "").trim() || String(e.dispatch ?? "").trim();
    if (!shard && !lineage) return {};
    return {
      jump: {
        id: DirectiveRefRules.of().laneKeyOf({shard: shard, lineage: lineage}),
        label: DispatchTitleRules.of().shardTitle(shard) || "整条任务"
      }
    };
  }

  private ctxTokenText(n: unknown): string {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return "";
    if (v >= 1000) return `${Math.round(v / 100) / 10}k`;
    return String(Math.round(v));
  }

  // 申报：分片、来源任务号、严重度与诉求，空项不占位。卡片标题已写明申报方与申报类型，正文只列本次的具体情况。
  private mqMessageText(e: Record<string, unknown>, d: string, nos: Map<string, string> | undefined): string {
    const kind = String(e.kind ?? "");
    // 未知申报类型归为“申报”。
    const label = MQ_KIND_LABEL[kind] ?? "申报";
    // 给全 id，不给四位短号，便于前端渲染成任务号。
    const from = String(e.from ?? "");
    const evTaskNo = d && nos ? nos.get(d) ?? "" : "";
    /** 正文只写裸编号，`#` 由出口 {@link maskThreadMessage} 统一补一次，避免双重补 `#`。 */
    const fromLabel = from
      ? evTaskNo
        ? `来自 ${evTaskNo}`
        : /* 无法识别归属派单时只写泛称：进程号是调度内部标识，界面只显示任务号与派单号。 */
        "来自工作进程"
      : "";
    const shard = DispatchTitleRules.of().shardTitle(e.shard) || "";
    const sev = String(e.severity ?? "");
    const needs = String(e.needs ?? MQ_NEEDS.none);
    const parts = [
      shard ? `分片 ${shard}` : "",
      fromLabel,
      sev === MQ_SEVERITY.critical ? "严重" : "",
      needs === MQ_NEEDS.decision ? "等裁决" : needs === MQ_NEEDS.intervention ? "等干预" : "",
    ].filter(Boolean);
    // 没有可列项时以类型名称作为回退，避免卡片正文为空。
    return parts.length ? parts.join(" - ") : label;
  }

  // 监工指令：动作、参数、成败与末尾说明。
  private supervisorCmdText(e: Record<string, unknown>): string {
    const ok = e.ok === true;
    const action = zh.cmd(e.action);
    // 分类标签是调度用的会话键，只在调度层使用，不显示在界面。
    const arg = DirectiveRefRules.of().splitDirectiveTag(String(e.arg ?? "")).body;
    const tail = ok ? String(e.detail ?? "") : String(e.reason ?? "");
    return `指令 ${action}${arg ? ` ${arg}` : ""}：${ok ? "已执行" : "失败"}${tail ? `，${tail}` : ""}`;
  }

  // 上下文压缩：压缩前后数值与来源（重载是确定事实，数值骤降是推断）。
  private contextCompactedText(e: Record<string, unknown>): string {
    const scope = String(e.scope ?? "capitalist");
    const inferred = String(e.source ?? "") === "inferred";
    const who = scope === "worker" ? "工作进程" : "监工对话";
    const before = this.ctxTokenText(e.before_used);
    const after = this.ctxTokenText(e.after_used);
    const limit = this.ctxTokenText(e.limit);
    const next = String(e.next_session ?? "");
    const move =
      before && after
        ? `${before} -> ${after} token`
        : before
          ? `${before} token -> 新会话${next ? ` ${next}` : ""}`
          : after
            ? `压缩后 ${after} token`
            : "压缩前后均无数值";
    const tail = [
      limit ? `上限 ${limit} token` : "",
      `来源：${inferred ? "数值骤降推断，不是宿主事件" : "上下文重载"}`,
    ].filter(Boolean);
    return `${who}上下文已压缩：${move}（${tail.join("，")}）`;
  }

  // 守卫相关事件：热加载、变更、解析失败、被拒。
  private policyText(name: string, e: Record<string, unknown>): string {
    if (name === "policy_reload") return `守卫热加载：红线 ${String(e.redlines ?? 0)} 条`;
    if (name === "policy_change") return `守卫变更：${String(e.reason ?? "")}`;
    if (name === "policy_error") return `守卫解析失败，沿用上一份可用守卫：${String(e.error ?? "")}`;
    return `守卫被拒（原因：${zh.kind(e.kind) || "需求层被改动"}），沿用上一份可用守卫`;
  }

  // 根因事件必须写出原因与结论。事件名只说明“诊断过”，仅写事件名时看板上看不到失败原因。
  private diagnosedText(e: Record<string, unknown>): string {
    const cause = String(e.cause ?? "").trim();
    const summary = String(e.summary ?? "").trim();
    const head = String(e.dispatch ?? "");
    return `${head ? `${head} ` : ""}失败原因：${cause || "未识别"}${summary ? `｜${summary}` : ""}`;
  }

  private supervisorEventText(
    name: string,
    e: Record<string, unknown>,
    nos: Map<string, string> | undefined,
    customPolicy: boolean,
  ): string {
    const d = String(e.dispatch ?? "");
    switch (name) {
      case "mq_message":
        return this.mqMessageText(e, d, nos);
      case "supervisor_cmd":
        return this.supervisorCmdText(e);
      case "supervisor_answer":
        return `回答“${String(e.question ?? "")}”：${String(e.answer ?? "")}`;
      // 写入答复时尚未得出结论，只能写“已收到”；结论由 `answer_judged` 单独报。
      case "ask_answered":
        return `用户答复 问${String(e.ask ?? "")}：${String(e.text ?? "").slice(0, 160)}`
          + `（${e.pending === true ? "已收到，等待监工判定" : d ? `已送达派单 ${d}` : "已记录"}）`;
      case "answer_judged":
        return `答复处置 问${String(e.ask ?? "")}：${AskAnswerRules.of().outcomeLabel(String(e.outcome ?? ""))}${d ? `（${d}）` : ""}`;
      // 面板“不再提醒”不产生答复，日志只展示用户关闭动作。
      case "ask_dismissed":
        return `用户关闭 问${String(e.ask ?? "")}（不再提醒）`;
      case "context_compacted":
        return this.contextCompactedText(e);
      case "supervisor_chat_ask":
        return String(e.text ?? "");
      case "supervisor_reply":
        return MsgViewService.of().supervisorReplyView(e);
      case "supervisor_followup":
        return String(e.text ?? "");
      case "supervisor_recover":
        return String(e.text ?? "");
      // 旧记录里的 `contract_*` 由 `MigrateService` 在启动时改名，这里只认当前名。
      case "policy_reload":
      case "policy_change":
      case "policy_error":
      case "policy_refused":
        return this.policyText(name, e);
      case "board_serve":
        return `看板已启动：${String(e.url ?? "")}`;
      case "board_reload":
        return `看板随构建重启：端口 ${String(e.port ?? "")}`;
      case "redispatch_capped":
        return `${DispatchTitleRules.of().shardTitle(e.shard) || "当前分片"}连续重派达到上限 ${String(e.limit ?? "")}，已停止，等待裁决`;
      case "retry_held":
        return `${DispatchTitleRules.of().shardTitle(e.shard) || "当前任务"}卡点未消除，暂不重派：${String(e.why ?? "").slice(0, 120)}`;
      case "retry_respawned":
        return `${DispatchTitleRules.of().shardTitle(e.shard) || "当前任务"}换做法重派：原派单 ${String(e.from ?? "")} 不再重试，新派单 ${String(e.dispatch ?? "")}。理由：${String(
          e.why ?? "",
        ).slice(0, 120)}`;
      case "dispatch_failure_diagnosed":
      case "dispatch_cascade_diagnosed":
        return this.diagnosedText(e);
      case "tree_rebuilt":
        return String(e.note ?? "已重建派单树");
      case "gate_eval_placeholder":
        return "";
      default:
        return MessageSnapshotService.of().describeEvent(e, {customPolicy});
    }
  }

  /**
   * 最后一条新建会话事件的时间（秒），无则为 0。取最后一条：同一记录可以经历多次新建会话。
   */
  private lastSessionBoundary(rows: Array<Record<string, unknown>>): number {
    let at = 0;
    for (const e of rows) {
      if (String(e.event ?? e.kind ?? "") !== "chat_session_new") continue;
      const ts = SourcesService.of().atTs(String(e.at ?? "")) || 0;
      if (ts > at) at = ts;
    }
    return at;
  }

  // 缓存键：结果按 5 秒时间桶复用，写接口进来时置空缓存，不必等桶过期。
  private logCacheKey(root: string, limit: number, hours: number): string {
    /**
     * 不用文件 mtime/size：监工每 5 秒写一条调度轮次，纳入键将导致缓存始终无法命中，
     * 每次轮询均须重读完整记录（几千行）。代价是新事件最多延迟 2 秒可见，与看板 2 秒轮询叠加仍可接受。
     */
    try {
      statSync(SourcesService.of().eventsFile(root));
      return `${limit}:${hours}:${Math.floor(Date.now() / 2_000)}`;
    } catch {
      // 无事件记录时不缓存，走空结果。
      return "";
    }
  }

  // 监工回复里去掉派单回声后剩下的叙述，按指令 id 记一份，供指令卡补正文。
  private narrationLeftoverOf(rows: Array<Record<string, unknown>>): Map<string, string> {
    const out = new Map<string, string>();
    for (const e of rows) {
      if (String(e.event ?? e.kind ?? "") !== "supervisor_reply") continue;
      // 带 thread 的是工作进程会话里的对话，归入对应会话。
      if (String(e.thread ?? "")) continue;
      if ((e as { acted?: unknown }).acted !== true) continue;
      const dir = String((e as { directive?: unknown }).directive ?? "").trim();
      if (!dir) continue;
      if (out.has(dir)) continue;
      const body = String((e as { dispatch_text?: unknown }).dispatch_text ?? e.want ?? "");
      const left = MsgViewService.of().stripDispatchEcho(String(e.reply ?? ""), body);
      if (left) out.set(dir, left);
    }
    return out;
  }

  // 指令 id -> 界面派单号：答复里的派单 id 换成编号表里的号。
  private directiveNoOf(
    rows: SupervisorDirective[],
    nos: Map<string, string>,
  ): Map<string, string> {
    const out = new Map<string, string>();
    for (const r of rows) {
      const res = r.result as { dispatch?: unknown; detail?: unknown } | undefined;
      const direct = String(res?.dispatch ?? "").trim();
      const target =
        direct ||
        (/派单\s+(D-[A-Za-z0-9][A-Za-z0-9-]{1,})/.exec(String(res?.detail ?? ""))?.[1] ?? "");
      const no = target ? nos.get(target) ?? "" : "";
      if (no) out.set(String(r.id ?? ""), no);
    }
    return out;
  }

  /**
   * 对话层已经交代过的派单及其重派链，后续不再为相关派单生成派单卡：
   * 回复与指令卡已给出内容，重派又沿用原派生链，再出卡只是重复同一信息。
   */
  private directedChainsOf(
    dirs: SupervisorDirective[],
    rows: ReturnType<SourcesService["readDispatchesBoard"]>,
  ): Set<string> {
    const byId = new Map(rows.map((d) => [String(d.id), d]));
    const out = new Set<string>();
    for (const r of dirs) {
      const res = r.result as { dispatch?: unknown; detail?: unknown } | undefined;
      const direct = String(res?.dispatch ?? "").trim();
      const target =
        direct ||
        (/派单\s+(D-[A-Za-z0-9][A-Za-z0-9-]{1,})/.exec(String(res?.detail ?? ""))?.[1] ?? "");
      if (!target) continue;
      out.add(target);
      const lineage = String((byId.get(target) as { lineage?: string } | undefined)?.lineage ?? "").trim();
      if (lineage) out.add(lineage);
    }
    return out;
  }

  // 已被分诊的消息 id：申报行带“待答复/已答复”两态。
  private triagedMsgSet(rows: Array<Record<string, unknown>>): Set<string> {
    const out = new Set<string>();
    for (const e of rows) {
      if (String(e.event ?? e.kind ?? "") !== "mq_triage") continue;
      const id = String((e as { msg?: unknown }).msg ?? "");
      if (id) out.add(id);
    }
    return out;
  }

  private buildLogCtx(
    root: string,
    rows: Array<Record<string, unknown>>,
    span: { cutTs: number; limit: number; hours: number },
  ): LogCtx {
    /**
     * 会话下界取最后一条新建会话事件的时间。新建会话之前的消息属于上一轮对话，不再显示；
     * 无该事件的历史记录按不限处理。时间窗与会话下界取较大值，事件、派单卡、指令三处共用。
     */
    const sessionFloor = this.lastSessionBoundary(rows);
    const floorTs = Math.max(span.cutTs, sessionFloor);
    const nos = ThreadNoService.of().dispatchNoTable(root);
    const directives = DirectService.of().listSupervisorDirectives(root) as SupervisorDirective[];
    return {
      cutTs: span.cutTs,
      floorTs,
      limit: span.limit,
      hours: span.hours,
      fresh: (at) => floorTs <= 0 || (SourcesService.of().atTs(String(at ?? "")) || 0) >= floorTs,
      // 时间窗之外、但仍属于当前会话的记录；只有这类才提供“展开更早”。
      // 下界必须用原始会话边界 sessionFloor：floorTs 已与 cutTs 取 max，恒不小于 cutTs，
      // 再用 floorTs 会让判定区间 [floorTs, cutTs) 为空，跨天的同会话历史永远报“没有更早”。
      olderThanWindow: (at) => {
        if (span.cutTs <= 0) return false;
        const ts = SourcesService.of().atTs(String(at ?? "")) || 0;
        return ts >= sessionFloor && ts < span.cutTs;
      },
      ledgerOnly: MessageSnapshotService.of().ledgerOnlyRoot(root),
      customPolicy: CustomPolicyRules.of().hasCustomPolicy(TaskStateModel.of().load(root)?.policy),
      nos,
      dispatchRows: SourcesService.of().readDispatchesBoard(root),
      narrationLeftover: this.narrationLeftoverOf(rows),
      directiveNo: this.directiveNoOf(directives, nos),
      directed: this.directedChainsOf(directives, SourcesService.of().readDispatchesBoard(root)),
      triagedMsgs: this.triagedMsgSet(rows),
      unhandledIds: new Set(ChatSettleService.of().unhandledFromEvents(rows).map((u) => u.msg_id)),
      nextMsgId: MsgIdModel.of().msgIdScope(),
      nextProcNo: IdentityService.of().procNoScope(),
    };
  }

  // 事件气泡的附加字段：按事件类型分块拼，块之间键不重叠，合并结果与逐个条件写等价。
  private eventExtrasOf(name: string, e: Record<string, unknown>, ctx: LogCtx): Partial<ThreadMessage> {
    const res: Partial<ThreadMessage> = {};
    if (name !== "supervisor_reply" && Array.isArray((e as { atts?: unknown }).atts)) {
      res.atts = ((e as { atts: unknown[] }).atts ?? []).map((x) => String(x)).filter(Boolean);
    }
    // 技能随用户指令一起记下，气泡按标签显示；监工回复无该字段。
    if (name === "supervisor_chat_ask" && Array.isArray((e as { skills?: unknown }).skills)) {
      res.skills = ((e as { skills: unknown[] }).skills ?? []).map((x) => String(x)).filter(Boolean);
    }
    if (name === "mq_message") Object.assign(res, this.jumpOf(e));
    if (name === "supervisor_reply" && String((e as { directive?: unknown }).directive ?? "")) {
      const dir = String((e as { directive?: unknown }).directive);
      const no = ctx.directiveNo.get(dir) ?? "";
      // 指令 id 随卡下发，与同一轮叙述的 link 配对。
      res.link = dir;
      if (no) res.no = no;
    }
    if (name === "supervisor_cmd") {
      Object.assign(res, {
        action: String(e.action ?? ""),
        arg: String(e.arg ?? ""),
        ok: e.ok === true,
        reason: String(e.reason ?? ""),
        detail: String(e.detail ?? ""),
      });
    }
    if (name === "supervisor_chat_ask" && String((e as { msg_id?: unknown }).msg_id ?? "")) {
      const msgId = String((e as { msg_id?: unknown }).msg_id);
      Object.assign(res, {msg_id: msgId, ...(ctx.unhandledIds.has(msgId) ? {unhandled: true} : {})});
    }
    if (name === "supervisor_chat_ask" && String((e as { quote?: unknown }).quote ?? "")) {
      Object.assign(res, {
        quote: String((e as { quote?: unknown }).quote),
        ...(String((e as { quote_text?: unknown }).quote_text ?? "")
          ? {quote_text: String((e as { quote_text?: unknown }).quote_text)}
          : {}),
      });
    }
    return res;
  }

  // 一条事件到消息：身份、状态类别与附加字段。脱敏在出口统一做，不在本处。
  private eventMessageOf(name: string, e: Record<string, unknown>, ctx: LogCtx): ThreadMessage {
    const bad = CAPITALIST_BAD_EVENTS.includes(name) || (name === "supervisor_cmd" && e.ok === false);
    // 身份与会话消息流同源：自带消息号优先，可引用事件补号，其余按过程块。
    const taskNo =
      MsgIdModel.of().msgTaskNo(String((e as { msg?: unknown }).msg ?? "")) ||
      String(TasksModel.of().taskNoOfDispatchId(String((e as { dispatch?: unknown }).dispatch ?? "")) || "S0");
    const ref = IdentityService.of().eventRef(e, {taskNo, nextId: ctx.nextMsgId, nextProcNo: ctx.nextProcNo});
    const status = bad ? "failed" : name === "mq_message" ? this.mqStatusOf(e, ctx) : "";
    return {
      id: ref.id,
      ...(ref.view ? {view: true} : {}),
      at: String(e.at ?? ""),
      role: ((e as { from?: unknown }).from as ThreadRole) || (name === "supervisor_chat_ask" ? "user" : "supervisor"),
      kind:
        name === "supervisor_reply" || name === "supervisor_chat_ask" || name === "supervisor_followup"
          ? "say"
          : "verdict",
      // 脱敏不在本处执行：消息构造完成后统一经 maskThreadMessage 处理，规则集中一处。
      text: this.supervisorEventText(name, e, ctx.nos, ctx.customPolicy),
      tool: "",
      cmd: "",
      // 申报行带状态：待答复/已答复，判定依据是存在 mq_triage。
      status,
      // 申报的类型：同一条记录既承载提问也承载回报，两者都是申报。
      ...(name === "mq_message" ? {mqkind: String(e.kind ?? "")} : {}),
      // 对话层的提问写入事件记录时，收件方/监工/工作进程已读取，状态恒为已送达。
      ...(name === "supervisor_chat_ask" ? {delivery: DELIVERED} : {}),
      thread: CAPITALIST_THREAD_ID,
      event: name,
      tier: this.supervisorTierOf(name, e),
      ...this.eventExtrasOf(name, e, ctx),
    } as ThreadMessage;
  }

  // 事件流 → 消息列表：主流程事件直接入列，过程事件按 `name#时间桶` 合并。
  private collectEventMessages(rows: Array<Record<string, unknown>>, ctx: LogCtx): ThreadMessage[] {
    const msgs: ThreadMessage[] = [];
    const logAgg = new Map<string, ThreadMessage>();

    for (const e of rows) {
      const name = String(e.event ?? e.kind ?? "");
      if (!ctx.fresh(e.at)) continue;
      if (name === "supervisor_tick") continue;
      // 心跳链路事件（判定失败、重派、回收、停滞）一律不显示，只留记录。
      if (HEARTBEAT_EVENTS.includes(name)) continue;
      if (ctx.ledgerOnly && name === "supervisor_done") continue;
      if (!this.isMessageEvent(name)) continue;
      // 对话事件按 thread 分流，带 thread 的不出现在监工会话。
      if ((name === "supervisor_chat_ask" || name === "supervisor_reply") && String(e.thread ?? "")) continue;
      if (
        name === "supervisor_reply" &&
        (e as { acted?: unknown }).acted === true &&
        String((e as { directive?: unknown }).directive ?? "").trim()
      ) {
        continue;
      }
      const item = this.eventMessageOf(name, e, ctx);
      if (item.tier === "main") {
        if (item.text.trim()) msgs.push(item);
        continue;
      }
      // 过程事件合并时 at 留在窗口内第一次的位置不动，只推 last_at。
      const bucket = Math.floor((SourcesService.of().atTs(item.at) || 0) / LOG_AGG_SEC);
      const key = `${name}#${bucket}`;
      const prev = logAgg.get(key);
      if (!prev) {
        logAgg.set(key, {...item, count: 1, first_at: item.at, last_at: item.at});
        continue;
      }
      prev.count = Number(prev.count ?? 1) + 1;
      prev.last_at = item.at;
      prev.text = item.text;
    }
    for (const m of logAgg.values()) msgs.push(m);
    return msgs;
  }

  /*
   * 自动派单在监工会话只保留一行标题：对话层下发的已由回复与指令卡描述，不再重复；
   * 不经对话层的派单（监工追加、诊断单、重建补派）补一行标题，正文在执行会话中查看。
   */
  private pushDispatchMessages(msgs: ThreadMessage[], ctx: LogCtx): void {
    for (const d of ctx.dispatchRows) {
      if (!ctx.fresh(d.at)) continue;
      if (ctx.directed.has(String(d.id)) || ctx.directed.has(String((d as { lineage?: string }).lineage ?? ""))) {
        continue;
      }
      const text = this.dispatchRefTextOf(d);
      if (!text) continue;
      const atts = SourcesService.of().attachmentsOf({atts: d.atts, text});
      const no = ctx.nos.get(d.id) ?? "";
      // 派单卡的身份是派单 id，不是消息编号；无消息号就不提供引用，见前端 isMsgNo 判定。
      const dispatchTurn = String(d.src_msg ?? "").trim();
      msgs.push({
        id: String(d.id),
        ...(dispatchTurn ? {turn: dispatchTurn} : {}),
        at: String(d.at ?? ""),
        role: "supervisor",
        kind: "dispatch",
        text,
        tool: "",
        cmd: "",
        status: String(d.status ?? ""),
        thread: CAPITALIST_THREAD_ID,
        tier: "main",
        dispatch: String(d.id),
        ...(no ? {no} : {}),
        ...(atts.length ? {atts} : {}),
      });
    }
  }

  // 标题行内容：与左栏、任务树共用同一套取值链，见 `DispatchTitleRules.titleOf`。
  private dispatchRefTextOf(d: { title?: string; action?: string; acceptance?: string }): string {
    return DispatchTitleRules.of().titleOf(d);
  }

  // 指令正文：动作名换成中文并去掉开头的分类标签（`[supervisor-copy]` 是调度用的会话键）。
  private directiveTextOf(r: SupervisorDirective, fromSupervisor: boolean, rawText: string): string {
    const actionName = String(r.action ?? "");
    if (!fromSupervisor || !actionName || !rawText.toLowerCase().startsWith(actionName.toLowerCase())) {
      return rawText;
    }
    const rest = DirectiveRefRules.of().splitDirectiveTag(rawText.slice(actionName.length).trim()).body;
    return [zh.cmd(actionName), rest].filter(Boolean).join(" ");
  }

  // 指令落到了哪张派单：结果里的 `dispatch` 优先，否则从答复正文里认。
  private directiveTargetOf(r: SupervisorDirective): string {
    const res = r.result as { dispatch?: unknown; detail?: unknown } | undefined;
    const direct = String(res?.dispatch ?? "").trim();
    if (direct) return direct;
    const detail = String(res?.detail ?? "");
    const m =
      /派单\s+(D-[A-Za-z0-9][A-Za-z0-9-]{1,})/.exec(detail) ??
      /(?:已插入队列|已入队)[^\n]*?\s(D-[A-Za-z0-9][A-Za-z0-9-]{1,})/.exec(detail) ??
      /已建诊断单\s+(D-[A-Za-z0-9][A-Za-z0-9-]{1,})/.exec(detail);
    return m ? String(m[1] ?? "") : "";
  }

  // 申报的受理状态：与进程会话使用同一规则，规则定义在模型层。
  private mqStatusOf(e: Record<string, unknown>, ctx: LogCtx): string {
    return MqModel.of().receiptState(e, ctx.triagedMsgs.has(String(e.id ?? "")));
  }

  // 带会话号的记录归入对应进程的会话，不进监工流。
  private pushDirectiveMessages(msgs: ThreadMessage[], rows: SupervisorDirective[], ctx: LogCtx): void {
    for (const r of rows) {
      if (!ctx.fresh(r.at)) continue;
      if (String(r.thread ?? "")) continue;
      const ok = r.result?.ok;
      const scTarget = this.directiveTargetOf(r);
      // 落到暂停中的派单只算入队：动作用“待调度”，与“已执行”区分开。
      const held = ok === true && ctx.dispatchRows.some((d) => String(d.id) === scTarget && d.paused_at);
      const status = r.revoked_at
        ? "revoked"
        : r.consumed !== true
          ? "pending"
          : ok === true
            ? (held ? "pending" : "executed")
            : ok === false
              ? "rejected"
              : "";
      const fromSupervisor = r.via === "capitalist";
      const rawText = String(r.text ?? "");
      const shownText = this.directiveTextOf(r, fromSupervisor, rawText);
      // 指令自带的图只归这条指令。
      const scAtts = SourcesService.of().attachmentsOf({atts: (r as unknown as { atts?: unknown }).atts, text: r.text});
      const scNo = scTarget ? ctx.nos.get(scTarget) ?? "" : "";
      const scExtra = ctx.narrationLeftover.get(String(r.id ?? "")) ?? "";
      // 指令身份必须是消息编号：用户下发的是 `U2S`，监工自己生成的是 `S`。老记录不合形态时按过程块处理。
      const scMsgId = String(r.id ?? "").trim();
      const scHasMsg = MsgIdModel.of().isMsgNo(scMsgId);
      // 触发这条指令的用户消息号：实时回复气泡按本轮身份等待指令卡落成，卡片带此字段即可让位。
      const scTurn = String(r.msg_id ?? "").trim();
      msgs.push({
        id: scHasMsg ? scMsgId : this.sayBlockIdOf(r, scTarget, ctx),
        ...(scTurn ? {turn: scTurn} : {}),
        ...(scHasMsg ? {} : {view: true}),
        at: r.at,
        role: fromSupervisor ? "supervisor" : "user",
        kind: "say",
        text: `${fromSupervisor ? `调度指令：${shownText}` : rawText}${scExtra ? `\n${scExtra}` : ""}`,
        tool: "",
        cmd: "",
        status,
        // 用户气泡的尾标只读 delivery（见 web/lib/statusParts.js，缺字段按待送达）：
        // 只写 status 会让一条已执行的指令永远停在“待送达”。
        delivery: IdentityService.of().directiveDelivery(r),
        // 撤回是终态标记：气泡尾标据此显示“已撤回”，同时不再提供撤回按钮。
        ...(r.revoked_at ? {revoked: true} : {}),
        thread: CAPITALIST_THREAD_ID,
        tier: "main",
        // 指令 id 随卡下发，与同一轮叙述的 link 配对。
        link: String(r.id ?? ""),
        ...(scTarget ? {dispatch: scTarget} : {}),
        ...(scNo ? {no: scNo} : {}),
        ...(scAtts.length ? {atts: scAtts} : {}),
        ...(r.action ? {action: r.action} : {}),
        ...(r.result
          ? {
            ok: r.result.ok,
            reason: r.result.reason,
            detail: String(r.result.detail ?? ""),
          }
          : {}),
      });
    }
  }

  // 按时间与 id 排序后截断，并算分层计数与“还有更早”。
  private assembleLog(
    msgs: ThreadMessage[],
    rows: Array<Record<string, unknown>>,
    ctx: LogCtx,
  ): SupervisorLogView {
    const merged = this.mergeSameMsg(msgs);
    merged.sort((a, b) => SourcesService.of().atTs(a.at) - SourcesService.of().atTs(b.at) || a.id.localeCompare(b.id));
    // 分层计数一并回给前端，主流程与过程日志各用自己的条数。
    const main = merged.filter((m) => m.tier !== "log").length;
    return {
      thread: CAPITALIST_THREAD_ID,
      total: merged.length,
      since_hours: ctx.hours,
      main,
      log: merged.length - main,
      /*
       * “还有更早的”只由时间窗决定：窗外仍有属于当前会话代的事件或派单记录时才为真。
       * 窗口内消息多少都不点亮入口——条数被截断不代表窗外还有历史。
       * 会话下界之前的记录属于上一轮对话，不提供展开：那里无当前会话的内容。
       */
      has_older:
        rows.some((e) => ctx.olderThanWindow((e as { at?: unknown }).at)) ||
        ctx.dispatchRows.some((d) => ctx.olderThanWindow(d.at)),
      // limit>0 时只下发最新 limit 条（未读水位等轻量调用）；limit=0 按时间窗全量下发。
      // 与会话消息同一出口：字段级改写只在 maskThreadMessage 一处维护。
      messages: (ctx.limit > 0 ? merged.slice(Math.max(0, merged.length - ctx.limit)) : merged).map((m) =>
        MessageRenderService.of().maskThreadMessage(m, ctx.nos),
      ),
    };
  }

  /** 指令缺消息号时的过程块身份：归属取指令指向的派单，取不到时归监工面板。 */
  private sayBlockIdOf(r: SupervisorDirective, target: string, ctx: LogCtx): string {
    const ms = Math.round(SourcesService.of().atTs(String(r.at ?? "")) * 1000);
    const no = TasksModel.of().taskNoOfDispatchId(target);
    return IdentityService.of().blockId(ctx.nextProcNo(no > 0 ? String(no) : "", ms), PROC_SEGMENTS.say, 1);
  }

  /**
   * 同一句话会有两条记录：对话消息与指令卡共用消息编号。
   * 合成一条，执行结果以指令卡为准——否则用户只看到“待送达”，失败原因整段丢掉。
   */
  private mergeSameMsg(msgs: ThreadMessage[]): ThreadMessage[] {
    const seen = new Map<string, ThreadMessage>();
    const out: ThreadMessage[] = [];
    for (const m of msgs) {
      const prev = seen.get(m.id);
      if (!prev) {
        seen.set(m.id, m);
        out.push(m);
        continue;
      }
      Object.assign(prev, {
        ...(m.status ? {status: m.status} : {}),
        ...(m.ok !== undefined ? {ok: m.ok} : {}),
        ...(m.action ? {action: m.action} : {}),
        ...(m.reason ? {reason: m.reason} : {}),
        ...(m.detail ? {detail: m.detail} : {}),
        ...(m.link ? {link: m.link} : {}),
        ...(m.revoked ? {revoked: true} : {}),
        // 轮次身份以带记录的指令卡为准：首条对话气泡不带 turn，合并时不能被吞掉。
        ...(m.turn ? {turn: m.turn} : {}),
      });
      // 撤回投影按消息编号写在合并前的各自身上，合并时以最后一条记录的判定为准，
      // 否则后到的指令卡收尾后，首条对话气泡仍可能保留旧的可撤回标记。
      if (m.revocable !== undefined) prev.revocable = m.revocable;
      if (m.dispatched !== undefined) prev.dispatched = m.dispatched;
      if (m.revoke_scope !== undefined) prev.revoke_scope = m.revoke_scope;
    }
    return out;
  }

  buildSupervisorLog(
    root: string,
    opts: { limit?: number; hours?: number } = {},
  ): SupervisorLogView {
    // 显式传 0 表示不按条数截断、按时间范围取全；正数限制在 1..400，未传按 120。
    const limit =
      opts.limit === 0 ? 0 : Math.max(1, Math.min(Math.floor(opts.limit ?? 120) || 120, 400));
    // 时间窗过滤事件年龄，历史上发过的指令不重放。
    const hours = Number.isFinite(opts.hours) && (opts.hours as number) >= 0 ? (opts.hours as number) : 6;
    const cutTs = hours > 0 ? Date.now() / 1000 - hours * 3600 : 0;
    const fp = this.logCacheKey(root, limit, hours);
    const hit = this.supervisorLogCache;
    if (fp && hit && hit.root === root && hit.key === fp) return hit.value;

    const rows = MessageLogsService.of().readJsonlFromTail(SourcesService.of().eventsFile(root), 2_000_000);
    const ctx = this.buildLogCtx(root, rows, {cutTs, limit, hours});
    const msgs = this.collectEventMessages(rows, ctx);
    this.pushDispatchMessages(msgs, ctx);
    const directives = DirectService.of().listSupervisorDirectives(root) as SupervisorDirective[];
    this.pushDirectiveMessages(msgs, directives, ctx);
    RevokedMessageService.of().apply(root, msgs, directives, ctx.dispatchRows, rows);
    const value = this.assembleLog(msgs, rows, ctx);
    if (fp) this.supervisorLogCache = {root, key: fp, value};
    return value;
  }

  poolSummaryForMetrics(root: string): DispatchTally {
    const base = TasksModel.of().taskSummary(root);
    if (base.accepted === 0) return base;
    const status = new Map<string, string>();
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (d.id && typeof d.status === "string") status.set(d.id, d.status);
    }
    let stale = 0;
    for (const t of TasksModel.of().readTasks(root)) {
      if (t.state !== TASK_STATE.accepted || !t.dispatch) continue;
      const s = status.get(String(t.dispatch));
      if (s !== undefined && s !== DISPATCH_STATUS.done) stale += 1;
    }
    if (stale === 0) return base;
    return {...base, accepted: base.accepted - stale, remaining: base.remaining + stale};
  }

  // 写操作后清空日志视图缓存，让下一次读取立刻看到新事件。
  clearSupervisorLogCache(): void {
    this.supervisorLogCache = null;
  }
}

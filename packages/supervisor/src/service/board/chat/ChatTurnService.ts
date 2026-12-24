/**
 * 对话轮次：校验请求、组装提示、调用模型、结算回复并写出结果帧。两条对话路径共用此编排。
 */

import {API_CODE, ApiError, AppError, CHANNEL_CODE, ChannelError, DialogError} from "../../../kernel/Errors";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {FaultService} from "../../channel/FaultService";
import type {WorkerHost} from "../../worker/WorkerHandle";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {LIMITS as GUARD_LIMITS} from "../../../model/guard/Limits";
import {MessagesModel} from "../../../model/message/MessagesModel";
import {MessageWriteService} from "./MessageWriteService";
import {MsgIdModel} from "../../../model/message/MsgIdModel";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {QuotaService} from "../../loop/QuotaService";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../../model/record/WorkersModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {TasksModel} from "../../../model/record/TasksModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {ActivityService} from "../../worker/ActivityService";
import {ChatSettleService} from "./ChatSettleService";
import {DirectService} from "../../channel/DirectService";
import {ChatAskService} from "../../channel/ChatAskService";
import {AskModelResult} from "../../channel/ChatTypes";
import {ParseReplyService} from "../../channel/ParseReplyService";
import {PauseModel} from "../../../model/record/PauseModel";
import {MemoryService} from "../../context/MemoryService";
import {MsgViewService} from "../message/MsgViewService";
import {SupervisorContextService} from "../../context/SupervisorContextService";
import {ReloadCompareService} from "../../context/ReloadCompareService";
import {ReloadGuardService} from "../../context/ReloadGuardService";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {AssetsService} from "../AssetsService";
import {CmdArgsService} from "../command/CmdArgsService";
import {ChatPreemptService} from "./ChatPreemptService";
import {CmdContextService} from "../command/CmdContextService";
import {CmdQuoteService} from "../command/CmdQuoteService";
import {CommandRouterService} from "../command/CommandRouterService";
import {SupervisorPolicyService} from "./SupervisorPolicyService";
import {SettingsService} from "../view/SettingsService";
import {MessageRenderService} from "../message/MessageRenderService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {MessageSnapshotService} from "../message/MessageSnapshotService";
import {SourcesService} from "../message/SourcesService";
import {ThreadsService} from "../thread/ThreadsService";
import {ViewsService} from "../view/ViewsService";
import {SkillsService} from "../../SkillsService";
import {SupervisorModelService} from "../../judge/SupervisorModelService";
import {SUPERVISOR_THREAD, SUPERVISOR_VIA, ChatDirectionService} from "./ChatDirectionService";
import {type ChatPromptInput, type ContextBlocks, ChatPromptService} from "./ChatPromptService";
import {TurnDispatchService, type DispatchOutcome} from "./TurnDispatchService";


// `/api/capitalist-chat` 的请求体：正文、会话键与界面选中的引用与技能。
export interface ChatTurnBody {
  text?: string;
  thread?: string;
  via?: string;
  quote?: string;
  quote_text?: string;
  skills?: unknown[];
}


// 写帧出口：HTTP 层传入什么就写什么，本层不识别 `res`。
export interface ChatSink {
  // 写 SSE 响应头。只在第一次推帧前调用一次。
  head: () => void;
  // 写一帧；序列化在实现方。
  data: (obj: unknown) => void;
  // 结束响应。
  end: () => void;
}


export interface ChatTurnInput {
  root: string;
  body: ChatTurnBody;
  // 监工模型调用凭据；无则用宿主登录态。
  token?: string;
  // 对话所用宿主。由上层解析：本层不识别适配层的宿主注册表。
  host?: WorkerHost | null;
}


// 归一后的请求：只做字符串裁剪、编号校验与技能裁剪，不读盘、不发帧。
export interface TurnRequest {
  text: string;
  thread: string;
  via: string;
  quote: string;
  quoteFallback: string;
  skills: string[];
}


type ThreadRow = ReturnType<ThreadsService["buildThreads"]>[number];


/**
 * 两条路径共用的只读快照：会话归属、派单线索与提示词入参；不写盘、不发帧。
 * 仅保留调用方实际需要读取的字段：记录投影与任务标题等中间量留在 {@link collectTurnFacts} 内部。
 */
export interface TurnFacts {
  threads: ThreadRow[];
  running: ThreadRow[];
  queued: number;
  failed: number;
  me: ThreadRow | null | undefined;
  threadDispatch: Dispatch | null | undefined;
  taskShard: string;
  talkDispatch: string;
  talkNoNum: number;
  talkNo: string;
  quoteText: string;
  facts: ChatPromptInput;
}


// 工作进程会话一轮的收尾参数：发起方、回复正文、执行说明、归属派单与可选故障。
interface WorkerFinishArgs {
  /*
   * 这条回复的发起方决定方向段，不按消息显示的面板判定。
   * 进程会话里由宿主模型作答记 `worker`；进度提示、字数超限、登记失败、通道报错都由监工侧写出，记 `supervisor`。
   */
  from: "worker" | "supervisor";
  reply: string;
  applied: string;
  dispatch?: string;
  error?: string;
  /*
   * 回复的消息编号：本轮推过正文时由调用方算好，收尾沿用同一编号，界面用落成消息替换实时正文。
   */
  replyId?: string;
  // 有故障时写流内错误帧（带 code / scope），否则写 done 帧。
  failure?: AppError;
}


// 进行中登记的写盘结果：失败原因仅在不成功时有值。
interface SayOutcome {
  ok: boolean;
  err: string;
}


// 补充内容的目标：派单号、派生链与派单记录（按会话补查后可能为空）。
interface WorkerTarget {
  dispatch: string;
  lineage: string;
  record: Dispatch | null;
}

export class ChatTurnService {
  private static instance: ChatTurnService | null = null;

  static of(): ChatTurnService {
    return (ChatTurnService.instance ??= new ChatTurnService());
  }

  // 通道故障按上游判定分到三个 `ChannelError`，其余归 `DialogError`；SSE 错误帧据此带 code 与 scope。
  private chatFailureOf(text: string): AppError {
    const kind = FaultService.of().judgeFault("reply", text);
    if (kind === "quota") return new ChannelError(CHANNEL_CODE.quota_exhausted, text);
    if (kind === "auth") return new ChannelError(CHANNEL_CODE.auth_required, text);
    if (kind === "rate") return new ChannelError(CHANNEL_CODE.rate_limited, text);
    return new DialogError(text);
  }

  // 校验并归一请求体；不读盘，引用原文留在编排层按编号解析，正文为空抛 bad_request。
  private readTurnRequest(body: ChatTurnBody): TurnRequest {
    const text = ParseUtils.asText(body.text) ?? "";
    let thread = ParseUtils.asText(body.thread) ?? "";
    const via = ParseUtils.asText(body.via) ?? "";
    let quote = CmdArgsService.of().asCommandId(body.quote, "quote") ?? "";
    /*
     * 监工窗口的会话键不是任务会话：按空串处理。
     * 监工窗口的会话键向下传递时，会把全局对话里的动作当作“会话内要求”，折算为对某张派单的追加。
     */
    if (thread === SUPERVISOR_THREAD) thread = "";
    /*
     * 引用目标只认消息编号。
     *
     * 界面已不再为无编号的卡片提供引用按钮，本层再次拦截：内容指纹、视图块 id、
     * 本地回显的临时身份一旦进了提示词，模型会原样写成 `#hhs87c` 这类体系外编号，
     * 再随回复回流到界面，用户看到的编号因此多出一套。
     */
    if (quote && !MsgIdModel.of().isMsgNo(quote)) quote = "";
    const quoteFallback = CmdArgsService.of().asCommandText(body.quote_text);
    // 界面选中的技能：只取名字，最多五个，顺序即用户在界面上的选择顺序。
    const skills = Array.isArray(body.skills)
      ? body.skills.map((s) => String(s ?? "").trim()).filter(Boolean).slice(0, 5)
      : [];
    if (!text) throw new ApiError(API_CODE.bad_request, "没有内容");
    return {text, thread, via, quote, quoteFallback, skills};
  }

  // 读取任务根当前状态，组装提示词入参与会话归属；各段字面量在 chatPrompt.ts。
  private collectTurnFacts(root: string, req: TurnRequest): TurnFacts {
    const state = TaskStateModel.of().load(root);
    const capitalist = ViewsService.of().buildSupervisorStatus(root);
    const threads = ThreadsService.of().buildThreads(root);
    const running = threads.filter((t) => t.status === WORKER_STATUS.running || t.status === WORKER_STATUS.starting);
    const queued = threads.filter((t) => t.status === "queued").length;
    const failed = threads.filter((t) => t.status === WORKER_STATUS.failed).length;
    const me = req.thread ? threads.find((t) => t.id === req.thread) : null;
    const threadWorker = req.thread && !me ? WorkersModel.of().listWorkers(root).find((w) => w.id === req.thread) : null;
    const threadDispatch = threadWorker?.dispatch
      ? DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === String(threadWorker.dispatch))
      : null;
    const taskShard = String(me?.shard ?? threadDispatch?.shard ?? "");
    const taskTitle = String(me?.title ?? (threadDispatch ? MessageSnapshotService.of().dispatchTitle(threadDispatch) : "") ?? "");
    const talkDispatch = String(me?.dispatch ?? threadDispatch?.id ?? "");
    const talkNoNum = talkDispatch ? TasksModel.of().taskNoOfDispatchId(talkDispatch) : 0;
    const talkNo = talkNoNum > 0 ? String(talkNoNum) : "";

    const facts: ChatPromptInput = {
      text: req.text, thread: req.thread, viaSupervisor: req.via === SUPERVISOR_VIA,
      quote: req.quote,
      quoteText: req.quote ? CmdQuoteService.of().resolveQuoteText(root, req.thread, req.quote, req.quoteFallback) : "",
      quoteDispatch: "",
      taskShard, taskTitle, talkDispatch, talkNo,
      talkNoLabel: talkNo ? IdFormatUtils.of().taskNoLabel(Number(talkNo)) : "",
      alive: Boolean(me), status: String(me?.status ?? ""), settled: Boolean(me?.settled),
      durationSec: Number(me?.duration_sec ?? 0), last: String(me?.last ?? ""),
      digest: req.thread && me?.worker
        ? CmdContextService.of().workerDigest(WorkersModel.of().loadWorker(root, String(me.worker)) ?? {})
        : "",
      paused: PauseModel.of().readPause(root) !== null,
      brief: "", policy: "", goal: String(state?.target ?? "").trim(),
      parallel: capitalist.parallel, runningCount: running.length,
      queued, failed, idleQueue: false, nextAction: String(state?.next_action ?? ""),
      threadTotal: threads.length,
      doneTotal: threads.filter((t) => t.status === WORKER_STATUS.done || t.status === WORKER_STATUS.exited).length,
      runningNames: running.map((t) => `${IdFormatUtils.of().taskNoLabel(Number(t.no))} ${t.title || t.shard || t.id}${t.worker ? ` - ${t.worker}` : ""}`),
    };

    return {
      threads, running, queued, failed, me, threadDispatch,
      taskShard, talkDispatch, talkNoNum, talkNo, quoteText: facts.quoteText, facts,
    };
  }

  /**
   * 一轮对话的收尾：写结算记录与回复事件，再按成败下发 error / done 帧并结束响应。
   * 正文为空表示本轮只登记了指令，未含对话内容。
   */
  private finishWorkerTurn(
    root: string, req: TurnRequest, userMsg: ReturnType<MessageWriteService["recordUserMessage"]>,
    sse: (obj: unknown) => void, end: () => void, args: WorkerFinishArgs,
  ): void {
    ChatSettleService.of().settleChat(root, {
      msg_id: userMsg.id,
      verdict: args.reply ? "answered_only" : "amended",
      text: req.text,
      thread: req.thread,
      ...(args.dispatch ? {dispatch: args.dispatch} : {}),
      ...(args.error ? {error: args.error} : {}),
    });
    // 方向随发起方取：宿主模型作答记 W2U，监工侧的提示与报错记 S2U，与消息显示在哪个面板无关。
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: req.text,
      reply: args.reply,
      want: "",
      applied: args.applied,
      thread: req.thread,
      from: args.from,
      msg_id: args.replyId || MsgIdModel.of().replyMsgIdOf(args.from, userMsg.id),
    });
    if (args.failure) {
      sse({kind: "error", code: args.failure.code, scope: args.failure.scope, text: args.reply});
    } else {
      sse({kind: "done", reply: args.reply, display: args.reply, want: "", applied: args.applied});
    }
    end();
  }

  /**
   * 调一次模型并流式回放正文：首帧带回复编号与发起方，增量经统一出口；结束时清空尾部缓冲、停止心跳、退出监工动作态。
   * 编号由调用方算好、收尾沿用同一编号，界面用落成消息替换实时正文，不重复推送正文。
   */
  private async streamReply(
    input: {
      root: string;
      prompt: string;
      sessionId: string;
      statusText: string;
      replyId: string;
      from: "worker" | "supervisor";
      signal: AbortSignal;
      sse: (obj: unknown) => void;
      token?: string;
      host?: WorkerHost | null | undefined;
    },
  ): Promise<AskModelResult> {
    const {root, prompt, sessionId, statusText, replyId, from, signal, sse} = input;
    const leaveChat = ActivityService.of().enterSupervisorAction("chat");
    // 模型输出首个 token 前不写入任何字节，界面显示为无回复；状态帧负责显示等待状态。
    sse({kind: "status", text: statusText, reply: replyId, from});
    const beat = setInterval(() => sse({kind: "status", text: statusText}), 3_000);
    const chatHost = input.host ?? null;
    const stream = MessageRenderService.of().replyStream((f) => sse(f), ThreadNoService.of().dispatchNoTable(root));
    return ChatAskService.of().askModelStream({
      prompt,
      sessionId,
      cwd: root,
      ...(chatHost ? {host: chatHost} : {}),
      effort: SupervisorRecordModel.of().loadSupervisor(root)?.effort ?? "high",
      model: SupervisorModelService.of().supervisorModelOf(root),
      ...(input.token ? {token: input.token} : {}),
      signal,
      onDelta: stream.onDelta,
    }).finally(() => {
      stream.flush();
      clearInterval(beat);
      leaveChat();
    });
  }

  /**
   * 对话提示词里的技能段：按技能名解析 SKILL.md 的绝对路径。
   *
   * 名单来自界面选择，扫描范围与监工一致；解析不到的技能写明缺失，不当作已加载。
   */
  private skillBlockOfPrompt(root: string, skills: readonly string[]): string {
    if (skills.length === 0) return "";
    const entries = skills.map((name) => ({
      name,
      path: SkillsService.of().findSkill(root, name)?.path ?? "",
    }));
    return ChatPromptService.of().skillBlockOf(entries);
  }

  /**
   * 已结束派单的普通消息：在对应派单的原会话中续接回复。
   * 会话 id 取自最近一次执行记录；抢占、通道失败与成功收尾分别落对应帧。
   */
  private async resumeWorkerConversation(
    input: ChatTurnInput, req: TurnRequest, facts: TurnFacts,
    userMsg: ReturnType<MessageWriteService["recordUserMessage"]>,
    ranWorker: WorkerRecord | undefined,
    sse: (obj: unknown) => void, end: () => void,
    finish: (args: WorkerFinishArgs) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const {root} = input;
    const {me, talkDispatch, taskShard, facts: promptInput} = facts;
    const {text, thread} = req;
    const liveSession = String(
      (ranWorker as unknown as { ai_session?: string } | null)?.ai_session ?? "",
    ).trim();
    const sessionId =
      liveSession || CommandRouterService.of().workerSessionId(String(talkDispatch ?? ""));
    const prompt = ChatPromptService.of().endedDispatchPrompt(promptInput) +
      ChatTurnService.of().skillBlockOfPrompt(root, req.skills);
    const replyId = MsgIdModel.of().replyMsgIdOf("worker", userMsg.id);
    const r = await ChatTurnService.of().streamReply({
      root, prompt, sessionId, statusText: "正在续接会话", replyId, from: "worker",
      ...(input.token ? {token: input.token} : {}),
      host: input.host, signal, sse,
    });
    if (r.aborted) {
      ChatPreemptService.of().replyPreempted(root, {msgId: userMsg.id, text, thread, sse, end});
      return;
    }
    if (!r.ok) {
      const quota = FaultService.of().isQuotaText(r.text);
      if (quota) QuotaService.of().markQuotaExhausted(root, r.text);
      /*
       * 通道拒绝要写入一条回复：只写 applied 时内容仅进状态行，
       * 本轮结束后状态行随即被完成文案覆盖，用户看到的是“已发送但无回复”。
       */
      const hurt = quota ? r.text : `对话通道不可用：${r.text}${SettingsService.of().chatAuthHint(root)}`;
      finish({
        from: "supervisor",
        reply: hurt,
        applied: "",
        error: hurt,
        failure: ChatTurnService.of().chatFailureOf(hurt)
      });
      return;
    }
    QuotaService.of().clearQuotaExhausted(root);
    AssetsService.of().noteSupervisorModelUsed(root, r.context_model ?? "");
    // 本段正文由对应派单的宿主会话生成，发起方是工作进程。
    finish({from: "worker", reply: r.text.trim(), applied: "", replyId});
  }

  /**
   * 将本轮用户消息登记进消息流：原文、界面选中的技能、引用与归属派单号，方向按承接方判定。
   * 两条路径共用，登记字段与顺序只此一处。
   */
  private recordChatMessage(
    root: string, req: TurnRequest, facts: TurnFacts,
  ): ReturnType<MessageWriteService["recordUserMessage"]> {
    const {text, thread, via, quote, skills} = req;
    const {quoteText, talkDispatch} = facts;
    return MessageWriteService.of().recordUserMessage(root, {
      text,
      thread,
      ...(skills.length ? {skills} : {}),
      ...(quote ? {quote, quoteText} : {}),
      ...(talkDispatch ? {taskNo: TasksModel.of().taskNoOfDispatchId(talkDispatch) || "S0"} : {}),
      direction: ChatDirectionService.of().chatDirectionOf({thread, via}),
    });
  }

  /**
   * 将进行中消息登记到目标派单：带引用时写入被引用指令，否则经 `say` 命令入队。
   * 只写记录，不调模型、不发帧；失败原因交回调用方，由调用方组成给用户的答复。
   */
  private registerWorkerSay(
    root: string, req: TurnRequest, facts: TurnFacts,
    userMsg: ReturnType<MessageWriteService["recordUserMessage"]>, body: string,
    target: { dispatch: string; lineage: string },
  ): SayOutcome {
    const {text, thread, quote, skills} = req;
    const {me, quoteText} = facts;
    if (quote) {
      const ok = CmdQuoteService.of().writeQuotedDirect(root, {
        text: body,
        shard: String(me?.shard ?? ""),
        thread,
        quote,
        quoteText,
        msgId: userMsg.id,
        ...(target.lineage ? {lineage: target.lineage} : {}),
        ...(target.dispatch ? {target: target.dispatch} : {}),
        ...(skills.length ? {skills} : {}),
      });
      return ok ? {ok: true, err: ""} : {ok: false, err: "指令写入失败"};
    }
    const args = CmdQuoteService.of().sayArgsOf({
      text: body,
      thread,
      msgId: userMsg.id,
      shard: String(me?.shard ?? ""),
      lineage: target.lineage,
      dispatch: target.dispatch,
      ...(skills.length ? {skills} : {}),
    });
    args.push("--root", root);
    const said = CmdQuoteService.of().runCli(args);
    return said.code === 0
      ? {ok: true, err: ""}
      : {ok: false, err: (said.stderr || "").slice(0, 120) || "命令行未返回原因"};
  }

  /**
   * 会话所在任务仍有待答问题时，本轮内容应派给所提问题所属的派单。
   *
   * 新派单接手任务后（原派单上报、退出，新派单接手同一会话），用户在这条会话中补充的内容
   * 原本会按“会话上的活动派单”派给新派单：被提问的派单无法收到答复，新派单却收到与所提问题无关的内容。
   * 归属按任务号判断，跨任务的会话不会命中。
   */
  private pendingAskTarget(
    root: string, me: TurnFacts["me"], threadDispatch: TurnFacts["threadDispatch"],
  ): string {
    const no = TasksModel.of().taskNoOfDispatchId(String(me?.dispatch ?? threadDispatch?.id ?? ""));
    if (no <= 0) return "";
    const asks = InboxModel.of().openInboxAsks(root)
      .filter((q) => TasksModel.of().taskNoOfDispatchId(String(q.dispatch ?? "")) === no);
    if (asks.length === 0) return "";
    const latest = asks.reduce((a, b) => (Number(b.at_ts ?? 0) >= Number(a.at_ts ?? 0) ? b : a));
    return String(latest.dispatch ?? "");
  }

  /**
   * 定位本轮补充内容要并进的派单。
   *
   * 会话按派生链键组织时 `threadDispatch` 读取失败，需按会话上的派单 id 再查一次，
   * 否则“排队中的派单”会被误判为“已结束的派单”，用户的补充要求会丢失。
   */
  private workerTargetOf(
    root: string, me: TurnFacts["me"], threadDispatch: TurnFacts["threadDispatch"], text: string,
  ): WorkerTarget {
    const dispatch =
      String(ChatTurnService.of().pendingAskTarget(root, me, threadDispatch) || me?.dispatch || threadDispatch?.id || "") ||
      MessageRenderService.of().targetFromText(root, text);
    const record = ((): Dispatch | null => {
      if (threadDispatch && String(threadDispatch.id) === dispatch) return threadDispatch;
      return SourcesService.of().readDispatchesBoard(root).find((d) => String(d.id) === dispatch) ?? null;
    })();
    return {dispatch, lineage: String(me?.lineage ?? threadDispatch?.lineage ?? ""), record};
  }

  /**
   * 消息能否并入进行中派单：进程运行中、派单在排队，或派单尚未启动。
   * 三种情形共用登记通路，只有给用户的答复文案不同。
   */
  private inFlightStageOf(
    me: TurnFacts["me"], record: Dispatch | null,
  ): "" | "onDuty" | "queued" | "opening" {
    if (me && (me.status === WORKER_STATUS.running || me.status === WORKER_STATUS.starting)) return "onDuty";
    if (String(me?.status ?? "") === "queued") return "queued";
    if (!me && String(record?.status ?? "") === DISPATCH_STATUS.open) return "opening";
    return "";
  }

  // 工作进程会话的一轮对话：进行中登记补充要求，或在已结束派单的原会话续接回复。
  private async runWorkerTurn(
    input: ChatTurnInput, req: TurnRequest, facts: TurnFacts, sink: ChatSink, signal: AbortSignal,
  ): Promise<void> {
    const {root} = input;
    const {text, thread} = req;
    const {me, threadDispatch} = facts;

    /*
     * 技能分两条路下发，用户原文都不改写。
     *
     * 派单仍在执行：经 `say` 登记，正文并入目标派单动作，进程在下一个动作间隙获取该消息；
     * 技能名随记录另存，投递时补上 SKILL.md 绝对路径——执行中进程无法取得派单提示词里的
     * 技能块，仅提供名字时仍需自行查找。
     * 派单已结束：沿原会话续答，技能段直接拼进续答提示词，见 `resumeWorkerConversation`。
     */
    const userMsg = ChatTurnService.of().recordChatMessage(root, req, facts);
    const target = ChatTurnService.of().workerTargetOf(root, me, threadDispatch, text);
    const sse = (obj: unknown): void => sink.data(obj);
    // 逐字回放要按事件流下发；缺少 SSE 响应头时，浏览器会缓冲到响应结束才渲染。
    sink.head();
    const finish = (args: WorkerFinishArgs): void =>
      ChatTurnService.of().finishWorkerTurn(root, req, userMsg, sse, sink.end, args);
    // 提示由监工侧写出：只登记了要求、没有对话正文，发起方不是工作进程。
    const ack = (applied: string, extra: { dispatch?: string; error?: string } = {}): void =>
      finish({from: "supervisor", reply: "", applied, ...extra});
    if (text.length > GUARD_LIMITS.maxSayChars) {
      ack(`消息共 ${text.length} 字，超出单次派单可携带的上限，请分段发送`, {error: "超出单条上限"});
      return;
    }
    // 会话 id 取自目标派单最近一次执行记录。
    const ranWorker = target.dispatch
      ? [...WorkersModel.of().listWorkers(root)].reverse().find((w) => String(w.dispatch ?? "") === target.dispatch)
      : undefined;
    /*
     * 目标派单与会话上的活动派单并非同一派单时（内容改派给待答问题的派单），
     * 进程状态只能以目标派单为准：借用其他派单的运行状态会将“已上报待裁决”误报为“执行中的进程会收到”。
     */
    const stage = ChatTurnService.of().inFlightStageOf(
      String(me?.dispatch ?? "") === target.dispatch ? me : null,
      target.record,
    );
    if (stage) {
      const said = ChatTurnService.of().registerWorkerSay(root, req, facts, userMsg, text, target);
      if (!said.ok) {
        ack(`登记失败：${said.err}`, {dispatch: target.dispatch, error: said.err});
        return;
      }
      ack(
        stage === "onDuty"
          ? "已登记到当前派单，执行中的进程随后会收到"
          : "已登记到当前派单，启动后一并下发",
        {dispatch: target.dispatch},
      );
      return;
    }

    // 已结束派单的普通消息：在原会话中续接回复。
    await ChatTurnService.of().resumeWorkerConversation(input, req, facts, userMsg, ranWorker, sse, sink.end, finish, signal);
  }

  /**
   * 解析本轮监工对话使用的会话 id。
   *
   * 监工介入（via === SUPERVISOR_VIA）不能复用工作进程的 ai_session，否则工作进程的完整上下文
   * （包括“你是独立的工作进程”这类系统提示）会进入监工对话，两种角色相互混淆。监工介入一律用
   * 监工自己的会话，工作进程的执行内容只经 mine 块摘要以纯文本进入提示。
   * 监工会话超限时由 supervisorChatTurnSessionId 换代；本轮会话已在登记消息前取过一次，本步骤复用同一代。
   */
  private resolveSupervisorSessionId(
    root: string, facts: TurnFacts, req: TurnRequest, turnSession: string,
  ): string {
    const {me} = facts;
    const {via} = req;
    // 优先用工作进程记录上的 ai_session；旧记录缺少 ai_session 字段时才回退到基名。
    const liveSession = String((me as unknown as { ai_session?: string } | null)?.ai_session ?? "").trim();
    return via === SUPERVISOR_VIA
      ? turnSession || SupervisorContextService.of().supervisorChatTurnSessionId(root)
      : me
        ? liveSession || CommandRouterService.of().workerSessionId(String(me.dispatch ?? ""))
        : turnSession || SupervisorContextService.of().supervisorChatTurnSessionId(root);
  }

  /**
   * 记录本轮监工会话的上下文用量：模型回传了用量就直接记；否则按会话估算并标注为估算值。
   * 工作进程会话（me 存在）不记监工上下文。
   */
  private recordTurnContext(
    root: string, me: TurnFacts["me"], sessionId: string, r: AskModelResult,
  ): void {
    if (me) return;
    if (r.context_used) {
      SupervisorContextService.of().recordSupervisorContext(root, {
        used: r.context_used,
        window: r.context_window ?? 0,
        model: r.context_model ?? "",
      });
    } else {
      const estimated = SupervisorContextService.of().estimateSessionContextTokens(sessionId);
      if (estimated !== null) {
        SupervisorContextService.of().recordSupervisorContext(root, {
          used: estimated,
          window: r.context_window ?? 0,
          model: r.context_model ?? "",
          estimate: true,
        });
      }
    }
  }

  /**
   * 监工通道失败收尾：按上游判定写入额度标记，写结算记录与回复事件，再下发错误帧并结束响应。
   * 失败原因要留在消息流里，不能只靠会被完成文案覆盖的状态行。
   */
  private finishSupervisorFailure(
    root: string, req: TurnRequest, userMsg: ReturnType<MessageWriteService["recordUserMessage"]>,
    r: AskModelResult, sse: (obj: unknown) => void, end: () => void,
  ): void {
    const quota = FaultService.of().isQuotaText(r.text);
    if (quota) QuotaService.of().markQuotaExhausted(root, r.text);
    const hurt = quota ? r.text : `对话通道不可用：${r.text}${SettingsService.of().chatAuthHint(root)}`;
    const failure = ChatTurnService.of().chatFailureOf(hurt);
    ChatSettleService.of().settleChat(root, {
      msg_id: userMsg.id,
      verdict: "answered_only",
      text: req.text,
      thread: req.thread,
      error: hurt,
    });
    // 通道失败由监工侧报出，方向记 `S2U`。
    const from = "supervisor" as const;
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: req.text,
      reply: hurt,
      want: "",
      applied: "",
      thread: req.thread,
      from,
      msg_id: MsgIdModel.of().replyMsgIdOf(from, userMsg.id),
    });
    sse({kind: "error", code: failure.code, scope: failure.scope, text: hurt});
    end();
  }

  /**
   * 撤回命中进行中对话轮次时的收尾：不解析模型动作、不写派单指令，按 `revoked` 结算，
   * 回复固定告知“已撤回，不再派单”。指令落盘层对撤回墓碑还有一次兜底，这里保证本轮对话本身
   * 不被记成 `dispatched`，也不产生“待处理问题”污染后续上下文。
   */
  private finishRevokedTurn(input: {
    root: string; req: TurnRequest; userMsg: ReturnType<MessageWriteService["recordUserMessage"]>;
    replyId: string; sse: (obj: unknown) => void; end: () => void;
  }): void {
    const outcome: DispatchOutcome = {
      acted: false,
      directiveId: "",
      dispatchText: "",
      applied: "用户撤回，本轮不再派单",
      settleVerdict: "revoked",
      settleDispatch: "",
      settleAction: "revoke",
      settleError: "",
      multiDirectiveIds: [],
    };
    ChatTurnService.of().finishSupervisorTurn({
      ...input,
      reply: "已撤回，不再派单。",
      want: "",
      outcome,
    });
  }

  /**
   * 监工一轮的收尾：结算落盘记录、写回复事件、经统一出口渲染完成帧并结束响应；实时帧与重建同源。
   */
  private finishSupervisorTurn(input: {
    root: string; req: TurnRequest; userMsg: ReturnType<MessageWriteService["recordUserMessage"]>;
    replyId: string; reply: string; want: string; outcome: DispatchOutcome;
    sse: (obj: unknown) => void; end: () => void;
  }): void {
    const {root, req, userMsg, replyId, reply, want, outcome, sse, end} = input;
    const settled = ChatSettleService.of().settleChat(root, {
      msg_id: userMsg.id,
      verdict: outcome.settleVerdict,
      text: req.text,
      thread: req.thread,
      ...(outcome.settleDispatch ? {dispatch: outcome.settleDispatch} : {}),
      ...(outcome.multiDirectiveIds.length ? {dispatches: outcome.multiDirectiveIds} : {}),
      ...(outcome.settleAction ? {action: outcome.settleAction} : {}),
      ...(outcome.settleError ? {error: outcome.settleError} : {}),
    });
    // 监工作答，方向记 `S2U`；会话内介入时 thread 指向被介入的进程会话，方向不变。
    const from = "supervisor" as const;
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: req.text,
      reply,
      want,
      applied: outcome.applied,
      ...(outcome.acted ? {acted: true} : {}),
      ...(outcome.acted && outcome.dispatchText ? {dispatch_text: outcome.dispatchText} : {}),
      ...(outcome.acted && outcome.directiveId ? {directive: outcome.directiveId} : {}),
      ...(outcome.multiDirectiveIds.length ? {directives: outcome.multiDirectiveIds} : {}),
      thread: req.thread,
      from,
      msg_id: replyId,
    });
    const nos = ThreadNoService.of().dispatchNoTable(root);
    const show = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    const display = show(MsgViewService.of().supervisorReplyView({
      reply, want, applied: outcome.applied, acted: outcome.acted, dispatch_text: outcome.dispatchText,
    }));
    sse({
      kind: "done", reply: display, display, want: show(want), applied: show(outcome.applied),
      ...(outcome.acted && outcome.directiveId ? {directive: outcome.directiveId} : {}),
      ...(settled.unhandled ? {unhandled: true} : {}),
    });
    end();
  }

  /**
   * 监工一轮的提示词准备：先登记本轮消息与会话，再组装上下文块与最终提示词。
   * 只写消息流与读记录，不调模型、不发帧；会话代次随结果回交调用方。
   */
  private prepareSupervisorPrompt(
    root: string, req: TurnRequest, facts: TurnFacts,
  ): {
    userMsg: ReturnType<MessageWriteService["recordUserMessage"]>;
    shots: ReturnType<MessagesModel["recentShots"]>;
    prompt: string;
    turnSession: string;
  } {
    const {text, thread, via, quote, skills} = req;
    const {threads, running, queued, failed, me, talkDispatch, facts: promptInput} = facts;
    /*
     * 会话先于消息登记。
     * 无会话记录时本步骤会新建会话，并写一条 `chat_session_new` 作为监工消息流的下界；
     * 走工作进程会话的请求不建监工会话，保持原样。
     */
    const turnSession = via === SUPERVISOR_VIA || !me ? SupervisorContextService.of().supervisorChatTurnSessionId(root) : "";
    const brief = ReloadCompareService.of().reloadBrief(root);
    // 先将指令写入消息流，再计算候选图；顺序颠倒时本条消息的图将不在编号表中。
    const userMsg = ChatTurnService.of().recordChatMessage(root, req, facts);
    const ownShots = MessagesModel.of().recentShots(root, {thread}).filter((s) => s.msg_id === userMsg.id);
    const shots = ownShots.map((s, i) => ({...s, index: i + 1}));

    // 队列为空：无派单在执行，无排队项，无失败项，属待命态。
    const idleQueue = running.length === 0 && queued === 0 && failed === 0;
    // 是否为工作进程会话仅看 thread 是否有值，不看 me 是否存在。
    const policy = SupervisorPolicyService.of().supervisorPolicy({
      shots,
      viaSupervisor: via === SUPERVISOR_VIA,
      currentMsgId: userMsg.id,
      ownOnly: ownShots.length > 0
    });
    const i: ChatPromptInput = {
      ...promptInput,
      brief,
      idleQueue,
      policy,
      quoteDispatch: quote ? CmdQuoteService.of().quoteDispatchLabel(root, quote) : ""
    };
    // 对话对象块先生成：memory 的查询串引用对话对象块的正文。
    const mine = ChatPromptService.of().talkObjectLines(i);
    const blocks: ContextBlocks = {
      mine,
      taskNo: CmdContextService.of().taskNoLines(root, threads),
      // 候选表只给全局对话：会话内仍只改当前派单，列表反而会成为跨派单改动的诱因。
      amendCandidates: thread ? [] : CmdContextService.of().amendCandidateLines(root),
      workerRuntime: CmdContextService.of().workerRuntimeLines(root),
      recentUser: ReloadCompareService.of().recentUserLines(root),
      dismissed: ReloadCompareService.of().dismissedAskLines(root),
      preempted: ChatPreemptService.of().preemptedPromptLines(root),
      settled: CmdContextService.of().settledLines(root),
      memory: MemoryService.of().memoryLines(root, `${text} ${mine.join(" ")}`),
      severe: ReloadGuardService.of().severeSupervisorEventLines(root),
      skillCatalog: ChatPromptService.of().skillCatalogLines(SkillsService.of().listSkills(root)),
      selectedSkills: ChatTurnService.of().selectedSkillEntries(root, skills),
    };
    const contextLines = ChatPromptService.of().supervisorContextLines(i, blocks);
    const prompt = ChatPromptService.of().supervisorChatPrompt(i, {...blocks, contextLines});
    return {userMsg, shots, prompt, turnSession};
  }

  /** 界面选中的技能：名字与 SKILL.md 绝对路径，按名字解析，解析不到留空路径。 */
  private selectedSkillEntries(root: string, skills: readonly string[]): { name: string; path: string }[] {
    return skills.map((name) => ({name, path: SkillsService.of().findSkill(root, name)?.path ?? ""}));
  }

  // 监工全局对话（含会话内监工介入）的一轮：组装提示词、调模型、解析动作并写入指令后收尾。
  private async runSupervisorTurn(
    input: ChatTurnInput, req: TurnRequest, facts: TurnFacts, sink: ChatSink, signal: AbortSignal,
  ): Promise<void> {
    const {root, token, host} = input;
    const {text, thread} = req;
    const {me} = facts;
    /*
     * 技能行按根解析路径：监工摘进正文的是要点，路径由该行补齐。
     * 派单与转发的正文都经该技能行下发，工作进程按路径读全文，不凭技能名自行查找。
     */
    const skillLine = ChatPromptService.of().skillLineOf(ChatTurnService.of().selectedSkillEntries(root, req.skills));
    const {userMsg, shots, prompt, turnSession} = ChatTurnService.of().prepareSupervisorPrompt(root, req, facts);

    sink.head();
    const sse = (obj: unknown): void => sink.data(obj);
    // 消息号在提示词准备阶段才生成；首帧将该消息号回给界面，撤回按钮不必等整轮结束后的列表刷新。
    sse({kind: "accepted", id: userMsg.id});

    const sessionId = ChatTurnService.of().resolveSupervisorSessionId(root, facts, req, turnSession);
    const replyId = MsgIdModel.of().replyMsgIdOf("supervisor", userMsg.id);
    // 撤回可能在模型调用前到达：不再消耗模型调用，直接按撤回结算。
    if (DirectService.of().revokedMessageIds(root).has(userMsg.id)) {
      ChatTurnService.of().finishRevokedTurn({root, req, userMsg, replyId, sse, end: sink.end});
      return;
    }
    const r = await ChatTurnService.of().streamReply({
      root, prompt, sessionId, statusText: "正在思考", replyId, from: "supervisor",
      ...(token ? {token} : {}), host, signal, sse,
    });
    // 新消息抢占了本轮：按“未执行”收尾，要求仍留在待处理清单里。
    if (r.aborted) {
      ChatPreemptService.of().replyPreempted(root, {
        msgId: userMsg.id,
        text,
        thread,
        sse,
        end: sink.end
      });
      return;
    }
    // 撤回在模型调用期间到达：模型回复只字不落指令，按撤回结算并告知“不再派单”。
    if (DirectService.of().revokedMessageIds(root).has(userMsg.id)) {
      ChatTurnService.of().finishRevokedTurn({root, req, userMsg, replyId, sse, end: sink.end});
      return;
    }
    ChatTurnService.of().recordTurnContext(root, me, sessionId, r);
    if (!r.ok) {
      ChatTurnService.of().finishSupervisorFailure(root, req, userMsg, r, sse, sink.end);
      return;
    }
    QuotaService.of().clearQuotaExhausted(root);
    AssetsService.of().noteSupervisorModelUsed(root, r.context_model ?? "");
    const parsed = ParseReplyService.of().parseReply(r.text);
    const reply = parsed.reply;
    const outcome = TurnDispatchService.of().dispatchSupervisorReply(root, req, facts, parsed, userMsg, shots, skillLine);
    ChatTurnService.of().finishSupervisorTurn({
      root, req, userMsg, replyId, reply, want: parsed.want, outcome, sse, end: sink.end,
    });
  }

  async runChatTurn(input: ChatTurnInput, sink: ChatSink, signal: AbortSignal): Promise<void> {
    const {root, body} = input;
    const req = ChatTurnService.of().readTurnRequest(body);
    const pack = ChatTurnService.of().collectTurnFacts(root, req);
    if (req.thread && ChatDirectionService.of().chatCarrierOf({thread: req.thread, via: req.via}) === "worker") {
      await ChatTurnService.of().runWorkerTurn(input, req, pack, sink, signal);
    } else {
      await ChatTurnService.of().runSupervisorTurn(input, req, pack, sink, signal);
    }
  }
}

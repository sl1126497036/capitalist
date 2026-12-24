/**
 * 会话消息流：合并派单、指令、事件与工作进程输出，去重后投影成消息列表。只读记录。
 *
 * 看板要按会话各取一次消息，取数上下文按任务根缓存，投影交给
 * {@link ThreadMessageProjection}。本类不参与会话列表与计数。
 */

import {CustomPolicyRules} from "../../../model/rules/CustomPolicyRules";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectService} from "../../channel/DirectService";
import {MqModel} from "../../../model/dispatch/MqModel";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {EventIndexService} from "./EventIndexService";
import {MessageLogsService} from "./MessageLogsService";
import {ThreadMessage} from "./MessageSnapshotService";
import {SourcesService, LIMITS as SOURCES_LIMITS} from "./SourcesService";
import {ThreadContext, ThreadMessageOptions, ThreadMessageProjection, batchKeyOf} from "./ThreadMessageProjection";

export class MessageStreamService {
  private static instance: MessageStreamService | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): MessageStreamService {
    return (MessageStreamService.instance ??= new MessageStreamService());
  }

  // 一轮页面构建里，会话消息按会话各取一次上下文；同一任务根在 TTL 内复用。
  // 单例持有：hook 与 CLI 各自一份进程内缓存，记录变化由 clearCache 清除。
  private readonly contextCache = new Map<string, { at: number; ctx: ThreadContext }>();

  /** 记录变化或服务重启后清空上下文缓存。 */
  clearCache(): void {
    this.contextCache.clear();
  }

  /** 取任务根的消息上下文，短时复用。 */
  context(root: string): ThreadContext {
    const hit = this.contextCache.get(root);
    if (hit && Date.now() - hit.at < SOURCES_LIMITS.boardReadTtlMs) return hit.ctx;
    const ctx = this.buildContext(root);
    this.contextCache.set(root, {at: Date.now(), ctx});
    return ctx;
  }

  /** 一条会话的消息流：取数与投影分开，投影按会话构造。 */
  messages(
    root: string,
    threadId: string,
    shard: string,
    opts: ThreadMessageOptions = {},
  ): { messages: ThreadMessage[]; total: number; next_since: number; live: boolean } {
    return this.threadMessages(this.context(root), threadId, shard, opts);
  }

  /** 用已取好的上下文投影一条会话，供一次页面构建里连取多条会话时复用。 */
  threadMessages(
    ctx: ThreadContext,
    threadId: string,
    shard: string,
    opts: ThreadMessageOptions = {},
  ): { messages: ThreadMessage[]; total: number; next_since: number; live: boolean } {
    return new ThreadMessageProjection(ctx, threadId, shard, opts).build();
  }

  // 一次取齐投影所需的记录：派单、进程、指令、事件与申报答复。
  private buildContext(root: string): ThreadContext {
    const dispatches = SourcesService.of().readDispatchesBoard(root);
    const workers = SourcesService.of().listWorkersBoard(root);
    const directives = DirectivesModel.of().listDirectives(root);

    const mqById = new Map<string, Record<string, unknown>>();
    for (const r of MessageLogsService.of().readJsonlFromTail(MqModel.of().mqPath(root), 4_000_000)) {
      const id = String(r.id ?? "");
      if (id) mqById.set(id, r);
    }

    /*
     * 批次动作：监工指令卡上写着每条指令做什么，早期插话记录没有该字段。
     * 按批次回查一遍，投影才能为这类插话标出“追加”等动作，而不用从正文反推。
     */
    const batchActions = new Map<string, string>();
    const supervisorDirects = DirectService.of().listSupervisorDirectives(root);
    for (const r of supervisorDirects) {
      const action = String(r.action ?? "").trim();
      const key = batchKeyOf(r);
      if (action && key && !batchActions.has(key)) batchActions.set(key, action);
    }

    /*
     * 事件不再整段读进两张表：按派单、进程向记录索引取行，取到哪条由投影决定。
     * 固定尾部窗口会把较早派单的事件挤出去，会话里的申报、回报与裁决随之消失。
     */
    const index = EventIndexService.of();
    const triaged = new Set<string>();
    const triageByDispatch = new Map<string, Array<Record<string, unknown>>>();
    const triageByWorker = new Map<string, Array<Record<string, unknown>>>();

    // 申报受理记录按 msg 关联出处，让答复跟被回复的申报出现在同一条会话里。
    for (const e of index.byKind(root, "mq_triage")) {
      const msgId = String(e.msg ?? "");
      if (msgId) triaged.add(msgId);
      const rep = mqById.get(msgId);
      const row = {...e, dispatch: String(rep?.dispatch ?? ""), worker: String(e.from ?? "")};
      this.pushIndexed(triageByDispatch, row.dispatch, row);
      this.pushIndexed(triageByWorker, row.worker, row);
    }

    return {
      root,
      dispatches,
      workers,
      directives,
      batchActions,
      eventsByDispatch: {
        get: (id) => [...index.byDispatch(root, id), ...(triageByDispatch.get(id) ?? [])],
      },
      eventsByWorker: {
        get: (id) => [...index.byWorker(root, id), ...(triageByWorker.get(id) ?? [])],
      },
      mqById,
      triaged,
      nos: ThreadNoService.of().dispatchNoTable(root),
      customPolicy: CustomPolicyRules.of().hasCustomPolicy(TaskStateModel.of().load(root)?.policy),
    };
  }

  // 申报受理记录按归属键归拢：同一条记录可能既属派单又属进程。
  private pushIndexed(
    map: Map<string, Array<Record<string, unknown>>>,
    key: string,
    row: Record<string, unknown>,
  ): void {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
}

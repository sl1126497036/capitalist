/** 命令处理器表：每个动作一个函数，校验入参后写记录或调用 CLI。 */

import {ReloadPathsModel} from "../../../model/context/ReloadPathsModel";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {RevokeRules, REVOKE_IN_FLIGHT_TTL_MS} from "../../../model/rules/RevokeRules";
import {CommandWorkerActionsService} from "./CommandWorkerActionsService";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {existsSync, writeFileSync} from "node:fs";


import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WorkerModelSwapModel} from "../../../model/record/WorkerModelSwapModel";
import {WorkersModel, WORKER_STATUS} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectService} from "../../channel/DirectService";
import {TasksModel} from "../../../model/record/TasksModel";
import {TakeoverService} from "../../loop/TakeoverService";
import {AskLifecycleService} from "../../loop/AskLifecycleService";
import {PauseService} from "../../loop/PauseService";
import {WRITE_CODE} from "../../../model/record/DispatchModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";
import {ModelPolicyService} from "../../judge/ModelPolicyService";
import {ReloadContractService} from "../../context/ReloadContractService";
import {SessionLaneService} from "../../judge/SessionLaneService";
import {ClearByBucketService} from "../thread/ClearByBucketService";
import {CmdArgsService} from "./CmdArgsService";
import {CmdQuoteService} from "./CmdQuoteService";
import {RootRebuildUsecase} from "../../../domain/root/RootRebuildUsecase";
import {ThreadStateService} from "../thread/ThreadStateService";
import {ThreadsService} from "../thread/ThreadsService";
import {RemoveScopeService} from "../thread/RemoveScopeService";
import {ChatSettleService} from "../chat/ChatSettleService";


// 一个命令的上下文：入参解析与校验在 runCommand 中完成，处理器只消费。
export interface CommandCtx {
  root: string;
  action: string;
  body: Record<string, unknown>;
  thread: string;
  shard: string;
  text: string;
  reason: string;
}

export class CommandActionsService {
  private static instance: CommandActionsService | null = null;

  static of(): CommandActionsService {
    return (CommandActionsService.instance ??= new CommandActionsService());
  }

  // say / direct：追加一条要求，能唤醒原派单就一起唤醒。
  cmdSay(c: CommandCtx): Record<string, unknown> {
    const {root, action, body, thread, shard, text} = c;
    if (!text) return CmdArgsService.of().rejectCommand("text 必填");
    if (text.length > 4000) return CmdArgsService.of().rejectCommand("text 过长（上限 4000）");
    const target = shard || (thread.startsWith("shard:") ? thread.slice(6) : "");
    // 引用标识必须是合法标识符。
    const quote = CmdArgsService.of().asCommandId(body.quote, "quote") ?? "";
    // 随消息携带的技能名：与对话入口同名字段，气泡与投递正文都按所选名单出内容。
    const skills = Array.isArray(body.skills) ? (body.skills as unknown[]).map((s) => String(s ?? "").trim()).filter(Boolean) : [];
    let detail = "已登记（带引用）";
    if (quote) {
      const ok = CmdQuoteService.of().writeQuotedDirect(root, {
        text,
        shard: target || "",
        thread: thread || "",
        quote,
        quoteText: CmdQuoteService.of().resolveQuoteText(root, thread, quote, CmdArgsService.of().asCommandText(body.quote_text)),
        ...(skills.length ? {skills} : {}),
      });
      if (!ok) {
        throw new ApiError(API_CODE.internal, "指令写入失败", {extra: {action}});
      }
    } else {
      const args = [action, `--text=${text}`, "--root", root];
      if (target) args.push("--shard", target);
      if (thread) {
        args.push(DirectiveRefRules.of().isWorkerRef(thread) ? "--thread" : "--lane", thread);
      }
      if (skills.length) args.push("--skills", skills.join(","));
      const r = CmdQuoteService.of().runCli(args);
      if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "命令执行失败", {extra: {action}});
      detail = r.stdout;
    }
    const wake = CmdQuoteService.of().reopenDispatch(root, thread, target);
    const woke = wake.ok && wake.id ? wake.id : "";
    return {
      ok: true,
      action,
      thread,
      shard: target,
      ...(quote ? {quote} : {}),
      ...(woke ? {woke} : {}),
      // 生效时机由服务端给定；工作进程是一次性进程，追加的消息只对下一次派单生效。
      effective: woke
        ? `已唤醒原派单 ${woke} | 本条消息随该派单继续执行`
        : target
          ? `待 ${target} 分片下次派单时带入`
          : "下一次任意派单",
      detail,
    };
  }

  // takeover / release：将分片从监工的自动重派与验收中移出或恢复。
  cmdTakeover(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard, reason} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 或 shard 必填");
    const target = shard || CmdQuoteService.of().shardOfThread(root, thread);
    const r = CmdQuoteService.of().runCli(["takeover", target || "all", `--reason=${reason || "用户在对话面板接管"}`, "--root", root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "接管失败", {extra: {action}});
    return {ok: true, action, shard: target || "all", detail: r.stdout, effective: "监工不再自动重派或验收该分片"};
  }

  cmdRelease(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard} = c;
    // 只提供 id 时，返回会话所属的分片。
    const target = shard || CmdQuoteService.of().shardOfThread(root, thread);
    const r = CmdQuoteService.of().runCli(["release", target || "all", "--root", root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "交还失败", {extra: {action}});
    return {ok: true, action, shard: target || "all", detail: r.stdout, effective: "监工恢复自动重派与验收"};
  }

  // promote：将会话对应的派单提到队首，并说明是否立即执行。
  cmdPromote(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const t = ThreadsService.of().buildThreads(root).find((x) => x.id === thread);
    const target = t?.dispatch || thread || shard;
    const r = TakeoverService.of().promoteTask(root, target, {by: "user"});
    if (!r) {
      throw new DomainError(FUNCTION_CODE.target_missing, `派单不存在：${target}`, {extra: {action, thread}});
    }
    if (!r.ok) {
      throw new DomainError(FUNCTION_CODE.rule_rejected, r.reason, {extra: {action, thread, dispatch: target}});
    }
    const live = WorkersModel.of().listWorkers(root).filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting).length;
    const cap = Math.max(1, Number(SupervisorRecordModel.of().loadSupervisor(root)?.max_workers ?? 1) || 1);
    const willRun = live < cap;
    return {
      ok: true,
      action,
      dispatch: r.dispatch,
      ahead: r.ahead,
      urgent: true,
      preempt: r.preempt,
      ...(r.behind ? {behind: r.behind} : {}),
      detail: `越过 ${r.ahead} 个排队中的派单${r.already ? "（重复置顶，已刷新到队首）" : ""}`,
      effective: r.behind
        ? `已置顶，立即执行的派单 ${r.behind} 仍在运行，当前派单排在后面`
        : willRun
          ? `已置顶，有空闲并发名额，即将启动`
          : `已置顶，挂起一个运行中的任务以让出并发名额；被让位的任务显示“已让位”，当前派单结束后按原顺序恢复`,
    };
  }

  // wake：解除目标派单的暂停，回到原队列位置。
  cmdWake(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const t = ThreadsService.of().buildThreads(root).find((x) => x.id === thread);
    const target = String(t?.dispatch || thread || shard);
    const r = PauseService.of().wakeDispatch(root, target, "user(board)");
    if (!r) {
      throw new DomainError(FUNCTION_CODE.conflict, "目标派单不在暂停状态，或已结束", {
        extra: {action, thread, dispatch: target},
      });
    }
    return {
      ok: true,
      action,
      dispatch: target,
      from: r.from,
      to: r.to,
      detail: r.from === r.to ? "已恢复" : `${r.from} 改为 ${r.to}`,
      effective: r.gateAt
        ? `已放行 ${target} 单独进入调度。全局调度仍暂停；依赖、待答复事项、并发名额等条件满足后启动，结束后不自动启动后续派单`
        : "已解除目标派单的暂停，按原顺序参与调度",
    };
  }

  // cancel：走 CLI 取消派单，避免看板另开写路径。操作人固定为用户。
  cmdCancel(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard, reason} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const t = ThreadsService.of().buildThreads(root).find((x) => x.id === thread);
    const target = t?.dispatch || thread || shard;
    const before = DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === target)?.status ?? "";
    const args = ["cancel", target, "--root", root];
    if (reason) args.push(`--reason=${reason}`);
    const r = CmdQuoteService.of().runCli(args);
    if (r.code !== 0) throw new DomainError(FUNCTION_CODE.rule_rejected, r.stderr || r.stdout || "取消失败", {
      extra: {
        action,
        thread
      }
    });
    return {
      ok: true,
      action,
      dispatch: target,
      from: before,
      detail: r.stdout,
      effective:
        before === DISPATCH_STATUS.open
          ? "用户取消：排队中的派单已从队列移除，监工不再派发"
          : "用户取消：对应派单不再继续，监工不再补派",
    };
  }

  // revoke：撤回一条用户消息。
  // - 对话轮次仍在进行、尚未派生指令：落撤回墓碑，后到的指令落盘即结案，不再派单；
  // - 指令排队未执行：当场结案，监工循环跳过；
  // - 已建派单：走 cancelTask，运行中的进程停止、排队中的移出队列。
  // 控制类指令执行即生效，派单到终态后无单可撤，这两类在入口处拒绝。
  cmdRevoke(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread} = c;
    if (!thread) return CmdArgsService.of().rejectCommand("id 必填（消息 id）");
    const direct = DirectService.of();
    const rules = RevokeRules.of();
    const mine = direct.directivesOfMessage(direct.listSupervisorDirectives(root), thread);
    const status = new Map(DispatchReadsModel.of().readDispatches(root).map((d) => [String(d.id), String(d.status)]));

    const hasLiveDispatch = mine.some((r) => rules.isDispatchOf(r) && rules.isLiveDispatch(r, status));
    const hasPendingIntent = mine.some((r) => rules.isPendingIntent(r));
    const tombstoned = direct.revokedMessageIds(root).has(thread);

    // 门禁：没有活派单、也没有待消费的派单意图时，区分“进行中对话”与各类不可撤终态。
    // 进行中对话（消息已落盘、本轮未结算且未超时效）允许落到统一撤回：此时可能还没有指令行，
    // revokeSupervisorDirectives 会先写墓碑，拦住随后由模型回复派生的指令。
    if (!hasLiveDispatch && !hasPendingIntent) {
      if (tombstoned) {
        // 重复撤回保持幂等：墓碑与撤回事件已在，不再重复落账。
        return {ok: true, action, id: thread, revoked: true, scope: "pending", detail: "已撤回，不再派单。"};
      }
      if (!mine.length) {
        const ask = ChatSettleService.of().askStateOf(root, thread);
        const fresh = Boolean(ask.at) && Date.now() - Date.parse(ask.at) < REVOKE_IN_FLIGHT_TTL_MS;
        if (ask.asked && !ask.settled && fresh) {
          // 允许继续执行下面的统一撤回。
        } else if (ask.settled || (ask.asked && !fresh)) {
          throw new DomainError(FUNCTION_CODE.rule_rejected, "这条消息已经处理完，没有可撤回的派单", {
            extra: {action, id: thread},
          });
        } else {
          throw new DomainError(FUNCTION_CODE.rule_rejected, "消息不存在或尚未保存，暂时无法撤回", {
            extra: {action, id: thread},
          });
        }
      } else if (mine.some((r) => rules.dispatchOf(r))) {
        throw new DomainError(FUNCTION_CODE.conflict, "派单已结束，无法撤回", {extra: {action, id: thread}});
      } else {
        throw new DomainError(FUNCTION_CODE.rule_rejected, "只有派单可以撤回：控制类指令执行即生效", {
          extra: {action, id: thread},
        });
      }
    }

    const rev = direct.revokeSupervisorDirectives(root, thread);
    if (!rev.ok) throw new DomainError(FUNCTION_CODE.rule_rejected, rev.reason || "撤回失败", {
      extra: {action, id: thread},
    });

    const closed: string[] = [];
    const ended: string[] = [];
    for (const it of rev.items ?? []) {
      if (!it.dispatch) continue;
      // 走与 `capitalist cancel` 同一条出口：运行中的先停进程，排队中的直接撤下。
      // 撤回标记落盘与取消之间派单可能刚好收尾，cancelTask 返回空时按“已结束”记录，不当成撤回失败。
      const r = TakeoverService.of().cancelTask(root, it.dispatch, {reason: "用户撤回", by: ACTOR.user});
      if (r) closed.push(String(r.dispatch ?? it.dispatch));
      else ended.push(it.dispatch);
    }
    return CommandActionsService.of().finishRevoke(root, action, thread, closed, ended);
  }

  // 撤回结果的统一落账与答复：未取消任何派单时按“不再派单”告知；取消了派单时说明进程中断与工作区影响。
  private finishRevoke(
    root: string,
    action: string,
    thread: string,
    closed: string[],
    ended: string[],
  ): Record<string, unknown> {
    LedgerModel.of().recordEvent(root, "directive_revoke", {
      id: thread,
      by: "user(board)",
      closed,
      ...(ended.length ? {ended} : {}),
    });

    if (!closed.length) {
      return {
        ok: true,
        action,
        id: thread,
        revoked: true,
        scope: "pending",
        detail: "已撤回，不再派单。",
      };
    }

    const labels = closed.map((id) => {
      const n = TasksModel.of().taskNoOfDispatchId(id);
      return n > 0 ? `#${String(n).padStart(2, "0")}` : id;
    });
    // 运行中与排队中的取消出口不同，但对用户的影响说明统一为：进程会停、队列不再发、已落盘改动保留。
    const impact = "运行中的进程会被停止，排队中的派单不再派发；中断前已写入的文件会保留在工作区，可能只完成了一部分。";
    const tail = ended.length ? ` 另有 ${ended.join("、")} 已结束，未取消。` : "";
    return {
      ok: true,
      action,
      id: thread,
      ...(closed.length === 1 ? {dispatch: closed[0]} : {}),
      revoked: true,
      scope: "dispatch",
      closed,
      detail: `已撤回：派单 ${labels.join("、")} 已取消。${impact}${tail}`,
    };
  }

  // confirm-dispatch：用户手动完成。先判存在与可结束，再写记录，操作人记为用户。
  cmdConfirmDispatch(c: CommandCtx): Record<string, unknown> {
    const {root, action, body} = c;
    const id = CmdArgsService.of().asCommandId(body.id, "id") ?? "";
    if (!id) return CmdArgsService.of().rejectCommand("缺少派单 id");
    const cur = DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === id);
    if (!cur) throw new DomainError(FUNCTION_CODE.target_missing, `任务不存在：${id}`, {extra: {action}});
    const note = String(cur.review_note ?? cur.note ?? "") || "用户确认结束";
    const done = DispatchWriteModel.of().settle(root, id, DISPATCH_STATUS.done, {note, by: ACTOR.user});
    if (!done) throw new DomainError(FUNCTION_CODE.conflict, `任务已结束：${id}`, {extra: {action}});
    LedgerModel.of().recordEvent(root, "dispatch_confirmed", {
      dispatch: id,
      shard: done.shard ?? "",
      worker: done.worker ?? "",
    });
    return {ok: true, action, id};
  }

  // 会话键与分片键至少给一个：命令入口的定位方式只有这两种。
  // ---- 新建会话 ----

  /**
   * 换一代监工会话，返回新会话标识、同步换代的派单会话条数，以及随之关闭的上一代问题数。
   *
   * 换会话不改动任务卡和派单记录，但上一代无归属问题会随会话关闭：新会话缺少回答所需上下文，
   * 继续显示只会占用提示条。关联派单的问题由派单清空或结束流程关闭。
   * 换监工会话失败时必须抛出：静默保留旧会话会让用户误以为上下文已经清空。派单会话换代失败只影响计数，
   * 不回滚监工已完成的换代。
   */
  startNewSession(root: string): { session: string; lanes: number; asks: number; effective: string } {
    const session = ReloadContractService.of().rotateChatSession(root, "gen", {cause: "user_new_session"}).session_id;
    /*
     * 上一代的压缩简报不再注入：压缩简报属于上一代会话的摘要，保留会让新会话首轮提示继续带
     * “重载后继承的上下文”。记录仍在，监工每轮按记录重建状态，不依赖旧摘要。
     */
    try {
      if (existsSync(ReloadPathsModel.of().contextPath(root))) writeFileSync(ReloadPathsModel.of().contextPath(root), "", "utf8");
    } catch {
      // 写入失败时保留旧简报：新会话会多带一段上一代摘要，不影响调度。
    }
    // 会话边界：监工流只返回新会话建立之后的消息，界面清空后刷新不会将旧消息读回。
    LedgerModel.of().recordEvent(root, "chat_session_new", {session});
    let lanes = 0;
    try {
      lanes = SessionLaneService.of().rotateAllLanes(root);
    } catch {
      lanes = 0;
    }
    const asks = AskLifecycleService.of().closeStandalone(root, "session_rotated");
    const bits = [`监工对话已换新会话（${session}）`];
    if (lanes) bits.push(`${lanes} 条派单会话同步换代`);
    if (asks) bits.push(`关闭上一代遗留问题 ${asks} 个`);
    return {session, lanes, asks, effective: bits.join("，")};
  }
}


// 动作到处理器的映射：新增命令在表中增加一项，runCommand 不再增长。
export const COMMAND_HANDLERS: Record<string, (c: CommandCtx) => Record<string, unknown>> = {
  say: CommandActionsService.of().cmdSay,
  direct: CommandActionsService.of().cmdSay,
  takeover: CommandActionsService.of().cmdTakeover,
  release: CommandActionsService.of().cmdRelease,
  promote: CommandActionsService.of().cmdPromote,
  wake: CommandActionsService.of().cmdWake,
  revoke: CommandActionsService.of().cmdRevoke,
  cancel: CommandActionsService.of().cmdCancel,
  // `close` 是 `cancel` 的旧名，保留仅用于兼容尚未更新的前端与脚本。
  close: CommandActionsService.of().cmdCancel,
  "stop-worker": CommandWorkerActionsService.of().cmdStopWorker,
  "hold-worker": CommandWorkerActionsService.of().cmdHoldWorker,
  "worker-model": CommandWorkerActionsService.of().cmdWorkerModel,
  "clear-threads": (c) => {
    // 桶名校验、范围取数、归档与答复均在 clearByBucket：命令层只转发。
    return {...ClearByBucketService.of().clearThreadsByBucket(c.root, c.body.bucket), action: c.action};
  },
  "new-session": (c) => {
    /*
     * 勾选“重建任务根”后，改为归档旧根并由拉起器重启监工，不再单独轮换会话。
     * 新根不继承旧会话，会话状态恢复默认。
     */
    if (c.body.rebuild === true || c.body.rebuild === "true" || c.body.rebuild === "1") {
      return RootRebuildUsecase.of().request(c.root, c.body.stamp);
    }
    // 只换会话不改动记录，实现见 startNewSession；失败时返回错误，不静默保留旧会话。
    try {
      return {ok: true, action: c.action, ...CommandActionsService.of().startNewSession(c.root)};
    } catch (e) {
      throw new ApiError(API_CODE.internal, `换会话失败：${TextUtils.errText(e)}`, {
        extra: {action: c.action},
      });
    }
  },
  "clear-thread": CommandWorkerActionsService.of().cmdClearThread,
  answer: (c) => {
    if (!c.thread) return CmdArgsService.of().rejectCommand("id 必填（问题 id）");
    if (!c.text) return CmdArgsService.of().rejectCommand("text 必填");
    const r = CmdQuoteService.of().runCli(["answer", c.thread, `--text=${c.text}`, "--root", c.root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "回填失败", {extra: {action: c.action}});
    return {ok: true, action: c.action, id: c.thread, detail: r.stdout};
  },
  block: (c) => {
    const type = CmdArgsService.of().asCommandId(c.body.type, "type") ?? "";
    if (!type) return CmdArgsService.of().rejectCommand("type 必填");
    if (!c.reason) return CmdArgsService.of().rejectCommand("reason 必填");
    const r = CmdQuoteService.of().runCli(["block", type, `--reason=${c.reason}`, "--root", c.root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "登记阻塞失败", {extra: {action: c.action}});
    return {ok: true, action: c.action, type, detail: r.stdout};
  },
  unblock: (c) => {
    const all = c.body.all === true || c.body.all === "true" || c.body.all === "1";
    const type = CmdArgsService.of().asCommandId(c.body.type, "type") ?? "";
    if (!all && !type) return CmdArgsService.of().rejectCommand("type 必填或传 all=true");
    const r = CmdQuoteService.of().runCli(all ? ["unblock", "--all", "--root", c.root] : ["unblock", "--type", type, "--root", c.root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "解除阻塞失败", {extra: {action: c.action}});
    return {ok: true, action: c.action, cleared: all ? "all" : type, detail: r.stdout};
  },
  "stop-supervisor": (c) => {
    const r = CmdQuoteService.of().runCli(["supervise-stop", "--root", c.root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "停止监工失败", {extra: {action: c.action}});
    return {ok: true, action: c.action, detail: r.stdout};
  },
  pause: CommandWorkerActionsService.of().cmdPause,
  resume: CommandWorkerActionsService.of().cmdResume,
  "confirm-dispatch": CommandActionsService.of().cmdConfirmDispatch,
};

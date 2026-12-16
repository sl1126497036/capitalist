/**
 * 会话级的看板命令：停进程、换模型、清会话、暂停与恢复。入参按会话定位，与按编号操作的
 * `CommandActionsService` 合成 `COMMAND_HANDLERS`，由 `CommandRouterService` 按动作名分派。
 */

import {CommandCtx} from "./CommandActionsService";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WorkerModelSwapModel} from "../../../model/record/WorkerModelSwapModel";
import {WorkersModel, WORKER_STATUS} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {TakeoverService} from "../../loop/TakeoverService";
import {PauseService} from "../../loop/PauseService";
import {RECEIPTS} from "../../loop/actions/ReceiptsService";
import {WRITE_CODE} from "../../../model/record/DispatchModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";
import {ModelPolicyService} from "../../judge/ModelPolicyService";
import {ReloadContractService} from "../../context/ReloadContractService";
import {SessionLaneService} from "../../judge/SessionLaneService";
import {ClearByBucketService} from "../thread/ClearByBucketService";
import {CmdArgsService} from "./CmdArgsService";
import {CmdQuoteService} from "./CmdQuoteService";
import {ThreadStateService} from "../thread/ThreadStateService";
import {ThreadsService} from "../thread/ThreadsService";
import {RemoveScopeService} from "../thread/RemoveScopeService";

export class CommandWorkerActionsService {
  private static instance: CommandWorkerActionsService | null = null;

  static of(): CommandWorkerActionsService {
    return (CommandWorkerActionsService.instance ??= new CommandWorkerActionsService());
  }

  // stop-worker：只中断当前进程，派单本身仍由监工重派。
  cmdStopWorker(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const wid = CmdQuoteService.of().workerOfThread(root, thread, shard);
    if (!wid) {
      throw new DomainError(FUNCTION_CODE.rule_rejected, "当前会话没有运行中的进程，无法中断", {
        extra: {
          action,
          thread
        }
      });
    }
    const r = CmdQuoteService.of().runCli(["stop-worker", wid, "--root", root]);
    if (r.code !== 0) throw new ApiError(API_CODE.internal, r.stderr || r.stdout || "中断失败", {extra: {action}});
    return {
      ok: true,
      action,
      worker: wid,
      detail: r.stdout,
      effective: "当前派单直接结束，不会自动重派",
    };
  }

  /** hold-worker：暂停当前工作进程。进程结束、派单留在暂停状态并占用名额，恢复走 `wake`。 */
  cmdHoldWorker(c: CommandCtx): Record<string, unknown> {
    const {root, action, thread, shard} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const t = ThreadsService.of().buildThreads(root).find((x) => x.id === thread);
    const target = String(t?.dispatch || thread || "");
    const r = PauseService.of().pauseDispatch(root, target, "user", "用户在会话面板暂停");
    if (!r.ok) {
      throw new DomainError(FUNCTION_CODE.rule_rejected, r.why || "暂停失败", {extra: {action, thread}});
    }
    return {
      ok: true,
      action,
      dispatch: r.dispatch?.id ?? target,
      detail: "已暂停",
      effective: "进程已结束，名额保留；点击“继续”立即从原会话续接执行，不排队",
    };
  }

  /**
   * worker-model：将模型记在该派单上，下一轮启动时生效。
   *
   * 换模型与是否存在运行中的进程无关；入参可能是会话键、派单 id 或工作进程 id，三者均须换算到同一个派单。
   */
  cmdWorkerModel(c: CommandCtx): Record<string, unknown> {
    const {root, action, body, thread, shard} = c;
    if (CmdArgsService.of().missingTarget(thread, shard)) return CmdArgsService.of().rejectCommand("id 必填");
    const model = ParseUtils.asText(body.model) ?? "";
    const t = thread ? ThreadsService.of().buildThreads(root).find((x) => x.id === thread) : undefined;
    // 工作进程 id 也可能作为入参（与中断按钮同源），进程已退出时仍要能反查到对应派单。
    const byWorker = thread ? WorkersModel.of().listWorkers(root).find((w) => String(w.id) === thread) : undefined;
    const liveWorker = CmdQuoteService.of().workerOfThread(root, thread, shard);
    const wantId = String(t?.dispatch || byWorker?.dispatch || thread || "");
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === wantId);
    if (!d) throw new DomainError(FUNCTION_CODE.target_missing, "找不到对应派单：刷新后重试", {extra: {action, thread}});

    let nextModel: string | null = null;
    if (model) {
      const pick = ModelPolicyService.of().resolveModel({
        root,
        host: String(SupervisorRecordModel.of().loadSupervisor(root)?.worker_host ?? ""),
        wanted: model,
      });
      if (pick.denied) return CmdArgsService.of().rejectCommand(`${model} 在禁用名单中（${pick.why}）`);
      nextModel = pick.model ?? model;
    }
    /*
     * 写在目标派单上：原派单重派、重开与追问均使用该派单，模型随之沿用。
     * `model_by` 让同一会话后续补派也使用该模型，其他会话与新派单不受影响。
     * 旧回退配置一并清除，否则启动失败时会回退到上一轮的模型。
     */
    const written = DispatchPatchModel.of().setModel(root, d.id, nextModel);
    if (!written.ok) {
      throw new DomainError(written.code === WRITE_CODE.target_missing ? FUNCTION_CODE.target_missing : FUNCTION_CODE.conflict, written.message, {
        extra: {action, thread, dispatch: d.id},
      });
    }
    // 按分片消费的旧换模型文件在启动时优先于派单上的值；清除本分片的残留值，避免覆盖本次写入的模型。
    WorkerModelSwapModel.of().clearWorkerModel(root, String(d.shard ?? ""));

    const what = model ? `已切到 ${model}` : "已切回默认模型";
    /*
     * 正在执行的这一轮不打断：进程启动时就定了模型，改启动参数只影响下一次启动。
     * 三种文案分别对应会话仍在运行、派单已结束、派单进行中等待。
     */
    const effective = liveWorker
      ? `${what}：当前这一轮仍用原模型，结束后当前派单的后续轮次使用新模型`
      : DispatchStatusModel.of().isTerminal(d.status)
        ? `${what}：当前派单已结束，重开或追问时使用新模型`
        : `${what}：当前派单下次启动时使用新模型`;
    return {
      ok: true,
      action,
      worker: liveWorker,
      model,
      dispatch: d.id,
      effective,
    };
  }

  // clear-thread：任务卡清除。只有已结束或异常的任务卡可清除，运行中的任务卡仍由监工调度。
  cmdClearThread(c: CommandCtx): Record<string, unknown> {
    const {root, action, body} = c;
    const key = CmdArgsService.of().asCommandId(body.key, "key") ?? "";
    if (!key) return CmdArgsService.of().rejectCommand("key 必填（任务卡的会话 id）");
    // 任务卡清除只作用于这张卡：范围按键解析，与批量清除共用同一处解析。
    const scope = RemoveScopeService.of().removeScopeOfKey(root, key);
    const t = scope.threads[0];
    if (!t) throw new DomainError(FUNCTION_CODE.target_missing, "任务卡不存在或已不在列表中", {extra: {action, key}});
    const st = String(t.status || "");
    const abnormal = ThreadStateService.of().threadStatusAbnormal(st);
    if (!ThreadStateService.of().threadStatusTerminal(st) && !abnormal) {
      throw new DomainError(
        FUNCTION_CODE.rule_rejected,
        "只有已完成（已验收）、已取消或异常的任务卡能清除，运行中与排队的派单仍由监工调度",
        {extra: {action, key}},
      );
    }
    let closedBit = "";
    if (abnormal && t.dispatch) {
      const closed = CmdQuoteService.of().runCli(["close", t.dispatch, "--root", root, "--reason=用户清除异常任务卡"]);
      if (closed.code === 0) closedBit = "派单已结束，监工不再重派；";
    }
    ThreadStateService.of().markThreadCleared(root, key, t.dispatch || "");
    LedgerModel.of().recordEvent(root, "thread_cleared", {
      thread: key,
      dispatch: t.dispatch || "",
      title: String(t.title || "").slice(0, 120),
    });
    return {
      ok: true,
      action,
      key,
      dispatch: t.dispatch || "",
      effective: `已清除目标任务卡：${closedBit}列表不再显示；记录保留，未删除。`,
    };
  }

  // pause：暂停标记一律写入记录，答复说明本次冻结了多少未结束的派单。
  cmdPause(c: CommandCtx): Record<string, unknown> {
    const {root, action, reason} = c;
    let o;
    try {
      o = CmdQuoteService.of().setPause(root, reason);
    } catch (err) {
      throw new ApiError(API_CODE.bad_request, TextUtils.errText(err), {extra: {action}});
    }
    const done = RECEIPTS.pause.done;
    const msg = o.phase === "marked"
      ? [done.marked(o.marked), "不再派发新的派单，运行中的进程停止；恢复调度后按原状态继续"]
      : o.phase === "idle"
        ? [done.idle, "派单与任务树照常，恢复调度后由下一轮启动"]
        : [done.again, "恢复调度后按原状态继续"];
    return {ok: true, action, paused: o.marked, detail: msg[0], effective: msg[1]};
  }

  cmdResume(c: CommandCtx): Record<string, unknown> {
    const {root, action} = c;
    let outcome;
    try {
      outcome = CmdQuoteService.of().clearPause(root);
    } catch (err) {
      throw new ApiError(API_CODE.bad_request, TextUtils.errText(err), {extra: {action}});
    }
    return {
      ok: true,
      action,
      resumed: outcome.cleared,
      detail: outcome.kept.length
        ? `已恢复 ${outcome.cleared} 张；${outcome.kept.length} 张进程未退出，需先中断`
        : `已恢复 ${outcome.cleared} 张`,
      effective: outcome.kept.length
        ? "其余派单按原状态继续；保留暂停的派单先中断进程再恢复"
        : "监工恢复派单，暂停的派单按原状态继续",
    };
  }
}

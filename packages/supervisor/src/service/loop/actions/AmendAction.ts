/** `amend`：会话内追加或更正，复用 `direct.jsonl` 通道——排队单启动时并入 action，执行中进程在下一个工具间隙收到。
 *  目标由 `target` 或正文编号指定，无目标即拒绝；收尾用 `--added` 说明改动，监工据此复审。 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../DirectivesService";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {TasksModel} from "../../../model/record/TasksModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {ReopenDispatchService, type ReopenResult} from "../../ReopenDispatchService";
import {REOPEN_GRANT} from "../../../domain/dispatch/ReopenRules";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {RECEIPTS} from "./ReceiptsService";
import {LoopAttachmentsService} from "./shared/LoopAttachmentsService";
import {LoopIdsService} from "./shared/LoopIdsService";
import {ActionLogService} from "./shared/ActionLogService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry, DispatchEx} from "./Types";

type DispatchRow = ReturnType<DispatchReadsModel["readDispatches"]>[number];


// 追加正文的预处理结果：附件、正文编号，以及剥掉编号后的下发文本。
interface AmendPrepared {
  bound: ReturnType<LoopAttachmentsService["directiveAttachments"]>;
  noM: RegExpExecArray | null;
  text: string;
}

export class AmendAction {
  private static instance: AmendAction | null = null;


  static of(): AmendAction {
    return (AmendAction.instance ??= new AmendAction());
  }


  // 进行中判定：仅以下四种状态视为进行中。
  isLiveStatus(st: string): boolean {
    return (
      [DISPATCH_STATUS.open, DISPATCH_STATUS.claimed, DISPATCH_STATUS.reported, DISPATCH_STATUS.review] as readonly string[]
    ).includes(st);
  }

  /**
   * 选出本次追加的目标：正文编号优先于会话推断的 `target`，无目标时返回空值，由调用方报错。
   * 编号指向其他派单即越界，按 `target` 拒绝而不静默改到当前派单——否则针对另一派单的正文会落到本派单上。
   * 编号定位链上的派单：进行中优先，全部已终结时取最近一个终态派单，由重开分支处理。
   */
  resolveAmendTarget(
    root: string,
    d: ActionContext["d"],
    rows: DispatchRow[],
    noM: RegExpExecArray | null,
    want: string,
  ): { pick?: DispatchRow | undefined; byNo?: DispatchRow | undefined; reject?: SupervisorResult } {
    const byId = want ? rows.find((x) => String(x.id) === want) : undefined;
    if (byId && noM && Number(noM[1]) !== TasksModel.of().taskNoOfDispatchId(byId.id)) {
      return {reject: ActionResultService.of().reject(RECEIPTS.amend.reject.outOfScope(Number(noM[1]), TasksModel.of().taskNoOfDispatchId(byId.id)))};
    }
    const byNo = noM ? ThreadNoService.of().amendTargetOf(root, Number(noM[1]), rows) : undefined;
    const settledPin =
      byNo && !this.isLiveStatus(String(byNo.status ?? ""))
        ? byNo
        : byId && !this.isLiveStatus(String(byId.status ?? ""))
          ? byId
          : undefined;
    const livePick =
      byNo && this.isLiveStatus(String(byNo.status ?? ""))
        ? byNo
        : byId && this.isLiveStatus(String(byId.status ?? ""))
          ? byId
          : undefined;
    return {pick: livePick ?? settledPin, byNo};
  }

  /*
   * 批量追加的目标由解析层决定（`reopen` 是解析层给出的授权，而非本处推断）：
   *   - 目标仍进行中：直接投递；
   *   - 目标已结束且获准重新运行：先看该任务是否已有进行中的派单（同一消息的上一处刚重开过），
   *     有则追加到该派单，不再新建；无则调用 `reopenSettledDispatch`；
   *   - 目标已结束但未获准：拒绝，不擅自重开。
   * 单条追加不带 `batch_id`，仍按原路：先投给目标派单，再由重开分支启动。
   */
  reopenForBatch(
    root: string,
    d: ActionContext["d"],
    pick: DispatchRow,
    rows: DispatchRow[],
    batchId: string,
    text: string,
  ): { appendDisp: DispatchRow; reopened: string } | { reject: SupervisorResult } {
    if (!batchId || this.isLiveStatus(String(pick.status ?? ""))) return {appendDisp: pick, reopened: ""};
    if (d.reopen !== true) return {reject: ActionResultService.of().reject(RECEIPTS.amend.reject.batchSettled(LoopIdsService.of().dispatchNoLabel(root, pick.id)))};
    const alt = ThreadNoService.of().dispatchOfThreadNo(root, TasksModel.of().taskNoOfDispatchId(pick.id), rows);
    if (alt) return {appendDisp: alt, reopened: ""};
    const why = `批量追加要求重新运行（${String(pick.status)} -> 重开）`;
    const fresh = ReopenDispatchService.of().reopenSettledDispatch(root, pick.id, why, REOPEN_GRANT.user);
    if (!fresh.ok) {
      return {reject: ActionResultService.of().reject(RECEIPTS.amend.reject.reopenFailed(fresh.reason))};
    }
    LedgerModel.of().recordEvent(root, "directive_reopen", {
      dispatch: fresh.dispatch.id,
      from: String(pick.status),
      source: pick.id,
      batch_id: batchId,
      text: text.slice(0, 200),
    });
    ActionLogService.of().detail(RECEIPTS.amend.log.reopened(pick.id, String(pick.status), fresh.dispatch.id));
    return {appendDisp: fresh.dispatch, reopened: fresh.dispatch.id};
  }

  // 落盘一条追加；`via` 标记为 capitalist：追加来自监工对话层，回显按监工消息处理。
  appendAmendDirective(
    root: string,
    appendDisp: DispatchRow,
    text: string,
    bound: ReturnType<LoopAttachmentsService["directiveAttachments"]>,
    batchId: string,
    d: ActionContext["d"],
  ): boolean {
    const rec = DirectivesService.of().appendDirective(root, {
      text,
      target: String(appendDisp.id),
      shard: appendDisp.shard ?? null,
      lineage: PrerequisitesRules.of().lineageOf(appendDisp),
      lane: DirectiveRefRules.of().laneKeyOf(appendDisp as { shard?: string | null; lineage?: string; id?: string }),
      via: "capitalist",
      // 追加下发给工作进程：界面按发件一侧排布，不按「对用户说的话」处理。
      audience: "worker",
      // 动作随记录落盘，气泡据此标出「追加要求」，界面不必从正文反推。
      action: "amend",
      ...(bound.msgId ? {msgId: bound.msgId} : {}),
      ...(bound.atts.length ? {atts: bound.atts} : {}),
      ...(batchId ? {batchId} : {}),
      ...(batchId && Number(d.batch_seq ?? 0) > 0 ? {batchSeq: Number(d.batch_seq)} : {}),
    });
    return Boolean(rec);
  }

  /*
   * 目标派单已终结时开一条新派单，由同一 prompt 带上追加重新启动。
   * 新派单是新的一次委托，派单号 +1；原派单保持原终态，不再原地翻回 open 沿用旧号。
   */
  reopenSettledForAppend(root: string, settledPin: DispatchRow, text: string): ReopenResult {
    const why = `用户在本会话追加了新内容（${String(settledPin.status)} -> 重开）`;
    const fresh = ReopenDispatchService.of().reopenSettledDispatch(root, settledPin.id, why, REOPEN_GRANT.user);
    if (!fresh.ok) return fresh;
    LedgerModel.of().recordEvent(root, "directive_reopen", {
      dispatch: fresh.dispatch.id,
      from: String(settledPin.status),
      source: settledPin.id,
      text: text.slice(0, 200),
    });
    ActionLogService.of().detail(RECEIPTS.amend.log.reopened(settledPin.id, String(settledPin.status), fresh.dispatch.id));
    return fresh;
  }

  // 追加正文的预处理：绑定附件、取出开头的编号、剥掉编号得到真正下发的文本。
  // 编号由 threadNo.ts 分配，本方法只解析回会话键，不按队列顺序推断。
  private prepareOf(root: string, arg: string, d: ActionContext["d"]): AmendPrepared {
    const bound = LoopAttachmentsService.of().directiveAttachments(root, d, arg);
    const noM = /^\s*#\s*(\d{1,4})\b/.exec(arg);
    const text = AttachmentsRules.of().bindAttachments(arg.replace(/^\s*#\s*\d{1,4}\s*/, ""), bound.atts).text;
    return {bound, noM, text};
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg, d} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.amend.reject.missing);
    if (arg.length > 4000) return ActionResultService.of().reject(RECEIPTS.amend.reject.tooLong);
    const {bound, noM, text} = this.prepareOf(root, arg, d);
    const rows = DispatchReadsModel.of().readDispatches(root);
    const want = String(d.target ?? "").trim();
    const target = this.resolveAmendTarget(root, d, rows, noM, want);
    if (target.reject) return target.reject;
    const pick = target.pick;
    if (!pick) {
      // 两种情形分别回报：写了编号但该任务无派单，与完全未写编号，处置不同。
      return ActionResultService.of().reject(noM ? RECEIPTS.amend.reject.noDispatch(Number(noM[1])) : RECEIPTS.amend.reject.missingNo);
    }
    const batchId = String(d.batch_id ?? "").trim();
    const batch = this.reopenForBatch(root, d, pick, rows, batchId, text);
    if ("reject" in batch) return batch.reject;
    const appendDisp = batch.appendDisp;
    let reopened = batch.reopened;
    // 已结束的单张追加：重开与否由解析层对用户原话的判断决定（`reopen`）。用户只是补充内容时，
    // 追加指向一个不会再被读取的派单，但也不应因此拉起新进程。
    const settledSingle = Boolean(target.byNo) && !this.isLiveStatus(String(pick.status ?? "")) && !batchId;
    if (settledSingle && d.reopen !== true) {
      return ActionResultService.of().reject(
        RECEIPTS.amend.reject.batchSettled(LoopIdsService.of().dispatchNoLabel(root, pick.id)),
      );
    }
    if (!this.appendAmendDirective(root, appendDisp, text, bound, batchId, d)) return ActionResultService.of().reject(RECEIPTS.amend.reject.writeFailed);
    if (settledSingle) {
      const fresh = this.reopenSettledForAppend(root, pick, text);
      if (!fresh.ok) return ActionResultService.of().reject(RECEIPTS.amend.reject.reopenFailed(fresh.reason));
      reopened = fresh.dispatch.id;
    }
    LedgerModel.of().recordEvent(root, "directive_amended", {
      // 批量记录落到实际写入的派单（可能是进行中的派单，也可能是刚重开的新派单）。
      dispatch: batchId ? reopened || String(appendDisp.id) : pick.id,
      shard: pick.shard ?? "",
      status: pick.status,
      text: text.slice(0, 300),
      atts: bound.atts,
      wanted: want,
      wanted_no: noM ? noM[1] : "",
      // guessed：无目标时由推断选定，供复核识别。
      guessed: !want && !target.byNo,
      reopened,
      ...(batchId ? {batch_id: batchId, batch_seq: Number(d.batch_seq ?? 0)} : {}),
    });
    const pickLabel = LoopIdsService.of().dispatchNoLabel(root, reopened || String(appendDisp.id));
    return {
      ok: true,
      reason: "",
      detail: reopened
        ? RECEIPTS.amend.done.reopened(pickLabel)
        : RECEIPTS.amend.done.live(pickLabel, String(appendDisp.status) === DISPATCH_STATUS.open),
      // dispatch 供答复卡片查任务编号（见 direct.ts 的 SupervisorResult.dispatch）。
      dispatch: reopened || String(appendDisp.id),
    };
  }

  static readonly entry: ActionEntry = {action: "amend", run: (ctx) => AmendAction.of().run(ctx)};
}

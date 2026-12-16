/** `redo`：将已结束的派单重开。每次重开即生成一次新派单——发新派单、派单号 +1、内容沿用原派单。
 *  目标按任务号定位：任务号是「这件事」的稳定身份，重派始终复用；派单号只记录「第几次执行」，
 *  按派单号定位等于要求重开某一次历史执行，无意义且会与最新一次执行抢同一处文件。
 *  不是「两个派单并行」：同一任务已有进行中派单时直接拒绝，改规则用 amend、放弃用 cancel——两个派单并行会让后启动的因会话被占而换新会话、从零重做。 */

import {DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {TasksModel} from "../../../model/record/TasksModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {ReopenDispatchService} from "../../ReopenDispatchService";
import {REOPEN_GRANT} from "../../../domain/dispatch/ReopenRules";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {RECEIPTS} from "./ReceiptsService";
import {LoopIdsService} from "./shared/LoopIdsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

/** 重派参数：任务号、被写成参数的派单号，或没有编号。 */
type RedoRef = { kind: "no"; no: number } | { kind: "dispatchNo"; no: number; label: string } | { kind: "none" };

export class RedoAction {
  private static instance: RedoAction | null = null;

  static of(): RedoAction {
    return (RedoAction.instance ??= new RedoAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg, d} = ctx;
    const ref = RedoAction.of().refOf(arg);
    if (ref.kind === "dispatchNo") return ActionResultService.of().reject(RECEIPTS.redo.reject.dispatchNo(ref.label, ref.no));
    const rows = DispatchReadsModel.of().readDispatches(root);
    // 编号只从正文取；正文没写时才看指令上绑定的派单（引用消息等入口会把目标带在这里）。
    const want = String(d.target ?? "").trim();
    const target = ref.kind === "none" && want ? rows.find((x) => String(x.id) === want) : undefined;
    const no = ref.kind === "no" ? ref.no : target ? TasksModel.of().taskNoOfDispatchId(String(target.id)) : 0;
    if (ref.kind === "none" && !target) return ActionResultService.of().reject(RECEIPTS.redo.reject.missingNo);
    /*
     * 同一任务只允许一个进行中派单。`open` 也算进行中：这条派单已占用任务与会话，再开一个就是两条派单做同一件事。
     * 旧格式派单无法反解出任务号（`no` 为 0）时跳过该判定，按派单 id 继续。
     */
    const live =
      no > 0
        ? rows.find(
          (x) => TasksModel.of().taskNoOfDispatchId(String(x.id)) === no && !DispatchStatusModel.of().isTerminal(String(x.status ?? "")),
        )
        : undefined;
    if (live) {
      return ActionResultService.of().reject(RECEIPTS.redo.reject.live(no, live.id));
    }
    /*
     * 目标只取已终结的派单。取“派发序最大的派单”会命中同批 amend 刚开出的替代派单，
     * 重开这条替代派单会让两条派单同时执行同一件事。
     */
    const hit = ref.kind === "no"
      ? ThreadNoService.of().dispatchOfThreadNo(root, no, rows, {settledOnly: true})
      : target && DispatchStatusModel.of().isTerminal(String(target.status ?? ""))
        ? target
        : undefined;
    if (!hit) return ActionResultService.of().reject(RECEIPTS.redo.reject.noSettled(no));
    // 用户主动要求重派：该路径本身即用户授权，用户此前取消或暂停过的派单同样放行。
    const next = ReopenDispatchService.of().reopenSettledDispatch(root, String(hit.id), "用户要求重派", REOPEN_GRANT.user);
    if (!next.ok) {
      // 与 amend 共用同一入口：进行中、取号锁被占用、授权拒绝均沿用该入口，不推测状态。
      return ActionResultService.of().reject(
        next.reason === "lock_busy"
          ? RECEIPTS.redo.reject.reopenBusy
          : RECEIPTS.redo.reject.reopenFailed(next.reason),
      );
    }
    LedgerModel.of().recordEvent(root, "dispatch_reopened", {
      dispatch: next.dispatch.id,
      from: String(hit.id),
      by: "supervisor-direct",
      directive: d.id,
    });
    return {
      ok: true,
      reason: "",
      // 新旧派单号都按显示格式补 `#`，避免答复里一半是 `#92-1`、一半是裸 `92-2`。
      detail: RECEIPTS.redo.done(
        LoopIdsService.of().dispatchNoLabel(root, String(hit.id)) || `#${hit.id}`,
        LoopIdsService.of().dispatchNoLabel(root, String(next.dispatch.id)) || `#${next.dispatch.id}`,
      ),
      dispatch: next.dispatch.id,
    };
  }

  /**
   * 解析重派参数。只认任务号：`#12`、`12`；编号后的说明文字忽略。
   * 派单号（`#12-3`、`12-3`）单独识别并拒绝，不按前缀截成 12：那是某一次执行的历史编号，
   * 重派总是再开一次；静默截断会在用户写错时改掉目标，执行到另一件事上。
   */
  private refOf(arg: string): RedoRef {
    const hit = /^#?\s*(\d{1,4})(?:\s*-\s*(\d{1,4}))?/.exec(String(arg ?? "").trim());
    if (!hit) return {kind: "none"};
    const no = Number(hit[1]);
    if (hit[2]) return {kind: "dispatchNo", no, label: `#${String(no).padStart(2, "0")}-${hit[2]}`};
    return {kind: "no", no};
  }

  static readonly entry: ActionEntry = {action: "redo", run: (ctx) => RedoAction.of().run(ctx)};
}

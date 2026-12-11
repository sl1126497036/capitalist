/**
 * `diagnose` 与 `fix` 共用的建单流程：两个动作仅角色、标题用词与会话名不同，其余流程相同。
 * 差异由参数传入，不复制分支；顺序与原共用分支一致（校验 → 取号 → 组装 → 落盘 → 记事件 → 答复）。
 */

import {AttachmentsRules} from "../../../../model/rules/AttachmentsRules";
import {NewDispatchModel} from "../../../../model/dispatch/NewDispatchModel";
import {LedgerModel} from "../../../../model/record/LedgerModel";
import type {SupervisorResult} from "../../../channel/DirectService";
import {RECEIPTS, AdhocRole} from "../ReceiptsService";
import type {ActionContext} from "../Types";
import {LoopAttachmentsService} from "./LoopAttachmentsService";
import {LoopIdsService} from "./LoopIdsService";
import {ActionResultService} from "./ActionResultService";

export class AdhocRoleService {
  private static instance: AdhocRoleService | null = null;

  static of(): AdhocRoleService {
    return (AdhocRoleService.instance ??= new AdhocRoleService());
  }

  createAdhocRoleDispatch(ctx: ActionContext, role: AdhocRole): SupervisorResult {
    const {root, arg, d} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.adhoc.reject.missing(role));
    if (arg.length > 4000) return ActionResultService.of().reject(RECEIPTS.adhoc.reject.tooLong(role));
    const bound = LoopAttachmentsService.of().directiveAttachments(root, d, arg);
    const boundArg = AttachmentsRules.of().bindAttachments(arg, bound.atts);
    const issued = LoopIdsService.of().issueDispatchId(root);
    if (!issued.id) {
      return ActionResultService.of().reject(RECEIPTS.adhoc.reject.issueFailed(issued.error?.message ?? RECEIPTS.guard.idLock));
    }
    const id = issued.id;
    const tag = role === "fix" ? `fix-${id.slice(-6)}` : "diagnose";
    const rec = NewDispatchModel.of().composeDispatch({
      id,
      shard: "",
      title: RECEIPTS.adhoc.title(role, boundArg.text.slice(0, 56)),
      action: boundArg.text,
      source: "adhoc",
      attempt: 1,
      urgent: true,
      role,
      tags: [tag],
      atts: boundArg.kept,
      srcMsg: bound.msgId,
    });
    NewDispatchModel.of().commitDispatch(root, rec);
    LedgerModel.of().recordEvent(root, "dispatch_open", {
      dispatch: id,
      shard: "",
      action: boundArg.text,
      source: "adhoc",
      attempt: 1,
      role,
      tag,
      urgent: true,
      atts: boundArg.kept,
      src_msg: bound.msgId,
    });
    return {
      ok: true,
      reason: "",
      detail: RECEIPTS.adhoc.done(role, id, `capitalist-${tag}`, boundArg.text.slice(0, 80)),
    };
  }
}

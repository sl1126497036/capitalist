/** 首次派单提示词：七块固定顺序，顺序即工作进程的执行顺序——做什么、动手前核对、边界、怎么算做完、改完要生效、
 *  受阻申报、完成/失败。每块只出现一次，块内编号从 1 起，块外用中文序号标识阅读路径。 */

import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {LaneUtils} from "../../../kernel/util/LaneUtils";
import {HistoryBriefService} from "../../context/HistoryBriefService";
import {OutcomeModel} from "../../../model/record/OutcomeModel";
import {PreflightService} from "../PreflightService";
import {AcceptPromptService} from "./AcceptPromptService";
import {ApplyPromptService} from "./ApplyPromptService";
import {BoundaryPromptService} from "./BoundaryPromptService";
import {CloseOutPromptService} from "./CloseOutPromptService";
import {BlockerPromptService} from "./BlockerPromptService";
import {HeadPromptService} from "./HeadPromptService";
import {GroundingPromptService} from "./GroundingPromptService";
import {HelpPromptService} from "./HelpPromptService";
import {RepairPromptService} from "./RepairPromptService";
import {SkillsPromptService} from "./SkillsPromptService";
import type {PromptInput} from "./Types";

export class FirstPromptService {
  private static instance: FirstPromptService | null = null;

  static of(): FirstPromptService {
    return (FirstPromptService.instance ??= new FirstPromptService());
  }

  buildPrompt(opts: PromptInput): string {
    const d = opts.dispatch;
    const role = (d as unknown as { role?: string }).role;
    if (role === "fix" || role === "diagnose") return RepairPromptService.of().buildRepairPrompt(opts, role);
    const title = typeof (d as unknown as Record<string, unknown>).title === "string"
      ? String((d as unknown as Record<string, unknown>).title)
      : "";
    /*
     * 附件按本派单 `atts` 字段重建，不按数量裁剪。判据只有 `atts` 字段：
     *   · 为数组（含空数组）-> 移除正文里的附件行，只按字段补回；空数组表示本派单明确不带图；
     *   · 缺失（旧派单）-> 原样保留正文，不清除旧派单的图。
     * 发车时 `BootService` 已重建一次，这里再处理旧记录 action 里残留的正文路径。
     */
    const actionText = String(d.action ?? "");
    const ownAtts = Array.isArray(d.atts) ? d.atts.map((p) => String(p ?? "").trim()).filter(Boolean) : null;
    /*
     * 按本派单 `atts` 重建附件行时保留其在正文中的位置：“（现状）”“（参照）”等角色标注随行保留，`bindAttachments` 只移除不属于本派单的行。
     * 旧派单无 `atts` 字段时不重建，否则按空数组处理会删除正文里的图。
     */
    const attPayload = {
      text: ownAtts === null ? actionText : AttachmentsRules.of().bindAttachments(actionText, ownAtts).text,
    };
    // 卡点段只在发车时拼入提示词，不写入 action（见 `retry_context` 字段说明）；放在正文之后、执行要求之前。
    const retryCtx = BlockerPromptService.of().retryContextOf(d);
    /*
     * 提示词分七块，顺序即工作进程的执行顺序：一、做什么；二、动手前核对；三、边界；四、怎么算做完；五、改完要生效；六、受阻申报；七、完成/失败。
     * 每块只出现一次，块内编号从 1 起，块外用中文序号标识阅读路径。
     */
    const accept = AcceptPromptService.of().buildAcceptBlock(d);
    /*
     * 新会话缺少上一轮上下文。同一事项已结束的，将结论随提示词传递；
     * 缺少这一段，新进程只能按正文重做，重复修改上一轮已改动的部分并再次申报。
     */
    const carry = OutcomeModel.of().handoffLines(OutcomeModel.of().lastSettledOf(opts.root, d));
    // 本 lane 已折叠的历代结论：紧接上一轮结论之后，预算 1200 字。
    const hist = HistoryBriefService.of().workerHistoryLines(opts.root, LaneUtils.laneOfDispatchId(String(d.id ?? "")), 1200);
    return [
      "你是独立的工作进程。",
      `任务根：${opts.root}`,
      `任务目标：${opts.target}`,
      `本派单说明：.capitalist/workers/${opts.id}/brief.md（仅本份属于你；内容与下方正文一致，需要复查时读取该文件）`,
      ``,
      "【一、这个派单要做什么】",
      "  （下方出现的【用户插话】【上一轮卡点】【上一轮已完成的部分】【本次验收】均属于这一块，即便各自带【】标题，也不另起一节。）",
      HeadPromptService.of().dispatchHead(d, title),
      attPayload.text,
      // 上一轮结论先于卡点：先了解已完成内容，再查看未完成内容。
      ...(carry.length ? ["", "【上一轮已完成的部分】", ...carry] : []),
      ...(hist.length ? ["", ...hist] : []),
      // 卡点段只在发车时拼入提示词，不写入 action；放在正文之后、其余约束之前。
      ...(retryCtx ? ["", retryCtx] : []),
      // 本次验收（重派时才有）：属于“该派单要做什么”的一部分，不另起一块。
      ...(accept.length ? ["", ...accept.slice(1)] : []),
      ``,
      // 执行前核对现状：旧派单正文里可能已内联这一段，此时不重复拼接。
      ...(PreflightService.of().hasPreflight(attPayload.text) ? [] : [...GroundingPromptService.of().buildGroundingBlock(d), ""]),
      ...BoundaryPromptService.of().buildBoundaryBlock(opts.id),
      ``,
      ...SkillsPromptService.of().buildSkillsBlock(opts.root, attPayload.text),
      ...AcceptPromptService.of().buildDispatchAcceptBlock(d),
      ...CloseOutPromptService.of().buildCloseOutRules(),
      ``,
      ...ApplyPromptService.of().buildApplyBlock(),
      ``,
      ...HelpPromptService.of().buildHelpBlock(d.id),
    ].join("\n");
  }
}

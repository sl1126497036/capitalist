/**
 * 调度指令的附件归属：优先取指令固化的 `atts`（空数组表示明确不带图），
 * 否则按 `msg_id` 回查用户消息自带的 `atts`。不从 `arg` 正文解析，正文可能混入历史附件路径。
 */

import {AttachmentsRules} from "../../../../model/rules/AttachmentsRules";
import {MessagesModel} from "../../../../model/message/MessagesModel";
import {LedgerModel} from "../../../../model/record/LedgerModel";
import type {SupervisorDirective} from "../../../channel/DirectService";

export class LoopAttachmentsService {
  private static instance: LoopAttachmentsService | null = null;

  static of(): LoopAttachmentsService {
    return (LoopAttachmentsService.instance ??= new LoopAttachmentsService());
  }

  directiveAttachments(
    root: string,
    d: SupervisorDirective,
    arg: string,
  ): { atts: string[]; msgId: string; source: "field" | "message" | "none" } {
    const msgId = String(d.msg_id ?? "");
    if (Array.isArray(d.atts)) {
      return {
        atts: d.atts.map((p) => String(p ?? "").trim()).filter(Boolean),
        msgId,
        source: "field",
      };
    }
    if (msgId) {
      const back = MessagesModel.of().attachmentsOfMessage(root, msgId);
      if (back !== null) {
        return {atts: back, msgId, source: "message"};
      }
    }
    // `arg` 正文中的 `[附件]` 行不予采信，记录 attachment_unbound 事件，供追溯无归属的附件。
    if (AttachmentsRules.of().attachmentsIn(arg).length > 0) {
      LedgerModel.of().recordEvent(root, "attachment_unbound", {
        msg_id: msgId,
        text: String(arg).slice(0, 120),
        count: AttachmentsRules.of().attachmentsIn(arg).length,
      });
    }
    return {atts: [], msgId, source: "none"};
  }
}

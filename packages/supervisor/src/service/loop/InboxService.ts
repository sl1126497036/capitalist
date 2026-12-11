/**
 * 收件箱：登记未答复的询问，并对长期无人处理的问题提醒一次。
 */

import {InboxModel, type InboxRecord} from "../../model/dispatch/InboxModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {AskScopeRules} from "../../domain/ask/AskScopeRules";
import {LedgerModel} from "../../model/record/LedgerModel";
import {ActionLogService} from "./actions/shared/ActionLogService";


// 本模块的可变状态。模块外不可见。
const state = {
  // 按任务根记录畸形记录签名：同一批畸形行只告警一次，签名变化才重新记录。
  lastInboxWarnSig: new Map<string, string>(),
};

export class InboxService {
  private static instance: InboxService | null = null;

  static of(): InboxService {
    return (InboxService.instance ??= new InboxService());
  }

  openAsks(root: string): Array<Record<string, unknown>> {
    return InboxModel.of().openInboxAsks(root) as Array<Record<string, unknown>>;
  }

  /**
   * 需要用户回答的问题（看板展示与待答计数的唯一判定依据）。
   *
   * 工作进程的提问先在监工处处理：监工在线时不进入收件箱，监工无法处理并转交后才出现；
   * 监工不在线时无人接手，问题直接归属用户，避免问题搁置无人答复。
   */
  userAsks(root: string): InboxRecord[] {
    const alive = SupervisorRecordModel.of().isSupervisorAlive(root);
    return InboxModel.of().openInboxAsks(root).filter((q) => AskScopeRules.of().asksUser(q, alive));
  }

  /**
   * 畸形 inbox 记录一律忽略、不改变调度状态，仅记录一条 warn 事件。
   * @returns 被忽略的条数，0 表示记录无异常。
   */
  warnIgnoredInbox(root: string, out: (s: string) => void): number {
    const {ignored, skipped} = InboxModel.of().readInbox(root);
    if (ignored.length === 0) {
      state.lastInboxWarnSig.delete(root);
      return 0;
    }
    const sig = InboxModel.of().ignoredSignature(ignored);
    if (state.lastInboxWarnSig.get(root) === sig) return ignored.length;
    state.lastInboxWarnSig.set(root, sig);

    LedgerModel.of().recordEvent(root, "warn", {
      kind: "inbox_malformed",
      ignored: ignored.length,
      samples: ignored.slice(0, 5).map((i) => ({line: i.line, reason: i.reason})),
      skipped_files: skipped,
    });
    ActionLogService.of().detail(
      `[监工] inbox 有 ${ignored.length} 条畸形记录已忽略（不参与调度）：` +
      `${ignored
        .slice(0, 3)
        .map((i) => `第 ${i.line} 行 ${i.reason}`)
        .join("；")}${ignored.length > 3 ? " …" : ""}`,
    );
    return ignored.length;
  }

  // ask 正文的两种历史字段：text（capitalist ask）与 question（早期 raiseAsk），统一经此读取。
  askText(q: Record<string, unknown>): string {
    return String(q.text ?? q.question ?? "");
  }
}

/**
 * 结束总结：收尾时汇总各派单的结局与耗时，产出结束语与统计数字。
 */

import {MsgIdModel} from "../../model/message/MsgIdModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {DispatchActorModel} from "../../model/record/DispatchActorModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {ChatAskService} from "../channel/ChatAskService";
import {BrainLaneService} from "../judge/BrainLaneService";
import {SupervisorModelService} from "../judge/SupervisorModelService";
import {LoopIdsService} from "./actions/shared/LoopIdsService";
import {ActionLogService} from "./actions/shared/ActionLogService";
import {ActivityService} from "../worker/ActivityService";

export class SummaryService {
  private static instance: SummaryService | null = null;

  static of(): SummaryService {
    return (SummaryService.instance ??= new SummaryService());
  }

  // 结局词：完成、失败、取消三种，取消按操作人区分。
  closedWord(d: Dispatch): string {
    const s = String(d.status ?? "");
    if (s === DISPATCH_STATUS.done) return "已完成";
    if (s === DISPATCH_STATUS.failed) return "失败";
    if (s === DISPATCH_STATUS.canceled) return DispatchActorModel.of().isUserCanceled(d) ? "用户取消" : "已取消";
    return "已取消";
  }

  // 单条派单的耗时：认领到结束，未认领时按建派单时刻起算。
  spentOf(d: Dispatch): string {
    const start = Date.parse(String(d.claimed_at ?? d.at ?? ""));
    const end = Date.parse(String(d.done_at ?? ""));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "";
    const min = Math.round((end - start) / 60_000);
    return min >= 1 ? `${min} 分钟` : "不足 1 分钟";
  }

  /**
   * 队列清空后的记录事实。
   *
   * 供模型写总结，也作模型不可用时的回落正文：只列结局、耗时与结束原因，不作评价。
   */
  runFacts(root: string): { facts: string; count: number } | null {
    const rows = DispatchReadsModel.of().readDispatches(root);
    if (rows.length === 0) return null;
    const done = rows.filter((d) => String(d.status ?? "") === DISPATCH_STATUS.done).length;
    const failed = rows.filter((d) => String(d.status ?? "") === DISPATCH_STATUS.failed).length;
    const canceled = rows.filter((d) => String(d.status ?? "") === DISPATCH_STATUS.canceled).length;
    const parts = [`完成 ${done}`];
    if (failed) parts.push(`失败 ${failed}`);
    if (canceled) parts.push(`取消 ${canceled}`);
    const lines: string[] = [`记录累计 ${rows.length} 条派单，全部结束：${parts.join("、")}。`];
    // 只列最近 8 条：更早的派单已在上轮总结里出现过，重复列出会将消息区拉长。
    for (const d of rows.slice(-8)) {
      const label = LoopIdsService.of().dispatchNoLabel(root, d.id);
      const body = String(d.action ?? "").replace(/\s+/g, " ").trim();
      const title = String((d as { title?: string }).title ?? "").trim() || body.slice(0, 24) || d.id;
      const spent = SummaryService.of().spentOf(d);
      const why =
        String(d.status ?? "") === DISPATCH_STATUS.canceled ? String(d.note ?? "").trim() : "";
      lines.push(
        `· ${label || d.id} ${title}${spent ? `（${spent}）` : ""}：${SummaryService.of().closedWord(d)}` +
        `${why ? `（${why}）` : ""}`,
      );
    }
    /*
     * 不写任务树坐标：用户关注的是派单是否完成。
     * 写进 facts 后总结会原样照搬为“当前停在第一层的第二个节点”，读者还需回查任务树。
     */
    lines.push("无进行中的派单。");
    return {facts: lines.join("\n"), count: rows.length};
  }

  // 总结正文交给监工模型写；通道不可用时回落记录事实，并说明原因。
  async summaryText(root: string, facts: string): Promise<string> {
    const prompt = [
      "【任务：写结束总结】",
      "以下派单已全部结束。请将记录事实归纳为一段话，供用户查看。",
      "",
      facts,
      "",
      "写法：",
      "  · 开头一句话交代整体：派单总数、成功数及失败数。",
      "  · 中间仅说明失败项；成功项不逐条复述。",
      "  · 结尾一句话确认记录中无进行中派单。",
      "  · 只写上面存在的内容。不推测原因，不作评价，不列改进建议。",
      "  · 不逐条抄编号与状态，不用列表符号，不用感叹号。",
      "  · 用与用户相同的语言。",
    ].join("\n");
    const r = await ChatAskService.of().askModel({
      prompt,
      // 每次单独起会话：总结不该将上一批的内容带入。
      sessionId: BrainLaneService.of().brainSessionOf(root, `capitalist-summary-${Date.now()}`).id,
      cwd: root,
      timeoutMs: 120_000,
      effort: "high",
      model: SupervisorModelService.of().supervisorModelOf(root),
    });
    if (!r.ok) {
      const why = String(r.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
      return `总结通道不可用${why ? `：${why}` : ""}。以下为记录摘要。\n${facts}`;
    }
    const text = r.text.trim();
    if (!text) return `总结通道未返回内容。以下为记录摘要。\n${facts}`;
    return text;
  }

  /**
   * 队列清空后写一条结束总结。
   *
   * 正文由监工模型生成，模型不可用时退回记录事实并写明原因。
   */
  async summarizeRun(root: string, out: (s: string) => void): Promise<void> {
    const f = SummaryService.of().runFacts(root);
    if (!f) return;
    // 写总结是一次单独起会话的模型调用，期间队列已空；登记成独立动作，看板才不会把这次总结显示为答复。
    const leave = ActivityService.of().enterSupervisorAction("summary");
    let text = "";
    try {
      text = await SummaryService.of().summaryText(root, f.facts);
    } finally {
      leave();
    }
    // 结束总结由监工写、发给用户，方向记 `S2U`；无触发消息，归属 `S0`。
    const from = "supervisor" as const;
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      reply: text,
      thread: "",
      from,
      msg_id: MsgIdModel.of().replyMsgIdOf(from),
    });
    ActionLogService.of().detail(`[监工] 队列已清空，已写结束总结（${f.count} 条派单）`);
  }
}

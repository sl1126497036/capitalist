/**
 * 继续运行提示词：宿主更换会话、上下文压缩或进程重启后仍可独立执行。
 *
 * 本派单要求原样重发，补充上一轮卡点与本次验收；只有“已改动文件无需重做”这类继续运行语义依赖会话。
 */

import {BLOCKER_MARKER, BlockerPromptService} from "./BlockerPromptService";
import {PreflightService} from "../PreflightService";
import {AcceptPromptService} from "./AcceptPromptService";

import {ApplyPromptService} from "./ApplyPromptService";
import {BoundaryPromptService} from "./BoundaryPromptService";
import {CloseOutPromptService} from "./CloseOutPromptService";
import {HeadPromptService} from "./HeadPromptService";
import {GroundingPromptService} from "./GroundingPromptService";
import {HelpPromptService} from "./HelpPromptService";
import {TailPromptService} from "./TailPromptService";
import type {PromptInput} from "./Types";

export class ResumePromptService {
  private static instance: ResumePromptService | null = null;

  static of(): ResumePromptService {
    return (ResumePromptService.instance ??= new ResumePromptService());
  }

  /**
   * 继续运行提示词必须自包含：宿主更换会话、上下文压缩或进程重启后仍可独立执行。
   * 本派单要求原样重发，补充上一轮卡点与本次验收；只有“已改动文件无需重做”这类继续运行语义依赖会话。
   */
  buildResumePrompt(opts: PromptInput): string {
    const d = opts.dispatch;
    const raw = String(d.action ?? "");
    // 正文与追加段分开：追加段各自带标题，混合后会使引导语与“不是新要求，无需重做”自相矛盾。
    const tailText = TailPromptService.of().actionTail(raw);
    const fullTail = tailText.trim();
    const baseAction = (tailText ? raw.slice(0, raw.length - tailText.length) : raw).trim();
    const bAt = fullTail.indexOf(BLOCKER_MARKER);
    const tail = bAt >= 0 ? fullTail.slice(0, bAt).trim() : fullTail;
    /*
     * 卡点段只写确实留存的原因：派单上的 `retry_context`，其次是同链上一条失败派单的记录。
     * 两者均为空时不拼接该段——暂停恢复与正常重派无失败原因，写成“上一轮未记录失败原因”会使工作进程复现并不存在的问题。
     */
    const prev = BlockerPromptService.of().findPreviousBlocker(opts.root, {id: d.id, lineage: d.lineage});
    const blocker =
      bAt >= 0
        ? fullTail.slice(bAt).trim()
        : BlockerPromptService.of().retryContextOf(d) ||
        (BlockerPromptService.of().hasBlockerInfo(prev) ? BlockerPromptService.of().buildSkipBlocker(prev) : "");
    const title = String((d as unknown as Record<string, unknown>).title ?? "").trim();
    const accept = AcceptPromptService.of().buildAcceptBlock(d);
    // 与首次派单同一套七块结构（见 buildPrompt 的说明），块内编号各自从 1 开始。
    return [
      "继续上一次被中断的执行，无需从头重启。",
      "本提示词自包含：会话上下文丢失或压缩后，仍可凭以下正文与约束继续执行。",
      `任务根：${opts.root}`,
      `任务目标：${opts.target}`,
      `本派单说明：.capitalist/workers/${opts.id}/brief.md（只有这一份属于你；不要读其他派单的说明与记录）`,
      "",
      "【一、这个派单要做什么】",
      "  （下方出现的【用户插话】【上一轮卡点】【上一轮已完成的部分】【本次验收】均属于这一块，即便各自带【】标题，也不另起一节。）",
      `${HeadPromptService.of().dispatchHead(d, title)}该派单的要求原文如下，原样重发，不重写。`,
      baseAction || "（该派单未留下正文，按下面的验收清单与卡点确定任务；无法判断时使用 capitalist ask。）",
      "继续完成剩余部分；已完成的产出物不重做，开始前先核对当前状态。",
      ...(tail
        ? [
          "",
          "本次启动前用户追加了要求或未完成的验收项，原文如下；与其他约束不一致时先按本段执行，再按【本派单验收判据】与通用结束规则处理：",
          tail,
        ]
        : []),
      ...(blocker ? ["", blocker] : []),
      ...(accept.length ? ["", ...accept.slice(1)] : []),
      "",
      // 继续运行同样要核对现状：中断期间文件可能已被改动，按本派单 `at` 给工作进程一个比较 mtime 的时刻。
      ...(PreflightService.of().hasPreflight(raw) ? [] : [...GroundingPromptService.of().buildGroundingBlock(d), ""]),
      ...BoundaryPromptService.of().buildBoundaryBlock(opts.id),
      "",
      ...AcceptPromptService.of().buildDispatchAcceptBlock(d),
      ...CloseOutPromptService.of().buildCloseOutRules(),
      "",
      ...ApplyPromptService.of().buildApplyBlock(),
      "",
      ...HelpPromptService.of().buildHelpBlock(d.id),
    ].join("\n");
  }
}

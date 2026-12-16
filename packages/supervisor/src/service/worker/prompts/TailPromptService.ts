import {DIRECTIVE_SECTION_HEADER} from "../../../model/dispatch/DirectivesModel";

/**
 * 派单正文之外拼接的追加段：用户插话与验收清单，派发前按固定标题写入 action 末尾。
 * 继续运行提示词只重发追加段：正文已在会话上下文里（指纹按正文计算，见 `sessionLane`），重发会让工作进程重复已完成的工作，而追加段在会话里不存在。
 */

/**
 * action 中继续运行必须重发的追加段标记。前两个为用户插话与验收清单，不属于任务正文。
 * 第三项兼容旧记录：卡点拼在 action 末尾；新派单的卡点使用 `retry_context` 字段。
 * 验收与卡点只取前缀：完整标题分别由验收和卡点模块维护，这里只需匹配标题前半段。
 */
export const ACTION_TAIL_MARKERS = [
  `\n\n${DIRECTIVE_SECTION_HEADER}`,
  "\n\n【用户插话 · 只对本次派单生效】",
  "\n\n【验收清单",
  "\n\n【上一轮卡点",
];

export class TailPromptService {
  private static instance: TailPromptService | null = null;

  static of(): TailPromptService {
    return (TailPromptService.instance ??= new TailPromptService());
  }

  actionTail(action: string): string {
    let at = -1;
    for (const m of ACTION_TAIL_MARKERS) {
      const i = action.indexOf(m);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    return at < 0 ? "" : action.slice(at);
  }
}

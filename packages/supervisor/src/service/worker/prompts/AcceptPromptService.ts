/**
 * 验收段：上一轮未通过项，与建单时声明的本派单判据。
 *
 * 两者分工固定：{@link buildAcceptBlock} 是“上一轮打回的未通过项”，{@link buildDispatchAcceptBlock} 是“建单时声明的完成规则”。
 */

import type {Dispatch} from "../../../model/record/DispatchReadsModel";

export class AcceptPromptService {
  private static instance: AcceptPromptService | null = null;

  static of(): AcceptPromptService {
    return (AcceptPromptService.instance ??= new AcceptPromptService());
  }

  /**
   * 重派时的“本次验收”段，按上次未通过的项动态生成；卡点段走独立字段 `retry_context`，二者均不写入 action，以免改动会话指纹、中断续接。
   * 卡点在重派建单时生成整段存入 `retry_context`，派发时由 `buildPrompt` / `buildResumePrompt` 拼入提示词（见 `retryContextOf`）。
   */
  buildAcceptBlock(d: Dispatch): string[] {
    const accept = String((d as { retry_accept?: string }).retry_accept ?? "").trim();
    if (!accept) return [];
    return [
      "",
      "【本次验收】上一轮未通过项优先，其余按原验收清单，不降低标准",
      accept,
      "报告时逐条说明该项当前如何满足；未做到的如实说明，不写“已优化”这类无法核对的说法。",
      "核对方式按下面的结束规则：以产出物核对为准。",
    ];
  }

  /**
   * 本派单验收判据段（`ACCEPTANCE:` 行随派单落盘）。
   *
   * 与 {@link buildAcceptBlock} 的分工：那一段是“上一轮打回的未通过项”，本段是“建单时声明的完成规则”。
   * 两者均在时先看未通过项，再看本派单规则，最后才是通用结束规则。未声明时不占位。
   */
  buildDispatchAcceptBlock(d: Dispatch): string[] {
    const acc = String((d as { acceptance?: string }).acceptance ?? "").trim();
    if (!acc) return [];
    return [
      "【本派单验收判据】建单时声明，优先于下面的通用结束规则",
      acc,
      "  报告逐条对照本判据说明如何满足；写法无法核对的，按未完成处理。",
    ];
  }
}

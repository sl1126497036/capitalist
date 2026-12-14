/**
 * 收尾补派的判定：本批任务是否自然完成，以及缺口是直接补派还是先询问用户。
 *
 * 本规则只做判定，不读写磁盘；`WrapUpService` 按结果下发补派指令或确认问题。
 */

import {DISPATCH_STATUS} from "../record/DispatchStatusModel";

// 补派走向。
export interface GapRoute {
  // `auto` 直接补派一轮；`confirm` 先询问用户。
  mode: "auto" | "confirm";
  // 本批已补轮次；`confirm` 问句据此写明补派次数。
  filled: number;
}

export interface GapRouteInput {
  // 轮次上限：0 为不补派，Infinity 为不设上限。
  limit: number;
  // 已补轮次；`filledBatch` 与当前批次一致时才计入。
  filledRounds: number;
  // 已补轮次对应的批次键；空串表示尚未补派。
  filledBatch: string;
  // 当前批次键。
  batch: string;
}

export class WrapUpRules {
  private static instance: WrapUpRules | null = null;

  static of(): WrapUpRules {
    return (WrapUpRules.instance ??= new WrapUpRules());
  }

  /**
   * 本批任务是否自然完成：上一轮进行中的派单里有落到 `done` / `failed` 的。用户取消与清空归档
   * 均不算完成——属于用户主动放弃，按旧要求再补一个派单只会使清理与新增反复发生。
   */
  finishedOf(prevLive: readonly string[], rows: readonly { id?: unknown; status?: unknown }[]): boolean {
    if (prevLive.length === 0) return false;
    const status = new Map(rows.map((r) => [String(r.id ?? ""), String(r.status ?? "")]));
    return prevLive.some((id) => {
      const now = status.get(id) ?? "";
      return now === DISPATCH_STATUS.done || now === DISPATCH_STATUS.failed;
    });
  }

  /**
   * 判断本轮缺口的处理方式：已补轮次未达上限时直接补派，达到上限后交由用户决定。
   *
   * 轮次按批次累计：用户发新消息即开启新批次，已补轮次清零；同一批次内轮次不重置。
   */
  gapRoute(input: GapRouteInput): GapRoute {
    const sameBatch = input.filledBatch !== "" && input.filledBatch === input.batch;
    const filled = sameBatch ? input.filledRounds : 0;
    return {mode: filled < input.limit ? "auto" : "confirm", filled};
  }
}

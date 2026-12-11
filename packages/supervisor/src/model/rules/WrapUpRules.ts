/**
 * 收尾补派的判定：本批任务是否自然完成，以及缺口是直接补派还是先询问用户。
 *
 * 只看开关、进行中的派单的结局、本批是否已补派过；不读取磁盘，结论由 `WrapUpService` 落成指令或问题。
 */

import {DISPATCH_STATUS} from "../record/DispatchStatusModel";

// 补派走向。
export type GapRoute =
// 直接补派一轮。
  | { mode: "auto" }
  // 先问用户；`repeated` 表示本批已自动补派过一轮，问句需说明该情况。
  | { mode: "confirm"; repeated: boolean };

export interface GapRouteInput {
  // 自动补派开关。
  autoOn: boolean;
  // 已自动补过的批次键；空串表示还未补过。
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
   * 判断本轮缺口的处理方式。
   *
   * 自动补派只补一轮：同一批再发现缺口则交由用户决定，否则模型每次均能给出新缺口、一路补下去。
   */
  gapRoute(input: GapRouteInput): GapRoute {
    const repeated = input.filledBatch !== "" && input.filledBatch === input.batch;
    if (input.autoOn && !repeated) return {mode: "auto"};
    return {mode: "confirm", repeated};
  }
}

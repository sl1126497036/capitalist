/** 建派单前的重复判定：只回答“这条派单是否进行中”，不掺入调度判断。判据两条——正文归一后完全相同（去附件行、空白、标点）；
 *  同一分类标签且相似度 ≥ 0.8（阈值高于合并用的 0.45：相似到这一程度，追加进原派单会污染正文）。
 *  标签不同的两条派单不算重复：作用对象不同的两件事，文字常常相似。 */

import {TaskMergeRules} from "../../model/rules/TaskMergeRules";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {TasksModel} from "../../model/record/TasksModel";


// 命中的进行中派单。`status` 只在正文完全相同时给出，供答复说明这条派单所处的状态。
export interface BusyDuplicate {
  kind: "dup" | "twin";
  id: string;
  status?: string;
}

export class DedupeService {
  private static instance: DedupeService | null = null;

  static of(): DedupeService {
    return (DedupeService.instance ??= new DedupeService());
  }

  // 正文归一：去掉附件行、空白、标点与符号，用于“同一件事”的精确比较。
  private dedupeKey(text: string): string {
    return String(text ?? "")
      .replace(/^\s*\[附件\].*$/gm, "")
      .normalize("NFKC")
      .replace(/[\s\p{P}\p{S}]+/gu, "")
      .toLowerCase();
  }

  /**
   * 找出覆盖同一件事的进行中的派单。
   *
   * 只比较进行中状态：已结束的派单不阻止重新派单。
   * @returns 未命中返回 `null`。
   */
  findBusyDuplicate(root: string, body: string, tag: string): BusyDuplicate | null {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const bodyKey = DedupeService.of().dedupeKey(body);

    // 空正文不参与判重：归一化后均是空串，会将互不相关的派单判成同一件事。
    if (bodyKey) {
      const dup = rows.find(
        (x) =>
          (x.status === DISPATCH_STATUS.open || x.status === DISPATCH_STATUS.claimed || x.status === DISPATCH_STATUS.review) &&
          DedupeService.of().dedupeKey(String(x.action ?? "")) === bodyKey,
      );
      if (dup) return {kind: "dup", id: String(dup.id), status: String(dup.status)};
    }

    if (!tag) return null;
    const twin = rows.find((x) => {
      const st = String(x.status ?? "");
      if (
        st !== DISPATCH_STATUS.open &&
        st !== DISPATCH_STATUS.claimed &&
        st !== DISPATCH_STATUS.reported &&
        st !== DISPATCH_STATUS.review
      )
        return false;
      const tags = (x as { tags?: unknown }).tags;
      if (!Array.isArray(tags) || !tags.includes(tag)) return false;
      return TaskMergeRules.of().titleSimilarity(String(x.action ?? ""), body) >= 0.8;
    });
    return twin ? {kind: "twin", id: String(twin.id)} : null;
  }
}

/**
 * 派单编号相关的两个工具：取号与答复标签。
 *
 * 取号失败即不建单，不静默降级；标签只认派单号表，不退回内部 id。
 */

import {IdMapModel} from "../../../../model/record/IdMapModel";
import {IdFormatUtils} from "../../../../kernel/util/IdFormatUtils";
import {IdLockTimeoutError} from "../../../../model/record/IdLockModel";
import {DispatchReadsModel} from "../../../../model/record/DispatchReadsModel";
import {ThreadNoService} from "../../../usage/ThreadNoService";

export class LoopIdsService {
  private static instance: LoopIdsService | null = null;

  static of(): LoopIdsService {
    return (LoopIdsService.instance ??= new LoopIdsService());
  }

  /**
   * 取号失败即不建单。
   *
   * 取号锁重试用尽后不得静默降级为“按当前最大值推算编号”，否则会产生重复编号。
   * 调用方拿到 `error` 后须将失败如实回给用户，或在监工内部重派时跳过本轮。
   */
  issueDispatchId(
    root: string,
    originDispatchId?: string,
  ): { id: string; error?: undefined } | { id?: undefined; error: IdLockTimeoutError } {
    try {
      return {id: DispatchReadsModel.of().newDispatchId(root, originDispatchId)};
    } catch (e) {
      if (e instanceof IdLockTimeoutError) return {error: e};
      throw e;
    }
  }

  /**
   * 答复里标识派单的编号（`#2-2`），取自派单号表，与看板同源。
   * 表中无此派单时返回空串，不退回内部 id，也不按队列顺序生成。
   */
  dispatchNoLabel(root: string, id: string): string {
    const no = ThreadNoService.of().dispatchNoTable(root).get(String(id ?? "").trim());
    return no ? IdFormatUtils.of().dispatchNoLabel(no) : "";
  }
}

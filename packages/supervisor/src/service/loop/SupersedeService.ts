/** 接替校验：补派声明 `SUPERSEDE:` 时确认补派可顶替某一件事。写入口只有本模块——将原话换算为记录 id，并拒绝不可能成立的组合；
 *  判定层只读落盘字段（`groupItemsOf`），不重新解析原话。只允许组内接替：补派必须与原成员同组同父，否则组成员数与位置不一致。 */

import {IdMapModel} from "../../model/record/IdMapModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {RefsService} from "./RefsService";


// 校验结果。`id` 为空串表示未声明接替。
export type SupersedeResult = { ok: true; id: string } | { ok: false; error: string };

export class SupersedeService {
  private static instance: SupersedeService | null = null;

  static of(): SupersedeService {
    return (SupersedeService.instance ??= new SupersedeService());
  }

  /**
   * 将 `SUPERSEDE:` 换成记录 id。
   *
   * @param rows 全量记录，引用解析据此查编号与 id。
   * @param groupId 本派单要加入的组（`applyGroupDecl` 之后的归一值）。空串表示未入组。
   */
  resolveSupersede(
    root: string,
    ref: string,
    input: { rows: readonly Dispatch[]; groupId: string },
  ): SupersedeResult {
    const tok = String(ref ?? "").trim();
    if (!tok) return {ok: true, id: ""};

    const hit = RefsService.of().resolveDispatchRef(root, [...input.rows], tok);
    if (!hit) {
      return {
        ok: false,
        error: `接替目标“${tok}”在记录里找不到：核对编号后重发；新增任务不写 SUPERSEDE。`,
      };
    }

    const label = IdFormatUtils.of().dispatchNoLabel(String(hit.id));
    const status = String(hit.status ?? "");
    const gid = IdFormatUtils.of().normalizeGroupId(input.groupId);
    const targetGroup = IdFormatUtils.of().normalizeGroupId((hit as { group?: unknown }).group);

    if (!gid) {
      return {
        ok: false,
        error: `SUPERSEDE 只用于组内补派：本派单未加入任何组。先写 GROUP: #G<组号> 与 PARENT，再声明接替。`,
      };
    }
    if (targetGroup !== gid) {
      return {
        ok: false,
        error: targetGroup
          ? `接替目标 ${label} 属于 ${IdFormatUtils.of().groupNoLabel(targetGroup)}，本派单要进 ${IdFormatUtils.of().groupNoLabel(gid)}：同一件事必须留在同一个组里。`
          : `接替目标 ${label} 不属任何组，无法组内接替：按新增任务派单，并自行挂父节点。`,
      };
    }
    if (!DispatchStatusModel.of().isTerminal(status)) {
      return {
        ok: false,
        error: `接替目标 ${label} 尚未结束：等这条派单出结论；确实不再等待时先执行 DO: cancel ${label} 作废。`,
      };
    }
    if (status === DISPATCH_STATUS.done) {
      return {
        ok: false,
        error: `接替目标 ${label} 已经完成，无需接替：新增任务直接派单即可。`,
      };
    }

    return {ok: true, id: String(hit.id)};
  }
}

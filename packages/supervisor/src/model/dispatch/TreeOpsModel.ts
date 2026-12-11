/** 树结构的唯一写入口：按 id 打补丁、整表写一次，保证「要么全改、要么不改」。
 *  `parent` / `group` 共同表示树结构，创建派单、重派、命令行、界面均在改同一棵树，各自写入会留下不完整的结构；
 *  是否应改（成员父节点是否一致、改挂是否成环、锚点是否已收尾）由 `LoopTreeService` 判定。 */

import {Dispatch, DispatchReadsModel} from "../record/DispatchReadsModel";
import {DispatchStatusModel} from "../record/DispatchStatusModel";
import {DispatchModel} from "../record/DispatchModel";
import {GroupsModel} from "../record/GroupsModel";
import {GroupGraphRules} from "../rules/GroupGraphRules";


// 一次结构变更中的一行：要修改的字段，以及“已收尾的行不修改”。
export interface TreePatch {
  // 字段与值；值为 `undefined` 表示删除该字段（落盘时被序列化丢弃）。
  set: Record<string, unknown>;
  /**
   * 已收尾的行不修改。
   *
   * 结构变更不得将完成 / 关闭的派单退回排队：冻结期内可能有人刚结束该派单，
   * 判断与写入若不在同一把锁内，就必须将这条约束传递给写入方。
   */
  skipIfSettled?: boolean;
}

export class TreeOpsModel {
  private static instance: TreeOpsModel | null = null;

  static of(): TreeOpsModel {
    return (TreeOpsModel.instance ??= new TreeOpsModel());
  }

  /**
   * 按 id 打补丁，整表写一次。
   *
   * @returns 实际落盘的行（被 `skipIfSettled` 跳过的不在其中）。记录被占用时返回空数组。
   */
  patchTree(root: string, patches: ReadonlyMap<string, TreePatch>): Dispatch[] {
    if (patches.size === 0) return [];
    const touched: Dispatch[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      let any = false;
      const next = rows.map((d) => {
        const p = patches.get(String(d.id));
        if (!p) return d;
        if (p.skipIfSettled === true && DispatchStatusModel.of().isSettled(String(d.status ?? ""))) return d;
        const row = {...d, ...p.set} as Dispatch & Record<string, unknown>;
        for (const k of Object.keys(p.set)) if (p.set[k] === undefined) delete row[k];
        touched.push(row as unknown as Dispatch);
        any = true;
        return row as unknown as Dispatch;
      });
      return any ? next : null;
    });
    return touched;
  }

  // 组的当前状态，供命令行打印。组不存在返回 null。
  groupStatusFor(root: string, groupId: string) {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const groups = GroupsModel.of().readGroups(root);
    return GroupGraphRules.of().groupStatusOf(groupId, rows, GroupsModel.of().groupIndexOf(rows, groups));
  }
}

/** 上一轮结论的提取入口：同一任务多次派单时，新进程需了解上一轮进展到哪里、定了什么规则。
 *  卡点段与换代交接摘要均从本文件取字段，避免两处分别编写截断规则与字段顺序。 */

import {TextUtils} from "../../kernel/util/TextUtils";
import {DISPATCH_STATUS, DispatchStatusModel} from "./DispatchStatusModel";
import {DispatchReadsModel, type Dispatch} from "./DispatchReadsModel";

export class OutcomeModel {
  private static instance: OutcomeModel | null = null;

  static of(): OutcomeModel {
    return (OutcomeModel.instance ??= new OutcomeModel());
  }

  // 派发序：`15-3` 取 3。用于在同一任务内取最近一次派单。
  private dispatchSeq(id: string): number {
    const m = /-(\d+)$/.exec(String(id ?? ""));
    return m ? Number(m[1]) : 0;
  }

  /**
   * 同一任务上一个已结束的派单。
   *
   * `cur` 是即将启动的派单：排除自身，只在传入派单的派生链上找终态的派单。
   * 派生链无法连接时回退到同分片匹配，覆盖旧记录中无 `lineage` 的记录。
   *
   * 只取终态，不取进行中：进行中的派单属于另一条执行流，以进行中的派单作为上一轮结论会让新进程
   * 依据一半的进度重做。
   */
  lastSettledOf(
    root: string,
    cur: { id?: string | undefined; shard?: string | undefined; lineage?: string | undefined },
  ): Dispatch | null {
    const chain = String(cur.lineage ?? cur.id ?? "").trim();
    const shard = String(cur.shard ?? "").trim();
    let hit: Dispatch | null = null;
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (cur.id && String(d.id) === String(cur.id)) continue;
      if (!DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) continue;
      const sameChain = chain !== "" && String(d.lineage ?? d.id) === chain;
      const sameShard = shard !== "" && String(d.shard ?? "") === shard;
      if (!sameChain && !sameShard) continue;
      if (!hit || this.dispatchSeq(String(d.id)) > this.dispatchSeq(String(hit.id))) hit = d;
    }
    return hit;
  }

  // 结束状态在交接摘要里的说法。
  private stateWord(status: string): string {
    if (status === DISPATCH_STATUS.done) return "完成";
    if (status === DISPATCH_STATUS.canceled) return "已取消";
    if (status === DISPATCH_STATUS.failed) return "失败";
    return status || "结束";
  }

  /**
   * 交接摘要：新会话开始时交给工作进程的上一轮结论。
   *
   * 只写能改变下一步动作的信息：上一轮是哪个派单、怎么结束、定了什么规则、验收意见、
   * 以及核对现状的办法。无已结束的派单时返回空数组，首次派单不输出交接摘要。
   */
  handoffLines(prev: Dispatch | null): string[] {
    if (!prev) return [];
    const lines = [`上一轮派单 ${prev.id}（${this.stateWord(String(prev.status ?? ""))}）。`];
    const note = TextUtils.oneLine(prev.note, 300);
    const verdict = TextUtils.oneLine(prev.review_note, 300);
    const why = TextUtils.oneLine(prev.retry_why, 200);
    if (note) lines.push(`结论：${note}`);
    if (verdict) lines.push(`验收：${verdict}`);
    if (why) lines.push(`卡点：${why}`);
    lines.push(
      "上一代会话的上下文未随派单传递：先核对任务根现状，已完成的产出物不重做，缺失的部分补齐；与正文冲突时以现状为准。任务根为 git 仓库时，用 git status 与 git diff 查看已发生的变更。",
    );
    return lines;
  }
}

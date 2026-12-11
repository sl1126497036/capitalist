/** 同一条消息内的相对引用：`PARENT: @1` 指本条消息第 1 个 `DO: dispatch` 建出的派单——这些编号在建派单前不存在。
 *  只查同一 `msg_id` 下第 N 个 dispatch 建出的派单，不推断语义：未建成（被拒或仍在排队）时返回 undefined，
 *  由调用方明确拒绝，不静默降级成根节点。 */

import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {DirectService} from "../channel/DirectService";

export class SeqRefService {
  private static instance: SeqRefService | null = null;

  static of(): SeqRefService {
    return (SeqRefService.instance ??= new SeqRefService());
  }

  /** 是否形如 `@1` / `@2`。 */
  isSeqRef(tok: string): boolean {
    return /^@\d+$/.test(String(tok ?? "").trim());
  }

  /**
   * 取本条消息第 `seq` 个派单建出的派单（1 起）。
   *
   * 只计数 `dispatch`：用户说的「第 1 条派单」指第 1 个派单动作，中间的 `ask` / `skip`
   * 不占用该序号。指令记录按写入顺序保存，同一 `msg_id` 的多条相邻，顺序即动作顺序。
   */
  dispatchOfSeq(root: string, msgId: string, seq: number): Dispatch | undefined {
    const want = Math.trunc(Number(seq));
    const msg = String(msgId ?? "").trim();
    if (!msg || !Number.isFinite(want) || want <= 0) return undefined;

    const picks = DirectService.of().listSupervisorDirectives(root).filter(
      (r) => String(r.msg_id ?? "") === msg && String(r.action ?? "") === "dispatch",
    );
    const id = String(picks[want - 1]?.result?.dispatch ?? "");
    if (!id) return undefined;
    return DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === id);
  }
}

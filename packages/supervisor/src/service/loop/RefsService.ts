/** 引用解析：将指令里的记号换成记录上的派单，只回答记号指向哪条派单，与调度无关。
 *  三种写法：`#01` / `#02-3` / 裸派单 id 查记录；`@1` 指本条消息第 1 个派单建出的派单（编号在建派单前不存在）；
 *  `#G1` 是组号，不由本服务解析，由调用方查组记录。 */

import {DispatchTreeRules} from "../../model/rules/DispatchTreeRules";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {NodeRefRules} from "../../model/rules/NodeRefRules";
import {GroupOpsModel} from "../../model/dispatch/GroupOpsModel";
import {ThreadNoService} from "../usage/ThreadNoService";
import {SeqRefService} from "./SeqRefService";


export interface ParentTokenInput {
  /** 本条指令来自哪条消息，`@N` 用于定位同批动作。 */
  msgId: string;
  // `PARENT:` 的值，调用方已将 `none` 这类否定值清成空串。
  tok: string;
  // `PARENT_REASON:` 的值。
  why: string;
  // 全量记录：成环检测要看父子链，只传父派单会漏判。
  rows: readonly Dispatch[];
}

export class RefsService {
  private static instance: RefsService | null = null;

  static of(): RefsService {
    return (RefsService.instance ??= new RefsService());
  }

  /**
   * 将一个引用解析成记录行。组号返回 undefined（组不是派单行）。
   *
   * 不按状态过滤：前置派单已经结束是正常情形（依赖已满足），指向前置派单才不会重复等待。
   * 保存一律写派单 id；找不到时返回 undefined。
   */
  resolveDispatchRef(root: string, rows: Dispatch[], tok: string): Dispatch | undefined {
    const ref = NodeRefRules.of().parseRef(tok);
    if (ref.kind === "group") return undefined;
    // 历史 `D-` 号、会话键不是编号形态，按记录原文精确匹配。
    if (ref.kind === "other") return rows.find((x) => String(x.id) === ref.id);
    return ThreadNoService.of().dispatchOfRef(root, tok, {rows, anyStatus: true});
  }

  /**
   * 解析 `PARENT:` 指向的节点，返回派单 id 或组号。
   *
   * 三种语义的拒绝文案不同，由本服务统一产出，调用方只负责 `reject`：`@N` 表示“同批第 N 条派单未建成”，组号表示“组不存在或已取消”，派单编号表示“父派单找不到”。合并为一句会限制调用方补充具体错误内容。
   */
  resolveParentTokens(
    root: string,
    input: ParentTokenInput,
  ): { ok: true; id: string; asGroup: boolean } | { ok: false; error: string } {
    const tok = String(input.tok ?? "").trim();
    if (!tok) return {ok: true, id: "", asGroup: false};

    if (SeqRefService.of().isSeqRef(tok)) {
      const seq = Number(tok.slice(1));
      const hit = SeqRefService.of().dispatchOfSeq(root, input.msgId, seq);
      if (!hit) {
        return {
          ok: false,
          error:
            `PARENT: ${tok} 指本条消息的第 ${seq} 个派单，但这条派单未建成（可能被拒或尚未建立）。` +
            `先确认这条派单，再重发本条；或改用这条派单的编号重发。`,
        };
      }
      const chk = DispatchTreeRules.of().checkTreeEdge(input.rows as Dispatch[], String(hit.id), input.why);
      if (!chk.ok) return {ok: false, error: chk.reason};
      return {ok: true, id: String(hit.id), asGroup: false};
    }

    const pn = GroupOpsModel.of().resolveParentNode(root, tok, input.why, input.rows, (t) =>
      RefsService.of().resolveDispatchRef(root, input.rows as Dispatch[], t),
    );
    if (!pn.ok) return {ok: false, error: pn.error};
    return {ok: true, id: pn.id, asGroup: pn.asGroup};
  }
}

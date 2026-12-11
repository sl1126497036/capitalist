/** 结构插入的执行层：将 `INSERT:` 声明落到记录，并结束需要退回的进程。
 *  顺序固定——先改记录再结束进程：退出回调发现这条派单已不处于进行中状态便不会记为失败；若顺序相反，则会先记失败再被结构变更改写，留下两条相互矛盾的记录。 */

import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {WorkerControlService} from "../worker/WorkerControlService";
import {LoopTreeService} from "./LoopTreeService";
import {IdMapModel} from "../../model/record/IdMapModel";
import {NodeRefRules} from "../../model/rules/NodeRefRules";


// 指令里的插入声明。
export interface InsertDecl {
  where: "before" | "after";
  anchor: string;
  now?: boolean | undefined;
}

export class TreeInsertService {
  private static instance: TreeInsertService | null = null;

  static of(): TreeInsertService {
    return (TreeInsertService.instance ??= new TreeInsertService());
  }

  /**
   * 执行一条插入声明。
   *
   * 失败只播报、不回滚建派单：派单已写入记录，退化为普通排队派单后仍可执行，
   * 优于留下部分修改的树结构。
   *
   * @param resolveDispatch 将锚点引用换成派单（编号到记录 id 的换算需要编号表，由调用方提供）。
   * @param out 播报出口，通常是监工流。
   */
  applyInsert(
    root: string,
    newId: string,
    decl: InsertDecl,
    mode: "halt" | "keep" | "drop" | undefined,
    resolveDispatch: (tok: string) => Dispatch | undefined,
    out: (s: string) => void,
  ): void {
    const hit = resolveDispatch(decl.anchor);
    const anchorId = hit ? String(hit.id) : NodeRefRules.of().isGroupRef(decl.anchor) ? IdFormatUtils.of().normalizeGroupId(decl.anchor) : "";
    const moved = LoopTreeService.of().insertNode(root, {
      newId,
      anchor: anchorId || decl.anchor,
      where: decl.where,
      mode,
    });
    if (!moved.ok) {
      out(`[监工] 插入未生效：${moved.errors.map((e) => e.reason).join("；")}（派单已建，按普通派单处理）`);
    }
    for (const sid of moved.stopDispatches) {
      for (const w of WorkersModel.of().listWorkers(root)) {
        if (String(w.dispatch ?? "") !== sid) continue;
        if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
        WorkerControlService.of().stopWorker(root, String(w.id), {requeue: false});
      }
    }
  }

  // 读当前记录并解析锚点，供 `DispatchAction` 一处调用。
  applyInsertNow(
    root: string,
    newId: string,
    decl: InsertDecl,
    mode: "halt" | "keep" | "drop" | undefined,
    resolveDispatch: (rows: Dispatch[], tok: string) => Dispatch | undefined,
    out: (s: string) => void,
  ): void {
    TreeInsertService.of().applyInsert(root, newId, decl, mode, (tok) => resolveDispatch(DispatchReadsModel.of().readDispatches(root), tok), out);
  }
}

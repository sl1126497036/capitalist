/**
 * 问题生命周期与所属对象绑定：对象结束，问题随之结束。收件箱是追加式记录，`open` 只表示未裁决；
 * 派单清空或归档后，问题状态不会自动改变，未关闭的问题每次刷新都会弹出。关闭路径包括：
 * 收尾核对关闭派单已消失的问题，清空流程关闭范围内的全部问题，换会话关闭无归属问题。
 * 无归属问题还会在提问前复核是否仍需提出，见 InboxService.reviewPending。
 */

import {InboxModel} from "../../model/dispatch/InboxModel";
import {AskScopeRules} from "../../domain/ask/AskScopeRules";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {AskHoldService} from "./AskHoldService";

// 用户主动关闭问题的原因码：读取方可据此区分主动关闭与派单消失、清空等被动关闭。
const DISMISSED_REASON = "user_dismissed";


export class AskLifecycleService {
  private static instance: AskLifecycleService | null = null;

  static of(): AskLifecycleService {
    return (AskLifecycleService.instance ??= new AskLifecycleService());
  }

  /** 关闭所属派单已不存在于记录中的问题，返回本次关闭的条数。 */
  sweep(root: string, out: (s: string) => void): number {
    const asks = InboxModel.of().openInboxAsks(root);
    if (asks.length === 0) return 0;
    const live = new Set(DispatchReadsModel.of().readDispatches(root).map((d) => String(d.id ?? "")));
    let closed = 0;
    for (const ask of asks) {
      const target = String(ask.dispatch ?? "");
      // 全局问题没有所属派单可核对，由清空流程或答复落地分别处理。
      if (!target || live.has(target)) continue;
      if (InboxModel.of().closeAsks(root, {ask: ask.id}, "dispatch_missing") > 0) closed += 1;
    }
    if (closed === 0) return 0;
    LedgerModel.of().recordEvent(root, "asks_closed", {reason: "dispatch_missing", count: closed});
    out(`[监工] 已关闭 ${closed} 个失效问题：所属派单已不在记录中`);
    return closed;
  }

  /**
   * 关闭已结案派单上残留的问题。
   *
   * 正常收工闸会阻止带未答问题的派单完成，但旧版本、人工改状态或取消重试链可能留下不一致记录。
   * `failed` 不在这里处理：失败后仍可能自动重试或由失败级联转人工，问题仍有恢复路径。
   */
  sweepSettled(root: string, out: (s: string) => void): number {
    const asks = InboxModel.of().openInboxAsks(root);
    if (asks.length === 0) return 0;

    const settled = new Set(
      DispatchReadsModel.of()
        .readDispatches(root)
        .filter((d) => d.status === DISPATCH_STATUS.done || d.status === DISPATCH_STATUS.canceled)
        .map((d) => String(d.id ?? "")),
    );
    const dispatchIds = [...new Set(
      asks
        .map((a) => String(a.dispatch ?? ""))
        .filter((id) => id && settled.has(id)),
    )];
    if (dispatchIds.length === 0) return 0;

    let closed = 0;
    for (const id of dispatchIds) {
      closed += InboxModel.of().closeAsks(root, {dispatch: id}, "dispatch_settled");
      InboxModel.of().dropAnswersFor(root, id, "dispatch_settled");
    }
    if (closed === 0) return 0;
    LedgerModel.of().recordEvent(root, "asks_closed", {reason: "dispatch_settled", count: closed});
    out(`[监工] 已关闭 ${closed} 个随派单结案失效的问题`);
    return closed;
  }

  /** 关闭指定派单下的问题并作废其未落地答复；派单清空后已无答复可投递。 */
  closeScope(root: string, dispatchIds: readonly string[], reason: string): number {
    // 仅处理确有未决问题的派单：收件箱整读整写，逐单调用会对空派单重复读取同一文件。
    const pending = new Set(InboxModel.of().openInboxAsks(root).map((a) => String(a.dispatch ?? "")));
    let closed = 0;
    for (const id of dispatchIds) {
      if (!pending.has(String(id))) continue;
      closed += InboxModel.of().closeAsks(root, {dispatch: id}, reason);
      InboxModel.of().dropAnswersFor(root, id, reason);
    }
    if (closed > 0) LedgerModel.of().recordEvent(root, "asks_closed", {reason: "scope_cleared", count: closed});
    return closed;
  }

  /** 关闭任务根下全部未答问题：清空全部任务后，派单下的问题与监工发起的全局问题均无所属对象。 */
  closeAll(root: string, reason: string): number {
    const dispatches = new Set<string>();
    for (const ask of InboxModel.of().openInboxAsks(root)) {
      const target = String(ask.dispatch ?? "");
      if (target) dispatches.add(target);
    }
    let closed = 0;
    for (const id of dispatches) {
      closed += InboxModel.of().closeAsks(root, {dispatch: id}, reason);
      InboxModel.of().dropAnswersFor(root, id, reason);
    }
    // 无归属问题批量关闭：逐条调用会重复整文件写入。
    closed += InboxModel.of().closeAsks(root, {ask: AskLifecycleService.of().unownedOf(root)}, reason);
    if (closed > 0) LedgerModel.of().recordEvent(root, "asks_closed", {reason: "tasks_cleared", count: closed});
    return closed;
  }

  /**
   * 关闭全部无归属问题。换会话后，上一代提问在新会话中缺少回答所需上下文，继续显示会占用提示条。
   *
   * 关联派单或分片的问题随所属派单流转，不在这里关闭：派单仍存在时问题继续有效；派单消失后，由收尾核对关闭。
   */
  closeStandalone(root: string, reason: string): number {
    const ids = AskLifecycleService.of().unownedOf(root);
    if (ids.length === 0) return 0;
    const closed = InboxModel.of().closeAsks(root, {ask: ids}, reason);
    if (closed === 0) return 0;
    LedgerModel.of().recordEvent(root, "asks_closed", {reason, count: closed});
    return closed;
  }

  /** 用户关闭一条待答问题且不提交答复。
   *  关闭后问题不再进入面板和挂起判定；本问题添加的暂停标记一并解除，否则相关派单会一直停留在 `asked:` 暂停原因下。 */
  dismiss(root: string, id: string): { ok: boolean; why: string; dispatch: string } {
    const ask = InboxModel.of().openInboxAsks(root).find((a) => String(a.id) === id);
    if (!ask) return {ok: false, why: `未找到待答问题 ${id}`, dispatch: ""};
    if (InboxModel.of().closeAsks(root, {ask: id}, DISMISSED_REASON) === 0) {
      return {ok: false, why: `问题已处理或已关闭：${id}`, dispatch: ""};
    }
    AskHoldService.of().release(root, id, `关闭 问${id}`);
    const dispatch = String(ask.dispatch ?? "");
    LedgerModel.of().recordEvent(root, "ask_dismissed", {ask: id, dispatch, by: "user"});
    return {ok: true, why: "", dispatch};
  }

  // 无归属问题的 id 列表：归属判断统一由 AskScopeRules 计算，收件箱不重复实现。
  private unownedOf(root: string): string[] {
    return InboxModel.of()
      .openInboxAsks(root)
      .filter((a) => AskScopeRules.of().isStandalone({dispatch: String(a.dispatch ?? ""), shard: String(a.shard ?? "")}))
      .map((a) => a.id);
  }
}
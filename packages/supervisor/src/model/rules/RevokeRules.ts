/**
 * 撤回规则：撤回的对象是“尚未生效的派单意图”和“仍在运行或排队的派单”。
 * 控制类指令执行即生效，没有可作废的派单；派单收尾（含失败终态）之后同样无单可撤。
 *
 * 自然语言消息在监工对话层归类之前还不是指令记录，调用方按“对话轮次未结算”单独放行，
 * 归类后再由本规则按指令状态判定。
 */

import {DispatchStatusModel} from "../record/DispatchStatusModel";


// 判定所需的指令字段：只认消息归属、动作、消费状态、撤回标记与建立的派单，不要求完整记录。
export interface RevokableDirective {
  id?: string;
  msg_id?: string;
  action?: string;
  consumed?: boolean;
  revoked_at?: string;
  result?: { dispatch?: string } | undefined;
}

// 撤回确认浮层的影响类型：已建单需停止进程或移出队列；待派单只落撤回标记。
export type RevokeScope = "dispatch" | "pending" | "";

// 对话轮次异常中断（进程退出、未写结算）时，撤回入口的最长保留时间。
export const REVOKE_IN_FLIGHT_TTL_MS = 10 * 60 * 1000;


export class RevokeRules {
  private static instance: RevokeRules | null = null;

  static of(): RevokeRules {
    return (RevokeRules.instance ??= new RevokeRules());
  }

  // 这条指令是否派单。旧记录可能没有动作名，已产出派单的按派单认定。
  isDispatchOf(r: RevokableDirective): boolean {
    const action = String(r.action ?? "");
    if (action) return action === "dispatch";
    return Boolean(RevokeRules.of().dispatchOf(r));
  }

  // 这条指令建立的派单号；未建立派单或建立失败时返回空串。
  dispatchOf(r: RevokableDirective): string {
    return String(r.result?.dispatch ?? "").trim();
  }

  /**
   * 已建派单是否仍可撤回：派单未到终态即可。
   * `failed` 也是终态：失败后可能等待重试裁决，但没有可立即停止的执行进程，撤回入口同样关闭。
   */
  isLiveDispatch(r: RevokableDirective, statusOf: ReadonlyMap<string, string>): boolean {
    const dispatch = RevokeRules.of().dispatchOf(r);
    if (!dispatch) return false;
    return !DispatchStatusModel.of().isTerminal(statusOf.get(dispatch) ?? "");
  }

  /**
   * 尚未建单的指令是否还能按“未派单”撤回：未消费、未撤回，且来路可能是派单。
   *
   * `action` 为空表示自然语言尚未被对话层归类，可能派生派单；显式控制动作（暂停、恢复等）
   * 执行即生效，不在撤回范围内，即便尚未被监工循环读到也不提供入口。
   */
  isPendingIntent(r: RevokableDirective): boolean {
    if (r.revoked_at) return false;
    if (RevokeRules.of().dispatchOf(r)) return false;
    if (r.consumed === true) return false;
    const action = String(r.action ?? "");
    return action === "" || action === "dispatch";
  }

  /**
   * 一条指令当前是否可撤回。
   * 已建单的看派单是否终态；未建单的只认可能派单且尚未消费的指令。
   */
  isRevocableOf(r: RevokableDirective, statusOf: ReadonlyMap<string, string>): boolean {
    if (r.revoked_at) return false;
    if (RevokeRules.of().dispatchOf(r)) {
      return RevokeRules.of().isDispatchOf(r) && RevokeRules.of().isLiveDispatch(r, statusOf);
    }
    return RevokeRules.of().isPendingIntent(r);
  }

  // 兼容旧调用：无派单时以“未消费”为活，有派单时以派单未收尾为活。
  isLiveOf(r: RevokableDirective, statusOf: ReadonlyMap<string, string>): boolean {
    const dispatch = RevokeRules.of().dispatchOf(r);
    if (!dispatch) return r.consumed !== true && !r.revoked_at;
    return RevokeRules.of().isLiveDispatch(r, statusOf);
  }

  /**
   * 一条消息能否撤回：
   * - `inFlight`：对话轮次尚未结算（消息刚发出、监工还在思考），撤回可阻止随后的派单；
   * - 否则要求消息带出的指令中至少有一条仍可撤回。
   */
  canRevokeOf(
    rows: readonly RevokableDirective[],
    statusOf: ReadonlyMap<string, string>,
    inFlight = false,
  ): boolean {
    if (inFlight) return true;
    return rows.some((r) => RevokeRules.of().isRevocableOf(r, statusOf));
  }

  // 撤回影响类型：只要还有一张活派单就按“已派单”说明；否则按“未派单、不再派发”说明。
  scopeOf(rows: readonly RevokableDirective[], statusOf: ReadonlyMap<string, string>): RevokeScope {
    if (rows.some((r) => RevokeRules.of().isDispatchOf(r) && RevokeRules.of().isLiveDispatch(r, statusOf))) {
      return "dispatch";
    }
    if (rows.some((r) => RevokeRules.of().isPendingIntent(r))) return "pending";
    return "";
  }
}

/**
 * 撤回规则：撤回的对象只有派单。控制类指令执行即生效，没有可作废的派单；派单收尾之后
 * 同样无派单可撤，可撤与否与 `cancelDispatch` 的守卫同源。
 */

import {DispatchStatusModel} from "../record/DispatchStatusModel";


// 判定所需的指令字段：只认动作、建立的派单、是否消费与撤回标记，不要求完整记录。
export interface RevokableDirective {
  action?: string;
  consumed?: boolean;
  revoked_at?: string;
  result?: { dispatch?: string } | undefined;
}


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
   * 这条指令是否仍可撤回：尚未执行的结案即可，已建立派单的指令取决于派单是否收尾。
   * 已完成或已取消的派单都无法撤回，撤回只会报错，因此不再提供入口。
   */
  isLiveOf(r: RevokableDirective, statusOf: ReadonlyMap<string, string>): boolean {
    if (r.revoked_at) return false;
    const dispatch = RevokeRules.of().dispatchOf(r);
    if (!dispatch) return r.consumed !== true;
    return !DispatchStatusModel.of().isSettled(statusOf.get(dispatch) ?? "");
  }

  // 这条消息能否撤回：产生的派单中还有一条可撤回即可。
  canRevokeOf(rows: readonly RevokableDirective[], statusOf: ReadonlyMap<string, string>): boolean {
    return rows.some((r) => RevokeRules.of().isDispatchOf(r) && RevokeRules.of().isLiveOf(r, statusOf));
  }
}

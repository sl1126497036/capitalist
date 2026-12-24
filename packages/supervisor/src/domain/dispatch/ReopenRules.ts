// 重开授权：派单一旦被用户阻断，只有用户本人的动作能把该派单重新变为可执行状态。
//
// 监工的自动路径（裁决打回、追加救回、上报超时退回、换模型重启）不在此放行之列。
// 拒绝原因分开返回：取号冲突可以重试，用户阻断不可，调用方据此给出不同说明，
// 不再用一句“重开失败”把并发问题与授权问题混在一起。

import {DispatchActorModel} from "../../model/record/DispatchActorModel";
import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";


// 重开的发起方。用户动作与监工自动动作共用一条写入口，授权来源由调用方声明并由类型强制。
export const REOPEN_GRANT = Object.freeze({
  // 面板按钮、命令行、会话消息里的用户要求。
  user: "user",
  // 监工自身的裁决与回收。
  supervisor: "supervisor",
} as const);

export type ReopenGrant = (typeof REOPEN_GRANT)[keyof typeof REOPEN_GRANT];


// 拒绝重开的原因。`in_flight` 与 `lock_busy` 属时序问题，稍后可重试；`user_canceled`、`user_paused`
// 属用户意图，只有用户能解除；`delivered` 表示本轮已交付，自动路径不得重复执行。
export type ReopenRefusal = "missing" | "in_flight" | "lock_busy" | "user_canceled" | "user_paused" | "delivered";


// 判定只看下述字段，不依赖完整派单记录。
export interface ReopenSubject {
  status?: unknown;
  by?: unknown;
  canceled_by?: unknown;
  closed_by?: unknown;
  done_by?: unknown;
  paused_at?: unknown;
  paused_by?: unknown;
}


export class ReopenRules {
  private static instance: ReopenRules | null = null;

  static of(): ReopenRules {
    return (ReopenRules.instance ??= new ReopenRules());
  }

  // 派单处于用户阻断态：用户取消，或用户单条暂停。
  // 监工自身取消的（结构变更重建）与监工挂起的（等用户决策）不算，上述两类由监工解除。
  blockedByUser(d: ReopenSubject | null | undefined): "user_canceled" | "user_paused" | null {
    if (!d) return null;
    if (DispatchActorModel.of().isUserCanceled(d)) return "user_canceled";
    const paused = String(d.paused_at ?? "").trim();
    if (paused && String(d.paused_by ?? "").trim() === ACTOR.user) return "user_paused";
    return null;
  }

  // 监工自动路径能否重开该派单。
  //
  // 用户阻断的先判：派单是否仍在执行，不改变该派单已被用户叫停的事实，报“进行中”会掩盖真正的拒绝原因。
  // 其次：进行中的不是重开对象（属另一条执行流程）；已交付的不因自动路径再执行一次。
  // 其余（失败、已上报未裁决）放行，裁决打回与失败回收依赖上述两类。
  refuseAuto(d: ReopenSubject | null | undefined): ReopenRefusal | null {
    if (!d) return "missing";
    const blocked = ReopenRules.of().blockedByUser(d);
    if (blocked) return blocked;
    const status = DispatchStatusModel.of().canonical(String(d.status ?? ""));
    if (status === DISPATCH_STATUS.open || status === DISPATCH_STATUS.claimed) return "in_flight";
    if (status === DISPATCH_STATUS.done) return "delivered";
    return null;
  }

  // 按授权来源判断是否放行“为新内容另开一张”。
  //
  // 用户的动作只受时序限制：派单并非由用户阻断时照常重开，被阻断时用户本人要求同样有效；
  // 监工的自动路径交由 `refuseAuto` 判定。
  refuse(grant: ReopenGrant, d: ReopenSubject | null | undefined): ReopenRefusal | null {
    if (grant === REOPEN_GRANT.supervisor) return ReopenRules.of().refuseAuto(d);
    if (!d) return "missing";
    const status = DispatchStatusModel.of().canonical(String(d.status ?? ""));
    if (status === DISPATCH_STATUS.open || status === DISPATCH_STATUS.claimed) return "in_flight";
    return null;
  }

  // 按授权来源判断是否放行“把该派单放回队列”。
  //
  // 与 `refuse` 的差别在进行中状态：重排队改的是同一记录，用户在派单仍在执行时要求重派，
  // 是看板上既有的操作；另开一张则会与进行中派单重复执行，所以 `refuse` 环节拦截、`refuseRequeue` 不拦截。
  refuseRequeue(grant: ReopenGrant, d: ReopenSubject | null | undefined): ReopenRefusal | null {
    if (grant === REOPEN_GRANT.supervisor) return ReopenRules.of().refuseAuto(d);
    return d ? null : "missing";
  }

  // 答复是否写在派单终结之前。
  //
  // 判定要几十秒，答复写入时刻才是用户当时的意图。写在终结之前，说明用户当时尚未看到
  // 派单已经结束，不能据此重开；写在终结之后，属于用户在终结后作出的要求，予以放行。
  answerBeforeEnd(answerAt: number, endedAt: string): boolean {
    const at = Number(answerAt);
    const ended = Date.parse(String(endedAt ?? ""));
    if (!Number.isFinite(at) || !Number.isFinite(ended) || at <= 0) return false;
    // `at_ts` 单位为秒。
    return at * 1000 <= ended;
  }
}

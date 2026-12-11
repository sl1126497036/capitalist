// 派单记录上的操作人：完成与取消是谁推进的。与 `DispatchStatusModel` 分开——
// `DispatchStatusModel` 只回答状态属于哪一类，本文件只回答“由谁操作”，调用方不会混淆两种结论。

import {ACTOR, DISPATCH_STATUS, DispatchStatusModel, type Actor} from "./DispatchStatusModel";


// 记录上可能与操作人有关的字段。旧记录字段分散在不同位置，读入时统一到 `by`。
export type ActorFields = {
  by?: unknown;
  canceled_by?: unknown;
  closed_by?: unknown;
  done_by?: unknown;
};


export class DispatchActorModel {
  private static instance: DispatchActorModel | null = null;

  static of(): DispatchActorModel {
    return (DispatchActorModel.instance ??= new DispatchActorModel());
  }

  // 操作人：新记录读 `by`，旧记录依次取 `canceled_by` / `closed_by` / `done_by` 作为兜底。
  // 旧记录取值还有 `restructure` / `clear`，非 `user` 一律收敛为监工，展示层不再分支。
  actorOf(d: ActorFields): Actor | "" {
    const raw = String(d.by ?? d.canceled_by ?? d.closed_by ?? d.done_by ?? "").trim();
    if (!raw) return "";
    return raw === ACTOR.user ? ACTOR.user : ACTOR.supervisor;
  }

  // 是否需要为当前状态显示操作人：完成与取消属于由人执行的动作；进行中、排队、待重派、
  // 异常均不属于“由谁执行的操作”，不标操作人，以免界面充斥“监工”标记。
  showsActor(status: unknown): boolean {
    const s = DispatchStatusModel.of().canonical(String(status ?? ""));
    return s === DISPATCH_STATUS.done || s === DISPATCH_STATUS.canceled;
  }

  /** 用户发起的取消：监工不得自动重派，除非用户明确要求。 */
  isUserCanceled(d: ActorFields & { status?: unknown }): boolean {
    if (DispatchStatusModel.of().canonical(String(d.status ?? "")) !== DISPATCH_STATUS.canceled) return false;
    return DispatchActorModel.of().actorOf(d) === ACTOR.user;
  }
}

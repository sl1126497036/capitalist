/** T12：调度一轮。派发核心 `step` 位于 `SchedulingStepService`（单测可直接访问），经 `rt.deps.step` 注入；
 *  阶段只负责取返回值并打印状态行，不判断本轮是否达标。 */

import type {TickPhase, TickContext, TickOutcome} from "./Types";
import {TreeRestructureService} from "../TreeRestructureService";

export class DispatchPhase {
  private static instance: DispatchPhase | null = null;

  static of(): DispatchPhase {
    return (DispatchPhase.instance ??= new DispatchPhase());
  }

  static readonly entry: TickPhase = {name: "dispatch", run: (ctx) => DispatchPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    /*
     * 重构冻结与暂停共用同一闸门，但两者互不等价：冻结不写 pause.json、不设置派单暂停标记，
     * 只在本轮不启动新进程。冻结标记自带过期时间，重构进程崩溃不会导致永久停止派发。
     */
    const frozen = TreeRestructureService.of().restructureFrozen(rt.root);
    ctx.verdict = rt.deps.step({
      root: rt.root,
      policy: ctx.policy,
      host: rt.chosenHost,
      capacity: ctx.capacity,
      wopts: rt.wopts,
      throttle: rt.throttle,
      paused: ctx.pause !== null || frozen,
      pauseGate: frozen ? null : ctx.pause,
    });
    // 状态行仅在内容变化时打印：常态是一行“运行中”，逐轮重复刷新会把实际发生的事件挤出显示窗口。
    rt.printStatus(ctx.capacity);
    return {kind: "next"};
  }
}

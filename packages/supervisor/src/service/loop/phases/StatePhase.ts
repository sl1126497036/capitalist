// T5：读取任务根状态；读取失败按启动失败处理并退出（退出码 1）。

import {Lang} from "../../../kernel/Lang";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class StatePhase {
  private static instance: StatePhase | null = null;

  static of(): StatePhase {
    return (StatePhase.instance ??= new StatePhase());
  }

  static readonly entry: TickPhase = {name: "state", run: (ctx) => StatePhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    const state = TaskStateModel.of().load(rt.root);
    if (!state) {
      rt.out(Lang.of().t("[supervisor] task root state unreadable, exiting", "[监工] 任务根状态不可读，退出"));
      return {kind: "stop", code: 1};
    }
    ctx.state = state;
    return {kind: "next"};
  }
}

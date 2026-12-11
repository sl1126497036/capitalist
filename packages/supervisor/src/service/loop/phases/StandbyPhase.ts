/** T6：待命。任务已完成、无进行中环节时不评估门槛、不重读守卫、不派单、不记录调度轮次，仅刷新心跳与看板服务；
 *  进程保持在线，等待用户派单，不自行退出。面板指令仍需消费——用户点击“派单”时无其他调度方处理。 */

import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {LeaseModel} from "../../../model/policy/LeaseModel";
import {LoopQueriesService} from "../LoopQueriesService";
import {DirectivesPhase} from "./DirectivesPhase";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class StandbyPhase {
  private static instance: StandbyPhase | null = null;

  static of(): StandbyPhase {
    return (StandbyPhase.instance ??= new StandbyPhase());
  }

  static readonly entry: TickPhase = {name: "standby", run: (ctx) => StandbyPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    const state = ctx.state;
    // T5 已保证 state 非空；本阶段保留同一分支形状，避免将“状态为空”当成待命。
    if (!state) return {kind: "next"};
    if (!LoopQueriesService.of().hasPendingWork(rt.root, state)) {
      if (!rt.standby) {
        rt.standby = true;
        rt.detail("[监工] 无待办任务：待命在线（不派单、不轮询），等待派单");
      }
      /*
       * 指令执行可能调用模型（派单前检查、自然语言判定），耗时可达数十秒，期间仍需刷新心跳与租约。
       */
      const beat = setInterval(() => {
        rt.rec = {...rt.rec, heartbeat_at: new Date().toISOString(), heartbeat_ts: Date.now() / 1000};
        SupervisorRecordModel.of().saveSupervisor(rt.root, rt.rec);
        LeaseModel.of().touchLease(rt.root, rt.leaseTask, rt.myLease.instance_id);
      }, 3000);
      let standbyDirect: { concurrency: number | null };
      try {
        standbyDirect = await DirectivesPhase.of().applySupervisorDirectives({
          root: rt.root,
          policy: rt.hot?.policy ?? rt.policy0,
          state,
          wopts: rt.wopts,
          concurrency: rt.concurrencyOverride,
          out: rt.detail,
        });
      } finally {
        clearInterval(beat);
      }
      rt.concurrencyOverride = standbyDirect.concurrency;
      // 指令可能刚派出派单：本轮即转回正常调度，不必等到下一轮再处理。
      if (!LoopQueriesService.of().hasPendingWork(rt.root, TaskStateModel.of().load(rt.root) ?? state)) {
        // 待命轮次结束本轮；信号退出由驱动器统一判定，`idle` 无条件执行。
        return {kind: "end-tick", sleep: "always"};
      }
      rt.standby = false;
    } else {
      rt.standby = false;
    }
    return {kind: "next"};
  }
}

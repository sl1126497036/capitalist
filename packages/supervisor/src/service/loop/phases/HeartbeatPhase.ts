/**
 * T2：心跳与租约。
 *
 * `ticks` 统计实际执行调度的轮次，待命轮次不计；心跳每轮均刷新，待命时也需能被判定为在线。
 */

import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {LeaseModel} from "../../../model/policy/LeaseModel";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class HeartbeatPhase {
  private static instance: HeartbeatPhase | null = null;

  static of(): HeartbeatPhase {
    return (HeartbeatPhase.instance ??= new HeartbeatPhase());
  }

  static readonly entry: TickPhase = {name: "heartbeat", run: (ctx) => HeartbeatPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    rt.rec = {...rt.rec, heartbeat_at: new Date().toISOString(), heartbeat_ts: Date.now() / 1000};
    /*
     * `rec` 是启动时的内存快照，看板通过 /api/capitalist-command 修改的是磁盘上的 supervisor.json。
     * 每轮调度若用内存快照整体写回，会覆盖外部修改的 supervisor_model，因此仅从磁盘同步模型字段与上下文上限，
     * 其余字段以监工内存为准；仅在磁盘有新值时同步，避免旧记录覆盖。
     */
    const diskRec = SupervisorRecordModel.of().loadSupervisor(rt.root);
    if (diskRec && diskRec.supervisor_model !== rt.rec.supervisor_model) {
      rt.rec = {...rt.rec, supervisor_model: String(diskRec.supervisor_model ?? "")};
    }
    if (diskRec && Number(diskRec.supervisor_context_limit ?? 0) > 0 && diskRec.supervisor_context_limit !== rt.rec.supervisor_context_limit) {
      rt.rec = {...rt.rec, supervisor_context_limit: Number(diskRec.supervisor_context_limit)};
    }
    SupervisorRecordModel.of().saveSupervisor(rt.root, rt.rec);
    // 租约心跳与监工心跳同步刷新；实例已被其他进程持有时，touchLease 拒绝写入。
    LeaseModel.of().touchLease(rt.root, rt.leaseTask, rt.myLease.instance_id);
    return {kind: "next"};
  }
}

/**
 * T7：每轮写心跳与轮次记录，并维护暂停标记。
 */

import {LedgerModel} from "../../../model/record/LedgerModel";
import {PauseModel, PauseFile} from "../../../model/record/PauseModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {PauseService} from "../PauseService";
import {InboxService} from "../InboxService";
import {LoopWorkerTerminateService} from "../worker/LoopWorkerTerminateService";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class TickMetaPhase {
  private static instance: TickMetaPhase | null = null;

  static of(): TickMetaPhase {
    return (TickMetaPhase.instance ??= new TickMetaPhase());
  }

  static readonly entry: TickPhase = {name: "tick-meta", run: (ctx) => TickMetaPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    rt.rec = {...rt.rec, ticks: rt.rec.ticks + 1};

    // 将轮次写入记录，供面板统计“过去 1 分钟 N 轮”；该数只能逐轮累加得出，
    // 心跳间隔在暂停与重载时不准确。节拍单独落 `ledger/ticks.jsonl` 并按行数滚动：
    // 每轮一条、空转也写，写进事件记录会把较早的派单事件挤出读取窗口。
    LedgerModel.of().recordTick(rt.root, rt.rec.ticks);

    /*
     * 暂停时每轮补做两项工作：停止仍在运行的进程、为尚未标记的派单补标记（用户手动编写 pause.json 时
     * 不会生成标记）。恢复的补偿逻辑也在此处：手动删除 pause.json 也能恢复调度。
     */
    const pauseNow = PauseModel.of().readPause(rt.root);
    if (pauseNow) TickMetaPhase.of().pauseRun(rt.root, pauseNow, rt.detail);
    else PauseService.of().resumeDanglingMarks(rt.root, "supervisor");

    // 收件箱自检：畸形记录不参与调度，但需可见（同一批仅报告一次）；须排在 step 之前，因为两者读取同一份记录。
    InboxService.of().warnIgnoredInbox(rt.root, rt.detail);
    return {kind: "next"};
  }

  pauseRun(root: string, rec: PauseFile, out: (s: string) => void): void {
    // 排空式停止仅阻止新派单：停止进程或设置暂停标记会将“等待进行中的派单完成”变成“立即中断”。
    if (rec.drain) return;
    const gateAt = rec.at || "";
    const released = new Set(
      DispatchReadsModel.of()
        .readDispatches(root)
        .filter((d) => PauseModel.of().releasedForGate(d, gateAt))
        .map((d) => String(d.id)),
    );
    LoopWorkerTerminateService.of().stopLiveWorkers(root, out, undefined, released);
    const marks = PauseModel.of().pauseLiveDispatches(root, String(rec.by ?? "supervisor"), rec.reason || "调度暂停", {
      since: rec.at || undefined,
    });
    if (marks.marked > 0) {
      out(
        `[监工] 补记 ${marks.marked} 条派单为暂停中（运行中 ${marks.origins.running}、` +
        `待重派 ${marks.origins.retry}、排队 ${marks.origins.queued}）`,
      );
    }
  }
}

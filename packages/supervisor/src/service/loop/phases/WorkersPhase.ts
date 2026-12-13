/** T10：工作进程维护与申报消费。顺序固定且不可调换：先刷新会话占用，再回收进程，再消费申报，再处理权限申请，
 *  最后清理超时的派单（占用未落盘时闸门读到的是旧值）。 */

import {LedgerModel} from "../../../model/record/LedgerModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel, STALE_SWEEP_LIMIT} from "../../../model/dispatch/DispatchWriteModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {ReviewService} from "../ReviewService";
import {TriageService} from "../../judge/TriageService";
import {AnswerService} from "../AnswerService";
import {MqService} from "../MqService";
import {ReapService} from "../worker/ReapService";
import type {TickPhase, TickContext, TickRuntime, TickOutcome} from "./Types";

export class WorkersPhase {
  private static instance: WorkersPhase | null = null;

  static of(): WorkersPhase {
    return (WorkersPhase.instance ??= new WorkersPhase());
  }

  /**
   * 上报后长期未裁决的派单：退回重排。
   *
   * 挂有未答问题的派单不退回（等待的是人工裁决）；同一派单退回次数达到上限后停止，改为登记人工裁决。
   */
  private sweepStaleReports(rt: TickRuntime): void {
    /*
     * 已登记待生成问题的派单同样算“等裁决”：问句要下一轮才补出来，该期间退回重派，
     * 只会又拉起一个进程重复同一轮。
     */
    const awaiting = new Set([
      ...InboxModel.of().openInboxAsks(rt.root).map((q) => String(q.dispatch ?? "")),
      ...TriageService.of().pendingDispatches(rt.root),
    ].filter(Boolean));
    const swept = DispatchWriteModel.of().sweepReported(rt.root, {awaiting});
    for (const rd of swept.reopened) {
      LedgerModel.of().recordEvent(rt.root, "dispatch_reported_stale", {
        dispatch: rd.id,
        shard: rd.shard ?? "",
        sweeps: rd.stale_sweeps ?? 0,
      });
      rt.detail(`[监工] 派单 ${rd.id}（${rd.shard || "整个派单"}）上报后无裁决，退回重派`);
    }
    for (const rd of swept.capped) {
      LedgerModel.of().recordEvent(rt.root, "redispatch_capped", {
        dispatch: rd.id,
        shard: rd.shard ?? "",
        limit: STALE_SWEEP_LIMIT,
        sweeps: rd.stale_sweeps ?? 0,
      });
      /*
       * 问句与选项交由判定层拟定：人工环节该做什么，取决于为什么一直无人裁决，代码无法预设。
       * 触发点在同步段、无法等待模型，只登记事由，由下一轮补出问句。
       */
      TriageService.of().recordAskPending(rt.root, {
        key: `stale:${rd.id}:${rd.stale_sweeps ?? 0}`,
        cause: "stale-report",
        summary: `【反复无裁决】${rd.id} 上报后无人裁决，已退回重派 ${rd.stale_sweeps ?? 0} 次仍无进展`,
        facts: [
          `派单 ${rd.id}（${rd.shard || "整个派单"}）多次退回重派仍未获得裁决`,
          `退回重派只会再启动一个进程重复同一轮，已停止并等待人工裁决`,
          `退回次数已达上限 ${STALE_SWEEP_LIMIT}`,
        ],
        dispatch: rd.id,
        shard: rd.shard ?? "",
      });
      rt.detail(`[监工] 派单 ${rd.id}（${rd.shard || "整个派单"}）退回重派已达上限 ${STALE_SWEEP_LIMIT} 次，停止并等待人工裁决`);
    }
  }

  static readonly entry: TickPhase = {name: "workers", run: (ctx) => WorkersPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    // hook 周期自检：工作进程心跳续写与守卫红线拦截依赖该机制；hook 缺失时不报错，仅表现为心跳停止增长、红线不再拦截。
    // settings.local.json 可能因 git clean、手动清理或更换机器后 clone 而不存在，因此不能在启动时只检查一次。
    // 补装由 `installHooks` 控制，避免在 `--no-hooks` 下被反复写回；按 60 秒节流。
    if (rt.spawnWorkers && rt.opts.installHooks === true && Date.now() - rt.lastHookHeal > 60_000) {
      rt.lastHookHeal = Date.now();
      try {
        const {InstallRunner} = await import("../../../adapter/install/InstallRunner");
        const healed = InstallRunner.of().ensureHooks([rt.chosenHost], rt.root);
        if (healed.installed.length > 0) {
          rt.detail(`[监工] 已补装 hook：${healed.installed.join("、")}（hook 缺失时心跳无法续写）`);
        }
        for (const f of healed.failed) rt.out(`[监工] hook 补装失败（${f.id}）：${f.message}`);
      } catch {
        // 补装失败不阻断主循环。
      }
    }

    // 顺序固定：先刷新会话占用，再回收进程，再按空闲并发名额派单；占用未落盘时闸门读到的是旧值。
    ReapService.of().refreshLaneUsage(rt.root, DispatchReadsModel.of().readDispatches(rt.root));

    await ReapService.of().reap(rt.root, rt.workerTimeoutSec, rt.detail, rt.stuckSec);

    // 消费申报排在 reap 之后：先确认已判定为失败的进程，再处理存活进程的申报，避免依据过期状态裁决。
    await MqService.of().consumeMq({
      root: rt.root,
      policy: ctx.policy,
      state: TaskStateModel.of().load(rt.root) ?? ctx.state!,
      out: rt.detail,
    });

    /*
     * 工作进程的提问排在申报之后：提问常由申报引出，先有申报事实再受理。
     * 能答复的由监工直接答复并恢复执行，无法判断时才转用户；判定在后台进行，不占本轮调度。
     */
    {
      const {AskIntakeService} = await import("../AskIntakeService");
      AskIntakeService.of().intake(rt.root, rt.detail);
    }

    /*
     * 权限申请排在申报之后：申请来自工作进程刚被拦截的动作，裁决前先确认该进程仍在运行。
     * 判定使用监工的模型通道，不使用规则表。
     */
    {
      const {GuardJudgeService} = await import("../../guard/GuardJudgeService");
      await GuardJudgeService.of().judgeGuardRequests({root: rt.root, out: rt.detail});
    }

    /*
     * 提问的生成排在最后：前面几步登记的是“待生成”，问句要看具体事由，由判定层补。
     * 答复的落地紧跟其后：新问句先可见，再处理已有答复。上述两项均在后台执行，不占本轮调度。
     */
    void TriageService.of().composePendingAsks(rt.root, rt.detail);
    void AnswerService.of().applyPending(rt.root, rt.detail);

    // 等待确认超时的派单自动结束；须排在 reap 之后，reap 与 forceFinishHung 只处理 claimed，不会提前清理这些派单。
    for (const rd of ReviewService.of().sweepReviews(rt.root)) {
      LedgerModel.of().recordEvent(rt.root, "dispatch_review_timeout", {
        dispatch: rd.id,
        shard: rd.shard ?? "",
        worker: rd.worker ?? "",
      });
      rt.detail(`[监工] 派单 ${rd.id}（${rd.shard || "整个派单"}）等待确认超时，自动结束`);
    }
    WorkersPhase.of().sweepStaleReports(rt);
    return {kind: "next"};
  }
}

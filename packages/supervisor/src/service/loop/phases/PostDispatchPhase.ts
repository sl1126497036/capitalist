/** T13：派发后的收尾观察。进行中派单从有到无、且其中至少一条派单自然结束时执行一次收尾复核，再写入结束总结；进行中签名连续 `CONFIG_LIMITS.stallTicks` 轮未变即报告停滞并强制结束；
 *  本轮达标时仅播报一次，不退出（是否结束由用户决定）。 */

import {TextUtils} from "../../../kernel/util/TextUtils";
import {Lang} from "../../../kernel/Lang";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {WrapUpRules} from "../../../model/rules/WrapUpRules";
import {LoopQueriesService} from "../LoopQueriesService";
import {StallService} from "../StallService";
import {WrapUpService} from "../WrapUpService";
import {LIMITS as CONFIG_LIMITS} from "../LoopConfigService";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class PostDispatchPhase {
  private static instance: PostDispatchPhase | null = null;

  static of(): PostDispatchPhase {
    return (PostDispatchPhase.instance ??= new PostDispatchPhase());
  }

  static readonly entry: TickPhase = {name: "post-dispatch", run: (ctx) => PostDispatchPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    /*
     * 进行中的派单由有到无时复核一次：队列已清空，用户需要知道各派单的结果。
     * 只认自然结束的派单：用户取消与“清空”归档都不算做完，那是用户主动放弃这批派单；
     * 将这两种情况当成做完会按旧要求再补一条派单，导致清理与新增反复发生。
     */
    const rows = DispatchReadsModel.of().readDispatches(rt.root);
    const live = LoopQueriesService.of().liveDispatches(rows).map((d) => String(d.id ?? ""));
    if (!live.length && rt.prevLive.length > 0 && !rt.wrapUpRunning && WrapUpRules.of().finishedOf(rt.prevLive, rows)) {
      rt.wrapUpRunning = true;
      void WrapUpService.of().wrapUpRun(rt.root, rt.detail)
        .catch(
          (err) =>
            rt.detail(
              Lang.of().t(
                `[supervisor] failed to write the run summary: ${TextUtils.errText(err)}`,
                `[监工] 结束总结失败：${TextUtils.errText(err)}`,
              ),
            ),
        )
        .finally(() => {
          rt.wrapUpRunning = false;
        });
    }
    rt.prevLive = live;

    // 停滞判据：进行中签名（派单 id/状态 + 工作进程日志字节数）连续 `CONFIG_LIMITS.stallTicks` 个调度轮次未变。
    // 签名包含日志增量，但运行时长不计入停滞判定。
    if (!ctx.pause) {
      const stall = StallService.of().workProgress(rt.root);
      if (stall.sig !== rt.stall.sig) {
        rt.stall.sig = stall.sig;
        rt.stall.ticks = 0;
        rt.stall.reported = false;
      } else {
        rt.stall.ticks += 1;
        if (rt.stall.ticks >= CONFIG_LIMITS.stallTicks) {
          if (!rt.stall.reported) {
            rt.stall.reported = true;
            StallService.of().reportStalled(rt.root, stall, rt.stall.ticks, rt.tickSec);
          }
          // 超过两倍工作进程超时时间仍未结束的派单强制结束并重派，不占用退避窗口；先报告停滞，再处置。
          StallService.of().forceFinishHung(rt.root, rt.workerTimeoutSec * 2, rt.detail);
        }
      }
    }

    if (ctx.verdict === "done") {
      /*
       * 达标不等于退出：任务结束与否由用户决定。监工保持在线，下一轮转入待命，
       * 既不派单也不轮询；用户派入新派单或清空重开后恢复调度。
       */
      if (!rt.doneAnnounced) {
        rt.doneAnnounced = true;
        rt.detail(
          Lang.of().t(
            "[supervisor] no open work left: task complete; supervisor standing by (no dispatching, no polling)",
            "[监工] 队列已清：任务完成，监工待命在线（不派单、不轮询）",
          ),
        );
      }
    }
    return {kind: "next"};
  }
}

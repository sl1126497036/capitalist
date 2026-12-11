/** T4：停止请求。有进行中任务时排空式停止——先停止派发，等待进行中的派单结束后再退出；`--force` 立即退出。
 *  排空分支不返回结局，本轮继续执行，下一轮再判断。 */

import {SUPERVISOR_STATUS, SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {Lang} from "../../../kernel/Lang";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {PauseModel} from "../../../model/record/PauseModel";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class StopPhase {
  private static instance: StopPhase | null = null;

  static of(): StopPhase {
    return (StopPhase.instance ??= new StopPhase());
  }

  static readonly entry: TickPhase = {name: "stop", run: (ctx) => StopPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    if (SupervisorRecordModel.of().stopRequested(rt.root)) {
      // 有进行中任务时排空式停止：先停派单，等待进行中的派单结束后再退出；--force 立即退出。
      const live = WorkersModel.of().listWorkers(rt.root).filter((w) => w.status === WORKER_STATUS.running);
      if (live.length > 0 && !SupervisorRecordModel.of().stopForced(rt.root)) {
        if (!PauseModel.of().readPause(rt.root)) {
          PauseModel.of().setPauseGate(rt.root, "supervisor", "停止请求：等待运行中的派单结束后退出", true);
          LedgerModel.of().recordEvent(rt.root, "stop_pending", {running: live.map((w) => w.id)});
          rt.detail(
            Lang.of().t(
              `[supervisor] stop requested: ${live.length} dispatch(es) still running (#${live
                .map((w) => w.id)
                .join(" #")}); dispatching halted, will exit when they finish. To exit now: capitalist supervise-stop --force`,
              `[监工] 收到停止请求：${live.length} 条派单仍在运行（#${live
                .map((w) => w.id)
                .join(" #")}），已停止派发；结束后自动退出。如需立即退出，请执行 capitalist supervise-stop --force`,
            ),
          );
        }
      } else {
        rt.out(Lang.of().t("[supervisor] stop request received, exiting", "[监工] 收到停止请求，退出"));
        return {kind: "stop", code: 0};
      }
    }
    const disk = SupervisorRecordModel.of().loadSupervisor(rt.root);
    if (disk && disk.status === SUPERVISOR_STATUS.stopped) {
      rt.out(Lang.of().t("[supervisor] stop request received, exiting", "[监工] 收到停止请求，退出"));
      return {kind: "stop", code: 0};
    }
    return {kind: "next"};
  }
}

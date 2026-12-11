/**
 * T1：轮次开头的存活检查。
 *
 * 用户可能已删除任务根或关闭看板；本轮后续要写入心跳与状态，若将检查放在写入之后，会重新创建已删除的目录。
 */

import {existsSync} from "node:fs";
import {Lang} from "../../../kernel/Lang";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {runtime as runtimeLoc} from "../../../model/record/PathLayoutModel";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class PreflightPhase {
  private static instance: PreflightPhase | null = null;

  static of(): PreflightPhase {
    return (PreflightPhase.instance ??= new PreflightPhase());
  }

  static readonly entry: TickPhase = {name: "preflight", run: (ctx) => PreflightPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    if (!existsSync(runtimeLoc.supervisor(rt.root))) {
      rt.out(Lang.of().t("[supervisor] task root deleted, exiting", "[监工] 任务根已删除，退出"));
      return {kind: "halt"};
    }
    if (rt.board.enabled && rt.board.serving && !rt.board.listening) {
      rt.boardDownTicks += 1;
      if (rt.boardDownTicks >= 3) {
        LedgerModel.of().recordEvent(rt.root, "supervisor_stop", {by: "user", via: "board_down", reason: "看板已下线"});
        rt.out(Lang.of().t("[supervisor] board is down, exiting", "[监工] 看板已下线，退出"));
        return {kind: "halt"};
      }
    } else {
      rt.boardDownTicks = 0;
    }
    return {kind: "next"};
  }
}

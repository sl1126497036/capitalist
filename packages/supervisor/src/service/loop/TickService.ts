/**
 * tick 驱动器：顺序执行阶段表，解释唯一的三类出口（`halt` / `stop` / `end-tick`）。
 *
 * 本体不含任何业务判断；增删阶段只改 `phases/PhaseTable.ts`。
 */

import {TICK_PHASES} from "./phases/PhaseTable";
import type {TickContext, TickPhase, TickRuntime} from "./phases/Types";

export class TickService {
  private static instance: TickService | null = null;

  static of(): TickService {
    return (TickService.instance ??= new TickService());
  }

  // 每轮一份：`state` 由 T5 写入，`policy` 初值取上一轮热加载结果。
  private newTickContext(rt: TickRuntime, tick: number): TickContext {
    return {
      rt,
      tick,
      state: null,
      policy: rt.hot?.policy ?? rt.policy0,
      pause: null,
      capacity: 0,
      verdict: "continue",
    };
  }

  /**
   * 按给定阶段表执行完整的调度循环。阶段表由调用方传入，以便单元测试替换为假阶段；
   * 生产路径见 {@link runTickLoop}。
   *
   * @returns `code` 是退出码；`announce` 表示是否输出“已停止”（`break` 与正常结束输出，早退不输出）。
   */
  async runTickLoopWith(
    rt: TickRuntime,
    phases: readonly TickPhase[],
  ): Promise<{ code: number; announce: boolean }> {
    const limit = rt.opts.once ? 1 : (rt.opts.maxTicks ?? Number.POSITIVE_INFINITY);
    for (let i = 0; i < limit; i += 1) {
      const ctx = TickService.of().newTickContext(rt, i);
      let sleep: "always" | "if-more" = "if-more";
      for (const phase of phases) {
        const r = await phase.run(ctx);
        if (r.kind === "next") continue;
        // break 语义：跳出整个循环，走正常收尾并输出“已停止”。
        if (r.kind === "halt") return {code: 0, announce: true};
        // return 语义：早退，不输出“已停止”。
        if (r.kind === "stop") return {code: r.code, announce: false};
        sleep = r.sleep;
        break;
      }
      if (rt.stopping) break;
      if (sleep === "always" || i + 1 < limit) await rt.board.idle(rt.tickSec * 1000);
    }
    return {code: 0, announce: true};
  }

  /** 运行生产阶段表 {@link TICK_PHASES}。 */
  async runTickLoop(rt: TickRuntime): Promise<{ code: number; announce: boolean }> {
    return TickService.of().runTickLoopWith(rt, TICK_PHASES);
  }
}

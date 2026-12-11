/**
 * 主控装配层：只串联启动、调度与退出，不承载调度编排。
 * 调度编排见 loop/phases/scheduling/，启动见 loop/BootService.ts，退出见 loop/ShutdownService.ts。
 */

import {Lang} from "../kernel/Lang";
import type {SupervisorOptions} from "./loop/Types";
import {BootService} from "./loop/BootService";
import {TickService} from "./loop/TickService";
import {ShutdownService} from "./loop/ShutdownService";

export class LoopService {
  private static instance: LoopService | null = null;

  static of(): LoopService {
    return (LoopService.instance ??= new LoopService());
  }

  /**
   * 启动监工进程：返回退出码，0 为正常结束，非 0 为启动失败。
   * 启动失败（参数、互斥、任务根、状态守卫无法读取）由启动段直接返回，不输出“已停止”。
   */
  async runSupervisor(opts: SupervisorOptions): Promise<number> {
    const boot = await BootService.of().run(opts);
    if (typeof boot === "number") return boot;

    let r: { code: number; announce: boolean } = {code: 0, announce: true};
    try {
      r = await TickService.of().runTickLoop(boot.rt);
    } finally {
      ShutdownService.of().shutdown(boot);
    }
    if (r.announce) boot.rt.out(Lang.of().t("[supervisor] stopped", "[监工] 已停止"));
    return r.code;
  }
}

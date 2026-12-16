/**
 * “动手前先核对现状”段。
 *
 * 执行前核对现状的约束，将 `PreflightService` 与本地两份同义条目合并为五条。
 */

import {PreflightService} from "../PreflightService";

export class GroundingPromptService {
  private static instance: GroundingPromptService | null = null;

  static of(): GroundingPromptService {
    return (GroundingPromptService.instance ??= new GroundingPromptService());
  }

  /**
   * “动手前先核对现状”约束，将 `PreflightService` 与本地两份同义条目合并为五条。
   * `at` 可用时写入第 4 条供工作进程比较 mtime；修复单与继续运行共用本导出。
   */
  buildGroundingBlock(d?: { at?: string } | null, heading = "【二、动手前先核对现状】"): string[] {
    const at = PreflightService.of().preflightAtOf(d);
    return [
      heading,
      "  派单正文是建单时的快照，现状可能已变化。执行前依次核对：",
      "  1. 读本派单作用对象的当前状态（文件、数据、页面、记录），同时了解相关上下文；",
      "     不将派单正文当独立任务执行。",
      "  2. 派单要求的事情若已完成，不要重做：在报告中指出已完成的位置与要求的差异；",
      "     只做了一半的只补缺，不整体重做。",
      "  3. 本派单要求若与已验收的做法相反（要恢复一项已被撤销的做法），先读 `.capitalist/ledger/tasks.jsonl` 里",
      "     同一会话已结束任务的 `note`（记的是当时上报或结束时的说明，不等同于裁决结论），按本派单最新要求做，",
      "     并在报告里写明推翻了哪一条，不留两套并存的实现。",
      at
        ? `  4. 本派单作用对象为文件时：文件的修改时间晚于本派单创建时刻 ${at.text}，按最新内容处理，不按旧快照覆盖。`
        : "  4. 本派单作用对象为文件时：文件在本派单创建之后被修改过，按最新内容处理，不按旧快照覆盖。",
      "  5. 现状与派单描述冲突、或读后无法对应：按【六】申报并写明冲突点，不猜测处理；",
      "     还能继续推进的用 capitalist notify question，必须停下等待裁决的用 capitalist ask（先交监工，监工无法判断时再转用户）。",
    ];
  }
}

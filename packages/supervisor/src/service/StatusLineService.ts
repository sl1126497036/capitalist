/**
 * 终端状态行：报告已启动、运行、暂停三种状态。
 *
 * 停派原因不输出到控制台：看板已展示对应信息，两边规则不一致时用户无法对照；需要细节时使用 `capitalist status` 或看板。控制台每行一个状态，不追加来源、编号与计数。
 */

import {Lang} from "../kernel/Lang";
import {PauseModel} from "../model/record/PauseModel";
import {TaskStateModel} from "../model/record/TaskStateModel";

export class StatusLineService {
  private static instance: StatusLineService | null = null;

  static of(): StatusLineService {
    return (StatusLineService.instance ??= new StatusLineService());
  }

  // 本轮状态；无法读取任务状态时返回空串。
  describeStatusLine(root: string, _capacity: number): string {
    if (!TaskStateModel.of().load(root)) return "";
    return PauseModel.of().readPause(root) !== null
      ? Lang.of().t("[supervisor] paused", "[监工] 调度暂停中")
      : Lang.of().t("[supervisor] running...", "[监工] 运行中…");
  }

  /**
   * 状态行报告器：内容变化才打印，启动首行固定报告“已启动”。
   *
   * 启动即暂停时直接报告“暂停中”，用户无法判断进程是否已启动，所以首行改报告“已启动”，
   * 并将当轮状态记为已播报；之后恢复调度、再次暂停仍各打印一行，状态变化不会遗漏。
   */
  createStatusReporter(
    root: string,
    out: (line: string) => void,
  ): (capacity: number) => void {
    let sig = "";
    let first = true;
    return (capacity: number): void => {
      const line = StatusLineService.of().describeStatusLine(root, capacity);
      if (!line) return;
      if (first) {
        first = false;
        sig = line;
        out(Lang.of().t("[supervisor] started", "[监工] 已启动"));
        return;
      }
      if (line === sig) return;
      out(line);
      sig = line;
    };
  }
}

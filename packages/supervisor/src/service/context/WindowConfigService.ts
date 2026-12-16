/**
 * 上下文窗口设置的写入与作用域归一。
 *
 * 哪一种配置可修改、改默认配置时如何保留单设值，属于编排判断；Model 侧仅负责读写整份配置。
 */

import {Limits, type CtxScope} from "../../model/guard/Limits";
import {WorkersModel} from "../../model/record/WorkersModel";
import {laneBaseOfDispatch} from "../../domain/lane/laneBase";

export class WindowConfigService {
  private static instance: WindowConfigService | null = null;

  static of(): WindowConfigService {
    return (WindowConfigService.instance ??= new WindowConfigService());
  }

  /**
   * 写某一作用域的窗口。仅接受 300k / 600k / 1M 三种取值，其他值原样拒绝。
   *
   * `scope` 为 `default` 时不清理监工与各任务的单设值。单设优先，改默认配置仅影响未单设的。
   * 工作进程作用域应先经 {@link scopeNormalizer} 归一到任务会话基名，不直接以易失的进程 id 落库。
   */
  writeCtxWindow(root: string, w: number, scope: CtxScope = "default"): boolean {
    const n = Math.round(Number(w));
    if (!Limits.of().isCtxWindowPreset(n)) return false;
    const c = Limits.of().readCtxWindowConfig(root);
    if (scope === "supervisor") c.supervisor = n;
    else if (scope === "default") c.default = n;
    else c.threads = {...c.threads, [scope]: n};
    return Limits.of().writeCtxWindowConfig(root, c);
  }

  /**
   * 构造一次批量计算内复用的作用域归一函数。
   *
   * 看板与统计行持有工作进程 id（进程重派、换代后会变），窗口设置则按任务会话基名
   * （`capitalist-<任务号>`）存储，使同一任务的新进程沿用设置。
   *
   * 只归并能确定来源的标识：保留键 `supervisor`/`default` 与已是任务基名的值原样返回；
   * 工作进程 id 经 worker 记录的派单 id 转换，派单 id/任务号直接按同一规则派生。
   * 无法识别的历史键（旧分片 `shard:*`、已清理的进程 id 等）也原样保留，不并入 `default`，
   * 避免一次任务级写入静默改掉全局默认；这些键读不到单设时展示层自然回落到默认窗口。
   */
  scopeNormalizer(root: string): (raw: unknown) => CtxScope {
    let workerBase: Map<string, string> | null = null;
    const bases = (): Map<string, string> => {
      if (workerBase) return workerBase;
      workerBase = new Map<string, string>();
      if (root) {
        for (const w of WorkersModel.of().listWorkers(root)) {
          if (!w.dispatch) continue;
          const base = laneBaseOfDispatch(w.dispatch);
          if (base) workerBase.set(String(w.id), base);
        }
      }
      return workerBase;
    };

    return (raw: unknown): CtxScope => {
      const scope = String(raw ?? "").trim();
      if (!scope) return "default";
      if (scope === "default" || scope === "supervisor") return scope;
      if (scope.startsWith("capitalist-")) return scope;

      const byWorker = bases().get(scope);
      if (byWorker) return byWorker;

      // 成本占位行等直接传派单 id（`4-1`、`2-P1`）、任务号或历史 `D-` 派单号。
      if (/^\d/.test(scope) || /^d-/i.test(scope)) {
        return laneBaseOfDispatch(scope) || scope;
      }
      return scope;
    };
  }
}

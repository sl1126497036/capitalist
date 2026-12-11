/**
 * 上下文窗口设置的写入。
 *
 * 哪一种配置可修改、改默认配置时如何保留单设值，属于编排判断；Model 侧仅负责读写整份配置。
 */

import {Limits, type CtxScope} from "../../model/guard/Limits";

export class WindowConfigService {
  private static instance: WindowConfigService | null = null;

  static of(): WindowConfigService {
    return (WindowConfigService.instance ??= new WindowConfigService());
  }

  /**
   * 写某一作用域的窗口。仅接受 300k / 600k / 1M 三种取值，其他值原样拒绝。
   *
   * `scope` 为 `default` 时不清理监工与各会话的单设值。单设优先，改默认配置仅影响未单设的。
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
}

/** 自动纳管：工作目录命中用户级路径规则时创建任务根。判定（`matchWatchDir`）与落盘（`createTaskRoot`）在 Model，
 *  本模块仅串联“命中 → 目录是否存在 → 建根 → 失败记录日志”，并决定失败时的返回值。 */

import {RootInitModel, RootExistsError} from "../../model/policy/RootInitModel";
import {AutowatchModel, type WatchRule} from "../../model/platform/AutowatchModel";
import {PathsModel} from "../../model/record/PathsModel";

export class AdoptService {
  private static instance: AdoptService | null = null;

  static of(): AdoptService {
    return (AdoptService.instance ??= new AdoptService());
  }

  // 为一个目录创建任务根，前提是规则命中且该目录无任务根。
  autoAdopt(
    cwd: string,
    rules: readonly WatchRule[] = AutowatchModel.of().loadWatchRules(),
    policyDirs: readonly string[] = [],
  ): string | null {
    const hit = AutowatchModel.of().matchWatchDir(cwd, rules);
    if (!hit) return null;
    if (!PathsModel.of().pathExists(hit.root)) return null;

    try {
      const target = hit.root.replace(/\\/g, "/").split("/").pop() ?? "task";
      RootInitModel.of().createTaskRoot({target, policySpec: hit.policy, root: hit.root, policyDirs});
      return hit.root;
    } catch (err) {
      // 已有任务根不视为失败：并发的两个 hook 可能同时执行到此。
      if (err instanceof RootExistsError) return hit.root;
      AutowatchModel.of().noteAdoptFailure(hit.root, err);
      return null;
    }
  }
}

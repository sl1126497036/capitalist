/** 宿主派生路径：技能包目录与自动纳管配置位置。目录名一律来自 `registry.dirs()`，本文件不写宿主名。
 *  纯路径原语（`findRoot` / `isInside` / `expandHome`）在 `PathsModel`。 */

import {HostDetectGateway} from "./HostDetectGateway";
import {existsSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {PathsModel} from "../../model/record/PathsModel";
import {AgentRegistry} from "./AgentRegistry";

export class HostPaths {
  private static instance: HostPaths | null = null;

  static of(): HostPaths {
    return (HostPaths.instance ??= new HostPaths());
  }

  /**
   * 技能包目录，按优先级：`CAPITALIST_SKILLS_DIR` > 各宿主 `skills/` > 仓库根（开发态）。
   *
   * 守卫文件随技能包分发，按名查找守卫时也从这些目录里找。
   *
   * 过滤不存在的目录，重复目录只保留首个：技能与守卫按目录顺序逐一探测，缺失与重复目录只会拉长查找过程并造成重复命中。
   */
  skillDirs(repoRootHint?: string): string[] {
    const env = process.env.CAPITALIST_SKILLS_DIR;
    if (env) return [env];

    const out: string[] = [];
    for (const h of HostDetectGateway.of().existingDirs()) out.push(join(h.dir, "skills"));
    if (repoRootHint) out.push(repoRootHint);

    const seen = new Set<string>();
    return out.filter((d) => {
      const k = PathsModel.of().normalizeForCompare(d);
      if (seen.has(k) || !existsSync(d)) return false;
      seen.add(k);
      return true;
    });
  }

  /**
   * 用户级自动纳管配置的位置。
   *
   * 优先级：`CAPITALIST_WATCH_CFG`（测试与多实例隔离用）> 第一个存在 `capitalist-watch.json` 的宿主
   * 配置目录 > `~/.capitalist/capitalist-watch.json`。
   */
  watchConfigPath(): string {
    const env = process.env.CAPITALIST_WATCH_CFG;
    if (env) return resolve(env);
    for (const h of HostDetectGateway.of().existingDirs()) {
      const p = join(h.dir, "capitalist-watch.json");
      if (existsSync(p)) return p;
    }
    return join(homedir(), ".capitalist", "capitalist-watch.json");
  }
}

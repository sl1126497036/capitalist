/** 旧命名迁移的编排：七步按固定顺序运行，单项失败记入报告后继续，不阻断启动。
 *  硬约束：守卫文件必须先改名，`state.json` 里该路径才有新后缀可指，反之会产生永久失效路径。
 *  单项改写均在 `model/record/migrate`，本模块仅负责顺序与汇总。 */

import {basename} from "node:path";


import {MigrationLog, MigrationModel, type MigrateOptions, type MigrateReport} from "../../model/record/MigrationModel";
import {reload as reloadLoc, runtime} from "../../model/record/PathLayoutModel";

export class MigrateService {
  private static instance: MigrateService | null = null;

  static of(): MigrateService {
    return (MigrateService.instance ??= new MigrateService());
  }

  /**
   * 迁移一个任务根。
   *
   * @param root 任务根。不存在 `.capitalist` 时报告为空，不视为错误。
   * @returns 逐项报告。`changed` 为空表示磁盘上无旧数据。
   */
  migrateRoot(root: string, opts: MigrateOptions = {}): MigrateReport {
    const mig = new MigrationLog(root, opts.dryRun === true);
    if (!MigrationModel.of().supervisorDirExists(root)) return mig.report();

    const steps: ReadonlyArray<readonly [string, () => void]> = [
      // 守卫文件先改名，状态里该路径才有新后缀可指；反之会产生长期失效路径。
      ["守卫文件", () => MigrationModel.of().migratePolicyFile(mig)],
      ["状态", () => MigrationModel.of().migrateState(mig)],
      ["监工记录", () => MigrationModel.of().renameJsonField(mig, runtime.supervisor(root), "contract", "policy", "supervisor.json")],
      ["配置文件", () => MigrationModel.of().migrateConfigFiles(mig)],
      ["重载快照", () =>
        MigrationModel.of().renameJsonField(mig, reloadLoc.snapshot(root), "contract_freshness", "policy_freshness", "snapshot.json")],
      ["记录事件", () => MigrationModel.of().migrateEvents(mig)],
      [
        "纳管配置",
        () => {
          // 通用回退路径始终检查；宿主目录该路径由调用方提供，去重后依次处理。
          const files = new Set<string>([MigrationModel.of().defaultWatchFile()]);
          if (opts.watchFile) files.add(opts.watchFile);
          for (const f of files) {
            try {
              MigrationModel.of().migrateWatch(mig, f);
            } catch (err) {
              mig.fail(`纳管配置 ${basename(f)}`, err);
            }
          }
        },
      ],
    ];

    for (const [name, run] of steps) {
      try {
        run();
      } catch (err) {
        mig.fail(name, err);
      }
    }
    return mig.report();
  }
}

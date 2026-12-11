/** 任务根状态：只存事实——任务树进度、下一步动作、守卫指针、权限模式。
 *  理由与对话历史不写入状态：无法校验，且长度无上限。 */

import type {Policy} from "../policy/PolicyModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {PermissionRules} from "../rules/PermissionRules";
import {MigrationModel} from "./MigrationModel";
import {LedgerModel} from "./LedgerModel";
import {runtime} from "./PathLayoutModel";
import type {Mode, TaskState} from "../../kernel/Types";

// `runtime/state.json` 的读写入口。不带缓存：hook 与 CLI 并行起进程改同一份文件，
// 缓存只会读到旧值；唯一的进程内记忆是"是否已尝试迁移"，避免目录只读时反复重试。
export class TaskStateModel {
  private static instance: TaskStateModel | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): TaskStateModel {
    return (TaskStateModel.instance ??= new TaskStateModel());
  }

  // 本进程内已尝试过迁移的任务根：迁移与否只与本进程有关，单例保存一份即可，
  // 迁移失败时不必每次读状态均重试。
  private readonly migrationTried = new Set<string>();

  /** 任务根下状态文件的绝对路径。 */
  pathOf(root: string): string {
    return runtime.state(root);
  }

  // 读状态。旧版将守卫名写在 `contract` 里，升级后磁盘可能仍是旧结构：读到旧结构时先迁移，
  // 再重新读取，避免每个调用方各自保留一条兼容分支。缺失、损坏、缺守卫字段时返回 null。
  load(root: string): TaskState | null {
    const st = JsonFileUtils.of().readJson<TaskState | null>(this.pathOf(root), null);
    if (!st || typeof st !== "object") return null;
    if (st.policy) return st;
    if (!(st as { contract?: unknown }).contract) return null;
    if (!this.migrationTried.has(root)) {
      this.migrationTried.add(root);
      this.migrate(root);
    }
    const again = JsonFileUtils.of().readJson<TaskState | null>(this.pathOf(root), null);
    return again && typeof again === "object" && again.policy ? again : null;
  }

  // 迁移是静默的（无人传入 `--check`，也无人查看启动输出），失败会在之后表现为"守卫无法读取"，
  // 因此留一条事件记录，供 `capitalist feed` 与日志页查原因。
  private migrate(root: string): void {
    const errors = MigrationModel.of().migrateStateFile(root);
    if (errors.length === 0) return;
    try {
      LedgerModel.of().recordEvent(root, "migration_failed", {errors});
    } catch {
      // 记录本身写入失败时只能放弃：迁移失败不该让读状态变成异常。
    }
  }

  /**
   * 写回状态：先递增 `rev` 再写入磁盘。
   * @throws 写入磁盘失败时抛出（目录不可写、磁盘满等），调用方需自行处理。
   */
  save(root: string, state: TaskState): void {
    state.rev = Number(state.rev ?? 0) + 1;
    state.updated_at = new Date().toISOString();
    JsonFileUtils.of().writeJson(this.pathOf(root), state);
  }

  // 乐观并发更新：读到 rev=n 后记录，写回前再读一次，不是 n 就重新读取再修改。hook 与 CLI
  // 并行改同一份 state，无条件覆盖会整体覆盖先写入的字段，且不留痕迹。三次冲突后
  // 返回 null——写入失败优于写入错误。不使用文件锁：hook 在必经路径上，等待锁的代价高于偶发更新失败。
  update<T>(root: string, mutate: (state: TaskState) => T, retries = 3): T | null {
    for (let i = 0; i < retries; i += 1) {
      const st = this.load(root);
      if (!st) return null;
      const seen = Number(st.rev ?? 0);
      const out = mutate(st);
      const disk = this.load(root);
      if (disk && Number(disk.rev ?? 0) !== seen) continue;
      this.save(root, st);
      return out;
    }
    return null;
  }

  /**
   * 解析当前生效权限模式。
   *
   * 优先级：命令行 > 环境变量 > 会话状态 > 守卫默认 > 内置默认。
   * 会话状态放在守卫之前：一次会话的显式选择比领域惯例更具体。
   */
  resolveMode(root: string | null, policy: Policy | null, cliMode?: string): Mode {
    const state = root ? this.load(root) : null;
    return PermissionRules.of().resolveMode({
      cli: cliMode,
      env: process.env.CAPITALIST_MODE,
      session: state?.permission_mode,
      policy: policy?.data.permission,
    });
  }
}

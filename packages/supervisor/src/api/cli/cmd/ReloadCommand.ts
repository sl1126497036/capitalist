/** `capitalist reload`：落快照 → 压上下文 → 换会话 → 写恢复计划，不改执行流程与 schedule。
 *  复验派单由监工下一轮经 `applyResumePlan` 补出（`source=reverify`）。 */

import {ReloadPathsModel} from "../../../model/context/ReloadPathsModel";
import {PolicyModel} from "../../../model/policy/PolicyModel";
import {PathsModel} from "../../../model/record/PathsModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {SupervisorContextService} from "../../../service/context/SupervisorContextService";
import {ReloadContractService} from "../../../service/context/ReloadContractService";
import {CommandArgs, type Parsed} from "../CommandArgs";

export class ReloadCommand {
  private static instance: ReloadCommand | null = null;

  static of(): ReloadCommand {
    return (ReloadCommand.instance ??= new ReloadCommand());
  }

  /**
   * 执行重载。
   *
   * `--status` 只读：打印当前是否在重载、代次与进度，用于看板之外的命令行核对。
   */
  async cmdReload(p: Parsed): Promise<number> {
    const root = CommandArgs.of().flagString(p, "root") ?? PathsModel.of().findRoot();
    if (!root) throw new Error("当前目录不在任务根内。初始化命令：capitalist start <目标> --policy <守卫名>");

    if (CommandArgs.of().flagBool(p, "status")) {
      const st = ReloadContractService.of().reloadStatus(root);
      process.stdout.write(
        st.active
          ? `重载中 gen ${st.gen}（进度 ${st.phase}，已 ${st.age_sec}s）\n`
          : `没有进行中的重载（最近一代 gen ${st.gen}）\n`,
      );
      const plan = ReloadContractService.of().readResumePlan(root);
      if (plan) {
        const done = Object.values(plan.state).filter((s) => s.state === "verified").length;
        process.stdout.write(
          `恢复计划：不复验 ${plan.skip.length} | 待复验 ${plan.reverify.length}（已成立 ${done}） | 继续 ${plan.pending.length}\n`,
        );
      }
      return 0;
    }

    const state = TaskStateModel.of().load(root);
    if (!state) throw new Error(`${root} 下没有可用的 .capitalist/runtime/state.json`);
    const policy = PolicyModel.of().loadPolicy(state.policy_path) ?? PolicyModel.of().loadPolicy(state.policy, HostPaths.of().skillDirs());
    if (!policy) throw new Error(`守卫文件丢失：${state.policy_path}`);

    // 上限 60 秒：参数仅用于展示重载中的状态，不是常驻等待。
    const holdSec = CommandArgs.of().flagInt(p, "hold", {min: 0, max: 60, fallback: 0});
    const summary = await SupervisorContextService.of().beginReload(root, policy, {holdSec});
    const plan = ReloadContractService.of().readResumePlan(root);

    if (CommandArgs.of().flagBool(p, "json")) {
      process.stdout.write(`${JSON.stringify({...summary, plan}, null, 2)}\n`);
      return 0;
    }

    process.stdout.write(
      [
        `快照：${ReloadPathsModel.of().snapshotPath(root)}`,
        `上下文：${summary.before_chars} -> ${summary.after_chars} 字` +
        `（事件 ${summary.events_total} 条，移除 ${summary.events_dropped} 条心跳、调度与已完成明细）`,
        `会话：${summary.session_id}（已切换对话会话，原会话的输出不再读取）。`,
        `不重派（已完成且有证据）：${summary.skip} 个分片`,
        `待复验（已做未验证）：${summary.reverify} 个分片，下一轮调度将派出复验派单`,
        `继续执行（未完成）：${summary.pending} 个分片 -> 由监工原有补派逻辑接手`,
        plan && plan.reverify.length > 0
          ? `复验清单：${plan.reverify.map((r) => r.key).join("、")}`
          : "复验清单：无",
      ].join("\n") + "\n",
    );
    return 0;
  }
}

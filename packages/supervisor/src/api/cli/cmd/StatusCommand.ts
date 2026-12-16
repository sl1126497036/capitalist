/**
 * 只读查询命令：任务根状态、交接摘要、权限模式与宿主能力清单。
 * 均不写记录，输出格式由各自的 `--json` 开关决定。
 */

import {join} from "node:path";
import {Lang} from "../../../kernel/Lang";
import {BriefModel} from "../../../model/message/BriefModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {TakeoverModel} from "../../../model/dispatch/TakeoverModel";
import {LeaseModel} from "../../../model/policy/LeaseModel";
import {PauseModel} from "../../../model/record/PauseModel";
import {PermissionRules} from "../../../model/rules/PermissionRules";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SupervisorRowRules, type SupervisorDisplayInfo} from "../../../model/rules/SupervisorRowRules";
import {TasksModel} from "../../../model/record/TasksModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {ContractGateway} from "../../../adapter/agent/ContractGateway";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {WorkspaceCheck} from "../WorkspaceCheck";
import type {Mode, TaskState} from "../../../kernel/Types";

export class StatusCommand {
  private static instance: StatusCommand | null = null;

  static of(): StatusCommand {
    return (StatusCommand.instance ??= new StatusCommand());
  }

  // `--json` 输出：与文本模式同源同字段，脚本里两种模式行为相同。
  private writeStatusJson(v: {
    root: string;
    mode: Mode;
    state: TaskState;
    exitOk: boolean;
    blockers: string[];
    pause: ReturnType<PauseModel["readPause"]>;
    capitalist: SupervisorDisplayInfo;
    boardUrl: string | undefined;
    lease: ReturnType<LeaseModel["instanceLeaseStatus"]>;
  }): void {
    OutputUtils.write(
      `${JSON.stringify(
        {
          root: v.root,
          mode: v.mode,
          exit_ok: v.exitOk,
          blockers: v.blockers,
          paused: v.pause,
          state: v.state,
          supervisor: {
            state: v.capitalist.state,
            pid: v.capitalist.pid,
            detail: v.capitalist.detail,
            heartbeat_age_sec: v.capitalist.heartbeat_age_sec,
            board_url: v.boardUrl ?? null,
          },
          lease: {
            holder_pid: v.lease.holder?.pid ?? null,
            holder_instance: v.lease.holder?.instance_id ?? null,
            instance_count: v.lease.instance_count,
            heartbeat_age_sec: v.lease.heartbeat_age_sec,
            warn: v.lease.warn,
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  // 监工状态行 + 看板地址（只在监工在线时给：已停的监工没有在监听的端口）。
  private printSupervisorLine(capitalist: SupervisorDisplayInfo, boardUrl: string | undefined): void {
    const supervisorLabel = SupervisorRowRules.LABELS[capitalist.state];
    OutputUtils.write(Lang.of().t(`\nSupervisor: ${supervisorLabel}${capitalist.state === "online" ? ` (pid ${capitalist.pid}, ${capitalist.detail})` : ` — ${capitalist.detail}`}\n`, `\n监工：${supervisorLabel}${capitalist.state === "online" ? `（pid ${capitalist.pid}，${capitalist.detail}）` : `：${capitalist.detail}`}\n`));
    if (boardUrl) OutputUtils.write(Lang.of().t(`Board: ${boardUrl}\n`, `看板：${boardUrl}\n`));
  }

  // 暂停状态与暂停派单：暂停派单来自上次中断，与新派单互不阻塞，单独一行列出唤醒方式。
  private printPauseState(root: string, pause: ReturnType<PauseModel["readPause"]>): void {
    if (pause) OutputUtils.write(Lang.of().t(`Paused since ${ClockUtils.dateTimeOf(pause.at)}; reason: ${pause.reason} (no new dispatches, workers stopped; resume with capitalist resume)\n`, `调度暂停中（自 ${ClockUtils.dateTimeOf(pause.at)} 起，原因：${pause.reason}）：不再派发新派单，工作进程停止；未结派单保持暂停，新建派单与答复功能照常。恢复命令：capitalist resume\n`));

    const pausedRows = DispatchReadsModel.of().pausedDispatches(root);
    if (pausedRows.length === 0) return;
    OutputUtils.write(
      Lang.of().t(`Paused dispatches: ${pausedRows.length} (left unfinished by the last interruption; not auto-run).\n` +
        `Wake all with capitalist wake --user, or one by one with capitalist wake --user <dispatch-id>\n`,
        `暂停中的派单 ${pausedRows.length} 个（上次中断未完成，不自动执行）：` +
        `capitalist wake --user 全部唤醒，或 capitalist wake --user <派单id> 逐个唤醒\n`),
    );
  }

  // 实例租约（R-22）：持有任务根的实例、实例数量与心跳时间；实例数大于 1 表示同一任务根并存多个监工。
  private printLease(lease: ReturnType<LeaseModel["instanceLeaseStatus"]>): void {
    if (lease.holder) {
      OutputUtils.write(
        Lang.of().t(`Instance: holder pid ${lease.holder.pid} (${lease.holder.instance_id}); instances ${lease.instance_count}; heartbeat ${lease.heartbeat_age_sec}s ago\n`,
          `实例：持有者 pid ${lease.holder.pid}（${lease.holder.instance_id}） | 实例数 ${lease.instance_count} | 心跳 ${lease.heartbeat_age_sec} 秒前\n`),
      );
    } else {
      OutputUtils.write(Lang.of().t(`Instance: no live holder; instances ${lease.instance_count}\n`, `实例：无存活持有者 | 实例数 ${lease.instance_count}\n`));
    }
    if (lease.warn) OutputUtils.write(Lang.of().t(`Warning: ${lease.warn}\n`, `警告：${lease.warn}\n`));
  }

  // 任务池汇总、待生效指令、接管范围。
  private printWorkState(root: string): void {
    // 任务池汇总：已派、已验收、剩余项数。
    const tkSum = TasksModel.of().taskSummary(root);
    if (tkSum.total > 0) OutputUtils.write(`${TasksModel.of().summaryLine(tkSum)}\n`);

    // 指令与接管状态输出“已登记，下次派单生效”。
    const pending = DirectivesModel.of().listDirectives(root).filter((r) => r.consumed !== true);
    if (pending.length > 0) {
      OutputUtils.write(Lang.of().t(`Pending directives: ${pending.length} (apply to the next dispatch only; not yet merged into the action)\n`, `待生效指令：${pending.length} 条（仅对下一次派单生效，尚未并入派单正文）。\n`));
    }
    const tk = TakeoverModel.of().activeTakeover(root);
    if (tk.all || tk.shards.length > 0) {
      const scope = tk.all ? Lang.of().t("the whole task root", "整个任务根") : Lang.of().t(`shard(s) ${tk.shards.join(", ")}`, `分片 ${tk.shards.join("、")}`);
      OutputUtils.write(Lang.of().t(`Under takeover: ${scope} (reason: ${tk.reason}); auto-redispatch and auto-review are suspended for it\n`, `接管中：${scope}（原因：${tk.reason}）；监工已暂停分片的自动重派与自动验收\n`));
    }
  }

  cmdStatus(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const {state, policy} = CommandContext.of().loadOrDie(root);
    const mode = TaskStateModel.of().resolveMode(root, policy, CommandArgs.of().flagString(p, "mode"));
    const capitalist = SupervisorRowRules.of().displayState(root);
    // 看板地址随监工记录保存：判断监工是否存活即可读取，无需再探测端口。
    // 监工已停（或 --no-board）时没有地址，不显示地址行。
    const boardUrl = capitalist.state === "online" ? SupervisorRecordModel.of().loadSupervisor(root)?.board_url : undefined;
    // 实例租约（R-22）：与文本模式同源同字段，脚本里两种模式行为相同。
    const lease = LeaseModel.of().instanceLeaseStatus(root, LeaseModel.of().leaseTaskName(root));
    // 手动暂停（.capitalist/pause.json）：两种模式同源暴露，脚本与文本行为一致。
    const pause = PauseModel.of().readPause(root);
    // 退出码表示是否可以继续：有阻塞项时返回 2。阻塞由工作进程登记，不由门槛合成。
    const blockers = Array.isArray(state.blockers)
      ? state.blockers.map((b) => String((b as { reason?: unknown }).reason ?? ""))
      : [];
    const exitOk = blockers.length === 0;

    if (CommandArgs.of().flagBool(p, "json")) {
      StatusCommand.of().writeStatusJson({root, mode, state, exitOk, blockers, pause, capitalist, boardUrl, lease});
      return exitOk ? 0 : 2;
    }

    OutputUtils.write(`${BriefModel.of().buildBrief({root, state, policy, mode})}\n`);
    StatusCommand.of().printSupervisorLine(capitalist, boardUrl);
    StatusCommand.of().printPauseState(root, pause);
    StatusCommand.of().printLease(lease);
    StatusCommand.of().printWorkState(root);

    const ws = WorkspaceCheck.of().checkWorkspacePrepare(root);
    if (!ws.ok) {
      OutputUtils.write(Lang.of().t(`\n⚠ Workspace preparation failed (${ws.impl}): ${ws.message}\n${ws.fix}\n`, `\n工作区准备失败（${ws.impl}）：${ws.message}\n${ws.fix}\n`));
    }

    // 退出码含义与 --json 模式一致，确保脚本在两种模式下行为相同。
    return exitOk ? 0 : 2;
  }

  cmdBrief(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const {state, policy} = CommandContext.of().loadOrDie(root);
    const mode = TaskStateModel.of().resolveMode(root, policy, CommandArgs.of().flagString(p, "mode"));
    let text = `${BriefModel.of().buildBrief({root, state, policy, mode})}\n`;
    // 暂停期间必须抑制“下一步”：工作进程照常取得 next_action，会误以为可以继续执行。
    const pause = PauseModel.of().readPause(root);
    if (pause) {
      text += Lang.of().t(
        `\n▸ Task paused (since ${ClockUtils.dateTimeOf(pause.at)}; reason: ${pause.reason}). Dispatching is suspended; the "Next" above is on hold.\n` +
        `  Waiting for capitalist resume. Do not start work before it.\n`,
        `\n调度暂停中（自 ${ClockUtils.dateTimeOf(pause.at)} 起，原因：${pause.reason}）：调度派发已暂停，新建派单以暂停状态入列，上面的“下一步”暂不执行。\n` +
        `  等待操作者执行 capitalist resume；恢复之前不要继续执行任务。\n`,
      );
    }
    OutputUtils.write(text);
    return 0;
  }

  cmdMode(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const {state, policy} = CommandContext.of().loadOrDie(root);
    const effective = TaskStateModel.of().resolveMode(root, policy, CommandArgs.of().flagString(p, "mode"));

    const value = p.positional[0];
    if (!value) {
      if (CommandArgs.of().flagBool(p, "json")) {
        OutputUtils.write(`${JSON.stringify({
          mode: effective,
          stored: state.permission_mode ?? null,
          available: PermissionRules.of().modeNames()
        }, null, 2)}\n`);
        return 0;
      }
      OutputUtils.write(Lang.of().t(`Effective mode: ${effective}, ${PermissionRules.of().describeMode(effective)}\n\nAvailable modes:\n`, `生效权限模式：${effective}，${PermissionRules.of().describeMode(effective)}\n\n可用模式：\n`));
      for (const m of PermissionRules.of().modeNames()) {
        OutputUtils.write(` ${m === effective ? "*" : " "} ${m.padEnd(13)} ${PermissionRules.of().describeMode(m)}\n`);
      }
      return 0;
    }

    const next = PermissionRules.of().normalizeMode(value);
    if (!next) OutputUtils.die(Lang.of().t(`Unknown mode: ${value}\nAvailable: ${PermissionRules.of().modeNames().join(", ")}`, `未知模式：${value}\n可用：${PermissionRules.of().modeNames().join(", ")}`));
    if (TaskStateModel.of().update(root, (s) => {
      s.permission_mode = next;
    }) === null) {
      OutputUtils.die(CommandContext.of().stateConflictText());
    }
    OutputUtils.write(Lang.of().t(`Mode: ${effective} -> ${next} (${PermissionRules.of().describeMode(next)})\n`, `权限模式：${effective} 改为 ${next}（${PermissionRules.of().describeMode(next)}）\n`));
    if (next === "bypass") {
      OutputUtils.write(Lang.of().t("Bypass relaxes the mode and local-boundary checks; task-list redlines still block as before. For controlled environments only.\n", "bypass 放宽权限模式与本机边界判定，守卫红线仍按原级别拦截。仅用于受控环境。\n"));
    }
    return 0;
  }

  /**
   * `capitalist hosts`：按注册表打印每个 impl 的身份与能力。
   *
   * 能力矩阵由 facet 推导，`--selftest` 打印事件映射，两者读同一份 impl。
   * 输出列出全部宿主，并标注各宿主的拦截、注入与工作进程启动能力。
   */
  cmdHosts(p: Parsed): number {
    const rows = AgentRegistry.of().all().map((impl) => {
      const caps = ContractGateway.of().deriveCapabilities(impl);
      const flags = [
        caps.hookBlock ? "block" : null,
        caps.hookInject ? "inject" : null,
        caps.structuredDeny ? "json-deny" : "exit-deny",
        caps.install ? (caps.installNeedsConfirm ? Lang.of().t("install(confirm)", "install（需确认）") : "install") : null,
        caps.workerLaunch ? (caps.workerAutoDetect ? "worker(auto)" : Lang.of().t("worker(explicit)", "worker（显式）")) : null,
        caps.workspacePrepare ? "workspace" : null,
      ].filter((x): x is string => x !== null);
      return {
        id: impl.id,
        label: impl.label,
        aliases: impl.aliases,
        configDir: `~/${impl.configDir}/${impl.settingsFile}`,
        worker: impl.worker?.key ?? null,
        capabilities: flags,
      };
    });

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(`${JSON.stringify(rows, null, 2)}\n`);
      return 0;
    }

    const idW = Math.max(4, ...rows.map((r) => r.id.length));
    const labelW = Math.max(5, ...rows.map((r) => r.label.length));
    OutputUtils.write(Lang.of().t(`${"id".padEnd(idW)}  ${"name".padEnd(labelW)}  capabilities\n`, `${"id".padEnd(idW)}  ${"名称".padEnd(labelW)}  能力\n`));
    for (const r of rows) {
      OutputUtils.write(`${r.id.padEnd(idW)}  ${r.label.padEnd(labelW)}  ${r.capabilities.join(" ")}`);
      if (r.worker) OutputUtils.write(`  [worker=${r.worker}]`);
      OutputUtils.write(Lang.of().t(`\n${"".padEnd(idW + labelW + 6)}config ${r.configDir}`, `\n${"".padEnd(idW + labelW + 6)}配置 ${r.configDir}`));
      if (r.aliases.length > 0) OutputUtils.write(Lang.of().t(`  aliases ${r.aliases.join(",")}`, `  别名 ${r.aliases.join(",")}`));
      OutputUtils.write("\n");
    }
    OutputUtils.write(Lang.of().t("\n# Capabilities derive from the facets declared by each impl; view the event mapping with capitalist-hook --selftest --agent <id>.\n", "\n# 能力由各宿主实现声明；事件映射用 capitalist-hook --selftest --agent <id> 查看。\n"));
    return 0;
  }
}

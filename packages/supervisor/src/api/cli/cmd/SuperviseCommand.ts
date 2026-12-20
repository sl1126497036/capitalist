/**
 * `supervise`：启动监工。启动前执行数据迁移、工作区自检与宿主判定，
 * 启动后所有可调参数经 `runSupervisor` 的入参对象一次交清。
 */

import {join} from "node:path";
import {SessionEnvGateway} from "../../../adapter/agent/impl/shared/SessionEnvGateway";
import {AuthDiagCommand} from "./AuthDiagCommand";
import {Lang} from "../../../kernel/Lang";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {MigrateService} from "../../../service/bootstrap/MigrateService";
import {RootService} from "../../../service/bootstrap/RootService";
import {GenGuardService} from "../../../service/GenGuardService";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SUPERVISOR_STATUS, SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {ProcessStore} from "../../../domain/worker/ProcessStore";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {PolicyArg} from "../PolicyArg";
import {WorkspaceCheck} from "../WorkspaceCheck";
import type {SupervisorOptions} from "../../../service/loop/Types";

export class SuperviseCommand {
  private static instance: SuperviseCommand | null = null;

  static of(): SuperviseCommand {
    return (SuperviseCommand.instance ??= new SuperviseCommand());
  }

  /**
   * 已有监工运行中时的提示文案：pid、轮次、心跳，外加看板地址。
   *
   * 存活判定依据 pid 而非心跳窗口：心跳停顿可能只是监工卡在一次长调用上，进程仍存在。
   * @returns 没有运行中的监工时返回 null。
   */
  runningSupervisorNotice(root: string): string | null {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec || rec.status !== SUPERVISOR_STATUS.running) return null;
    if (rec.pid === process.pid || !ProcessStore.of().pidAlive(rec.pid)) return null;
    const age = Math.max(0, Math.round(Date.now() / 1000 - rec.heartbeat_ts));
    const url = String(rec.board_url ?? "").trim();
    return [
      Lang.of().t(
        `[supervisor] already running: pid ${rec.pid}, tick ${rec.ticks}, heartbeat ${age}s ago.`,
        `[监工] 已经在运行：pid ${rec.pid}，第 ${rec.ticks} 轮，心跳 ${age} 秒前。`,
      ),
      url
        ? Lang.of().t(`[supervisor] board: ${url}`, `[监工] 看板：${url}`)
        : Lang.of().t(
          "[supervisor] board disabled (--no-board).",
          "[监工] 看板未开启（启动时指定了 --no-board）。",
        ),
      Lang.of().t(
        "[supervisor] to restart: run capitalist supervise-stop, or take over with --force.",
        "[监工] 重启方式：先执行 capitalist supervise-stop，或使用 --force 接管。",
      ),
    ].join("\n");
  }

  // 启动监工：迁移、工作区自检、宿主判定、hook 补装与主循环参数在启动流程中汇总。
  // 沙箱化的宿主会话里常驻进程随命令结束，直接拒绝并给出终端用法。
  private refuseSandbox(): number {
    OutputUtils.write(
      Lang.of().t(
        [
          "The supervisor does not start inside a sandboxed host session: the session runs in a sandbox.",
          'Run it in a terminal: capitalist supervise "<target>" --agent <host>',
          "The command stays in the foreground; closing the terminal stops the supervisor.",
        ].join("\n") + "\n",
        [
          "监工不在沙箱化的宿主会话内启动：会话运行于沙箱中，常驻进程随命令结束。",
          '在系统终端执行：capitalist supervise "<目标>" --agent <宿主>',
          "命令在前台常驻，关闭终端后监工下线。",
        ].join("\n") + "\n",
      ),
    );
    return 1;
  }

  // 升级路径：先将上一版落盘数据改为当前命名再读状态；失败仅输出提示，不阻断启动。
  private reportMigration(root: string): void {
    const mig = MigrateService.of().migrateRoot(root, {watchFile: HostPaths.of().watchConfigPath()});
    if (mig.changed.length > 0) {
      OutputUtils.write(Lang.of().t(`Migrated legacy data (${mig.changed.length} item(s)); backup: ${mig.backupDir}\n`, `已迁移上一版数据 ${mig.changed.length} 项，备份位于 ${mig.backupDir}\n`));
    }
    for (const line of mig.errors) OutputUtils.write(Lang.of().t(`⚠ migration failed: ${line}\n`, `迁移失败：${line}\n`));
  }

  private reportWorkspace(root: string): void {
    const ws = WorkspaceCheck.of().checkWorkspacePrepare(root);
    if (ws.ok) return;
    OutputUtils.write(Lang.of().t(`⚠ Workspace preparation failed (${ws.impl}): ${ws.message}\n${ws.fix}\n`, `工作区准备失败（${ws.impl}）：${ws.message}\n${ws.fix}\n`));
    OutputUtils.write(Lang.of().t("(If the workspace is not ready the worker may sit on a confirmation page and not run; fix per the above, then start.)\n", "（工作区未就绪时工作进程可能停在确认页，不会自动执行；按上述说明修复后启动。）\n"));
  }

  /**
   * `--agent` 显式声明监工运行所在宿主，优先级高于环境特征（个别宿主注入的变量与参照协议同形，见 impl 声明）。
   * @returns 未知宿主时返回 true，由调用方以 1 退出。
   */
  private async applyHostOverride(p: Parsed): Promise<boolean> {
    const {AgentRegistry} = await import("../../../adapter/agent/AgentRegistry");
    const {HostDetectGateway} = await import("../../../adapter/agent/HostDetectGateway");
    const reg = AgentRegistry.of();
    const declHost = String(CommandArgs.of().flagString(p, "agent") ?? "").trim();
    if (!declHost) return false;
    // 声明的宿主名先经 aliases 归一为 impl id 再查询。
    const impl = reg.byId(reg.normalize(declHost) ?? declHost);
    if (!impl) {
      OutputUtils.write(
        Lang.of().t(
          `unknown agent: ${declHost}. Available: ${reg.all().map((x) => x.id).join(" / ")}\n`,
          `未知宿主：${declHost}。可用取值：${reg.all().map((x) => x.id).join(" / ")}\n`,
        ),
      );
      return true;
    }
    HostDetectGateway.of().setHostOverride(impl.id);
    OutputUtils.write(Lang.of().t(`[supervisor] agent set by --agent: ${impl.id}\n`, `[监工] 已按 --agent 指定宿主：${impl.id}\n`));
    return false;
  }

  // 工作进程宿主由宿主环境判定，命令行不再接受覆盖；旧参数若仍出现在调用中，仅给出提示。
  private reportRemovedWorkerHost(p: Parsed, detected: string | null): void {
    if (p.flags["worker-host"] === undefined) return;
    OutputUtils.write(
      Lang.of().t(
        `[supervisor] --worker-host removed: the worker host is detected automatically${
          detected ? `; this run uses ${detected}` : "; no usable entry found"
        }.\n`,
        `[监工] --worker-host 已移除：工作进程按宿主自动判定${
          detected ? `，本次为 ${detected}` : "，当前未找到可用入口"
        }。\n`,
      ),
    );
  }

  /**
   * hook 自动补装：非 Windows 默认执行（Windows 上 hook 会反复弹窗，仍要显式 `--with-hooks`）。
   * @returns 是否跳过 hook 安装。
   */
  private async setupHooks(p: Parsed, healHosts: string[], root: string): Promise<boolean> {
    const wantHooks =
      CommandArgs.of().flagBool(p, "with-hooks") || process.env.CAPITALIST_WITH_HOOKS === "1" || process.platform !== "win32";
    const skipHooks = !wantHooks || CommandArgs.of().flagBool(p, "no-hooks");
    if (skipHooks) {
      OutputUtils.write(
        Lang.of().t(
          "[supervisor] hooks not installed: heartbeat uses pid and log growth; redline precheck uses the worker tier\n",
          "[监工] 未安装 hook：心跳按“pid + 日志增长”判定，红线预检使用工作进程权限模式\n",
        ),
      );
      return true;
    }
    if (healHosts.length === 0) return false;
    const {InstallRunner} = await import("../../../adapter/install/InstallRunner");
    // 写入项目级 settings.local.json：用户级文件由宿主维护，hooks 键无法保留。
    const healed = InstallRunner.of().ensureHooks(healHosts, root);
    if (healed.installed.length > 0) {
      OutputUtils.write(
        Lang.of().t(
          `[supervisor] hooks installed: ${healed.installed.join(", ")}\n`,
          `[监工] 已重新安装 hook：${healed.installed.join("、")}\n`,
        ),
      );
    }
    for (const f of healed.failed)
      OutputUtils.write(
        Lang.of().t(
          `[supervisor] hook install failed (${f.id}): ${f.message}\n`,
          `[监工] hook 重新安装失败（${f.id}）：${f.message}\n`,
        ),
      );
    return false;
  }

  /**
   * 没有显式 policy 且首次启动时，按目标正文生成守卫：`capitalist supervise "<目标>"` 一条命令即可启动。
   * “启动默认不派单”由主循环判定，本处只决定守卫文件的来源。
   */
  private async policySpecOf(p: Parsed, root: string, detected: string | null): Promise<string> {
    let policySpec = PolicyArg.of().policyArgOf(p) ?? "";
    if (!policySpec && TaskStateModel.of().load(root) === null && String(p.positional[0] ?? "").trim()) {
      const gen = await GenGuardService.of().generateGuard({
        root,
        target: String(p.positional[0] ?? ""),
        ...(detected ? {host: detected} : {}),
        ...(CommandArgs.of().flagString(p, "effort") ? {effort: String(CommandArgs.of().flagString(p, "effort"))} : {}),
        ...(CommandArgs.of().flagString(p, "capitalist-model") ? {model: String(CommandArgs.of().flagString(p, "capitalist-model"))} : {}),
      });
      if (CommandArgs.of().flagBool(p, "verbose")) OutputUtils.write(GenGuardService.of().describeGenerated(gen) + "\n");
      if (gen.ok) policySpec = gen.path;
    }
    return policySpec;
  }

  // 主循环入参：所有可调参数一次交清，命令行别名集中映射。
  private supervisorOptions(p: Parsed, policySpec: string, skipHooks: boolean): SupervisorOptions {
    return {
      root: CommandArgs.of().flagString(p, "root") ?? process.cwd(),
      target: p.positional[0],
      policySpec: policySpec || undefined,
      ...(process.env.CAPITALIST_HOST_TOKEN ? {token: process.env.CAPITALIST_HOST_TOKEN} : {}),
      tickSec: CommandArgs.of().flagNumber(p, "tick"),
      workerTimeoutSec: CommandArgs.of().flagNumber(p, "worker-timeout"),
      stuckSec: CommandArgs.of().flagNumber(p, "stuck-sec"),
      workers: CommandArgs.of().flagNumber(p, "workers"),
      workerModel: CommandArgs.of().flagString(p, "worker-model"),
      workerEffort: CommandArgs.of().flagString(p, "effort"),
      supervisorModel: CommandArgs.of().flagString(p, "capitalist-model"),
      defaultModel: CommandArgs.of().flagString(p, "default-model"),
      modelDenylist: CommandArgs.of().flagString(p, "model-denylist"),
      supervisorContextLimit: CommandArgs.of().flagTokens(p, "capitalist-context"),
      workerCmd: CommandArgs.of().flagString(p, "worker-cmd"),
      workerVisible: CommandArgs.of().flagBool(p, "worker-visible"),
      force: CommandArgs.of().flagBool(p, "force"),
      spawnWorkers: CommandArgs.of().flagBool(p, "no-spawn") ? false : undefined,
      // 主循环里的 hook 周期补装同样遵循同一开关：否则启动时提示“不安装”，运行 60 秒后
      // 又写回，反复弹窗与“配置被重置”均会再次出现。
      installHooks: !skipHooks,
      // 看板默认随监工启动；--no-board 显式关闭（不监听任何端口）。
      board: CommandArgs.of().flagBool(p, "no-board") ? false : undefined,
      // 访问 key 默认不校验，--secure 启用。
      boardSecure: CommandArgs.of().flagBool(p, "secure") ? true : undefined,
      // 看板重启的合并窗口与最小间隔：默认 8s / 60s，可被命令行或环境变量压缩。
      boardQuietMs: CommandArgs.of().flagNumber(p, "board-quiet-ms"),
      boardMinGapMs: CommandArgs.of().flagNumber(p, "board-min-gap-ms"),
      once: CommandArgs.of().flagBool(p, "once"),
      ...(CommandArgs.of().flagNumber(p, "max-ticks") === undefined ? {} : {maxTicks: CommandArgs.of().flagNumber(p, "max-ticks")!}),
      ...(CommandArgs.of().flagBool(p, "verbose") ? {verbose: true} : {}),
    };
  }

  // 启动监工：迁移、工作区自检、宿主判定、hook 补装与主循环参数在启动流程中汇总。
  async cmdSupervise(p: Parsed): Promise<number> {
    /*
     * 沙箱化的宿主会话运行于沙箱中：会话内取得的凭证授权只覆盖单条命令，命令结束即失效，
     * 常驻进程随之退出。其余宿主的会话可以直接启动监工。
     */
    if (SessionEnvGateway.of().inSandboxedHostSession()) return SuperviseCommand.of().refuseSandbox();
    const supervisorRoot = CommandArgs.of().flagString(p, "root") ?? process.cwd();

    // 空目标且无根时，ensureRoot 会在终端询问是否建根；这道确认必须先于一切 .capitalist 写盘。
    // 否则下面的 auth 诊断会先写出 config/auth-diag.json，用户在 y/N 处拒绝后目录仍残留。
    // 已有根、或带目标参数启动（命令本身即建根意图）时不询问，建根仍由启动段统一完成。
    if (!RootService.of().rootExists(supervisorRoot) && !String(p.positional[0] ?? "").trim()) {
      const boot = await RootService.of().ensureRoot({
        root: supervisorRoot,
        target: "",
        policySpec: PolicyArg.of().policyArgOf(p) ?? undefined,
      });
      if (!boot.ok) {
        OutputUtils.write(`${boot.message}\n`);
        return 1;
      }
      // 建根已提前到启动段之前完成，BootService 再次 ensureRoot 会判定为已存在，verbose 建根提示在此补回。
      if (boot.created && CommandArgs.of().flagBool(p, "verbose")) {
        OutputUtils.write(`${Lang.of().t(`[supervisor] task root created: ${supervisorRoot}`, `[监工] 已建任务根：${supervisorRoot}`)}\n`);
      }
    }

    await AuthDiagCommand.of().runAuthDiag(supervisorRoot, CommandArgs.of().flagBool(p, "verbose"));
    /*
     * 已有监工运行时返回 pid、心跳与看板地址，而非启动失败提示。
     * 存活判定依据 pid：心跳停顿可能只是监工卡在一次长调用上。
     * --force 明确表示要接管时跳过，交由主循环的接管逻辑处理。
     */
    const running = CommandArgs.of().flagBool(p, "force") ? null : SuperviseCommand.of().runningSupervisorNotice(supervisorRoot);
    if (running) {
      OutputUtils.write(`${running}\n`);
      return 0;
    }
    SuperviseCommand.of().reportMigration(supervisorRoot);
    SuperviseCommand.of().reportWorkspace(supervisorRoot);

    const {WorkerCommand} = await import("../../../service/worker/WorkerCommand");
    if (await SuperviseCommand.of().applyHostOverride(p)) return 1;
    const detectedWorker = WorkerCommand.of().detectWorkerHost();
    SuperviseCommand.of().reportRemovedWorkerHost(p, detectedWorker);
    const healHosts = [detectedWorker].filter((h): h is string => !!h && h !== "custom");
    const skipHooks = await SuperviseCommand.of().setupHooks(p, healHosts, supervisorRoot);
    const policySpec = await SuperviseCommand.of().policySpecOf(p, supervisorRoot, detectedWorker);

    const {LoopService} = await import("../../../service/LoopService");
    return LoopService.of().runSupervisor(SuperviseCommand.of().supervisorOptions(p, policySpec, skipHooks));
  }
}

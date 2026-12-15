/**
 * 任务根生命周期命令：建根、续用、重建、换目标重开、采纳领域守卫与上一版数据迁移。
 * 参数取值走 `CommandArgs`，输出与退出码交给调用方。
 */

import {existsSync, mkdirSync, renameSync, rmSync} from "node:fs";
import {join} from "node:path";
import {Lang} from "../../../kernel/Lang";
import {PolicyModel} from "../../../model/policy/PolicyModel";
import {RootInitModel} from "../../../model/policy/RootInitModel";
import {archivedSupervisorDir, PathsModel} from "../../../model/record/PathsModel";
import {inbox as inboxLoc, PathLayoutModel} from "../../../model/record/PathLayoutModel";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {MigrateService} from "../../../service/bootstrap/MigrateService";
import {RootRebuildRules} from "../../../domain/root/RootRebuildRules";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {PolicyArg} from "../PolicyArg";
import {StatusCommand} from "./StatusCommand";

export class RootCommand {
  private static instance: RootCommand | null = null;

  static of(): RootCommand {
    return (RootCommand.instance ??= new RootCommand());
  }

  cmdStart(p: Parsed): number {
    const target = p.positional[0] ?? OutputUtils.die(Lang.of().t("Usage: capitalist start <target> --policy <guard-name>", "用法：capitalist start <目标> --policy <守卫名>"));
    const rootFlag = CommandArgs.of().flagString(p, "root");
    const existing = PathsModel.of().findRoot(rootFlag);

    if (existing) {
      const st = TaskStateModel.of().load(existing);
      OutputUtils.write(Lang.of().t(`Existing task root: ${existing}\nTarget: ${st?.target ?? "?"}\n`, `已有任务根：${existing}\n目标：${st?.target ?? "?"}\n`));
      return StatusCommand.of().cmdStatus({cmd: "status", positional: [], flags: {root: existing}});
    }

    const spec = PolicyArg.of().policyArgOf(p);
    return RootCommand.of().createRoot(target, spec ?? "minimal", spec === undefined, rootFlag);
  }

  cmdInit(p: Parsed): number {
    const target = p.positional[0] ?? OutputUtils.die(Lang.of().t("Usage: capitalist init <target> --policy <guard-name>", "用法：capitalist init <目标> --policy <守卫名>"));
    const spec = PolicyArg.of().policyArgOf(p);
    return RootCommand.of().createRoot(target, spec ?? "minimal", spec === undefined, CommandArgs.of().flagString(p, "root"));
  }

  // 换目标重开。
  cmdRestart(p: Parsed): number {
    const target = p.positional[0];
    if (!target) OutputUtils.die(Lang.of().t('Usage: capitalist restart "<target>" --policy <guard-name>', '用法：capitalist restart "<目标>" --policy <守卫名>'));

    const root = CommandArgs.of().flagString(p, "root") ?? process.cwd();
    const dir = PathsModel.of().supervisorDir(root);

    if (existsSync(PathLayoutModel.of().rootDir(root))) {
      if (SupervisorRecordModel.of().isSupervisorAlive(root)) OutputUtils.die(Lang.of().t("Supervisor is running. Run capitalist supervise-stop first, then restart", "监工运行中：先执行 capitalist supervise-stop，待退出后再执行 restart"));
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      renameSync(dir, `${dir}.closed.${stamp}`);
      OutputUtils.write(Lang.of().t(`Old task root archived: ${dir}.closed.${stamp}\n`, `旧任务根已归档：${dir}.closed.${stamp}\n`));
    }

    const spec = PolicyArg.of().policyArgOf(p);
    const policy = PolicyModel.of().loadPolicy(spec ?? "minimal", HostPaths.of().skillDirs());
    if (!policy) OutputUtils.die(Lang.of().t(`Guard not found: ${spec ?? "minimal"}`, `未找到守卫：${spec ?? "minimal"}。`));

    mkdirSync(PathLayoutModel.of().rootDir(root), {recursive: true});
    mkdirSync(inboxLoc.dir(root), {recursive: true});
    TaskStateModel.of().save(root, RootInitModel.of().newState(target, policy, !spec));
    OutputUtils.write(Lang.of().t(`Task root: ${root}\nGuard: ${policy.name} (${policy.domain || "domain not set"})\nTarget: ${target}\n`, `任务根：${root}\n守卫：${policy.name}（${policy.domain || "未标注领域"}）\n目标：${target}\n`));
    return 0;
  }

  createRoot(target: string, spec: string, fallback: boolean, rootArg?: string): number {
    const policy = PolicyModel.of().loadPolicy(spec);
    if (!policy) {
      OutputUtils.die(Lang.of().t(`Guard not found: ${spec}\nAvailable: ${PolicyModel.of().policyNames(HostPaths.of().skillDirs()).join(", ") || "(none)"}`, `未找到守卫：${spec}。可用守卫：${PolicyModel.of().policyNames(HostPaths.of().skillDirs()).join(", ") || "（无）"}。`));
    }
    const root = rootArg ?? process.cwd();
    if (existsSync(PathLayoutModel.of().rootDir(root))) OutputUtils.die(Lang.of().t(`A supervised task already exists: ${root} (see capitalist status)`, `已存在受监督任务：${root}（用 capitalist status 查看）`));

    const state = RootInitModel.of().newState(target, policy, fallback);
    mkdirSync(PathLayoutModel.of().rootDir(root), {recursive: true});
    mkdirSync(inboxLoc.dir(root), {recursive: true});
    TaskStateModel.of().save(root, state);

    OutputUtils.write(
      Lang.of().t(`Task root: ${root}\nGuard: ${policy.name} (${policy.domain || "domain not set"})\nNext: ${state.next_action ?? ""}\n`,
        `任务根：${root}\n守卫：${policy.name}（${policy.domain || "未标注领域"}）\n下一步：${state.next_action ?? ""}\n`),
    );
    if (fallback) {
      const others = PolicyModel.of().policyNames(HostPaths.of().skillDirs()).filter((n) => n !== "minimal" && n !== "generic").join("|") || "…";
      OutputUtils.write(
        Lang.of().t(
          `\nNo domain guard specified; the generic one is in use.\n` +
          `      Generic redlines apply, but "what counts as done in this domain" is undefined.\n` +
          `      For a domain task: capitalist adopt --policy <${others}>\n`,
          `\n未指定领域守卫，已使用通用守卫（generic）。\n` +
          `      通用红线生效，但领域的完成标准未定义。\n` +
          `      若任务属于具体领域，请执行：capitalist adopt --policy <${others}>\n`,
        ),
      );
    }
    return 0;
  }

  /**
   * 重建任务根：旧 `.capitalist` 归档到同级 `.capitalist_<时间戳>`，再按全新默认根初始化。
   * 不沿用原目标与守卫：目标为空、守卫回到内置通用策略；旧守卫随归档保留，需要时从归档目录取回再 adopt。
   * 看板勾选“重建任务根”后由拉起器在旧监工退出后调用，也可在终端单独执行。
   * 默认根写入失败时，删除不完整的新目录并把归档改回原名；回滚也失败时保留归档并在输出中给出路径。
   */
  cmdRebuildRoot(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const stamp = CommandArgs.of().flagString(p, "stamp") ?? RootRebuildRules.of().stampOf();
    if (!RootRebuildRules.of().isValidStamp(stamp)) {
      OutputUtils.write(Lang.of().t(`[supervisor] rebuild failed: stamp must be 8 digits: ${stamp}\n`, `[监工] 重建失败：时间戳必须是 8 位数字（${stamp}）\n`));
      return 1;
    }
    // 只确认旧状态存在以证明这是一个任务根；旧守卫损坏不应阻止“恢复默认”。
    if (!TaskStateModel.of().load(root)) {
      OutputUtils.write(Lang.of().t(`[supervisor] rebuild failed: no readable state.json under ${root}\n`, `[监工] 重建失败：${root} 下没有可读的 runtime/state.json\n`));
      return 1;
    }
    const dir = PathsModel.of().supervisorDir(root);
    const archive = archivedSupervisorDir(root, stamp);
    if (existsSync(archive)) {
      OutputUtils.write(Lang.of().t(`[supervisor] rebuild failed: archive already exists: ${archive}\n`, `[监工] 重建失败：归档目录已存在（${archive}）\n`));
      return 1;
    }
    if (!RootCommand.of().moveDir(dir, archive)) {
      OutputUtils.write(Lang.of().t(`[supervisor] rebuild failed: cannot archive ${dir}\n`, `[监工] 重建失败：无法归档旧任务根（${dir}）\n`));
      return 1;
    }
    try {
      RootCommand.of().writeDefaultRoot(root);
    } catch (e) {
      const why = TextUtils.errText(e);
      const restored = RootCommand.of().removeAndRestore(dir, archive);
      OutputUtils.write(
        restored
          ? Lang.of().t(`[supervisor] rebuild failed, old task root restored: ${why}\n`, `[监工] 重建失败，已回滚旧任务根：${why}\n`)
          : Lang.of().t(`[supervisor] rebuild failed and rollback failed, old data is in ${archive}: ${why}\n`, `[监工] 重建失败且回滚失败，旧数据保留在 ${archive}：${why}\n`),
      );
      return 1;
    }
    OutputUtils.write(
      Lang.of().t(
        `Old task root archived: ${archive}\nRebuilt as a fresh default root: target cleared, built-in guard restored\n`,
        `旧任务根已归档：${archive}\n已按全新默认任务根重建：目标清空，守卫恢复为内置通用策略\n`,
      ),
    );
    return 0;
  }

  private moveDir(from: string, to: string): boolean {
    try {
      renameSync(from, to);
      return true;
    } catch {
      return false;
    }
  }

  // 写一份全新默认任务根：定位标记、空目标与通用守卫状态、inbox；其余目录由监工按需创建。
  private writeDefaultRoot(root: string): void {
    mkdirSync(PathLayoutModel.of().rootDir(root), {recursive: true});
    RootInitModel.of().createTaskRoot({
      target: "",
      root,
      policyDirs: HostPaths.of().skillDirs(),
    });
  }

  // 回滚：删除重建不完整的新目录，并将归档目录改回原名。回滚失败时旧数据仍保留在归档目录，由调用方返回路径。
  private removeAndRestore(dir: string, archive: string): boolean {
    try {
      rmSync(dir, {recursive: true, force: true});
    } catch {
      // 删除失败后仍尝试改名；改名成功说明新目录已不存在，不会覆盖归档目录。
    }
    return RootCommand.of().moveDir(archive, dir);
  }

  cmdAdopt(p: Parsed): number {
    const spec = PolicyArg.of().policyArgOf(p) ?? OutputUtils.die(Lang.of().t("Usage: capitalist adopt --policy <name|path>", "用法：capitalist adopt --policy <名|路径>"));
    const root = CommandContext.of().rootOrDie(p);
    const {state} = CommandContext.of().loadOrDie(root);
    const policy = PolicyModel.of().loadPolicy(spec, HostPaths.of().skillDirs());
    if (!policy) OutputUtils.die(Lang.of().t(`Guard not found: ${spec}\nAvailable: ${PolicyModel.of().policyNames(HostPaths.of().skillDirs()).join(", ") || "(none)"}`, `未找到守卫：${spec}。可用守卫：${PolicyModel.of().policyNames(HostPaths.of().skillDirs()).join(", ") || "（无）"}。`));

    const prev = state.policy;
    const ok = TaskStateModel.of().update(root, (s) => {
      s.policy = policy.name;
      s.policy_path = policy.file;
      s.policy_fallback = false;
    });
    if (ok === null) OutputUtils.die(CommandContext.of().stateConflictText());

    const after = TaskStateModel.of().load(root) ?? state;
    OutputUtils.write(
      `守卫：${prev} -> ${policy.name}（${policy.domain || "未标注领域"}）\n下一步：${after.next_action}\n`,
    );
    return 0;
  }

  /**
   * 旧命名迁移。
   *
   * 监工启动时会自动执行迁移；本命令用于在不启动监工的情况下完成迁移，或升级后查看
   * 待迁移内容。`--check` 只报告将要修改的内容，不写入文件。
   */
  cmdMigrate(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const check = CommandArgs.of().flagBool(p, "check");
    const rep = MigrateService.of().migrateRoot(root, {dryRun: check, watchFile: HostPaths.of().watchConfigPath()});

    if (rep.changed.length === 0 && rep.kept.length === 0 && rep.errors.length === 0) {
      OutputUtils.write(Lang.of().t(`No legacy naming under ${root}\n`, `${root} 下没有旧命名，无需迁移。\n`));
      return 0;
    }

    const head = check
      ? Lang.of().t(`Will migrate under ${root}:\n`, `${root} 下待迁移：\n`)
      : Lang.of().t(`Migrated under ${root}:\n`, `${root} 下已迁移：\n`);
    OutputUtils.write(head);
    for (const line of rep.changed) OutputUtils.write(`  - ${line}\n`);
    if (rep.backupDir) {
      OutputUtils.write(check
        ? Lang.of().t(`  Backup to: ${rep.backupDir}\n`, `  将备份到：${rep.backupDir}\n`)
        : Lang.of().t(`  Backup: ${rep.backupDir}\n`, `  备份：${rep.backupDir}\n`));
    }
    for (const line of rep.kept) OutputUtils.write(Lang.of().t(`  Kept: ${line}\n`, `  保留：${line}\n`));
    for (const line of rep.errors) OutputUtils.write(Lang.of().t(`  Failed: ${line}\n`, `  失败：${line}\n`));
    return rep.errors.length > 0 ? 1 : 0;
  }
}

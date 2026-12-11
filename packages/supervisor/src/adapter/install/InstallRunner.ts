/** 安装器：将 hook 配置写入已安装的宿主。机制在这里（幂等合并、只动 `hooks` 键、保留用户条目、
 *  卸载时识别自有条目），“写哪些事件、装完还差哪一步”在各 impl 的 `InstallFacet`。
 *  合并原则：按标记移除旧条目再追加，重复执行结果相同；`permissions` / `env` / 其他 hook 原样保留。 */

import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, join} from "node:path";
import {Lang} from "../../kernel/Lang";
import {TextUtils} from "../../kernel/util/TextUtils";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import type {HostImpl, InstallContext, InstallEntry} from "../agent/ContractGateway";
import {AgentRegistry} from "../agent/AgentRegistry";
import {HostPaths} from "../agent/HostPaths";


/**
 * 自有条目的识别标记。安装器据此实现幂等，用户也据此在配置中识别哪段由谁写入。
 * 已写入宿主配置的条目按此值识别，取值与包名解耦，改包名不改此值。
 */
const MARKER = "capitalist-supervisor";


/**
 * 手册在宿主 skills 目录下的名字。
 *
 * 取包名而不取 `supervisor`：宿主以目录名作为 skill 名展示；列表显示“supervisor”时，
 * 与用户指令中的“监工”无法对应。
 */
const SKILL_NAME = "capitalist";


// 旧版本目录名；安装与卸载时清理。
const LEGACY_SKILL_NAMES = ["supervisor"];


// 安装入参。
export interface InstallOptions {
  hosts?: string[] | undefined;
  dryRun?: boolean;
  // 输出每个宿主的写入路径、条目数与后置条件。默认输出一行结论。
  verbose?: boolean;
  /**
   * hook 写入哪个任务根的项目级配置。
   *
   * 默认取当前工作目录，`capitalist install` 的语义是“将本项目的监工接入宿主”，
   * 在项目目录中执行即安装到该项目，不再回退到用户级：写宿主的用户级配置目录
   * 会使这台机器上所有项目、所有会话的每次工具调用均启动一次 hook，
   * Windows 上表现为反复弹出窗口。如需安装到其他项目，须显式指定 `--root`。
   */
  root?: string | undefined;
}


// 卸载入参。
export interface UninstallOptions {
  hosts?: string[] | undefined;
  // 保留已投放的 skill 手册
  keepSkill?: boolean;
  // 输出每个宿主的写入路径与摘除条数。默认输出一行结论。
  verbose?: boolean;
  // 项目级配置所在的任务根。默认取当前工作目录。
  root?: string | undefined;
}


// 合并结果。`added` 是新增的自有条目数，`kept` 是保留的用户原有条目数。
interface MergeResult {
  added: number;
  kept: number;
  file: string;
}


export interface HealResult {
  installed: string[];
  ok: string[];
  failed: { id: string; message: string }[];
}


/**
 * 安装 hook 到指定宿主：幂等合并配置、生成自动纳管规则模板、投放监工手册。
 *
 * 默认只输出一行结论；写入路径、条目数与后置条件在 `verbose` 或 `dryRun` 时列出。
 * 失败时输出原因与修复方式。
 *
 * @returns 退出码。全部成功时返回 0。
 */
// 安装过程中的累计结果，供各阶段往里追加。
type InstallAcc = {
  done: HostImpl[];
  failed: Array<{ label: string; reasons: string[] }>;
  details: string[];
  notes: string[];
};

export class InstallRunner {
  private static instance: InstallRunner | null = null;

  static of(): InstallRunner {
    return (InstallRunner.instance ??= new InstallRunner());
  }

  /**
   * 将用户给的 `--agent` 换成 impl。未知取值直接报错，不静默跳过。
   *
   * @param requested 宿主 id 列表。省略或为空时自动探测已安装的宿主。
   * @returns 命中的 impl 与未识别的原始取值。
   */
  private resolveHosts(requested: string[] | undefined): { impls: HostImpl[]; unknown: string[] } {
    if (!requested?.length) {
      return {
        // fallback impl（通用回退）不参与自动安装：不对应实际在用的宿主，
        // 自动写入无人读取的配置只会增加无用开销。
        impls: AgentRegistry.of().all().filter((impl) => !impl.fallback && this.isInstalled(impl)),
        unknown: [],
      };
    }
    const impls: HostImpl[] = [];
    const unknown: string[] = [];
    for (const raw of requested) {
      const id = AgentRegistry.of().normalize(raw);
      const impl = id ? AgentRegistry.of().byId(id) : null;
      if (impl) impls.push(impl);
      else unknown.push(raw);
    }
    return {impls, unknown};
  }

  /**
   * 宿主是否已安装。配置目录存在即视为已安装。
   */
  private isInstalled(impl: HostImpl): boolean {
    return existsSync(join(homedir(), impl.configDir));
  }

  /**
   * hook 入口脚本的绝对路径。安装器与被安装的脚本同在 dist/ 下，用相对关系推导。
   */
  private hookEntryPath(): string {
    // 运行时 __dirname 为 <包根>/dist/adapter/install，入口脚本在同级的 agent 目录下。
    return join(__dirname, "..", "agent", "HookEntry.js");
  }

  /**
   * 构造传给 impl 的安装上下文。
   */
  private installContext(): InstallContext {
    return {
      entry: this.hookEntryPath(),
      node: process.execPath,
      marker: MARKER,
      platform: process.platform,
    };
  }

  // 判断一个既有条目是不是本安装器写入的。
  private isOurs(entry: unknown): boolean {
    if (!entry || typeof entry !== "object") return false;
    const hooks = (entry as InstallEntry).hooks;
    if (!Array.isArray(hooks)) return false;
    return hooks.some((h) => {
      const cmd = String(h?.command ?? "");
      const msg = String(h?.statusMessage ?? "");
      return (
        cmd.includes(MARKER) ||
        cmd.includes("capitalist-hook") ||
        msg.includes(MARKER)
      );
    });
  }

  /**
   * 读宿主配置为对象：文件不存在按空对象（首次安装）；存在但不是 JSON 对象时抛出带修复指引的错误，由调用方转成用户能理解的提示。
   * 安装与卸载共用同一套读取逻辑：两处重复实现时，同一份损坏文件会在安装时报“不是合法 JSON”，在卸载时按空配置处理，于是报告成功而 hook 仍留在配置里。
   * @throws 文件存在但不是合法 JSON 时抛出。
   */
  private readSettings(file: string): Record<string, unknown> {
    if (!existsSync(file)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} 不是合法 JSON，已中止处理。请先修复该文件的 JSON 格式（可先备份原文件），再重新执行。`);
    }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }

  /**
   * 将计划合并进配置文件。只动 hooks，其余键原样保留。
   *
   * @param dryRun 为真时只计算结果，不落盘。
   */
  private mergeSettings(file: string, plan: Record<string, InstallEntry[]>, dryRun: boolean): MergeResult {
    const data = this.readSettings(file);

    const hooks = (data.hooks && typeof data.hooks === "object" ? data.hooks : {}) as Record<
      string,
      unknown
    >;
    let added = 0;
    let kept = 0;

    for (const [event, entries] of Object.entries(plan)) {
      const existing = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      const foreign = existing.filter((e) => !this.isOurs(e));
      kept += foreign.length;
      hooks[event] = [...foreign, ...entries];
      added += entries.length;
    }

    data.hooks = hooks;
    if (!dryRun) {
      mkdirSync(dirname(file), {recursive: true});
      JsonFileUtils.of().writeJson(file, data);
    }
    return {added, kept, file};
  }

  /**
   * 用户尚无纳管规则时写入模板。已存在则不覆盖。
   *
   * 写入引擎实际读取的路径（`HostPaths.of().watchConfigPath()`），不写到某个宿主下的固定目录：
   * 那样只有对应宿主的用户会拿到模板，其余用户的自动纳管会静默失效。
   *
   * @param dryRun 为真时只返回路径，不落盘。
   * @returns 模板路径；文件已存在时返回 null。
   */
  private ensureWatchConfig(dryRun: boolean): string | null {
    const file = HostPaths.of().watchConfigPath();
    if (existsSync(file)) return null;
    const template = {
      _说明:
        "自动纳管规则：当前工作目录的路径段连续匹配 match 时，将匹配段之后的第一级目录作为任务根。"
        + "在匹配目录（或其子目录）中首次发送消息时即建立任务根；任务根建立后无需再执行 capitalist start。",
      _示例: {match: ["projects", "web"], policy: "minimal", exclude: ["node_modules", "dist"]},
      rules: [],
    };
    if (!dryRun) {
      mkdirSync(dirname(file), {recursive: true});
      JsonFileUtils.of().writeJson(file, template);
    }
    return file;
  }

  // 名称与说明之间的分隔：中文用全角冒号，英文用冒号加空格。
  private joinLabel(label: string, text: string): string {
    return Lang.of().t(`${label}: ${text}`, `${label}：${text}`);
  }

  // 失败原因行：`原因：…` / `Reason: …`。
  private reasonLine(text: string): string {
    return this.joinLabel(Lang.of().t("Reason", "原因"), text);
  }

  // 未知宿主时的提示：安装与卸载同一份，可用取值来自注册表。
  private unknownHostNotice(unknown: string[]): void {
    const ids = AgentRegistry.of().all().map((impl) => impl.id).join(" | ");
    process.stderr.write(
      Lang.of().t(
        `✗ Unknown host: ${unknown.join(" / ")}\n  Available: ${ids}\n`,
        `✗ 未知的宿主：${unknown.join(" / ")}\n  可选：${ids}\n`,
      ),
    );
  }

  // 移除已注册的 hook 与投放的 skill。
  // 卸载前置校验：宿主名与可卸载性。不通过时直接给出退出码。
  private precheckUninstall(opts: UninstallOptions): number | { impls: HostImpl[]; root: string } {
    const {impls, unknown} = this.resolveHosts(opts.hosts);
    if (unknown.length > 0) {
      this.unknownHostNotice(unknown);
      return 1;
    }
    if (impls.length === 0) {
      const ids = AgentRegistry.of().all().map((impl) => impl.id).join(" | ");
      process.stderr.write(
        Lang.of().t(
          `✗ No uninstallable host detected\n  Specify one with --agent: ${ids}\n`,
          `✗ 未检测到可卸载的宿主\n  用 --agent 指定：${ids}\n`,
        ),
      );
      return 1;
    }
    return {impls, root: opts.root ?? process.cwd()};
  }

  // 从项目级与用户级配置里移除自有 hook 条目；返回移除的条数与读写出错的条目。
  private stripHooksOf(impl: HostImpl, root: string, details: string[]): { removedTotal: number; trouble: string[] } {
    const targets: string[] = [];
    const projectFile = this.hookSettingsFile(impl, root);
    if (projectFile) targets.push(projectFile);
    const userFile = join(homedir(), impl.configDir, impl.settingsFile);
    if (!targets.includes(userFile)) targets.push(userFile);

    let removedTotal = 0;
    const trouble: string[] = [];

    for (const file of targets) {
      if (!existsSync(file)) continue;
      try {
        const data = this.readSettings(file);
        const hooks = data.hooks as Record<string, unknown> | undefined;
        let touched = false;
        let removed = 0;

        if (hooks && typeof hooks === "object") {
          for (const [event, arr] of Object.entries(hooks)) {
            if (!Array.isArray(arr)) continue;
            const kept = arr.filter((e) => !this.isOurs(e));
            if (kept.length === arr.length) continue;
            removed += arr.length - kept.length;
            touched = true;
            if (kept.length > 0) hooks[event] = kept;
            else delete hooks[event];
          }
          if (touched && Object.keys(hooks).length === 0) delete data.hooks;
        }

        if (touched) {
          JsonFileUtils.of().writeJson(file, data);
          removedTotal += removed;
          details.push(
            Lang.of().t(
              `${impl.label}: removed ${removed} entries from ${file}`,
              `${impl.label}：从 ${file} 移除 ${removed} 条`,
            ),
          );
        }
      } catch (err) {
        trouble.push(this.joinLabel(file, TextUtils.errText(err)));
      }
    }
    return {removedTotal, trouble};
  }

  // 删除宿主 skills 目录下的手册（含旧版名）。
  private removeManualOf(
    impl: HostImpl,
    details: string[],
    failed: Array<{ label: string; reasons: string[] }>,
  ): void {
    for (const name of [SKILL_NAME, ...LEGACY_SKILL_NAMES]) {
      const skillDir = join(homedir(), impl.configDir, "skills", name);
      if (!existsSync(skillDir)) continue;
      try {
        rmSync(skillDir, {recursive: true, force: true});
        details.push(Lang.of().t(`${impl.label}: manual removed: ${skillDir}`, `${impl.label}：手册已删除：${skillDir}`));
      } catch (err) {
        failed.push({
          label: Lang.of().t(`${impl.label} manual`, `${impl.label} 手册`),
          reasons: [this.reasonLine(TextUtils.errText(err))],
        });
      }
    }
  }

  // 收尾输出：成功清单、失败原因、--verbose 明细；返回退出码。
  private reportUninstall(
    done: HostImpl[],
    failed: Array<{ label: string; reasons: string[] }>,
    details: string[],
    verbose: boolean,
  ): number {
    const lang = Lang.of();
    if (done.length > 0) {
      const labels = done.map((impl) => impl.label);
      process.stdout.write(lang.t(`✓ Uninstalled: ${labels.join(", ")}\n`, `✓ 卸载成功：${labels.join("、")}\n`));
      process.stdout.write(lang.t("  Hooks stop loading after the host restarts\n", "  宿主重启后 hook 才停止加载\n"));
      process.stdout.write(lang.t(
        "  Task data kept; to remove the package itself, run: npm uninstall -g capitalist\n",
        "  任务数据已保留。如需移除本包，执行：npm uninstall -g capitalist\n",
      ));
    }
    for (const f of failed) {
      process.stderr.write(lang.t(`✗ Uninstall failed: ${f.label}\n`, `✗ 卸载失败：${f.label}\n`));
      for (const line of f.reasons) process.stderr.write(`  ${line}\n`);
    }
    if (verbose && details.length > 0) {
      process.stdout.write("\n");
      for (const line of details) process.stdout.write(`  - ${line}\n`);
    }
    return failed.length > 0 ? 1 : 0;
  }

  runUninstall(opts: UninstallOptions): number {
    const pre = this.precheckUninstall(opts);
    if (typeof pre === "number") return pre;
    const {impls, root} = pre;

    const done: HostImpl[] = [];
    const failed: Array<{ label: string; reasons: string[] }> = [];
    const details: string[] = [];

    for (const impl of impls) {
      // 同时清理项目级与用户级配置中的 hook 条目。
      const {removedTotal, trouble} = this.stripHooksOf(impl, root, details);
      if (trouble.length > 0) {
        failed.push({label: impl.label, reasons: trouble.map((line) => this.reasonLine(line))});
      } else {
        if (removedTotal === 0) {
          details.push(Lang.of().t(`${impl.label}: no entries written by capitalist`, `${impl.label}：没有 capitalist 写入的条目`));
        }
        done.push(impl);
      }
      if (!opts.keepSkill) this.removeManualOf(impl, details, failed);
    }

    return this.reportUninstall(done, failed, details, opts.verbose === true);
  }

  /**
   * 两条条目是否等价：matcher 与每条 hook 的命令串均要完全一致。
   *
   * 只判断有没有本安装器写入的条目并不够：旧版写的是绝对路径命令，新版可能更换写法或路径，
   * 旧条目仍会被识别为自有条目，于是一直返回“已安装”，升级时不会改写这些旧命令。
   */
  private sameEntry(a: InstallEntry, b: InstallEntry): boolean {
    if (String(a?.matcher ?? "") !== String(b?.matcher ?? "")) return false;
    const cmdOf = (e: InstallEntry): string =>
      (Array.isArray(e?.hooks) ? e.hooks : []).map((h) => String(h?.command ?? "")).join("\u0000");
    return cmdOf(a) === cmdOf(b);
  }

  /**
   * 计划里的每条条目是否均已按当前写法存在。
   *
   * 逐条比对而不是只看事件级“有自有条目”，旧格式与路径变更才会被判为不完整，
   * `ensureHooks` 才会重写；配置已经是最新写法时仍返回 true，保持幂等。
   */
  private hooksComplete(data: Record<string, unknown>, plan: Record<string, InstallEntry[]>): boolean {
    const hooks = (data.hooks && typeof data.hooks === "object" ? data.hooks : {}) as Record<string, unknown>;
    for (const event of Object.keys(plan)) {
      const rows = hooks[event];
      if (!Array.isArray(rows)) return false;
      for (const want of plan[event] ?? []) {
        if (!rows.some((e) => this.isOurs(e) && this.sameEntry(e as InstallEntry, want))) return false;
      }
    }
    return true;
  }

  // 自检并补装 hook（幂等，只动 `hooks` 键）。
  ensureHooks(hostIds: string[], root?: string): HealResult {
    const result: HealResult = {installed: [], ok: [], failed: []};
    const ctx = this.installContext();

    for (const raw of hostIds) {
      const id = AgentRegistry.of().normalize(raw);
      const impl = id ? AgentRegistry.of().byId(id) : null;
      if (!impl?.install) continue;
      const file = this.hookSettingsFile(impl, root);
      if (!file) {
        // 没有项目级配置路径时不安装：写入用户级会使这台机器上所有会话均触发 hook。
        result.failed.push({
          id: impl.id,
          message: "当前宿主只有用户级配置，已跳过（写入用户级会影响本机所有会话的每次工具调用）",
        });
        continue;
      }
      try {
        const plan = impl.install.plan(ctx);
        if (this.hooksComplete(this.readSettings(file), plan)) {
          result.ok.push(impl.id);
          continue;
        }
        this.mergeSettings(file, plan, false);
        result.installed.push(`${impl.id}(${file})`);
      } catch (err) {
        result.failed.push({id: impl.id, message: TextUtils.errText(err)});
      }
    }
    return result;
  }

  private hookSettingsFile(impl: HostImpl, root?: string): string | null {
    if (!impl.settingsFile) return null;
    /*
     * 用户级写入：项目里不建配置目录。
     *
     * 桌面端实现在项目里看到同族 CLI 的配置目录就转入受限模式，bash 不可用，插件等同未安装。
     * hook 只能写用户级，代价是本机同族会话均会触发，取舍见 impl 注释。
     */
    if (impl.userLevelHook === true) return join(homedir(), impl.configDir, impl.settingsFile);
    if (!root || impl.projectLocal !== true) return null;
    return join(root, impl.configDir, "settings.local.json");
  }

  /**
   * 宿主在指定任务根下是否已装自有 hook。
   *
   * 判据：项目级配置中存在本安装器的 hook 条目。
   */
  hostInstalled(impl: HostImpl, root: string): boolean {
    const file = this.hookSettingsFile(impl, root);
    if (!file || !existsSync(file)) return false;
    try {
      const data = this.readSettings(file);
      const hooks = data.hooks;
      if (!hooks || typeof hooks !== "object") return false;
      return Object.values(hooks as Record<string, unknown>).some(
        (rows) => Array.isArray(rows) && rows.some((entry) => this.isOurs(entry)),
      );
    } catch {
      return false;
    }
  }

  /**
   * 给宿主相关的说明加上宿主名。
   *
   * impl 提供的文案可能已包含宿主名，直接拼接会出现重复的宿主名。
   */
  private withHost(impl: HostImpl, text: string): string {
    return text.startsWith(impl.label) ? text : this.joinLabel(impl.label, text);
  }

  // 前置校验：宿主名、可安装性、入口脚本。不通过时直接给出退出码。
  private precheckInstall(opts: InstallOptions): number | {
    installable: HostImpl[];
    ctx: InstallContext;
    root: string;
    dryRun: boolean;
    verbose: boolean;
  } {
    const lang = Lang.of();
    const {impls, unknown} = this.resolveHosts(opts.hosts);
    if (unknown.length > 0) {
      this.unknownHostNotice(unknown);
      return 1;
    }

    const installable = impls.filter((impl) => impl.install);
    if (installable.length === 0) {
      const ids = AgentRegistry.of().all().map((impl) => impl.id).join(" | ");
      process.stderr.write(lang.t(
        `✗ No installable host detected\n  Specify one with --agent: ${ids}, or use --all to install to every detected host\n`,
        `✗ 未检测到可安装的宿主\n  用 --agent 指定：${ids}，或用 --all 安装到全部已检测的宿主\n`,
      ));
      return 1;
    }

    const entry = this.hookEntryPath();
    if (!existsSync(entry)) {
      process.stderr.write(lang.t(
        `✗ Install failed\n  Reason: hook entry script not found (${entry})\n  Fix: run npm run build in the package directory, then retry\n`,
        `✗ 安装失败\n  原因：入口脚本不存在（${entry}）\n  修复：在包目录执行 npm run build 后重试\n`,
      ));
      return 1;
    }

    const dryRun = opts.dryRun === true;
    return {
      installable,
      ctx: this.installContext(),
      root: opts.root ?? process.cwd(),
      dryRun,
      verbose: opts.verbose === true || dryRun,
    };
  }

  // 单个宿主：未检测到或无项目级配置路径时跳过，其余写配置并将待办记入 notes。
  private installOneImpl(
    impl: HostImpl,
    ctx: InstallContext,
    run: { root: string; dryRun: boolean; acc: InstallAcc },
  ): void {
    const facet = impl.install;
    if (!facet) return;
    const lang = Lang.of();
    // 未安装宿主时不预置配置：配置无对应读取方，且会在用户家目录创建空目录。
    if (!existsSync(join(homedir(), impl.configDir))) {
      run.acc.notes.push(lang.t(`${impl.label}: host not detected; skipped`, `${impl.label}：未检测到宿主，已跳过`));
      return;
    }
    const file = this.hookSettingsFile(impl, run.root);
    if (!file) {
      run.acc.notes.push(lang.t(
        `${impl.label}: no project-level config path; skipped`,
        `${impl.label}：没有项目级配置路径，已跳过`,
      ));
      return;
    }
    try {
      const plan = facet.plan(ctx);
      const res = this.mergeSettings(file, plan, run.dryRun);
      run.acc.done.push(impl);
      run.acc.details.push(lang.t(
        `${impl.label}: ${res.file} (added ${res.added}, kept ${res.kept})`,
        `${impl.label}：${res.file}（新增 ${res.added} 条，保留原有 ${res.kept} 条）`,));
      // 前置条件记录安装完成后的待办步骤：不阻断安装，可在 --verbose 输出中查询。
      for (const p of facet.preconditions?.(ctx) ?? []) run.acc.notes.push(this.withHost(impl, p));
      const n = facet.notice?.() ?? null;
      if (n) run.acc.notes.push(this.withHost(impl, n));
    } catch (err) {
      run.acc.failed.push({
        label: impl.label,
        reasons: [this.reasonLine(TextUtils.errText(err))],
      });
    }
  }

  // 自动纳管规则模板对应自然语言启动这一主要用法；缺少该模板时只能使用显式 capitalist start。
  private installWatchConfig(dryRun: boolean, acc: InstallAcc): void {
    const lang = Lang.of();
    try {
      const created = this.ensureWatchConfig(dryRun);
      if (created) acc.details.push(lang.t(`Auto-adopt rule template: ${created}`, `自动纳管规则模板：${created}`));
    } catch (err) {
      const target = HostPaths.of().watchConfigPath();
      acc.failed.push({
        label: lang.t("Auto-adopt rules", "自动纳管规则"),
        reasons: [
          this.reasonLine(TextUtils.errText(err)),
          lang.t(`Target: ${target}`, `目标文件：${target}`),
          lang.t(
            `Fix: make the directory ${dirname(target)} writable, or point CAPITALIST_WATCH_CFG at a writable directory and retry`,
            `修复：确认 ${dirname(target)} 目录可写，或将环境变量 CAPITALIST_WATCH_CFG 指向其他可写目录后重试`,
          ),
        ],
      });
    }
  }

  // 手册随安装投放：`npm i -g` 之后宿主要从自己的 skills 目录读到这份手册。
  private installManual(installable: HostImpl[], dryRun: boolean, acc: InstallAcc): void {
    const lang = Lang.of();
    const label = lang.t("Supervisor manual", "监工手册");
    try {
      const res = this.ensureSkillManual(installable, dryRun);
      // 逐条输出写入路径：宿主未读到手册时，可据此查询写入路径。
      for (const p of res.placed) acc.details.push(lang.t(`Manual: ${p}`, `手册路径：${p}`));
      if (res.cleaned.length > 0) {
        acc.details.push(lang.t(
          `Legacy manual directories: ${res.cleaned.length} cleaned`,
          `旧版手册目录：已清理 ${res.cleaned.length} 处`,
        ));
      }
      for (const f of res.failed) acc.failed.push({label, reasons: [this.reasonLine(f)]});
    } catch (err) {
      acc.failed.push({label, reasons: [this.reasonLine(TextUtils.errText(err))]});
    }
  }

  // 收尾输出：成功清单、失败原因、--verbose 明细；返回退出码。
  private reportInstall(acc: InstallAcc, dryRun: boolean, verbose: boolean): number {
    const lang = Lang.of();
    if (acc.done.length > 0) {
      const labels = acc.done.map((impl) => impl.label);
      process.stdout.write(dryRun
        ? lang.t(`(dry-run) Would install: ${labels.join(", ")}\n`, `（dry-run）将安装：${labels.join("、")}\n`)
        : lang.t(`✓ Installed: ${labels.join(", ")}\n`, `✓ 安装成功：${labels.join("、")}\n`));
      if (!dryRun) process.stdout.write(lang.t("  Restart the host for changes to take effect\n", "  重启宿主后生效\n"));
    } else if (acc.failed.length === 0) {
      process.stderr.write(lang.t("✗ No installable host detected\n", "✗ 未检测到可安装的宿主\n"));
      for (const line of acc.notes) process.stderr.write(`  ${line}\n`);
      return 1;
    }
    for (const f of acc.failed) {
      process.stderr.write(lang.t(`✗ Install failed: ${f.label}\n`, `✗ 安装失败：${f.label}\n`));
      for (const line of f.reasons) process.stderr.write(`  ${line}\n`);
    }
    if (verbose && (acc.details.length > 0 || acc.notes.length > 0)) {
      process.stdout.write("\n");
      for (const line of acc.details) process.stdout.write(`  - ${line}\n`);
      for (const line of acc.notes) process.stdout.write(`  - ${line}\n`);
    }
    if (dryRun) process.stdout.write(lang.t("\n(dry-run: nothing above was written)\n", "\n（dry-run：以上改动均未落盘）\n"));
    return acc.failed.length > 0 ? 1 : 0;
  }

  async runInstall(opts: InstallOptions): Promise<number> {
    const pre = this.precheckInstall(opts);
    if (typeof pre === "number") return pre;
    const {installable, ctx, root, dryRun, verbose} = pre;

    const acc: InstallAcc = {done: [], failed: [], details: [], notes: []};
    for (const impl of installable) this.installOneImpl(impl, ctx, {root, dryRun, acc});
    this.installWatchConfig(dryRun, acc);
    this.installManual(installable, dryRun, acc);
    return this.reportInstall(acc, dryRun, verbose);
  }

  /**
   * 手册下标：安装包内 vendor 目录下的副本 → 仓库根的副本（开发态）→ 环境变量指定的路径。
   *
   * 发布包里只有 `skill/SKILL.md`；从仓库直接运行时目录不在包内，源头在仓库根。
   * 两份同名但只有一份是源，构建时由 `scripts/vendor-skill.mjs` 从根同步进包。
   */
  private skillManualSource(): string | null {
    const env = process.env.CAPITALIST_SKILL_SRC;
    if (env && existsSync(env)) return env;
    const candidates = [
      join(__dirname, "..", "..", "skill", "SKILL.md"),
      join(__dirname, "..", "..", "..", "skill", "SKILL.md"),
    ];
    for (const p of candidates) if (existsSync(p)) return p;
    return null;
  }

  /**
   * 将手册投放至各宿主的 skills 目录，并清理旧版本目录。
   *
   * 写入路径与 `capitalist uninstall` 删除的是同一个路径：`<configDir>/skills/capitalist/SKILL.md`。
   * 只投给已安装的宿主，未安装的宿主甚至没有 configDir，写入后只会产生无效配置。
   *
   * @returns placed 为投放的路径，cleaned 为已清理的旧目录，failed 为失败项。
   */
  ensureSkillManual(
    impls: HostImpl[],
    dryRun: boolean,
  ): { placed: string[]; failed: string[]; cleaned: string[] } {
    const placed: string[] = [];
    const failed: string[] = [];
    const cleaned: string[] = [];
    const src = this.skillManualSource();
    if (!src) {
      failed.push("找不到手册源文件（skill/SKILL.md），安装包可能不完整。请重新安装 capitalist 后重试。");
      return {placed, failed, cleaned};
    }
    const body = readFileSync(src, "utf8");
    for (const impl of impls) {
      const target = join(homedir(), impl.configDir, "skills", SKILL_NAME, "SKILL.md");
      try {
        if (!dryRun) {
          mkdirSync(dirname(target), {recursive: true});
          writeFileSync(target, body, "utf8");
        }
        placed.push(target);
      } catch (err) {
        failed.push(`${target}：${TextUtils.errText(err)}`);
      }
      // 旧目录仅在确实含本手册时清理：同名的用户自建目录不动。
      for (const legacy of LEGACY_SKILL_NAMES) {
        const dir = join(homedir(), impl.configDir, "skills", legacy);
        if (!existsSync(join(dir, "SKILL.md"))) continue;
        try {
          if (!dryRun) rmSync(dir, {recursive: true, force: true});
          cleaned.push(dir);
        } catch (err) {
          failed.push(`${dir}：旧目录清理失败（${TextUtils.errText(err)}）`);
        }
      }
    }
    return {placed, failed, cleaned};
  }

  /**
   * 用户级接入：hook 写入 `~/<宿主配置目录>/settings.json`。
   *
   * 只在显式要求时使用（`capitalist install --user`）。默认写入项目级：用户级写入会让这台
   * 机器上所有项目、所有会话的每次工具调用均会触发 hook 进程，Windows 上表现为反复弹出窗口。
   * 若需在所有目录生效，须由用户显式选择。
   */
  installUserHooks(hostIds: readonly string[]): {
    ok: string[];
    failed: Array<{ id: string; message: string }>;
  } {
    const ctx = this.installContext();
    const ok: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];

    for (const raw of hostIds) {
      const id = AgentRegistry.of().normalize(raw);
      const impl = id ? AgentRegistry.of().byId(id) : null;
      if (!impl?.install || !impl.settingsFile) {
        failed.push({id: raw, message: "宿主不支持 hook 安装"});
        continue;
      }
      if (!existsSync(join(homedir(), impl.configDir))) continue;
      const file = join(homedir(), impl.configDir, impl.settingsFile);
      try {
        this.mergeSettings(file, impl.install.plan(ctx), false);
        ok.push(`${impl.id}(${file})`);
      } catch (err) {
        failed.push({id: impl.id, message: TextUtils.errText(err)});
      }
    }
    return {ok, failed};
  }
}

/** 旧命名迁移：将旧版写入磁盘的数据（`state.json` 的 `contract`、记录的 `contract_*` 事件、`config/contract-prev.json` 等）
 *  改为当前命名。判据是数据里有无旧名，不设版本状态位——迁完判据自然为假，不会出现「标了迁过、数据却换回旧版」。
 *  硬要求：幂等、可回滚（改写前备份到 `archive/migrate-<时间戳>/`）、单项失败不阻断。 */

import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync} from "node:fs";
import {homedir} from "node:os";
import {basename, dirname, join, relative} from "node:path";
import {TextUtils} from "../../kernel/util/TextUtils";
import {archive, config as configLoc, ledger as ledgerLoc, reload as reloadLoc, runtime} from "./PathLayoutModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {PathsModel} from "./PathsModel";

// 迁移报告。`changed` 为空即“无旧数据”，`--check` 据此判定。
export interface MigrateReport {
  // 做过的改动，一条一句。
  changed: string[];
  // 需要人工确认、但未自动修改的情况（新旧并存、目标已存在之类）。
  kept: string[];
  // 单项失败。有值不影响其余项已迁移。
  errors: string[];
  // 备份目录；无改动时为空串。
  backupDir: string;
}

// 迁移选项。
export interface MigrateOptions {
  // 只检测不写入磁盘。
  dryRun?: boolean | undefined;
  /**
   * 自动纳管配置文件的额外位置。
   *
   * 宿主配置目录那份由调用方传入：Model 不含宿主信息，只能看到通用回退路径。
   */
  watchFile?: string | undefined;
}

// state.json 的字段改名。新名优先：两者并存时保留新名，旧名删除。
const STATE_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["contract", "policy"],
  ["contract_path", "policy_path"],
  ["contract_fallback", "policy_fallback"],
];
/**
 * 已废弃的阶段字段。
 *
 * 阶段机制已移除，字段保留会让状态看起来还有阶段在生效；`stage_entered_at` 还会被
 * 简报视为“本轮起始时刻”。删除无语义损失：真正的起始时刻在 `created_at`。
 */
const RETIRED_STATE_KEYS: readonly string[] = ["stage", "stage_entered_at", "stage_entered_at_ts"];
/**
 * 记录事件改名。
 *
 * 逐个列出而不用 `contract_` 前缀通配：通配会将将来某个不相干的事件也改掉，
 * 本模块需要一份可核对的完整清单。
 */
const EVENT_RENAMES: Readonly<Record<string, string>> = {
  contract_change: "policy_change",
  contract_changed: "policy_changed",
  contract_error: "policy_error",
  contract_refused: "policy_refused",
  contract_reload: "policy_reload",
  contract_rollback_failed: "policy_rollback_failed",
  contract_unstable: "policy_unstable",
};

// 迁移过程的记录：改了什么、留了什么、哪项失败。
export class MigrationLog {
  readonly changed: string[] = [];
  readonly kept: string[] = [];
  readonly errors: string[] = [];
  private backupDir = "";

  constructor(
    readonly root: string,
    readonly dryRun: boolean,
  ) {
  }

  note(msg: string): void {
    this.changed.push(msg);
  }

  keep(msg: string): void {
    this.kept.push(msg);
  }

  // 单项失败：记下来继续，迁移不是关键路径。
  fail(item: string, err: unknown): void {
    const msg = TextUtils.errText(err);
    this.errors.push(`${item}：${msg}`);
  }

  /**
   * 改写前留一份原样副本。
   *
   * 任务根之外的文件（用户级纳管配置）按 `external-<文件名>` 归档：用相对路径会带 `..`，
   * 拼进备份目录后会超出目录范围。
   */
  backup(file: string, as = ""): void {
    if (!existsSync(file)) return;
    // 预演只报告路径，不创建目录：`--check` 的约定是不动磁盘。
    const dir = this.reserveBackupDir();
    if (this.dryRun) return;
    mkdirSync(dir, {recursive: true});
    const rel = relative(PathsModel.of().supervisorDir(this.root), file);
    const name = as || (rel && !rel.startsWith("..") ? rel : `external-${basename(file)}`);
    const dst = join(dir, name);
    mkdirSync(dirname(dst), {recursive: true});
    copyFileSync(file, dst);
  }

  // 备份目录名按需生成：预演时也要能报告备份位置，但不写入磁盘。
  private reserveBackupDir(): string {
    if (!this.backupDir) this.backupDir = join(archive.dir(this.root), `migrate-${MigrationModel.of().stamp()}`);
    return this.backupDir;
  }

  report(): MigrateReport {
    return {changed: this.changed, kept: this.kept, errors: this.errors, backupDir: this.backupDir};
  }
}

export class MigrationModel {
  private static instance: MigrationModel | null = null;

  static of(): MigrationModel {
    return (MigrationModel.instance ??= new MigrationModel());
  }

  /**
   * 自动纳管配置的默认位置。
   *
   * 与 `model/platform/autowatch` 的回退路径一致，但不引用该模块：`autowatch` → `policy/init`
   * → `record/dispatchStateFile` → 本模块，引过来就成环。宿主配置目录的那份不在本模块判断，由调用方传入。
   */
  defaultWatchFile(): string {
    const env = process.env.CAPITALIST_WATCH_CFG;
    if (env) return env;
    return join(homedir(), ".capitalist", "capitalist-watch.json");
  }

  // 备份目录名的时间戳：本地时间到秒，便于人工阅读且不会因重名而覆盖。
  stamp(): string {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  // 将 `from` 改名成 `to`；目标已存在时保留两者并提示人工确认。
  renameFile(mig: MigrationLog, from: string, to: string, label: string): void {
    if (!existsSync(from)) return;
    if (existsSync(to)) {
      mig.keep(`${label}：${basename(to)} 已存在，保留 ${basename(from)} 未动`);
      return;
    }
    mig.backup(from);
    if (mig.dryRun) {
      mig.note(`${label}：${basename(from)} 改名为 ${basename(to)}`);
      return;
    }
    renameSync(from, to);
    mig.note(`${label}：${basename(from)} 改名为 ${basename(to)}`);
  }

  // `state.json`：字段改名、清废弃字段、修守卫路径。
  migrateState(mig: MigrationLog): void {
    const file = runtime.state(mig.root);
    const raw = JsonFileUtils.of().readJson<Record<string, unknown> | null>(file, null);
    if (!raw || typeof raw !== "object") return;

    let touched = false;
    const renamed: string[] = [];

    for (const [oldKey, newKey] of STATE_FIELDS) {
      if (!(oldKey in raw)) continue;
      if (newKey in raw && raw[newKey] !== raw[oldKey]) {
        mig.keep(`state.json：${oldKey} 与 ${newKey} 并存且取值不同，保留 ${newKey}`);
      } else if (!(newKey in raw)) {
        raw[newKey] = raw[oldKey];
      }
      delete raw[oldKey];
      renamed.push(`${oldKey}→${newKey}`);
      touched = true;
    }

    let dropped = false;
    for (const k of RETIRED_STATE_KEYS) {
      if (!(k in raw)) continue;
      delete raw[k];
      dropped = true;
      touched = true;
    }

    /*
     * 守卫路径可能指向已下线的 `.contract.json`。
     *
     * 三种情形分开处理：同目录已有新后缀就改指过去；文件不在了置空；文件在但落在
     * `node_modules` 里也置空——那是随包分发的旧包内文件（当前样本正指向全局旧包的
     * `contracts/`），包升级或卸载后就失效，路径本身不该被长期引用。置空后由读取方
     * 按守卫名重新解析并写回，较之保留一个随时可能失效的绝对路径更为稳妥。
     */
    const path = String(raw.policy_path ?? "").trim();
    if (/\.contract\.json$/i.test(path)) {
      const next = path.replace(/\.contract\.json$/i, ".policy.json");
      if (existsSync(next)) {
        raw.policy_path = next;
        mig.note(`state.json：守卫路径改指 ${basename(next)}`);
      } else if (!existsSync(path) || /[\\/]node_modules[\\/]/.test(path)) {
        raw.policy_path = "";
        mig.note("state.json：守卫路径随旧包失效，置空后按守卫名重新解析");
      }
    }

    if (!touched) return;
    if (renamed.length > 0) mig.note(`state.json：字段 ${renamed.join("、")}`);
    if (dropped) mig.note("state.json：移除已废弃的阶段字段");
    if (mig.dryRun) return;
    mig.backup(file);
    JsonFileUtils.of().writeJson(file, raw);
  }

  /**
   * 单个 JSON 文件里的一个字段改名。
   *
   * `supervisor.json` 与重载快照各自只有这一个旧字段，处理方式相同，集中在一处：
   * 分开写会让“新旧并存时以哪个为准”在两个函数里出现两份实现，日后只改一处就会产生分歧。
   */
  renameJsonField(mig: MigrationLog, file: string, from: string, to: string, label: string): void {
    const raw = JsonFileUtils.of().readJson<Record<string, unknown> | null>(file, null);
    if (!raw || typeof raw !== "object" || !(from in raw)) return;
    if (!(to in raw)) raw[to] = raw[from];
    delete raw[from];
    mig.note(`${label}：${from}→${to}`);
    if (mig.dryRun) return;
    mig.backup(file);
    JsonFileUtils.of().writeJson(file, raw);
  }

  // 两个改写过的配置文件名。
  migrateConfigFiles(mig: MigrationLog): void {
    this.renameFile(
      mig,
      join(configLoc.dir(mig.root), "contract-prev.json"),
      configLoc.policyPrev(mig.root),
      "旧版守卫",
    );
    this.renameFile(
      mig,
      join(reloadLoc.dir(mig.root), "contract-seen.json"),
      reloadLoc.policySeen(mig.root),
      "守卫变更登记",
    );
  }

  /**
   * 记录事件名。
   *
   * 逐行处理而不用 `readJsonl` 回写：记录是追加式的，任何一行解析不了均说明有别的进程
   * 写过非 JSON 内容，这种行必须原样保留，不能因迁移而丢失。
   */
  migrateEvents(mig: MigrationLog): void {
    const file = ledgerLoc.events(mig.root);
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    if (!text.includes("contract_")) return;

    let hit = 0;
    const out = text.split("\n").map((line) => {
      if (!line.trim()) return line;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        return line;
      }
      if (!row || typeof row !== "object") return line;
      const rec = row as Record<string, unknown>;
      let touched = false;
      for (const key of ["event", "kind"]) {
        const from = rec[key];
        const to = typeof from === "string" ? EVENT_RENAMES[from] : undefined;
        if (to) {
          rec[key] = to;
          touched = true;
        }
      }
      if (!touched) return line;
      hit += 1;
      return JSON.stringify(rec);
    });

    if (hit === 0) return;
    mig.note(`events.jsonl：${hit} 条事件改名`);
    if (mig.dryRun) return;
    mig.backup(file);
    JsonFileUtils.of().writeAtomic(file, out.join("\n"));
  }

  // 用户级自动纳管配置：`rules[].contract` 与示例里的同名字段。
  migrateWatch(mig: MigrationLog, file: string): void {
    const raw = JsonFileUtils.of().readJson<Record<string, unknown> | null>(file, null);
    if (!raw || typeof raw !== "object") return;

    let touched = false;
    const fix = (obj: Record<string, unknown>): void => {
      if (!("contract" in obj)) return;
      if (!("policy" in obj)) obj.policy = obj.contract;
      delete obj.contract;
      touched = true;
    };

    if (Array.isArray(raw.rules)) {
      for (const rule of raw.rules) {
        if (rule && typeof rule === "object") fix(rule as Record<string, unknown>);
      }
    }
    // `_示例` 是写给用户看的模板，字段名保持不变，用户直接复用后又会引入旧名。
    const example = raw["_示例"] ?? raw["_example"];
    if (example && typeof example === "object") fix(example as Record<string, unknown>);

    if (!touched) return;
    mig.note(`纳管配置 ${basename(file)}：字段 contract→policy`);
    if (mig.dryRun) return;
    mig.backup(file, `watch-${basename(file)}`);
    JsonFileUtils.of().writeJson(file, raw);
  }

  /**
   * 守卫文件后缀。
   *
   * 只改 `state.json` 指向的守卫文件：该文件是本任务实际在用的守卫，改名后路径要一起改。
   * 其他目录中的 `.contract.json` 不改动，上述文件可能被外部脚本按路径引用；读取层仍认旧后缀，
   * 遗漏的文件也不会导致任务根无法启动。
   */
  migratePolicyFile(mig: MigrationLog): void {
    const st = JsonFileUtils.of().readJson<Record<string, unknown> | null>(runtime.state(mig.root), null);
    const path = String(st?.policy_path ?? st?.contract_path ?? "").trim();
    if (!/\.contract\.json$/i.test(path) || !existsSync(path)) return;
    // 安装目录中的文件不属于本任务根：`state.json` 已改为置空引用，这里只跳过。
    if (/[\\/]node_modules[\\/]/.test(path)) return;
    const next = path.replace(/\.contract\.json$/i, ".policy.json");
    if (existsSync(next)) {
      mig.keep(`守卫文件 ${basename(next)} 已存在，保留 ${basename(path)} 未动`);
      return;
    }
    mig.backup(path, `policy-${basename(path)}`);
    if (mig.dryRun) return;
    renameSync(path, next);
    mig.note(`守卫文件：${basename(path)} 改名为 ${basename(next)}`);
  }

  // 任务根是否已经建过 `.capitalist`。无则无需迁移。
  supervisorDirExists(root: string): boolean {
    return existsSync(PathsModel.of().supervisorDir(root));
  }

  /**
   * 只迁 `state.json` 一份，供读取状态时静默回退使用。整套迁移（守卫文件改名、events、配置文件）是七步编排，
   * 在 `service/bootstrap/migrate`，规则 2 也不允许 Model 反过来调。读取路径上真正会受阻的只有一件：旧结构将守卫名
   * 写在 `contract` 里，`loadState` 读不到 `policy` 就当作无状态；其余步骤留给 `supervisor start` 与 `capitalist migrate`。
   * @returns 失败项；无旧字段或改写成功时为空数组。
   */
  migrateStateFile(root: string): string[] {
    const mig = new MigrationLog(root, false);
    try {
      this.migrateState(mig);
    } catch (err) {
      mig.fail("状态", err);
    }
    return mig.errors;
  }
}

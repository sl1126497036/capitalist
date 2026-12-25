// 权限模式：将模式名与旧判定名折算成三值判定，不读策略、不写入磁盘。
import type {ActionKind, Mode, Verdict} from "../../kernel/Types";


// 判定强度排序，用于取最严一档。
const SEVERITY: Record<Verdict, number> = {allow: 0, ask: 1, deny: 2};


// 既有守卫里的旧判定名，映射到三值形式。
const ALIASES: Record<string, Verdict> = {
  BLOCK: "deny",
  NEED_USER: "ask",
  WARN: "allow",
  PASS: "allow",
  PASS_WITH_WARN: "allow",
  justify: "ask",
};


interface ModeSpec {
  // 本模式允许的最宽判定。
  cap: Verdict;
  // false 表示不拦截任何动作；调用方仍需记录。
  enforce: boolean;
  desc: string;
}


/** 全部模式定义。键序即 {@link modeNames} 的返回顺序。 */
export const MODES: Record<Mode, ModeSpec> = {
  plan: {cap: "deny", enforce: true, desc: "只读：写入与删除一律拒绝，读取不受限制"},
  default: {cap: "allow", enforce: true, desc: "默认：红线按自身强度生效，越界需说明理由"},
  accept_edits: {cap: "allow", enforce: true, desc: "接受编辑：文件写入跳过申请，命令动作不变"},
  bypass: {
    cap: "allow",
    enforce: false,
    // 只停用模式层。红线在 `dispatch` 里先于任何模式生效，
    // bypass 不改变 BLOCK 的拦截结果。
    desc: "不拦截权限模式与本机边界，但仍记录；守卫红线照旧生效",
  },
};


// 未显式指定模式时使用的默认模式。
export const DEFAULT_MODE: Mode = "default";


/**
 * 工作进程可执行的命令。
 *
 * 只包含上报、查看与守卫补理由：`justify` 仅用于为已登记的守卫申请追加理由，没有批准权，
 * 也不授予关闭、派单、唤醒、切换模型等改变调度的能力。
 * 数组是唯一来源，判定由 {@link workerMayRun} 负责；拒绝文案仍由 API 层生成，不属于本模块。
 */
export const WORKER_COMMANDS: readonly string[] = [
  "report",
  "ask",
  "notify",
  "block",
  "say",
  "record",
  "ledger",
  "inbox",
  "status",
  "tasks",
  "brief",
  "gate",
  "local-check",
  // 仅用于为守卫申请补充理由，裁决仍在监工或用户；与预检命令归入同一组。
  "justify",
  // 只读：工作进程可查看本 lane 的历史摘要；--rebuild 由命令内拒绝。
  "history",
];


const WORKER_SET: ReadonlySet<string> = new Set(WORKER_COMMANDS);

export class PermissionRules {
  private static instance: PermissionRules | null = null;

  static of(): PermissionRules {
    return (PermissionRules.instance ??= new PermissionRules());
  }

  /**
   * 归一化模式名：转小写，`-` 换作 `_`。
   *
   * @returns 已知模式名；输入不是字符串或不是已知模式时返回 null。
   */
  normalizeMode(input: unknown): Mode | null {
    if (typeof input !== "string" || !input.trim()) return null;
    const m = input.trim().toLowerCase().replace(/-/g, "_");
    return Object.prototype.hasOwnProperty.call(MODES, m) ? (m as Mode) : null;
  }

  // 返回全部模式名（按 `MODES` 对象键序）。
  modeNames(): Mode[] {
    return Object.keys(MODES) as Mode[];
  }

  /**
   * 返回权限模式的中文说明。
   *
   * 入参非法或非已知模式时返回“未知模式：<原值>”。
   */
  describeMode(mode: unknown): string {
    const m = PermissionRules.of().normalizeMode(mode);
    return m ? MODES[m].desc : `未知模式：${String(mode)}`;
  }

  /**
   * 归一化判定名。
   *
   * 未知判定名按 `deny` 处理，而不是 `default`。
   *
   * `hasOwnProperty` 而非 `in`：原型链会让 `constructor` 或 `toString` 被误判为合法判定，
   * 后续比较的对象将是一个函数。
   */
  severity(action: unknown): Verdict {
    const raw = String(action ?? "").trim();
    const mapped = ALIASES[raw] ?? raw;
    return Object.prototype.hasOwnProperty.call(SEVERITY, mapped) ? (mapped as Verdict) : "deny";
  }

  /**
   * 将权限模式应用到规则判定上。
   *
   * 未知模式名判为 `deny`，不回退到 `default`：配置里的拼写错误应表现为动作被拒绝，
   * 而不是判定被静默放宽。
   *
   * @param kind 动作类型。`command` 类判定原样返回。
   */
  decide(mode: unknown, requested: unknown, kind: ActionKind = "command"): Verdict {
    const m = PermissionRules.of().normalizeMode(mode);
    if (m === null) return "deny";

    const spec = MODES[m];
    if (!spec.enforce) return "allow";

    const req = PermissionRules.of().severity(requested);
    if (kind === "command") return req;

    if (m === "plan") {
      return kind === "write" || kind === "delete" ? "deny" : req;
    }

    if (m === "accept_edits" && kind === "write" && req === "ask") return "allow";

    const cap = kind === "read" ? SEVERITY.allow : SEVERITY[spec.cap];
    return SEVERITY[req] >= cap ? req : spec.cap;
  }

  /**
   * 解析生效模式：命令行、环境变量、会话状态、守卫默认，依次取第一个合法值。
   *
   * 会话状态排在守卫之前：一次会话的显式选择比领域惯例更具体。
   */
  resolveMode(opts: {
    cli?: unknown;
    env?: unknown;
    session?: unknown;
    policy?: { mode?: string; default_mode?: string } | undefined;
  }): Mode {
    for (const candidate of [opts.cli, opts.env, opts.session]) {
      const m = PermissionRules.of().normalizeMode(candidate);
      if (m) return m;
    }
    return PermissionRules.of().normalizeMode(opts.policy?.mode ?? opts.policy?.default_mode) ?? DEFAULT_MODE;
  }

  // 该命令是否允许工作进程执行。空串与未知命令返回 false。
  workerMayRun(cmd: string): boolean {
    return WORKER_SET.has(String(cmd ?? "").trim());
  }

  // 白名单的只读清单，供拒绝文案直接列举，避免文案另维护一份会漂移的命令列表。
  workerCommands(): readonly string[] {
    return WORKER_COMMANDS;
  }
}

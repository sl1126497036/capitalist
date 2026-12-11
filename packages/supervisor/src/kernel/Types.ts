/** 与归档的 Python 实现共用的数据格式：两套实现读写同一个 `.capitalist/`，字段名一律 snake_case。
 *  改字段名属于协议变更——两侧同时改，且既有任务根仍要可读。 */

// 三值动作判定。多条规则同时命中时取更严的级别。
export type Verdict = "deny" | "ask" | "allow";

/**
 * 权限模式：`plan` 只读（写与删一律拒）、`default` 规则按自身强度生效、`accept_edits` 文件写入跳过 ask、
 * `bypass` 不拦本机改动但仍全部记录。模式只管本机状态的改动，不削弱红线。
 */
export type Mode = "plan" | "default" | "accept_edits" | "bypass";

// 动作类型。决定权限模式是否介入该动作。
export type ActionKind = "command" | "read" | "write" | "delete";

// 守卫里写的红线级别。旧名保留以兼容既有守卫。
export type RedlineLevel = "BLOCK" | "NEED_USER" | "WARN";

// 一次红线命中。`defer` 表示最终判定交给更专门的检查。
export interface RedlineHit {
  id: string;
  level: string;
  label: string;
  snippet: string;
  defer?: string;
  fix?: string;
}

/**
 * 红线预检结果。
 *
 * `rule_decision` 是规则本身给出的判定，`decision` 是套用当前权限模式后的最终值。
 * 两者均保留，调用方才能说明一次拒绝来自权限模式还是来自规则。
 */
export interface GateResult {
  decision: "PASS" | "PASS_WITH_WARN" | "NEED_USER" | "BLOCK";
  rule_decision?: "PASS" | "PASS_WITH_WARN" | "NEED_USER" | "BLOCK";
  mode?: Mode;
  tightened?: boolean;
  reason?: string;
  hits: RedlineHit[];
}

// 本机边界判定结果。`justify` 表示允许一次，同时要求登记理由。
export type LocalDecision = "allow" | "justify" | "deny" | "allow_outside";

// 一次本机边界命中。
export interface LocalHit {
  path: string;
  why: string;
  kind: string;
}

// 一条红线。
export interface Redline {
  id: string;
  level: RedlineLevel | string;
  label: string;
  pattern: string;
  ignore_case?: boolean;
  fix?: string;
  defer?: string;
  why?: string;
}

// 本机边界配置。`allow_roots` 为空表示只允许任务根内。
export interface LocalGuardConfig {
  allow_roots?: string[];
  sensitive_paths?: string[];
  sensitive_names?: string[];
  // 敏感文件名通配。与 `sensitive_names` 共用同一份 glob 匹配，`*` 匹配任意串。
  sensitive_globs?: string[];
  never_delete_outside_task_root?: boolean;
  justify_ttl_sec?: number;
  deny_message?: string;
  /**
   * 只读放行目录：各宿主技能目录（项目级、用户级、插件缓存）内的读取不按越界处理。
   *
   * 派单时已将技能文件的完整路径写入派单内容，工作进程按该路径读取属于执行派单本身，
   * 不应再等一次授权。默认开启；置 `false` 关闭，回到逐次申请。
   * 只对读生效：写入与删除仍按原规则申请或拒绝。
   */
  allow_read_skills?: boolean;
  // 只读白名单：额外放行的路径，前缀匹配。只对读生效，用于技能目录之外的固定资料。
  allow_read_paths?: string[];
}

/**
 * 守卫文件内容。只声明任务边界：禁止项、本机允许改动的位置、判据来源与权限模式。
 * 流程不在此声明，编排由任务树承担。未知键原样透传，守卫可扩展而不必改代码。
 */
export interface PolicyData {
  name: string;
  domain?: string;
  version?: number;
  description?: string;
  permission?: { mode?: string; default_mode?: string };
  redlines?: Redline[];
  redlines_note?: string;
  local_guard?: LocalGuardConfig;
  // 判据上下文：写清本领域的完成规则与禁止事项来源，判据排障与交接时引用。
  context?: string | Record<string, number>;
  env_notes?: { summary?: string; mistakes?: Mistake[] };

  [key: string]: unknown;
}

// 一条常见错误。
export interface Mistake {
  id: string;
  pattern: string;
  label: string;
  hint: string;
}

/**
 * 任务根状态。
 *
 * `policy_fallback` 标记该任务未指定领域守卫，使用通用守卫。该字段出现在每份简报里，
 * 用来显式展示“当前无领域判据”，避免误判为已有判据。
 */
export interface TaskState {
  version: number;
  target: string;
  // 守卫名。
  policy: string;
  policy_path: string;
  policy_fallback?: boolean;
  permission_mode?: Mode;
  /**
   * 写入代数。读改写用 rev 做冲突检测：写回时磁盘上的值已变，说明其他进程修改过 state；应重读后再改，避免覆盖其他进程的字段。
   */
  rev?: number;
  /**
   * 监工或用户指定的下一步动作。任务树里已有可执行节点时以节点为准。
   */
  next_action: string;
  blockers?: unknown[];
  created_at?: string;
  updated_at?: string;

  [key: string]: unknown;
}

// 一条记录。
export interface LedgerRecord {
  at: string;
  at_ts?: number;
  kind?: string;

  [key: string]: unknown;
}

// 折叠代归属：定义放在 kernel，model 的折叠记录、service 的折叠编排与 lane 命名都要引用；放在任一层都会让另一层反向依赖。
export type FoldKind = "worker_lane" | "supervisor_chat" | "brain_lane";

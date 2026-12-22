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
   * 派单时已将技能文件的完整路径写入派单内容，工作进程按该路径读取属于执行派单本身，
   * 不应再等一次授权。默认开启；置 `false` 关闭，恢复逐次申请。
   * 只对读生效：写入与删除仍按原规则申请或拒绝。
   */
  allow_read_skills?: boolean;
  // 只读白名单：额外放行的路径，前缀匹配。只对读生效，用于技能目录之外的固定资料。
  allow_read_paths?: string[];
}

/**
 * 搜索范围守卫配置。工作进程的递归搜索起点限定在任务根与 `allow_roots` 内；
 * 从文件系统根、盘符根、用户主目录或不可静态确认的变量起点发起的搜索转申请，
 * 宿主内置 Glob/Grep 命中时跳过监工模型裁决，直接转用户裁决。
 */
export interface SearchGuardConfig {
  enabled?: boolean;
  // 是否把用户主目录整体纳入管控，默认 true。
  block_home?: boolean;
  // 额外允许搜索的根目录；缺省回退 local_guard.allow_roots。
  allow_roots?: string[];
}

/**
 * 一次执行脚本的定位：`file` 是脚本文件，`package` 是 package.json 里的脚本，
 * `dir` 是编译源目录（`cargo run` 读取 `src`，`dotnet run` 读取项目）。
 * 三者都只是命令文本的解析结果，文件是否存在、能否读取由调用方判断。
 */
export interface ScriptTarget {
  kind: "file" | "package" | "dir";
  // 命令头，如 `python3`、`npm`。
  head: string;
  // 文件路径（相对或绝对）、包脚本名或源目录。
  name: string;
  // 解析基准目录。
  base: string;
  // 目录目标仅读取下列扩展名的文件；非目录目标不带该字段。
  exts?: readonly string[];
}

// 脚本规则的置信档：高置信按限定名或明确的文件系统语义识别，中置信须由接收者类型佐证。
export type ScriptConfidence = "high" | "medium";

// 规则对应的动作语义：删除目标、执行命令、破坏性 SQL。
export type ScriptKind = "delete" | "command" | "sql";

/**
 * 守卫里的脚本规则，字段固定，供 skill 按任务追加或放宽。
 * - `names` 是命中的调用形状：含分隔符的按限定名匹配（`shutil.rmtree`），
 * 不含分隔符的是短名，须配合 `receivers` 或 `langs` 才判定；
 * - `receivers` 是短名允许的接收者类型，只按同文件的类型标注核对；
 * - `langs` 限定规则生效的语言，为没有类型标注的语言单独提供限定；
 * - `softPattern` 命中后送审而非拒绝，用于测试库、构建产物等需确认的写法；
 * - `bare` 表示按无括号的调用定位，实参读取至行尾（Perl 的 `unlink "/etc/x"`）。
 * 置信档决定命中后的处置：目标可解析时直接判定，不可解析时进入审核，不决定是否拦截。
 */
export interface ScriptRule {
  id: string;
  kind: ScriptKind;
  confidence: ScriptConfidence;
  names?: string[];
  receivers?: string[];
  langs?: string[];
  bare?: boolean;
  pattern?: string;
  softPattern?: string;
  decision?: "deny";
}

// 脚本正文的一次命中。
export interface ScriptHit {
  // 脚本路径；包脚本记为 package.json。
  file: string;
  line: number;
  kind: ScriptKind;
  // 规则 id；正文按命令判定时用内建名（`CMD-REDLINE` / `CMD-DELETE`）。
  ruleId: string;
  confidence: ScriptConfidence;
  label: string;
  // 命中的调用名（空白已归一）。
  call: string;
  // 命中的表达式原文（截取 160 字），用于审核请求与拦截说明。
  expr: string;
  // 判定对象：目标路径、变量名、命令串或 SQL 片段。
  target: string;
  // `allow` 已判定放行；`deny` 目标可解析且越界；`review` 目标不可解析，交监工审核。
  decision: "allow" | "deny" | "review";
  // 批复绑定的形状：规则 + 调用名。
  shape: string;
  // 脚本内容哈希，批复按该哈希失效；正文不是任务根内的文件时为空串。
  hash: string;
  // 不可解析的原因；已得出结论时为空串。
  why: string;
  snippet: string;
}

// 一段脚本的判定结果：任一命中为拒绝即拒绝，否则有送审项即送审。
export interface ScriptScan {
  decision: "allow" | "deny" | "review";
  hits: ScriptHit[];
}

// 一条命令的脚本判定结果。`pass` 表示放行且不产生任何申请。
export interface ScriptVerdict {
  decision: "pass" | "deny" | "review";
  hits: ScriptHit[];
}

/**
 * 审核协议的配置。`offline` 固定为 `deny`：监工不在线时一律拒绝，放行等于失去监管，
 * 保留该字段只为在策略里显式记录该决定。
 */
export interface ScriptReviewConfig {
  enabled?: boolean;
  // 每任务可提交的审核条数，用尽后送审项一律按拒绝处理。
  max_per_task?: number;
  // 一条请求的答复时限，超时按拒绝处理。
  timeout_sec?: number;
  // 是否允许“本文件本形状”批复；关闭后只放行本次。
  allow_file_scope?: boolean;
  // 同一处命中的合并窗口：窗口内重复命中不再产生新请求。
  merge_window_sec?: number;
}

/**
 * 执行脚本的正文判定配置：只判定即将执行的脚本文件与包脚本，不改动命令文本的既有判定。
 * 目标可解析时直接判定，不可解析时按 {@link ScriptReviewConfig} 交监工审核。
 */
export interface ScriptGuardConfig {
  // 默认开启；显式置 false 才关闭。
  enabled?: boolean;
  // 单文件读取上限（字节）。超过上限按不可判定处理，避免将大文件加载进 hook。
  max_bytes?: number;
  // 免于判定的目录：不承载需要保护的数据。只认绝对路径，相对路径仍按任务根判定。
  allow_paths?: string[];
  review?: ScriptReviewConfig;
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
  search_guard?: SearchGuardConfig;
  script_guard?: ScriptGuardConfig;
  // 脚本正文的判定规则表，逐条声明调用形状与置信档。
  script_rules?: ScriptRule[];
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
 * `policy_fallback` 标记该任务未指定领域守卫，使用通用守卫。该字段出现在每份简报里，
 * 用于显式展示“当前无领域判据”，避免误判为已有判据。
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

/** hook 侧需要的业务取值：由组装根传入，适配层只声明“要什么”、不决定“从哪来”。
 *  换技能根来源只改 `src/WireHook.ts`；只声明形状，不 import 任何 Service 文件。 */
import type {Directive} from "../../model/dispatch/DirectivesModel";
import type {WatchRule} from "../../model/platform/AutowatchModel";

// 领取插话的定位参数：用于确定派单归属，匹配规则与上限由 Service 定。
export interface ClaimInput {
  shard: string;
  dispatchId: string;
  lineage?: string;
  workerId?: string;
  // 派单所属的会话键。不传时，带会话键的插话一律领不到。
  lane?: string;
  // 取走途径：`launch` 随派单启动带入，`hook` 执行中送达。
  via?: string;
  limit?: number;
  maxChars?: number;
}

export interface HookPorts {
  /**
   * 技能目录与插件缓存的只读白名单根。
   *
   * @param root 任务根。项目级技能目录据此拼接。
   * @returns 目录绝对路径；没有可放行的目录时返回空数组。
   */
  skillRoots(root: string): { skills: string[]; cache: string[] };

  /**
   * 领取待送达的插话。
   *
   * 投递层不能直接调 Service（适配层不引业务层），由组装根注入。
   *
   * @returns 已标记为送达的记录；没有可领的返回空数组。
   */
  claimDirectives(root: string, input: ClaimInput): Directive[];

  /**
   * 未纳管目录的自动纳管：命中用户级路径规则就建任务根。
   *
   * 建根要读守卫文件、写 `.capitalist/`，属 Service；适配层只决定“什么时候该试一次”。
   *
   * @returns 建成或已存在时的任务根；未命中或失败返回 null。
   */
  autoAdopt(cwd: string, rules: readonly WatchRule[], policyDirs: readonly string[]): string | null;

  /**
   * 插话正文追加的技能段：按技能名解析 SKILL.md 路径并拼好；解析与文案都属业务层，由组装根注入。
   *
   * @returns 以空行开头的追加段；名单为空返回空串。
   */
  skillSuffixOf(root: string, names: readonly string[]): string;
}

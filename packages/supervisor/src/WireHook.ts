/** 组装根：全仓唯一同时引用 Service 与 hook 编排的文件，适配层只声明端口形状（`agent/Ports.ts`），取值在此装配。
 *  不属于 api / service / model / kernel 任何一层，仅负责连线，因此放在 `src/` 顶层——这样“适配层不直接引业务层”才能在
 *  `src/adapter/agent/**` 无例外成立。 */

import {SkillsService} from "./service/SkillsService";
import {DirectivesService} from "./service/loop/DirectivesService";
import {AdoptService} from "./service/platform/AdoptService";
import {ChatPromptService} from "./service/board/chat/ChatPromptService";
import type {HookPorts} from "./adapter/agent/Ports";

const HOOK_PORTS: HookPorts = {
  // 统一包装为箭头函数后再交出：方法脱离实例会丢失 this；端口是跨层边界，不能假设实现不读取 this。
  skillRoots: (root) => SkillsService.of().skillAllowRoots(root),
  claimDirectives: (root, input) => DirectivesService.of().claimDirectives(root, input),
  autoAdopt: (cwd, rules, policyDirs) => AdoptService.of().autoAdopt(cwd, rules, policyDirs),
  // 文案与派单正文同源（`ChatPromptService.skillLineOf`），路径按任务根现场解析，记录里不存绝对路径。
  skillSuffixOf: (root, names) =>
    ChatPromptService.of().skillLineOf(
      names.map((name) => ({name, path: SkillsService.of().findSkill(root, name)?.path ?? ""})),
    ),
};

export {HOOK_PORTS};

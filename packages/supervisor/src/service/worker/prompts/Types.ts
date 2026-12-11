/**
 * 三个提示词入口共用的入参。
 *
 * 从 `WorkerHandle` 拆出：`buildPrompt` / `buildResumePrompt` / `buildRepairPrompt` 共用的四字段内联类型，字段与顺序不变。
 */

import type {Dispatch} from "../../../model/record/DispatchReadsModel";

export interface PromptInput {
  root: string;
  target: string;
  id: string;
  dispatch: Dispatch;
}

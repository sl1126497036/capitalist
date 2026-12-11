/**
 * 三个提示词入口共用的入参。
 *
 * 由 `WorkerHandle` 拆出的内联类型，供 `buildPrompt` / `buildResumePrompt` / `buildRepairPrompt` 共用；字段及其顺序保持不变。
 */

import type {Dispatch} from "../../../model/record/DispatchReadsModel";

export interface PromptInput {
  root: string;
  target: string;
  id: string;
  dispatch: Dispatch;
}

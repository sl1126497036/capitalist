/**
 * 结束规则的提示词入口。
 *
 * 正文只有一份，位于 `judge/closeOut`：工作进程与判定层共用，避免两边各写一套标准。
 */

import {JudgeCloseOutService} from "../../judge/JudgeCloseOutService";

export class CloseOutPromptService {
  private static instance: CloseOutPromptService | null = null;

  static of(): CloseOutPromptService {
    return (CloseOutPromptService.instance ??= new CloseOutPromptService());
  }

  // 结束规则正文在 `JudgeCloseOutService`，与监工判定层共用一份，避免两边出现两套标准；三个提示词入口均从本导出取用。
  buildCloseOutRules(heading?: string): string[] {
    return JudgeCloseOutService.of().closeOutRules(heading);
  }
}

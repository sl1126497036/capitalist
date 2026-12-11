/**
 * 文案标准：判断正文是否涉及用户可见文案，涉及则将记忆中保存的规范措辞追加到指令末尾。
 */

import {MemoryService} from "../context/MemoryService";
import {COPY_HINT_RE} from "./StallService";

export class CopyStandardService {
  private static instance: CopyStandardService | null = null;

  static of(): CopyStandardService {
    return (CopyStandardService.instance ??= new CopyStandardService());
  }

  involvesUserVisibleCopy(action: string): boolean {
    return COPY_HINT_RE.test(String(action ?? ""));
  }

  /**
   * 文案规范措辞存于 .capitalist/config/memory.json（识别词见 memory.ts 的 COPY_STANDARD_MARKER），仅在记忆中有规范措辞时追加。
   * 仅当正文涉及用户可见文案时追加；先剥离已有规范行，避免重派与二次拼装叠加。
   */
  withCopyStandard(root: string, action: string): string {
    const base = String(action ?? "")
      .split("\n")
      .filter((line) => !line.includes("【文案规范】"))
      .join("\n")
      .trimEnd();
    if (!base) return "";
    const standard = MemoryService.of().copyStandardNote(root).trim();
    if (!standard) return base;
    return CopyStandardService.of().involvesUserVisibleCopy(base) ? `${base}\n\n${standard}` : base;
  }
}

// 旧派单正文内联核对段的标记检测，以及建单时刻解析。
// 新版“动手前先核对现状”块由 GroundingPromptService 在提示词组装时临时生成，不写入记录正文。
// 本类只保留两件事：识别旧正文里已内联的旧版核对段以避免重复拼接；
// 把派单创建时刻解析成本机时区文本与 epoch 秒，供 GroundingPromptService 比较文件 mtime。

import {ClockUtils} from "../../kernel/util/ClockUtils";

// 旧版内联核对段标题；新组装块使用带区块序号的另一标题，据此区分旧正文与新块。
export const PREFLIGHT_MARKER = "【执行前先核对现状】";

export class PreflightService {
  private static instance: PreflightService | null = null;

  static of(): PreflightService {
    return (PreflightService.instance ??= new PreflightService());
  }

  // 派单创建时刻；读取失败或解析失败时返回 null，块内不写具体时刻。
  // `text` 是本机时区的完整时刻，提示文案和比较命令使用同一字符串，避免同一段出现两种时区。
  preflightAtOf(d: { at?: string } | null | undefined): { text: string; epoch: number } | null {
    const raw = String(d?.at ?? "").trim();
    if (!raw) return null;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return null;
    const text = ClockUtils.dateTimeOf(ms);
    if (!text) return null;
    return {text, epoch: Math.floor(ms / 1000)};
  }

  // 旧派单正文是否已内联旧版核对段；命中时首次与续跑提示词都不再拼新版 Grounding 块。
  hasPreflight(text: string): boolean {
    return String(text ?? "").includes(PREFLIGHT_MARKER);
  }
}

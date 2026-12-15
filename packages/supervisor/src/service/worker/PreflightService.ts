import {ClockUtils} from "../../kernel/util/ClockUtils";

/**
 * 执行前核对现状的附加块：随派单下发，附建单时刻供工作进程与目标文件 mtime 比较。
 *
 * 追加在提示词组装层，不写入记录正文，未执行的旧派单同样附带本块。
 */

// 段标题；提示词组装据此判断是否已附带。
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

  // 生成附加块正文；`at` 可用时写入建单时刻供 mtime 比较，否则只保留通用条款。
  buildPreflightBlock(d: { at?: string } | null | undefined): string[] {
    const at = PreflightService.of().preflightAtOf(d);
    return [
      `${PREFLIGHT_MARKER}本派单正文是派单创建时的快照，先核对本派单作用对象的现状：`,
      "  · 先读本派单要改的文件，确认代码现状与派单描述是否一致。",
      "  · 派单要求的事情若已实现，不重做：在结束报告里指出实现位置（文件 + 行号）与差异。",
      "  · 只完成一半的，补齐缺少的部分，不整体重做。",
      "  · 本派单要求若与已验收的做法相反（要恢复一项已被撤销的改动），先读 `.capitalist/ledger/tasks.jsonl` 里",
      "    同一会话已结束任务的 `note`（记的是当时上报或结束时的说明，不等同于裁决结论），按本派单最新要求做，",
      "    并在结束报告里写明推翻了哪一条，不留两套实现。",
      at
        ? `  · 目标文件的修改时间（mtime）晚于本派单创建时刻 ${at.text} 时，按最新内容处理，不按旧快照覆盖。`
        : "  · 目标文件在本派单创建之后有改动时，按最新内容处理，不按旧快照覆盖。",
      ...(at
        ? [
          `    核对方法：如果环境提供 GNU coreutils，可比较 \`stat -c %Y <文件>\` 与 \`date -d "${at.text}" +%s\`；前者更大，表示文件在本派单创建后被修改。其他平台使用等价命令比较。`,
        ]
        : []),
    ];
  }

  // 提示词与派单输出是否已附带本块。
  hasPreflight(text: string): boolean {
    return String(text ?? "").includes(PREFLIGHT_MARKER);
  }

  // 幂等：已附带本块时原样返回，不重复追加。
  attachPreflight(text: string, d: { at?: string } | null | undefined): string {
    const base = String(text ?? "").trimEnd();
    if (!base) return base;
    if (PreflightService.of().hasPreflight(base)) return base;
    return `${base}\n\n${PreflightService.of().buildPreflightBlock(d).join("\n")}`;
  }
}

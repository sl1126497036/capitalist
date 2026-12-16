/**
 * 诊断 / 修复提示词：与业务单分两套，两者职责几乎不重叠，混写会使模型无法兼顾。
 */

import {TailPromptService} from "./TailPromptService";
import {AcceptPromptService} from "./AcceptPromptService";
import {CloseOutPromptService} from "./CloseOutPromptService";
import {GroundingPromptService} from "./GroundingPromptService";
import type {PromptInput} from "./Types";

export class RepairPromptService {
  private static instance: RepairPromptService | null = null;

  static of(): RepairPromptService {
    return (RepairPromptService.instance ??= new RepairPromptService());
  }

  /**
   * 诊断 / 修复进程的派单说明，与业务单分两套提示词：两者职责几乎不重叠，混写会使模型无法兼顾。
   */
  buildRepairPrompt(opts: PromptInput, role: "fix" | "diagnose"): string {
    const d = opts.dispatch;
    const readonly = role === "diagnose";
    // 卡点只取正文：`action` 尾部可能附有业务单的追加段，原样并入【一、卡点】会将卡点变成一整段需求，因此尾部单独列出并注明来源。
    const rawAction = String(d.action ?? "");
    const tailText = TailPromptService.of().actionTail(rawAction);
    const baseAction = (tailText ? rawAction.slice(0, rawAction.length - tailText.length) : rawAction).trim();
    const extra = tailText.trim();
    // 块序随角色变化：诊断进程只读，无“核对现状”一步，后续序号整体前移一位，由变量计算。
    const CN = ["一", "二", "三", "四", "五", "六", "七", "八"];
    // “怎么查”的序号：诊断=3、修复=4。
    const n = readonly ? 3 : 4;
    // 与业务单同一套块序：卡点 -> 只做一件事 -> 核对现状 -> 怎么查 -> 边界 -> 算做完 -> 收尾。
    return [
      `你是${readonly ? "诊断进程" : "修复进程"}，不是业务执行进程。`,
      `任务根：${opts.root}`,
      ``,
      `【一、卡点】`,
      baseAction || "（本派单未留下卡点描述；按下面“只做一件事”的范围自行定位。）",
      ...(extra
        ? [
          "",
          "  以下内容为业务单后来的追加要求，一并作为卡点的上下文（不是新任务）：",
          // 缩进两格：追加段自带的【用户插话】【上一轮卡点】标题与顶层区块同级，不缩进会被读成新的一节。
          ...extra.split("\n").map((l) => (l.trim() ? `  ${l}` : l)),
        ]
        : []),
      ``,
      `【二、这个派单只做一件事】`,
      readonly
        ? "查明卡点：停滞的步骤、原因与对应证据。给出结论与修复建议。不修改任何对象。"
        : "查明卡点并修复：先定位根因，再修改对应对象，再验证。",
      ``,
      // 修复派单也要先核对现状：卡点描述可能已过时，根因或许已被其他修改一并修复。
      ...(readonly ? [] : [...GroundingPromptService.of().buildGroundingBlock(d, "【三、动手前先核对现状】"), ``]),
      `【${readonly ? "三" : "四"}、怎么查】`,
      // 修复派单只读本派单的说明与日志，全局文件按本派单 id 取相关行，避免读到其他派单的内容而带偏结论。
      `  1. 先看事实，不推断。派单说明：.capitalist/workers/${opts.id}/brief.md；工作进程日志：.capitalist/workers/${opts.id}/output.log。`,
      `     全局文件（.capitalist/runtime/state.json、.capitalist/runtime/supervisor.json、.capitalist/ledger/events.jsonl）只按本派单 id（${d.id}）取相关行；`,
      `     不要读 .capitalist/ledger/tasks.jsonl、.capitalist/inbox/*.jsonl 里其他派单的记录，也不要读其他工作进程的日志与会话。`,
      `  2. 再看实际执行路径：代码项目沿运行时生效的那条链路，不依据注释中的设计（注释可能已过期）。其他项目按实际执行路径复现。`,
      `  3. 可复现的问题应复现一次（执行对应命令、脚本或流程），并保留真实输出；复现前须评估其可能影响，存在负面影响时先申报。`,
      `  4. 根因须能解释问题的必然性；只描述现象不算根因。`,
      ``,
      `【${CN[n]}、边界】`,
      `  1. 不执行 capitalist adopt / capitalist supervise，也不手动修改 .capitalist/ 下的记录；`,
      `     记录只按本派单 id 取本派单的行，其他派单不读。`,
      `  2. 不擅自重启服务、重新运行既有流程；需要时申报，或按派单指令执行。`,
      readonly
        ? "  3. 只读：文件、配置、记录均不修改。"
        : "  3. 可以修改，但仅限与本卡点直接相关的部分；不连带重构，不处理其他派单的任务。",
      ``,
      // 修复派单同样按业务派单的结束规则验收：证据是修改点，以及与卡点直接相关的复现或核对结果。
      ...AcceptPromptService.of().buildDispatchAcceptBlock(d),
      ...CloseOutPromptService.of().buildCloseOutRules(`【${CN[n + 1]}、怎么算做完】`),
      ``,
      `【${CN[n + 2]}、收尾】`,
      `  ${readonly ? "查清后" : "修完并验证后"}：capitalist report ${d.id} done --note "<${readonly ? "根因" : "修改了什么"}>" --evidence "<${readonly ? "支持这个根因的证据" : "核对了什么、结果如何"}>"`,
      `排查受阻：capitalist report ${d.id} failed --note "<已排除的项、尚缺的项>"`,
      `  需人工裁决：capitalist ask "<问题>" 后停止操作。`,
    ].join("\n");
  }
}

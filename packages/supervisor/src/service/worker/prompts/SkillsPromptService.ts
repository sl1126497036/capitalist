/**
 * 技能段：只附派单正文点名的技能的完整路径。
 *
 * 技能清单的扫描见 `../skills`：看板下拉与工作进程共用同一份，避免两处规则不一致。
 */

import {SkillsService} from "../../SkillsService";

export class SkillsPromptService {
  private static instance: SkillsPromptService | null = null;

  static of(): SkillsPromptService {
    return (SkillsPromptService.instance ??= new SkillsPromptService());
  }

  /**
   * 派单正文是否点名该技能。
   *
   * 按整词匹配，避免正文里的常见短词与目录名冲突；名称过短的一律排除，防止短词误命中。
   */
  mentionsSkill(text: string, name: string): boolean {
    if (name.length < 4) return false;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`).test(text);
  }

  /**
   * 技能块：只附派单正文点名的技能（用户指定）的完整路径，供工作进程需要时自取。
   *
   * 监工已将本派单涉及的技能重点整理进派单描述；正文未点名的技能一律不出现，更不列全量清单。
   * 本段只提供路径：重点在描述里，工作进程需要更多细节时按路径读完整 SKILL.md。
   */
  buildSkillsBlock(root: string, actionText: string): string[] {
    const skills = SkillsService.of().listSkills(root);
    if (skills.length === 0) return [];
    /*
     * 正文已经写出路径的技能不再列一次：用户选定技能随正文下发的技能行带绝对路径，
     * 重复列出已在正文中给出路径的技能属于冗余；只补充正文点名却缺少路径的情形。
     */
    const named = skills.filter(
      (s) => SkillsPromptService.of().mentionsSkill(actionText, s.name) && !actionText.includes(s.path),
    );
    if (named.length === 0) return [];
    const lines = [
      "【本派单技能】",
      "  所需完整内容按以下路径获取（要点已在派单描述中）：",
    ];
    for (const s of named) {
      lines.push(`  · ${s.name} — ${s.path}`);
    }
    lines.push("");
    return lines;
  }
}

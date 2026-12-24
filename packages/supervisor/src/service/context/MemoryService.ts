/**
 * 记忆的拼装与渲染：将条目转换为提示词约束、派单正文区块与会话列表行。
 * 条目本身由 MemoryModel 读写，此处仅处理筛选与文案。
 */

import {ClockUtils} from "../../kernel/util/ClockUtils";
import {
  COPY_STANDARD_MARKER,
  LIMITS,
  MEMORY_SECTION_HEADS,
  MemoryModel,
  type MemoryEntry
} from "../../model/record/MemoryModel";

export class MemoryService {
  private static instance: MemoryService | null = null;

  static of(): MemoryService {
    return (MemoryService.instance ??= new MemoryService());
  }

  isCopyStandardEntry(e: MemoryEntry): boolean {
    return e.note.includes(COPY_STANDARD_MARKER) || e.keys.includes(COPY_STANDARD_MARKER);
  }

  /**
   * 选取提示词中的记忆条目：
   * - 习惯属于长期约束，先选与当前文本关键词相关的条目，再用最近更新的习惯补齐数量；
   * - 卡点只选关键词命中的条目，避免历史故障干扰无关任务。
   * 文案规范由 CopyStandardService 按场景追加，不在这里返回。
   */
  promptEntries(root: string, text: string): MemoryEntry[] {
    const model = MemoryModel.of();
    const relevant = model.memoriesFor(root, text);
    const usableHabit = (e: MemoryEntry): boolean => e.kind === "habit" && !this.isCopyStandardEntry(e);
    const habits = [
      ...relevant.filter(usableHabit),
      ...model.recentHabits(root).filter(usableHabit),
    ];
    const habitIds = new Set<string>();
    const habitList: MemoryEntry[] = [];
    for (const e of habits) {
      if (habitIds.has(e.id)) continue;
      habitIds.add(e.id);
      habitList.push(e);
      if (habitList.length >= LIMITS.habitPromptMax) break;
    }
    const blockers = relevant
      .filter((e) => e.kind !== "habit" && !this.isCopyStandardEntry(e))
      .slice(0, LIMITS.blockerPromptMax);
    return [...habitList, ...blockers];
  }

  // 获取记忆中首条文案规范措辞；未配置返回空串。
  copyStandardNote(root: string): string {
    const hit = MemoryModel.of().loadMemories(root).find((e) => this.isCopyStandardEntry(e));
    return hit ? hit.note : "";
  }

  // 去掉正文末尾的标点与空白；条目正文常自带句号，直接拼接会出现“。。”。
  private trimNoteTail(note: string): string {
    return String(note ?? "").replace(/[\s。．.！!？?；;，,、]+$/u, "");
  }

  // 将记忆渲染成约束段落；跳过文案规范条目，避免重复注入。
  renderMemoryConstraints(entries: readonly MemoryEntry[]): string {
    const usable = entries.filter((e) => !this.isCopyStandardEntry(e));
    if (!usable.length) return "";
    const lines = usable
      .slice(0, LIMITS.memoryRenderMax)
      .map((e) => {
        const n = e.count > 1 ? `（已发生 ${e.count} 次，最近 ${ClockUtils.dateTimeOf(e.last_at).slice(0, 10)}）` : "";
        /*
         * 两类条目性质不同：习惯与环境是既有事实，据此执行；卡点记录要求先核对是否仍成立，
         * 避免在同一处重复失败。
         */
        const tag = e.kind === "habit" ? "【用户习惯与运行环境】" : "【项目卡点】";
        const how =
          e.kind === "habit"
            ? "按该约束执行"
            : "相关时先核对问题是否仍存在；若仍存在，不要重复尝试，并写明原因";
        return `- ${tag}${this.trimNoteTail(e.note)}${n}。${how}。`;
      });
    return ["【项目记忆（用户习惯、运行环境与项目卡点，按约束执行）】", ...lines].join("\n");
  }

  // 正文中最早出现的记忆区块位置；无则返回 -1。
  private memorySectionAt(text: string): number {
    let at = -1;
    for (const head of MEMORY_SECTION_HEADS) {
      const i = text.indexOf(head);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    return at;
  }

  withLessons(root: string, action: string): string {
    const base = String(action || "");
    if (!base.trim()) return base;
    const cut = this.memorySectionAt(base);
    const stripped = cut >= 0 ? base.slice(0, cut).replace(/\s+$/, "") : base;
    const relevant = this.promptEntries(root, stripped);
    const block = this.renderMemoryConstraints(relevant);
    return block ? `${stripped}\n\n${block}` : stripped;
  }

  // 回复提示词用的记忆行。
  memoryLines(root: string, text: string): string[] {
    const block = this.renderMemoryConstraints(this.promptEntries(root, text));
    return block ? block.split("\n") : [];
  }
}

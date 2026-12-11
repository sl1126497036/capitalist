import {TaskRecordState, TasksModel, MergeGroup, TASK_STATE, TaskItem} from "../record/TasksModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {inbox, ledger as ledgerLoc} from "../record/PathLayoutModel";
import {IdMapModel} from "../record/IdMapModel";
import {IdLockModel} from "../record/IdLockModel";
import type {Dispatch} from "../record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../record/DispatchStatusModel";

interface DispatchReserve {
  id?: string;
  taskNo?: number;
  seq?: number;
  at?: string;
}

const STATE_RANK: Record<TaskRecordState, number> = {
  void: 0,
  pending: 1,
  failed: 2,
  dispatched: 3,
  submitted: 4,
  accepted: 5,
};

export class TaskMergeRules {
  private static instance: TaskMergeRules | null = null;

  static of(): TaskMergeRules {
    return (TaskMergeRules.instance ??= new TaskMergeRules());
  }

  // 两段文本是否描述同一件事（0~1，字符二元组 Jaccard）。
  titleSimilarity(a: string, b: string): number {
    return this.similarity(this.normTitle(a), this.normTitle(b));
  }

  // 规划同义归并（只计算不修改）。
  planMerges(root: string, threshold = 0.62): MergeGroup[] {
    const rows = TasksModel.of().readTasks(root).filter((t) => t.state !== TASK_STATE.void && t.state !== TASK_STATE.accepted);
    const used = new Set<string>();
    const groups: MergeGroup[] = [];

    for (const base of rows) {
      if (used.has(base.id)) continue;
      const nb = this.normTitle(base.title) || this.normTitle(String(base.detail ?? ""));
      const same: TaskItem[] = [base];
      for (const other of rows) {
        if (other.id === base.id || used.has(other.id)) continue;
        const no = this.normTitle(other.title) || this.normTitle(String(other.detail ?? ""));
        const sameShard = Boolean(base.shard && other.shard && base.shard === other.shard);
        if (sameShard || this.similarity(nb, no) >= threshold) same.push(other);
      }
      if (same.length <= 1) continue;
      // 代表项：进展最多的一条；并列时保留最早的一条（先提出的是原始需求）。
      const keep = same
        .slice()
        .sort((a, b) => {
          const d = (STATE_RANK[b.state] ?? 0) - (STATE_RANK[a.state] ?? 0);
          return d !== 0 ? d : String(a.created_at).localeCompare(String(b.created_at));
        })[0] as TaskItem;
      const drop = same.filter((t) => t.id !== keep.id).map((t) => t.id);
      for (const t of same) used.add(t.id);
      groups.push({keep: keep.id, drop, title: keep.title});
    }
    return groups;
  }


  private similarity(a: string, b: string): number {
    if (!a || !b) return 0;
    if (a === b) return 1;
    // 一方完整包含另一方（且足够长）：这是“同一件事的详写与略写”，直接判定为同义。
    const [shortOne, longOne] = a.length <= b.length ? [a, b] : [b, a];
    if (shortOne.length >= 8 && longOne.includes(shortOne)) return 0.95;
    const A = this.bigrams(a);
    const B = this.bigrams(b);
    if (A.size === 0 || B.size === 0) return 0;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter += 1;
    return inter / (A.size + B.size - inter);
  }


  /**
   * 标题规范化：只保留中英文与数字。
   *
   * 用户对同一件事会用不同说法反复追加（“把 X 改一下”“X 还是要改”“X 改了吗”），
   * 区别常常只在标点、空格、语气词。规范化后这些噪声不参与比较，剩下的才是“所说的
   * 是否为同一件事”。
   */
  private normTitle(s: string): string {
    return String(s ?? "")
      .toLowerCase()
      .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, "")
      .slice(0, 200);
  }


  // 字符二元组集合，用于计算 Jaccard 相似度（中文按字切分，不需要分词器）。
  private bigrams(s: string): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i + 2 <= s.length; i += 1) out.add(s.slice(i, i + 2));
    if (s.length === 1) out.add(s);
    return out;
  }
}

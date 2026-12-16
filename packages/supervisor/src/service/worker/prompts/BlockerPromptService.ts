/**
 * 卡点段：上一轮中断的原因与本次须避开的路径。
 *
 * 素材取自记录（失败自报、判定理由、上报/审阅记录），统一由 {@link buildSkipBlocker} 生成，重派建单与派发提示词共用。
 */

import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {TextUtils} from "../../../kernel/util/TextUtils";


/**
 * 重派与继续运行共用的卡点段：旧正文原样重发，仅在末尾追加一条不超过 {@link LIMITS.blockerMaxChars} 字的短消息。
 * 两处入口共用同一生成函数，规则一致。
 */

/**
 * 本文件的阈值。调整参数只需修改此处。
 * `blockerMaxChars` 随提示词段迁移至本文件，取值不变。
 */
export const LIMITS = Object.freeze({
  // 追加段字数上限。
  blockerMaxChars: 300,
});


export const BLOCKER_MARKER = "【上一轮卡点，不是新要求，无需重做】";


// 上一轮遗留的记录。三个字段分别来自失败自报、判定理由、上报/审阅记录。
export interface BlockerInfo {
  // 派单自报的失败原因（`capitalist report … failed --note`）。
  note?: string;
  // 监工对该链是否可以重试的判断理由（`retry_why`）。
  retry_why?: string;
  // 上报或审阅留下的记录（`review_note`）。
  review_note?: string;
}

export class BlockerPromptService {
  private static instance: BlockerPromptService | null = null;

  static of(): BlockerPromptService {
    return (BlockerPromptService.instance ??= new BlockerPromptService());
  }

  /**
   * 将记录中的一条派单压缩为卡点素材。
   * 取不到原因时返回空对象，由 {@link buildSkipBlocker} 写成“上一轮未记录失败原因”，让工作进程先复现再开始修改。
   */
  blockerInfoOf(d: Partial<Dispatch> | undefined | null): BlockerInfo {
    if (!d) return {};
    return {
      note: TextUtils.oneLine(d.note, 400),
      retry_why: TextUtils.oneLine(d.retry_why, 400),
      review_note: TextUtils.oneLine(d.review_note, 400),
    };
  }

  /**
   * 取同一任务中一条失败派单的卡点素材；无更早的失败派单时返回 null。
   *
   * 只在本任务内查找：先按派生链，重派建单变更 `lineage` 时回退到按任务号前缀。
   * 不按分片匹配——分片会跨任务共用，其他任务的失败原因不应出现在本任务的提示词里。
   */
  findPreviousBlocker(
    root: string,
    cur: { id?: string | undefined; lineage?: string | undefined },
  ): BlockerInfo | null {
    const chain = PrerequisitesRules.of()
      .lineageOf({id: cur.id ?? "", lineage: cur.lineage})
      .trim();
    const taskNo = /^\d+/.exec(chain)?.[0] ?? "";
    let hit: Dispatch | undefined;
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (cur.id && d.id === cur.id) continue;
      if (d.status !== DISPATCH_STATUS.failed) continue;
      const sameChain = chain !== "" && PrerequisitesRules.of().lineageOf(d) === chain;
      const sameTask = taskNo !== "" && String(d.id ?? "").startsWith(`${taskNo}-`);
      if (!sameChain && !sameTask) continue;
      hit = d;
    }
    return hit ? BlockerPromptService.of().blockerInfoOf(hit) : null;
  }

  // 是否留有可用的卡点素材。无素材时不应拼接卡点段：继续运行会将“无卡点”误写成“未记录失败原因”。
  hasBlockerInfo(info?: BlockerInfo | null): boolean {
    return [info?.note, info?.retry_why, info?.review_note].some((x) => String(x ?? "").trim() !== "");
  }

  // 卡点段正文（不含标题）；标题与段落渲染由 `appendSection` 统一负责，正文只写上一轮中断的原因与本次须避开的路径。
  blockerLines(info?: BlockerInfo | null): string[] {
    const parts = [info?.retry_why, info?.note, info?.review_note]
      .map((x) => String(x ?? "").trim())
      .filter(Boolean);
    if (parts.length === 0) {
      return ["上一轮未记录失败原因。须先行复现，确认卡点位置后再修改；避免重复上一轮做法；已完成的产出物不重做。"];
    }
    const lead = "上一轮中止于：";
    const how = "不重复上一轮的路径：卡点仍在时改用其他可行路径；卡点已解除时从上次进度继续；已完成的产出物不重做。";
    const budget = Math.max(
      24,
      LIMITS.blockerMaxChars - BLOCKER_MARKER.length - 1 - lead.length - how.length - 1,
    );
    return [`${lead}${TextUtils.oneLine(parts.join("；"), budget)}`, how];
  }

  // 卡点段生成（标题 + 正文）。重派建单与派发提示词共用同一构造入口。
  buildSkipBlocker(info?: BlockerInfo | null): string {
    return `${BLOCKER_MARKER}\n${BlockerPromptService.of().blockerLines(info).join("\n")}`;
  }

  /**
   * 派单上填写的卡点段（`retry_context` 字段，见 core/record/supervisor.ts 的字段说明），派发时由提示词拼接，不写入 action。
   * 写入 action 会改动会话指纹（`sessionLane` 按 action 计算），使重派更换会话、丢失上下文；取不到返回空串。
   */
  retryContextOf(d: Partial<Dispatch> | null | undefined): string {
    return String((d as { retry_context?: string } | null)?.retry_context ?? "").trim();
  }
}

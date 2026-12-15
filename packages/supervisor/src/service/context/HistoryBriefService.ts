/** 提示词的历史段：将最近若干代摘要按预算渲染为可直接拼接进提示词的文本。
 *  三处预算不同（工作进程 1200 字、监工简报 1500 字、判定脑 800 字），超预算按顺序裁剪并在末尾注明完整摘要位置；
 *  无法获取摘要时返回空串，调用方据此不输出该段。 */

import {ClockUtils} from "../../kernel/util/ClockUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import {DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {SECTION_ORDER, type FoldItemType, type Row, FoldModel} from "../../model/record/FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {FoldQueryModel} from "../../model/record/FoldQueryModel";
import {LanesModel} from "../../model/record/LanesModel";
import {reload as reloadLoc} from "../../model/record/PathLayoutModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";


// ---------- 渲染 ----------

const BRIEF_LABEL: Record<FoldItemType, string> = {
  decision: "结论",
  requirement: "需求",
  blocker: "卡点",
  artifact: "产出物",
  failure: "失败",
  open: "未完成",
};

export class HistoryBriefService {
  private static instance: HistoryBriefService | null = null;

  static of(): HistoryBriefService {
    return (HistoryBriefService.instance ??= new HistoryBriefService());
  }

  /**
   * 单代摘要的条目行：按分节顺序渲染，每节最多 4 条。
   *
   * 历史提示词和看板压缩留痕共用这套渲染逻辑，摘要分段与措辞保持一致。
   */
  genLines(rec: { items: Array<{ type: FoldItemType; text: string }> }): string[] {
    const lines: string[] = [];
    for (const s of SECTION_ORDER) {
      const list = rec.items.filter((i) => i.type === s.type);
      for (const i of list.slice(0, 4)) lines.push(`- ${BRIEF_LABEL[i.type]}：${TextUtils.oneLine(i.text, 120)}`);
    }
    return lines;
  }

  /**
   * 按预算渲染本 lane 最近若干代摘要，供提示词注入。
   *
   * 只读本 lane；无法获取时返回空串（调用方据此不输出该段）。超出预算时按 7.4 的顺序裁剪，
   * 末尾注明完整摘要的位置。
   */
  historyBrief(root: string, lane: string, budgetChars: number, maxGens = 3): string {
    const budget = Math.max(0, Math.floor(Number(budgetChars) || 0));
    if (budget === 0 || !LaneUtils.isHistoryLane(lane)) return "";
    const rows = FoldQueryModel.of().listFolds(root, {
      lane,
      limit: Math.max(1, maxGens)
    }).filter((r) => !FoldModel.of().isTombstone(r));
    if (rows.length === 0) return "";

    const blocks: string[] = [];
    for (const row of rows) {
      const rec = FoldModel.of().readFoldRecord(root, row.lane, row.gen, false);
      if (!rec) continue;
      const lines: string[] = [`第 ${rec.gen} 代（${ClockUtils.dateTimeOf(rec.at).slice(0, 16)}，${rec.cause}）`];
      for (const line of this.genLines(rec)) lines.push(line);
      blocks.push(lines.join("\n"));
    }
    if (blocks.length === 0) return "";

    const footer = "（已截断，完整摘要在 .capitalist/history/）";
    let out = "";
    for (const block of blocks) {
      const next = out ? `${out}\n${block}` : block;
      if (next.length > budget) {
        const room = budget - (out ? out.length + 1 : 0) - footer.length;
        if (room > 40) out = `${out ? `${out}\n` : ""}${block.slice(0, room)}${footer}`;
        return out.slice(0, budget);
      }
      out = next;
    }
    return out;
  }

  /**
   * 工作进程提示词的历史段：只读本 lane，返回可直接拼接进提示词的行。
   *
   * @param budgetChars 本段总预算（含标题与说明行）。
   */
  workerHistoryLines(root: string, lane: string, budgetChars = 1200): string[] {
    const title = "【历史结论】";
    const note = "以下为历史摘要，现状以记录与任务根为准。";
    const room = Math.floor(Number(budgetChars) || 0) - title.length - note.length - 2;
    if (room <= 40) return [];
    const body = HistoryBriefService.of().historyBrief(root, lane, room, 3);
    return body ? [title, note, body] : [];
  }

  /**
   * 判定脑首轮的历史段：在给定预算内返回结论行。
   *
   * @param budgetChars 本段总预算（含说明行）。
   */
  brainHistoryCarry(root: string, lane: string, budgetChars = 800): string[] {
    const note = "以下为历史摘要，现状以记录与任务根为准。";
    const room = Math.floor(Number(budgetChars) || 0) - note.length - 1;
    if (room <= 40) return [];
    const body = HistoryBriefService.of().historyBrief(root, lane, room, 3);
    return body ? [note, body] : [];
  }

  /**
   * 监工简报的历史段：本 lane 最近 3 代摘要 + 各活跃 lane 的未完成项（仅取派单字段）。
   *
   * 返回空串表示无可注入内容；标题固定为“## 历史结论”。
   */
  supervisorHistoryBrief(root: string, budgetChars = 1500): string {
    const budget = Math.max(0, Math.floor(Number(budgetChars) || 0));
    if (budget === 0) return "";
    let lane = "";
    try {
      const st = LanesModel.of().readJsonFresh<{ workspace?: string } | null>(reloadLoc.session(root), null);
      const ws = String(st?.workspace ?? "");
      if (ws) lane = `capitalist-chat-w${ws}`;
    } catch {
      // 无监工会话记录：仅输出未完成项
    }

    const title = "## 历史结论";
    const note = "以下为历史摘要，现状以记录与任务根为准。";
    const lines: string[] = [];
    let used = title.length + 1 + note.length + 1;

    if (lane) {
      const room = budget - used;
      const body = room > 60 ? HistoryBriefService.of().historyBrief(root, lane, room, 3) : "";
      if (body) {
        lines.push(note, body);
        used += body.length + 1;
      }
    }

    // 跨 lane 仅取派单字段：未结束的派单为何、处于何种状态，不取其他 lane 的摘要正文。
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      const status = String(d.status ?? "");
      if (!DispatchStatusModel.of().isSettled(status) && !DispatchStatusModel.of().isFailed(status)) {
        const line = `- 未完成：${String(d.id ?? "")} ${TextUtils.oneLine(String((d as unknown as Row).title ?? ""), 40)}（${status || "未知"}）`;
        if (used + line.length + 1 > budget) break;
        lines.push(line);
        used += line.length + 1;
      }
    }

    if (lines.length === 0) return "";
    return [title, ...lines].join("\n").slice(0, budget);
  }
}

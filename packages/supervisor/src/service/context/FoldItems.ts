/** 折叠条目的收集与裁剪：将派单、回报、直发消息、事件压缩为同一批条目，再按字数与条数上限收缩。纯计算，不读取磁盘。 */

import {TextUtils} from "../../kernel/util/TextUtils";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {
  LIMITS,
  FOLD_VERSION,
  type FoldIndexRow,
  type FoldItem,
  type FoldItemType,
  type FoldKind,
  type FoldRecord,
  type FoldRef,
  type FoldResult,
  type IndexState,
  type Row,
  type SourceEnv,
  FoldModel
} from "../../model/record/FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import type {Dispatch} from "../../model/record/DispatchReadsModel";

// 条目类型的取舍顺序：越靠前越重要，压缩时先丢弃后面的。
const TYPE_RANK: Record<FoldItemType, number> = {
  decision: 0,
  open: 1,
  requirement: 2,
  blocker: 3,
  artifact: 4,
  failure: 5,
};

export class FoldItems {
  private static instance: FoldItems | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): FoldItems {
    return (FoldItems.instance ??= new FoldItems());
  }

  // 申报中表示“停滞/受阻/风险”的类别。
  private static readonly BLOCKER_KINDS = new Set(["stuck", "blocked", "blocker", "risk", "quality", "question", "interrupted"]);

  within(at: string, from: string, to: string): boolean {
    if (!at) return true;
    return at >= from && at <= to;
  }

  // ---------- 条目抽取 ----------

  clip(text: unknown, max: number = LIMITS.maxText): string {
    return TextUtils.oneLine(text, max);
  }

  itemOf(type: FoldItemType, text: string, at: string, refs: FoldRef[]): FoldItem | null {
    const body = this.clip(text);
    if (!body) return null;
    const kept = refs.filter((r) => Object.values(r).some((v) => String(v ?? "").trim() !== "")).slice(0, 3);
    if (kept.length === 0) return null;
    return {type, text: body, at: at || new Date().toISOString(), refs: kept};
  }

  pushItem(out: FoldItem[], it: FoldItem | null): void {
    if (it) out.push(it);
  }

  dispatchItems(list: readonly Dispatch[]): FoldItem[] {
    const out: FoldItem[] = [];
    for (const d of list) {
      const id = String(d.id ?? "");
      const at = String(d.at ?? "");
      const refs: FoldRef[] = [{dispatch: id, ...(at ? {at} : {})}];
      const title = TextUtils.oneLine(String((d as unknown as Row).title ?? ""), 40);
      const head = `派单 ${id}${title ? `（${title}）` : ""}`;
      this.pushItem(out, this.itemOf("requirement", `${head}：${String(d.action ?? "")}`, at, refs));
      const status = String(d.status ?? "");
      if (DispatchStatusModel.of().isSettled(status)) {
        const note = TextUtils.oneLine(`${String(d.note ?? "")} ${String(d.review_note ?? "")}`, LIMITS.maxText);
        this.pushItem(out, this.itemOf("decision", `${head} ${status === DISPATCH_STATUS.done ? "完成" : "结束"}${note ? `：${note}` : ""}`, String(d.done_at ?? at), refs));
        continue;
      }
      if (DispatchStatusModel.of().isFailed(status)) {
        this.pushItem(out, this.itemOf("failure", `${head} 失败：${String(d.retry_why ?? d.note ?? status)}`, String(d.done_at ?? at), refs));
        continue;
      }
      this.pushItem(out, this.itemOf("open", `${head} 未完成（${status || "未知状态"}）`, at, refs));
    }
    return out;
  }

  reportItems(list: readonly Row[], dispatchIds: Set<string>): FoldItem[] {
    const out: FoldItem[] = [];
    for (const r of list) {
      const dispatch = String(r.dispatch ?? "");
      if (dispatchIds.size > 0 && !dispatchIds.has(dispatch)) continue;
      const id = String(r.id ?? "");
      const refs: FoldRef[] = [
        {...(dispatch ? {dispatch} : {})},
        ...(id ? [{msg_id: id}] : []),
        ...(String(r.at ?? "") ? [{at: String(r.at)}] : []),
      ];
      const kind = String(r.kind ?? "");
      const at = String(r.at ?? "");
      const text = String(r.text ?? "");
      if (FoldItems.BLOCKER_KINDS.has(kind)) {
        this.pushItem(out, this.itemOf("blocker", `申报 ${kind}：${text}`, at, refs));
        continue;
      }
      const evidence = TextUtils.oneLine(String(r.evidence ?? ""), 400);
      if (evidence) this.pushItem(out, this.itemOf("artifact", `申报 ${kind || "产出"}：${evidence}`, at, refs));
      this.pushItem(out, this.itemOf("decision", `申报 ${kind || "进展"}：${text}`, at, refs));
    }
    return out;
  }

  directItems(list: readonly Row[], dispatchIds: Set<string>, lane: string): FoldItem[] {
    const out: FoldItem[] = [];
    for (const r of list) {
      const target = String(r.dispatch ?? r.target ?? r.lineage ?? "");
      const shard = String(r.shard ?? "");
      const laneHit =
        (target !== "" && dispatchIds.has(target)) ||
        (lane.startsWith("capitalist-") && shard !== "" && lane === `capitalist-${shard}`);
      if (!laneHit) continue;
      const at = String(r.at ?? "");
      const refs: FoldRef[] = [
        ...(target ? [{dispatch: target}] : []),
        ...(String(r.msg_id ?? "") ? [{msg_id: String(r.msg_id)}] : [{at}]),
      ];
      this.pushItem(out, this.itemOf("requirement", `用户插话：${String(r.text ?? "")}`, at, refs));
    }
    return out;
  }

  eventItems(list: readonly Row[], kind: FoldKind, dispatchIds: Set<string>, lane: string): FoldItem[] {
    const out: FoldItem[] = [];
    for (const e of list) {
      const name = String(e.event ?? e.kind ?? "");
      const at = String(e.at ?? "");
      const dispatch = String(e.dispatch ?? "");
      const refs: FoldRef[] = [
        ...(dispatch ? [{dispatch}] : []),
        ...(String(e.msg_id ?? "") ? [{msg_id: String(e.msg_id)}] : [{at}]),
      ];
      if (name === "supervisor_chat_ask") {
        if (kind !== "supervisor_chat") continue;
        this.pushItem(out, this.itemOf("requirement", `用户：${String(e.text ?? "")}`, at, refs));
        continue;
      }
      if (name === "supervisor_reply") {
        if (kind !== "supervisor_chat") continue;
        this.pushItem(out, this.itemOf("decision", `监工：${String(e.text ?? "")}`, at, refs));
        continue;
      }
      if (name === "mq_triage") {
        const decision = String(e.decision ?? "").trim();
        const why = String(e.why ?? "").trim();
        // 监工 lane 仅记录对话，不复制某一派单的申报答复。
        if (kind === "supervisor_chat") continue;
        if (kind === "worker_lane" && !dispatchIds.has(dispatch)) continue;
        this.pushItem(out, this.itemOf("decision", `判定 ${dispatch || lane}：${decision}${why ? `（${why}）` : ""}`, at, refs));
        continue;
      }
      if (name === "retry_allowed" || name === "retry_refused" || name === "retry_held") {
        if (kind !== "brain_lane") continue;
        this.pushItem(out, this.itemOf("decision", `${name === "retry_allowed" ? "可以重试" : name === "retry_refused" ? "不再重试" : "暂不重派"}：${String(e.why ?? "")}`, at, refs));
        continue;
      }
      if (name === "stuck_detected" || name === "worker_killed" || name === "worker_paused") {
        if (kind !== "worker_lane") continue;
        if (dispatchIds.size > 0 && dispatch !== "" && !dispatchIds.has(dispatch)) continue;
        this.pushItem(out, this.itemOf("blocker", `${name}：${String(e.detail ?? e.why ?? "")}`, at, refs));
      }
    }
    return out;
  }


  charsOf(items: readonly FoldItem[]): number {
    return items.reduce((n, i) => n + i.text.length, 0);
  }

  shrinkText(items: readonly FoldItem[], max: number): FoldItem[] {
    return items.map((i) => ({...i, text: this.clip(i.text, max)}));
  }

  // 条目数上限：保留决策与未完成，其余按类型优先级丢弃，顺序不变。
  capCount(items: readonly FoldItem[], max: number): { items: FoldItem[]; dropped: number } {
    if (items.length <= max) return {items: items.slice(), dropped: 0};
    const ranked = items
      .map((item, index) => ({item, index}))
      .sort((a, b) => TYPE_RANK[a.item.type] - TYPE_RANK[b.item.type] || a.index - b.index)
      .slice(0, max)
      .sort((a, b) => a.index - b.index)
      .map((x) => x.item);
    return {items: ranked, dropped: items.length - ranked.length};
  }

  /**
   * 按顺序降级，前一步足够时不进入下一步：240→120 字、丢弃产出与失败明细、
   * 压缩至 80 字、仅保留决策与未完成且最多 10 条、仅保留一条总述。
   */
  applyFoldLimits(
    input: readonly FoldItem[],
    maxChars = LIMITS.maxBodyChars,
    maxItems = LIMITS.maxItems,
  ): { items: FoldItem[]; dropped: number; truncated: boolean } {
    const capped = this.capCount(input, maxItems);
    let items = capped.items;
    let dropped = capped.dropped;
    let truncated = capped.dropped > 0;
    if (items.length === 0) return {items, dropped, truncated};

    if (this.charsOf(items) <= maxChars) return {items, dropped, truncated};

    items = this.shrinkText(items, 120);
    truncated = true;
    if (this.charsOf(items) <= maxChars) return {items, dropped, truncated};

    const artifacts = items.filter((i) => i.type === "artifact").length;
    const failures = items.filter((i) => i.type === "failure").length;
    const kept = items.filter((i) => i.type !== "artifact" && i.type !== "failure");
    const at = items[0]?.at ?? new Date().toISOString();
    const firstRef = items[0]?.refs ?? [];
    if (artifacts > 0) {
      this.pushItem(kept, this.itemOf("artifact", `产出物 ${artifacts} 项，见派单 note`, at, firstRef));
    }
    if (failures > 0) {
      this.pushItem(kept, this.itemOf("failure", `失败 ${failures} 项，见派单 note`, at, firstRef));
    }
    dropped += artifacts + failures;
    items = kept;
    if (this.charsOf(items) <= maxChars) return {items, dropped, truncated};

    items = this.shrinkText(items, 80);
    if (this.charsOf(items) <= maxChars) return {items, dropped, truncated};

    const core = items.filter((i) => i.type === "decision" || i.type === "open").slice(0, 10);
    dropped += items.length - core.length;
    items = core;
    if (items.length > 0 && this.charsOf(items) <= maxChars) return {items, dropped, truncated};

    const total = input.length;
    const summary = this.itemOf(
      "decision",
      `共 ${total} 条记录，摘要超限已压缩，原文在 .capitalist/ledger/events.jsonl`,
      at,
      firstRef,
    );
    return {items: summary ? [summary] : [], dropped: Math.max(dropped, total - 1), truncated: true};
  }

  // ---------- 折叠计算 ----------
}

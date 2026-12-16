/** 重载需求比对：将「要求」与「执行记录」对齐成快照、简报与恢复计划（证据齐全判定、派生链归并、六档状态、复验单）。
 *  边界：不读守卫文件、不写 `session.json` / `active.json`；路径与契约类型取自 `reloadContract`。 */

import {ReloadPathsModel} from "../../model/context/ReloadPathsModel";
import {existsSync, readFileSync, statSync} from "node:fs";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {ClockUtils} from "../../kernel/util/ClockUtils";
import {Directive, DirectivesModel} from "../../model/dispatch/DirectivesModel";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {NewDispatchModel} from "../../model/dispatch/NewDispatchModel";
import type {Policy} from "../../model/policy/PolicyModel";
import {HistoryBriefService} from "./HistoryBriefService";
import {DirectService} from "../channel/DirectService";
import {LedgerModel} from "../../model/record/LedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {inbox as inboxLoc, ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {TailUtils} from "../../kernel/util/TailUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import type {Mode, TaskState} from "../../kernel/Types";
import {
  ReloadContractService,
  LIVE_STATUS,
  type ReloadAsk,
  type ReloadDecision,
  type ReloadDirective,
  type ReloadDispatchRef,
  type ReloadItem,
  type ReloadOrderEntry,
  type ReloadSnapshot,
  type ResumePlan,
  type ResumeReverifyItem,
  type ResumeItemState
} from "./ReloadContractService";

interface LedgerEntry {
  id?: string;
  claim?: string;
  verdict?: string;
  evidence?: Record<string, string>;
  at?: string;
}

// 记录文件的大小（字符数）；不存在按 0。

export interface ReloadContextResult {
  text: string;
  chars: number;
}

/**
 * 将快照压缩为一段可进入提示词的简报。
 * 丢弃心跳、`supervisor_tick`、已完成条目的详情与 `tool` 类流水；保留需求原文、未完成项、决策结论、待复验清单与文件边界。
 * 已完成条目仅保留标题与依据。
 */

export class ReloadCompareService {
  private static instance: ReloadCompareService | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): ReloadCompareService {
    return (ReloadCompareService.instance ??= new ReloadCompareService());
  }

  private static readonly NOISE_EVENT =
    /^(supervisor_tick|heartbeat|heartbeat_.*|worker_heartbeat.*|board_.*|.*_debug|.*_probe|probe.*|tool|tool_result|stream.*|message_.*|usage|token_.*)$/i;

  // 明细事件：仅在派单未了结时保留，重载后可据此还原本派单原本拟处理的事项。

  private static readonly DETAIL_EVENT = /^dispatch_(open|claim|start)$/i;

  // 证据四项。与 `capitalist ledger add` 的 confirmed 门槛一致（见 cli/records.ts）。

  private static readonly EVIDENCE_FIELDS = ["baseline", "probe", "diff", "repro"] as const;

  private fileChars(file: string): number {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }

  // 噪音事件：仅表明进程存活、不反映进度，压缩时丢弃，避免挤占派单与裁决记录的空间。

  private readEvents(root: string): Array<Record<string, unknown>> {
    return JsonFileUtils.of().readJsonl<Record<string, unknown>>(ledgerLoc.events(root));
  }

  private readLedger(root: string): LedgerEntry[] {
    return JsonFileUtils.of().readJsonl<LedgerEntry>(ledgerLoc.ledger(root));
  }

  // 证据是否齐全；缺项不视为确认，与记录降级规则一致。

  private evidenceComplete(e: LedgerEntry): boolean {
    const ev = (e.evidence ?? {}) as Record<string, unknown>;
    return ReloadCompareService.EVIDENCE_FIELDS.every((k) => Boolean(ev[k]));
  }

  /**
   * 记录中是否存在分片已确认的记录。
   * 记录结论不绑分片，按 claim 中是否出现分片 id 或派单 id 匹配。
   */

  private confirmedFor(ledger: readonly LedgerEntry[], shard: string, dispatchIds: readonly string[]): LedgerEntry | null {
    for (const e of ledger) {
      if (String(e.verdict ?? "") !== "confirmed") continue;
      if (!this.evidenceComplete(e)) continue;
      const claim = String(e.claim ?? "");
      if (shard && claim.includes(shard)) return e;
      if (dispatchIds.some((id) => id && claim.includes(id))) return e;
    }
    return null;
  }

  /**
   * 当前连续失败次数。
   *
   * 起算点之前的失败不计数（用户已消解）；中途有过一条 done 即清零，否则重派将持续
   * 累加到上限，将已经成功过一次的节点按历史记录判为“反复失败”。
   */

  private retryCount(rows: readonly Dispatch[], resetAtMs: number): number {
    let failures = 0;
    for (const d of rows) {
      if (d.status === DISPATCH_STATUS.failed) {
        const ts = Date.parse(String(d.done_at ?? d.at ?? ""));
        if (Number.isFinite(ts) && ts < resetAtMs) continue;
        failures += 1;
      } else if (d.status === DISPATCH_STATUS.done) {
        failures = 0;
      }
    }
    return failures;
  }

  /**
   * 分片重派计数的起算点。
   *
   * 规则与 loop.ts 的 `retryResetMs` 一致（`*` 与分片名两档取最大）。
   * 不共用该函数是因为 loop 会 import 本模块，反向 import 会成环。
   */

  private retryResetMs(state: TaskState | null, shard: string): number {
    const map = (state?.retry_resets ?? {}) as Record<string, string>;
    const pick = (k: string): number => {
      const t = Date.parse(map[k] ?? "");
      return Number.isFinite(t) ? t : 0;
    };
    return Math.max(pick("*"), pick(shard));
  }

  // 派生链键：链上第一个派单的 id。同一事项的重派单归到同一节点。

  private chainKeyOf(d: Dispatch): string {
    return PrerequisitesRules.of().lineageOf(d);
  }

  /**
   * 构建进度快照。
   *
   * @param gen 重载代次（由 `beginReload` 递增）。
   */
  // 按派生链归并成节点：同一条链仅算一个节点，状态取链上最后一个派单。

  private chainItemsOf(
    state: TaskState | null,
    rows: Dispatch[],
    ledger: readonly LedgerEntry[],
  ): ReloadItem[] {
    const chains = new Map<string, Dispatch[]>();
    for (const d of rows) {
      const key = this.chainKeyOf(d);
      const list = chains.get(key) ?? [];
      list.push(d);
      chains.set(key, list);
    }
    return [...chains].map(([key, chain]) => this.classifyItem(state, key, chain, ledger));
  }

  // 仅保留未消费的插话：已消费的已并入某一派单，重复带入将使工作进程重做。

  private openDirectivesOf(directives: Directive[]): ReloadDirective[] {
    return directives
      .filter((d) => !d.consumed)
      .map((d) => ({
        at: String(d.at ?? ""),
        text: String(d.text ?? ""),
        shard: String(d.shard ?? ""),
      }));
  }

  // 未裁决提问：open 的 ask 全部保留（包括带 shard 的局部提问）。

  private asksOf(root: string): ReloadAsk[] {
    return InboxModel.of().openInboxAsks(root).map((q) => ({
      id: String(q.id ?? ""),
      at: String(q.at ?? ""),
      text: String(q.text ?? ""),
      shard: String(q.shard ?? ""),
    }));
  }

  // 决策结论：已回填的裁决与用户调度指令；每行一条、去重、最多 20 条，仅保留结论不保留过程。

  private decisionsOf(qa: Record<string, unknown>[], events: Array<Record<string, unknown>>): ReloadDecision[] {
    const decisions: ReloadDecision[] = [];
    const seen = new Set<string>();
    const add = (at: string, kind: string, text: string): void => {
      const t = TextUtils.oneLine(text).slice(0, 240);
      if (!t || seen.has(t)) return;
      seen.add(t);
      decisions.push({at, kind, text: t});
    };
    for (const q of qa) {
      if (String(q.type ?? "") !== "answer") continue;
      add(String(q.at ?? ""), "answer", String(q.text ?? ""));
    }
    for (const e of events) {
      const kind = String(e.event ?? e.kind ?? "");
      if (kind === "supervisor_instruct") add(String(e.at ?? ""), "instruct", String(e.text ?? ""));
    }
    decisions.splice(20);
    return decisions;
  }

  // 派单记录行序即下发顺序：dispatch_order 仅收进行中的派单；resume_order 按首次下发行序排。

  private ordersOf(
    rows: Dispatch[],
    items: ReloadItem[],
  ): { dispatchOrder: ReloadOrderEntry[]; resumeOrder: string[] } {
    const dispatchOrder: ReloadOrderEntry[] = rows
      .filter((d) => Boolean(LIVE_STATUS[String(d.status ?? "")]))
      .map((d) => ({
        id: String(d.id ?? ""),
        shard: String(d.shard ?? ""),
        status: String(d.status ?? ""),
        at: String(d.at ?? ""),
      }));
    const resumeOrder: string[] = [];
    const seenResume = new Set<string>();
    for (const d of rows) {
      const key = this.chainKeyOf(d);
      if (seenResume.has(key)) continue;
      const item = items.find((i) => i.key === key);
      // 仅排“重开后要继续”的节点；已完成的不占用恢复次序。
      if (!item || item.state === "done_verified") continue;
      seenResume.add(key);
      resumeOrder.push(key);
    }
    for (const it of items) {
      if (it.state === "done_verified" || seenResume.has(it.key)) continue;
      seenResume.add(it.key);
      resumeOrder.push(it.key);
    }
    return {dispatchOrder, resumeOrder};
  }

  // 数值的原文大小与节点完成度：after_chars 由 buildReloadContext 填，这里先给 0。

  private snapshotMetricsOf(
    root: string,
    items: ReloadItem[],
    events: Array<Record<string, unknown>>,
    dropped: number,
    directives: number,
    asks: number,
  ): ReloadSnapshot["metrics"] {
    const beforeChars =
      this.fileChars(ledgerLoc.events(root)) +
      this.fileChars(inboxLoc.dispatch(root)) +
      this.fileChars(ledgerLoc.direct(root)) +
      this.fileChars(inboxLoc.qa(root));
    const doneVerified = items.filter((i) => i.state === "done_verified").length;
    const doneUnverified = items.filter((i) => i.state === "done_unverified").length;
    return {
      before_chars: beforeChars,
      after_chars: 0,
      events_total: events.length,
      events_dropped: dropped,
      events_kept: events.length - dropped,
      items: items.length,
      done_verified: doneVerified,
      done_unverified: doneUnverified,
      unfinished: items.length - doneVerified - doneUnverified,
      directives,
      asks,
    };
  }

  buildReloadSnapshot(root: string, policy: Policy, gen: number): ReloadSnapshot {
    const state = TaskStateModel.of().load(root);
    const rows = DispatchReadsModel.of().readDispatches(root);
    const ledger = this.readLedger(root);
    const events = this.readEvents(root);
    const qa = JsonFileUtils.of().readJsonl<Record<string, unknown>>(inboxLoc.qa(root));
    const items = this.chainItemsOf(state, rows, ledger);
    const directives = this.openDirectivesOf(DirectivesModel.of().listDirectives(root));
    const asks = this.asksOf(root);
    const decisions = this.decisionsOf(qa, events);
    const retries: Record<string, number> = {};
    for (const it of items) retries[it.key] = it.retries;
    const {dispatchOrder, resumeOrder} = this.ordersOf(rows, items);
    const dropped = events.filter((e) => this.isNoiseEvent(e, items)).length;

    return {
      version: 1,
      gen,
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      target: String(state?.target ?? ""),
      policy: policy.name,
      next_action: String(state?.next_action ?? ""),
      requirements: ReloadContractService.of().parseRequirements(policy, rows),
      items,
      directives,
      asks,
      decisions,
      boundaries: [...new Set(ReloadContractService.of().parseBoundaries(policy))].slice(0, 60),
      retries,
      dispatch_order: dispatchOrder,
      resume_order: resumeOrder,
      metrics: this.snapshotMetricsOf(root, items, events, dropped, directives.length, asks.length),
    };
  }

  /**
   * 判定一个节点的状态。
   * 顺序即优先级：进行中 > 失败 > 报完成待确认 > done（有证据）> done（无证据）> 未开始。
   * “done 但无证据”是复验的输入，不记为 done_verified。
   */

  private classifyItem(
    state: TaskState | null,
    key: string,
    chain: readonly Dispatch[],
    ledger: readonly LedgerEntry[],
  ): ReloadItem {
    const business = chain.filter((d) => d.source !== "reverify");
    const resetAt = this.retryResetMs(state, String(chain[chain.length - 1]?.shard ?? ""));
    const failures = this.retryCount(business, resetAt);
    // 重派计数取最大 attempt - 1：failed 行仅记录过程，重派次数按派单下发回数计。
    const maxAttempt = business.reduce((n, d) => Math.max(n, Number(d.attempt ?? 1)), 1);
    const retries = Math.max(0, maxAttempt - 1);

    const refs: ReloadDispatchRef[] = chain.map((d) => ({
      id: String(d.id ?? ""),
      status: String(d.status ?? ""),
      attempt: Number(d.attempt ?? 1),
      at: String(d.at ?? ""),
      note: TextUtils.clipText(TextUtils.oneLine(String(d.review_note ?? d.note ?? "")), 160),
      reverify: d.source === "reverify",
    }));

    const dispatchIds = business.map((d) => String(d.id ?? ""));
    const last = business[business.length - 1];
    const live = business.find((d) => d.status === DISPATCH_STATUS.open || d.status === DISPATCH_STATUS.claimed);

    const base = {
      key,
      title: TextUtils.oneLine(
        (last as (Dispatch & { title?: string }) | undefined)?.title || String(last?.action ?? "").slice(0, 40) || key,
      ),
      action: TextUtils.clipText(String(last?.action ?? ""), 4000),
      retries,
      failures,
      dispatches: refs,
    };

    if (live) {
      return {...base, state: "in_progress", why: `派单 ${live.id} 处于 ${live.status}`};
    }
    if (!last) {
      return {...base, state: "not_started", why: "无派单记录"};
    }
    if (last.status === DISPATCH_STATUS.failed) {
      return {
        ...base,
        state: "failed",
        why: `最后一个派单 ${last.id} 失败：${TextUtils.oneLine(String(last.note ?? "")) || "无说明"}`
      };
    }

    /*
     * 复验单的结局优先于业务派单状态：进行中判为未验证，已结束判为已验证。
     * 判定须放在 `review` 之前，否则每次重载均会将已结束的节点重新判为未验证、重复派复验。
     */
    const reverifies = chain.filter((d) => d.source === "reverify");
    const liveReverify = reverifies.find((d) => d.status === DISPATCH_STATUS.open || d.status === DISPATCH_STATUS.claimed || d.status === DISPATCH_STATUS.review);
    if (liveReverify) {
      return {...base, state: "done_unverified", why: `复验单 ${liveReverify.id} 进行中（${liveReverify.status}）`};
    }
    const doneReverify = reverifies.filter((d) => d.status === DISPATCH_STATUS.done).pop();
    if (doneReverify) {
      return {
        ...base,
        state: "done_verified",
        why: `复验单 ${doneReverify.id} 已结束`,
        verified_by: String(doneReverify.id),
        verified_at: String(doneReverify.done_at ?? doneReverify.at ?? ""),
      };
    }

    if (last.status === DISPATCH_STATUS.review) {
      return {...base, state: "done_unverified", why: `已报完成但仍在待确认（${last.id}），无裁决结论`};
    }
    if (last.status === DISPATCH_STATUS.done) {
      const hit = this.confirmedFor(ledger, String(last.shard ?? ""), dispatchIds);
      if (hit) {
        return {
          ...base,
          state: "done_verified",
          why: `证据记录 ${String(hit.id ?? "")} 已 confirmed（四项证据齐全）`,
          verified_by: String(hit.id ?? ""),
          verified_at: String(hit.at ?? ""),
        };
      }
      return {...base, state: "done_unverified", why: `已结束（${last.id}），但证据记录中无对应的已确认记录`};
    }
    // open 或其他：此处仅接收非进行中状态
    return {...base, state: "in_progress", why: `状态 ${last.status}`};
  }

  /** 噪音判定：见 {@link ReloadCompareService.NOISE_EVENT} 与 {@link ReloadCompareService.DETAIL_EVENT} 的说明。 */

  private isNoiseEvent(e: Record<string, unknown>, items: readonly ReloadItem[]): boolean {
    const kind = String(e.event ?? e.kind ?? "");
    if (ReloadCompareService.NOISE_EVENT.test(kind)) return true;
    if (ReloadCompareService.DETAIL_EVENT.test(kind)) {
      // 已完成的派单的明细是重复信息：摘要已在 items 中。
      const dispatch = String(e.dispatch ?? "");
      const owned = items.find((i) => i.dispatches.some((d) => d.id === dispatch));
      return Boolean(owned && (owned.state === "done_verified" || owned.state === "done_unverified"));
    }
    return false;
  }

  buildReloadContext(snap: ReloadSnapshot): ReloadContextResult {
    const L: string[] = [];
    L.push(`# 监工重载简报（gen ${snap.gen}）`);
    L.push(`生成于 ${ClockUtils.dateTimeOf(snap.at)}｜目标：${snap.target}｜守卫：${snap.policy}`);
    L.push(`下一步：${TextUtils.oneLine(snap.next_action) || "（空）"}`);
    L.push("");

    // 守卫文件可能数日未更新。简报标明新鲜度，并声明冲突时以派单记录为准。
    const fresh = snap.policy_freshness;
    if (fresh?.stale) {
      L.push(
        `守卫文件已 ${fresh.age_hours} 小时未更新（最后修改 ` +
        `${ClockUtils.dateTimeOf(fresh.mtime).slice(0, 16)}）。`,
      );
      L.push("      以下边界与判据可能已经过期。执行前先确认边界与判据是否仍有效；");
      L.push("      若已过期，先更新守卫文件，不要按旧规则执行。");
      L.push("");
    }
    L.push("## 需求原文（逐字保留，非待办清单）");
    L.push(
      "> 以下为进行中派单与守卫上下文中的原文，不包含本简报生成之后收到的插话（简报生成于 " +
      ClockUtils.dateTimeOf(snap.at) +
      "）。",
    );
    L.push("> 当前任务以派单记录为准。若与以下“未完成”一节冲突，以派单为准；");
    L.push("> 记录里 done / canceled 的派单是历史，不得依据这些记录恢复任何实现。");
    L.push("");
    if (snap.requirements.length === 0) L.push("（无）");
    for (const r of snap.requirements) {
      L.push(`【${r.source}】`);
      L.push(r.text.trim());
      L.push("");
    }

    if (snap.boundaries.length) {
      L.push("## 文件边界与禁止事项（原文）");
      for (const b of snap.boundaries) L.push(`- ${b}`);
      L.push("");
    }

    const unfinished = snap.items.filter((i) => i.state !== "done_verified" && i.state !== "done_unverified");
    L.push("## 未完成（重载后继续，不重复已完成的工作）");
    if (unfinished.length === 0) L.push("（无）");
    for (const i of unfinished) {
      const fail = i.failures > 0 ? `｜连续失败 ${i.failures} 次` : "";
      L.push(`- [${i.state}] ${i.title}：${TextUtils.clipText(i.why, 120)}${fail}｜原要求（历史）：${TextUtils.clipText(TextUtils.oneLine(i.action), 300)}`);
    }
    L.push("");

    const reverify = snap.items.filter((i) => i.state === "done_unverified");
    L.push("## 待复验（已做但未验证，重载后必须派复验，不得视为完成）");
    if (reverify.length === 0) L.push("（无）");
    for (const i of reverify) L.push(`- ${i.title}：${i.why}`);
    L.push("");

    const done = snap.items.filter((i) => i.state === "done_verified");
    L.push("## 已完成（不重派；只留标题与依据）");
    if (done.length === 0) L.push("（无）");
    for (const i of done) L.push(`- ${i.title}（${TextUtils.clipText(i.why, 100)}）`);
    L.push("");

    L.push("## 用户未处理的插话（原话，依原话执行）");
    if (snap.directives.length === 0) L.push("（无）");
    for (const d of snap.directives) L.push(`- ${d.shard ? `[${d.shard}] ` : ""}${d.text}`);
    L.push("");

    L.push("## 未裁决提问（待用户回填，不自行裁决）");
    if (snap.asks.length === 0) L.push("（无）");
    // 提问编号用“问N”：`#N` 保留给任务编号（`thread-no.json`），避免与任务号混淆。
    for (const a of snap.asks) L.push(`- 问${a.id} ${a.shard ? `[${a.shard}] ` : ""}${a.text}`);
    L.push("");

    L.push("## 决策结论");
    if (snap.decisions.length === 0) L.push("（无）");
    for (const d of snap.decisions) L.push(`- (${d.kind}) ${d.text}`);
    L.push("");

    const retried = Object.entries(snap.retries).filter(([, n]) => n > 0);
    L.push("## 重派计数");
    if (retried.length === 0) L.push("（无）");
    for (const [k, n] of retried) L.push(`- ${k}: 重派 ${n} 次`);

    const text = L.join("\n");
    return {text, chars: text.length};
  }

  // 由快照得出恢复计划。

  buildResumePlan(snap: ReloadSnapshot): ResumePlan {
    const skip: ResumePlan["skip"] = [];
    const reverify: ResumeReverifyItem[] = [];
    const pending: ResumePlan["pending"] = [];
    const state: Record<string, ResumeItemState> = {};

    // 恢复顺序按 `snap.resume_order` 的原始下发顺序，不按任务编号；编号是身份，不代表次序。
    const orderOf = (key: string): number => {
      const at = snap.resume_order.indexOf(key);
      return at >= 0 ? at : Number.MAX_SAFE_INTEGER;
    };

    for (const i of snap.items) {
      if (i.state === "done_verified") {
        skip.push({key: i.key, title: i.title, why: i.why});
      } else if (i.state === "done_unverified") {
        reverify.push({key: i.key, title: i.title, action: i.action, why: i.why});
        state[i.key] = {state: "pending"};
      } else {
        pending.push({key: i.key, state: i.state});
      }
    }

    /*
     * 依次恢复：reverify / pending 均按原始下发顺序重排（稳定排序，同序不换位）。
     * applyResumePlan 按数组顺序建复验单，重开调度时因此先恢复最早下发的单。
     */
    const byOrder = <T extends { key: string }>(list: T[]): T[] =>
      list
        .map((item, idx) => ({item, idx}))
        .sort((a, b) => orderOf(a.item.key) - orderOf(b.item.key) || a.idx - b.idx)
        .map((x) => x.item);

    return {
      gen: snap.gen,
      at: new Date().toISOString(),
      skip,
      reverify: byOrder(reverify),
      pending: byOrder(pending),
      state,
    };
  }

  // 复验单正文须写明“复验不是重做”，避免工作进程按原要求重新实现、恢复为已通过的实现。

  private reverifyAction(item: ResumeReverifyItem): string {
    return [
      `复验（不是重做）：${item.title}`,
      `节点已报过完成，但缺少可核对的确认（${item.why}），不得直接视为完成。`,
      "执行以下三项：1) 按以下原要求逐条核对是否达成；2) 每条附上证据（命令输出、产出物位置、截图路径，并覆盖 baseline / probe / diff / repro 四项），并以 capitalist ledger add 入账结论；",
      "3) 核对成立的，在回报中注明“已验证”，不重写已通过部分，不改动其他分片的作用对象；核对不成立的，逐条列明缺失项。",
      `原要求：${TextUtils.clipText(TextUtils.oneLine(item.action), 1200)}`,
    ].join("\n");
  }

  /**
   * 应用恢复计划：为“已做但未验证”的节点补派复验单。
   * 幂等：同一节点已有进行中复验单时不再新建；复验单 done 后节点标 verified。
   *
   * @returns 新建的复验单数量。
   */

  applyResumePlan(root: string, out: (s: string) => void): number {
    const plan = ReloadContractService.of().readResumePlan(root);
    if (!plan || plan.reverify.length === 0) return 0;

    const rows = DispatchReadsModel.of().readDispatches(root);
    let made = 0;
    // 落盘去重：每轮均调用，内容未变时不重写。
    const before = JSON.stringify(plan);

    for (const item of plan.reverify) {
      const st: ResumeItemState = plan.state[item.key] ?? {state: "pending"};
      plan.state[item.key] = st;
      if (st.state === "verified") continue;

      if (st.verify_dispatch) {
        const d = rows.find((r) => r.id === st.verify_dispatch);
        if (!d) {
          // 派单已被归档或清理时允许重新下发。
          delete st.verify_dispatch;
          st.state = "pending";
        } else if (d.status === DISPATCH_STATUS.done) {
          st.state = "verified";
          st.verified_by = d.id;
          st.verified_at = String(d.done_at ?? d.at ?? "");
          LedgerModel.of().recordEvent(root, "reverify_confirmed", {
            item: item.key,
            dispatch: d.id,
            gen: plan.gen,
          });
          out(`[监工] 复验成立：${item.key}（${d.id}）`);
          continue;
        } else if (d.status === DISPATCH_STATUS.failed) {
          delete st.verify_dispatch;
          st.state = "pending";
        } else {
          // open / claimed / review：仍在处理中，不重复派单。
          continue;
        }
      }

      // 进程重启后，同一节点已有进行中的复验单即复用，不重复派单。
      const live = rows.find(
        (r) =>
          r.source === "reverify" &&
          String((r as Dispatch & { lineage?: string }).lineage ?? "") === item.key &&
          (r.status === DISPATCH_STATUS.open || r.status === DISPATCH_STATUS.claimed || r.status === DISPATCH_STATUS.review),
      );
      if (live) {
        st.verify_dispatch = live.id;
        st.state = "verifying";
        continue;
      }

      const id = DispatchReadsModel.of().newDispatchId(root);
      /* title 是派单上的扩展字段（见 newDispatch.ts 的 ComposedDispatch）：核心 Dispatch 不包含该字段，
         但界面按该字段显示任务名，因此一并写入。 */
      const d = NewDispatchModel.of().composeDispatch({
        id,
        title: `复验：${TextUtils.clipText(item.title, 40)}`,
        action: this.reverifyAction(item),
        source: "reverify",
        attempt: 1,
        /*
         * 复验单关联到被复验的该链：快照按派生链归并节点，自成一条链的复验单
         * 不会回到原节点，下一轮重载又会将原节点判为未验证并重复派单。
         */
        lineage: item.key,
        note: `第 ${plan.gen} 次重载派出的复验单：${item.why}`,
      });
      DispatchWriteModel.of().appendDispatch(root, d);
      LedgerModel.of().recordEvent(root, "dispatch_reverify", {
        dispatch: id,
        item: item.key,
        gen: plan.gen,
      });
      st.verify_dispatch = id;
      st.state = "verifying";
      made += 1;
      out(`[监工] 重载后复验：${item.key}，派单 ${id}（不重做，仅核对并提供证据）`);
    }

    if (plan.applied_at === undefined) plan.applied_at = new Date().toISOString();
    if (JSON.stringify(plan) !== before) JsonFileUtils.of().writeJson(ReloadPathsModel.of().resumePath(root), plan);
    return made;
  }

  /**
   * 将用户最近若干条指令原文写入监工上下文。
   * 仅取 `supervisor_chat_ask` 且 from=user 的指令，压缩为一行、截断，最多 {@link max} 条；附件行不进入本段，路径由截图段单独给出。
   */

  recentUserLines(root: string, max = 6): string[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    const revokedIds = DirectService.of().revokedMessageIds(root);
    const out: string[] = [];
    for (let i = rows.length - 1; i >= 0 && out.length < max; i -= 1) {
      const e = rows[i]!;
      const name = String(e.event ?? e.kind ?? "");
      if (name !== "supervisor_chat_ask") continue;
      if (String(e.from ?? "user") !== "user") continue;
      const msgId = String(e.msg_id ?? "");
      if (msgId && revokedIds.has(msgId)) {
        // 不回放撤回原文：只留不含诉求内容的撤回标记，避免被监工当成仍需执行的要求。
        out.push(`- ${ClockUtils.hhmmOf(e.at)} 用户消息已撤回（未派单的不再派单，已派单的已取消），不要按该消息继续处理`);
        continue;
      }
      const text = TextUtils.oneLine(String(e.text ?? "").replace(/\[附件\][^\n]*/g, " ")).slice(0, 100);
      if (!text) continue;
      out.push(`- ${ClockUtils.hhmmOf(e.at)} 用户消息：${text}`);
    }
    return out.reverse();
  }

  /** 返回尚未注入监工上下文的关闭事件，只取最后一条用户消息之后的 `ask_dismissed`。
   *  问题已从提示条移除，不会再收到答复；以用户消息作为注入边界，避免重复返回上一轮已告知的事件。 */
  dismissedAskLines(root: string, max = 6): string[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    const out: string[] = [];
    for (let i = rows.length - 1; i >= 0 && out.length < max; i -= 1) {
      const e = rows[i]!;
      const name = String(e.event ?? e.kind ?? "");
      if (name === "supervisor_chat_ask" && String(e.from ?? "user") === "user") break;
      if (name !== "ask_dismissed") continue;
      const ask = String(e.ask ?? "").trim();
      if (!ask) continue;
      out.push(`- 问${ask} 已由用户关闭，不再提醒`);
    }
    return out.reverse();
  }

  /**
   * 重载简报：给监工对话层注入的继承上下文。
   * 按段落挑选而非按序截前 N 字：优先保留未完成、待复验、插话、未裁决、结论、重派计数等增量段落，
   * 再将剩余额度分配给需求原文等存量段落（守卫与派单中另有一份）。超出时从占用最大的段落开始截，并在末尾标明。
   *
   * 末尾追加 `## 历史结论`：来自 `history/` 的折叠摘要，不依赖 `context.md` 留存。
   */

  reloadBrief(root: string, maxChars = 12000): string {
    const base = this.reloadBriefBase(root, maxChars);
    const hist = HistoryBriefService.of().supervisorHistoryBrief(root);
    if (!hist) return base;
    return base ? `${base}\n\n${hist}` : hist;
  }

  /** 简报正文（`reload/context.md`）；历史段由 {@link reloadBrief} 追加。 */

  private reloadBriefBase(root: string, maxChars = 12000): string {
    let text = "";
    try {
      if (!existsSync(ReloadPathsModel.of().contextPath(root))) return "";
      text = readFileSync(ReloadPathsModel.of().contextPath(root), "utf8").trim();
    } catch {
      return "";
    }
    if (text.length <= maxChars) return text;

    // 按 `## ` 切分段落，第一段是标题行。
    const parts = text.split(/\n(?=## )/);
    const head = parts[0] ?? "";
    const sections = parts.slice(1).map((s) => ({title: (s.split("\n")[0] ?? "").trim(), body: s}));

    // 优先级：数字小的优先保留；需求原文置于最后，守卫中另有一份。
    const rank = (title: string): number => {
      if (/未完成/.test(title)) return 0;
      if (/待复验/.test(title)) return 1;
      if (/插话/.test(title)) return 2;
      if (/未裁决/.test(title)) return 3;
      if (/决策结论/.test(title)) return 4;
      if (/重派计数/.test(title)) return 5;
      if (/验收/.test(title)) return 6;
      if (/边界|禁止/.test(title)) return 7;
      if (/需求原文/.test(title)) return 8;
      return 9;
    };

    const sorted = [...sections].sort((a, b) => rank(a.title) - rank(b.title));
    // 需求原文体量最大且排在简报最前，无论按原序截取还是纯按优先级截取，均会挤占其余段落的空间，因此先划出 30% 固定配额，剩余额度留给增量段落。
    const needQuota = Math.floor(maxChars * 0.3);
    let budget = maxChars - head.length - 200;
    const kept: string[] = [];
    const dropped: string[] = [];
    for (const s of sorted) {
      const isNeed = rank(s.title) === 8;
      const room = isNeed ? Math.min(needQuota, budget) : budget;
      if (s.body.length <= room) {
        kept.push(s.body);
        budget -= s.body.length + 1;
        continue;
      }
      if (room > 400) {
        kept.push(`${s.body.slice(0, room)}\n…（本段超出配额，截断；全文在 .capitalist/reload/context.md）`);
        budget -= room;
      } else {
        dropped.push(s.title.replace(/^#+\s*/, ""));
      }
    }
    // 保留的段落按原文顺序重新排列，保证阅读连贯。
    kept.sort((a, b) => text.indexOf(a) - text.indexOf(b));
    const tail = dropped.length ? `\n\n（因上限未纳入的段落：${dropped.join("、")}；完整内容在 .capitalist/reload/context.md）` : "";
    return `${head}\n${kept.join("\n")}${tail}`;
  }
}

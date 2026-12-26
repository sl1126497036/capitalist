/**
 * 申报与分流：接收工作进程的申报，按升级状态决定走裁决还是重送模型判定。
 */

import {DirectiveRefRules} from "../../model/rules/DirectiveRefRules";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {ClockUtils} from "../../kernel/util/ClockUtils";
import {DirectivesModel} from "../../model/dispatch/DirectivesModel";
import {MqModel, type MqMessage} from "../../model/dispatch/MqModel";
import type {Policy} from "../../model/policy/PolicyModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import type {TaskState} from "../../kernel/Types";
import {WorkspaceFactsService} from "../context/WorkspaceFactsService";
import {TriageService} from "../judge/TriageService";
import {ActionLogService} from "./actions/shared/ActionLogService";
import {LoopWorkersService} from "./actions/shared/LoopWorkersService";
import {VerdictService} from "./VerdictService";


// 本文件的阈值；调整参数仅在此处修改。
export const LIMITS = Object.freeze({
  triageDedupeMs: 5 * 60_000,
  // id 记录上限：只用于挡住短时间内的重读。
  triagedIdsMax: 500,
  // 申报裁决的重做预算：同一派生链上 requeue/reject 最多 2 次，与失败级联的重试次数分开计数。
  triageRedoLimit: 2,
  // 判定池并发上限 2；判定在调度轮次外异步执行，池只决定后台判定速度。
  triagePoolMax: 2,
  // 排队上限：超过则丢弃最早一条并记事件。
  triageQueueMax: 50,
});


/**
 * 一段游标：一次消费读到的区间，`remaining` 是这段里还未出结论的判定条数。
 * 段内全部落地才允许将落盘游标推过这段，中途重启只会重读，不会丢失结论。
 */
interface CursorSegment {
  root: string;
  offset: number;
  remaining: number;
}

// 本模块的可变状态。模块外不可见。
const state = {
  triagedAt: new Map<string, number>(),
  /**
   * 已判过的消息 id：同一行申报只判一次，挡住游标回退导致的重读。
   * done 报告必须按 id 单独区分：打回后重报的 from|kind 与上一份相同，只靠窗口会漏掉第二份。
   */
  triagedIds: new Map<string, number>(),
  triageRedo: new Map<string, number>(),
  // 已转人工裁决的派生链：同一件事只登记一次。
  triageEscalated: new Set<string>(),
  triageQueue: [] as Array<{ run: () => Promise<void>; onDrop: (() => void) | undefined }>,
  triageRunning: 0,
  // 本轮已读到哪个位置：落盘游标落后时，用内存位置避免每轮重读同一批申报。
  cursorRead: null as { root: string; offset: number } | null,
  cursorSegments: [] as CursorSegment[],
};

export class MqService {
  private static instance: MqService | null = null;

  static of(): MqService {
    return (MqService.instance ??= new MqService());
  }

  // 同一派生链的重做次数加一，返回增加后的次数。
  bumpTriageRedo(chainKey: string): number {
    const done = (state.triageRedo.get(chainKey) ?? 0) + 1;
    state.triageRedo.set(chainKey, done);
    return done;
  }

  // 这条派生链是否已转人工裁决。
  triageEscalatedOf(chainKey: string): boolean {
    return state.triageEscalated.has(chainKey);
  }

  /**
   * 人工答复后清零这条链的重做预算与转人工标记：答复即授权。
   * 不重置时，后续判定将静默降级，派单停在 reported 等不到结论。
   */
  resetTriageChain(chainKey: string): void {
    if (!chainKey) return;
    state.triageRedo.delete(chainKey);
    state.triageEscalated.delete(chainKey);
  }

  // 登记这条派生链已转人工裁决；已登记过返回 false。
  markTriageEscalated(chainKey: string): boolean {
    if (state.triageEscalated.has(chainKey)) return false;
    state.triageEscalated.add(chainKey);
    return true;
  }

  pumpTriage(): void {
    while (state.triageRunning < LIMITS.triagePoolMax) {
      const job = state.triageQueue.shift();
      if (!job) return;
      state.triageRunning += 1;
      void job
        .run()
        .catch(() => {
          // 判定失败不重试：申报已入事件流。
        })
        .finally(() => {
          state.triageRunning -= 1;
          MqService.of().pumpTriage();
        });
    }
  }

  // 判定入池后立即返回。调用方须先完成所有同步读盘准备。
  enqueueTriage(root: string, run: () => Promise<void>, onDrop?: () => void): void {
    if (state.triageQueue.length >= LIMITS.triageQueueMax) {
      const dropped = state.triageQueue.shift();
      LedgerModel.of().recordEvent(root, "mq_triage_dropped", {
        reason: "判定队列堆积，丢弃最早一条",
        queued: state.triageQueue.length
      });
      // 被丢弃的条目不再产出结论：结束这条条目占用的游标段，否则落盘游标不再推进。
      dropped?.onDrop?.();
    }
    state.triageQueue.push({run, onDrop});
    MqService.of().pumpTriage();
  }

  // 登记一段待判定的游标区间：段内每产生一条结论调用一次 `settleCursorSegment`。
  openCursorSegment(root: string, offset: number, remaining: number): CursorSegment {
    const seg: CursorSegment = {root, offset, remaining};
    state.cursorSegments.push(seg);
    return seg;
  }

  /**
   * 一条判定落地：段内计数减一，减到零才将落盘游标推过这段。
   * 推进按段首顺序进行，前一段未落地时，后面的段即使运行完也不越过前一段。
   */
  settleCursorSegment(seg: CursorSegment): void {
    if (seg.remaining > 0) seg.remaining -= 1;
    if (seg.remaining > 0) return;
    for (let head = state.cursorSegments[0]; head && head.remaining <= 0; head = state.cursorSegments[0]) {
      const done = state.cursorSegments.shift() as CursorSegment;
      MqModel.of().commitCursor(done.root, done.offset);
    }
  }

  /**
   * 验收对账材料：取送达过目标派单的记录（delivered_by，老记录回退 target），附 capitalist report --outcome 的逐条结论。
   * 无结论的记为“未给结论”，验收按未完成处理。监工通知（权限裁决等）不属于待落实要求，不纳入。
   */
  directiveLedgerFor(root: string, d: Dispatch | undefined): string[] {
    if (!d) return [];
    const rows = DirectivesModel.of()
      .directivesOfDispatch(DirectivesModel.of().listDirectives(root), d)
      .filter((r) => DirectiveRefRules.of().requiresOutcome(r));
    return rows.slice(-12).map((r) => {
      const ref = DirectiveRefRules.of().directiveShortRef(r);
      const note = String((r as { outcome_note?: string }).outcome_note ?? "").trim();
      const outcome = String((r as { outcome?: string }).outcome ?? "").trim();
      const verdict = outcome ? `${outcome}${note ? `（${note}）` : ""}` : "未给结论";
      const owner = DirectiveRefRules.of().ownerOf(r) || "未送达";
      return `[${ref}] ${String(r.text ?? "").replace(/\s+/g, " ").slice(0, 180)} ｜ 归属：${owner} ｜ 结论：${verdict}`;
    });
  }

  userWordsFor(root: string, d: Dispatch | undefined): string[] {
    if (!d) return [];
    // 监工通知（权限裁决等）由监工下发，并非用户指令，不纳入“用户最近的定向消息”，避免被当作用户要求提供给监工。
    const hit = DirectivesModel.of()
      .directivesOfDispatch(DirectivesModel.of().listDirectives(root), d)
      .filter((r) => DirectiveRefRules.of().requiresOutcome(r));
    return hit
      .slice(-6)
      // 用本地时间，与界面一致；见 core/clock.ts。
      .map((r) => `${ClockUtils.clockOf((r as { at?: string }).at)} ${String(r.text ?? "").slice(0, 200)}`);
  }

  /**
   * 消费申报队列。判定与执行分离：模型只给结论，状态写入走既有原语。
   * 通道故障时 fallback=true，不执行动作，消息仍入事件流。
   * 游标处理完才提交；中途异常导致的重读由去重挡住。
   */
  // 申报本身先记一条事件 + 一行终端明细；派生链取派单的 lineage，不能用派单号。
  private recordMqMessage(root: string, msg: MqMessage): void {
    // 申报跳转要用派单记录的派生链（lineage）构造会话键，不能用派单号（`2-1` 与 lineage `1-1` 不同）。
    const src = msg.dispatch ? DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch) : undefined;
    const srcLineage = String((src as (Dispatch & { lineage?: string }) | undefined)?.lineage ?? "");
    LedgerModel.of().recordEvent(root, "mq_message", {
      id: msg.id,
      from: msg.from,
      dispatch: msg.dispatch,
      shard: msg.shard,
      ...(srcLineage ? {lineage: srcLineage} : {}),
      kind: msg.kind,
      severity: msg.severity,
      needs: msg.needs,
      text: String(msg.text ?? "").slice(0, 400),
      evidence: msg.evidence ? String(msg.evidence).slice(0, 600) : "",
    });
    ActionLogService.of().detail(
      `[监工] 申报 ${msg.from || "?"} - ${msg.kind}（${msg.severity}）：` +
      `${String(msg.text ?? "").slice(0, 70)}`,
    );
  }

  // 按 id 挡游标回退导致的重读；表超限时先删过期项，仍超限再删最早的一半。
  private idSeenBefore(triageState: typeof state, msg: MqMessage): boolean {
    if (!msg.id) return false;
    if (triageState.triagedIds.has(msg.id)) {
      ActionLogService.of().detail(`[监工] 这条申报已判定（${msg.id}），仅记录、不重复判定`);
      return true;
    }
    triageState.triagedIds.set(msg.id, Date.now());
    if (triageState.triagedIds.size > LIMITS.triagedIdsMax) {
      const cutoff = Date.now() - LIMITS.triageDedupeMs * 6;
      for (const [id, at] of triageState.triagedIds) if (at < cutoff) triageState.triagedIds.delete(id);
      // 仍超限时移除最早的一半，防止表无限增长。
      if (triageState.triagedIds.size > LIMITS.triagedIdsMax) {
        const keys = [...triageState.triagedIds.keys()].slice(0, Math.floor(LIMITS.triagedIdsMax / 2));
        for (const k of keys) triageState.triagedIds.delete(k);
      }
    }
    return false;
  }

  // 时间窗挡同类连发；done 只受 id 约束（打回后重报是新事实）。
  private sameKindTooSoon(triageState: typeof state, msg: MqMessage): boolean {
    if (String(msg.kind) === "done") return false;
    const key = `${msg.from}|${msg.kind}`;
    if (Date.now() - (triageState.triagedAt.get(key) ?? 0) < LIMITS.triageDedupeMs) {
      ActionLogService.of().detail(`[监工] 同类申报刚判定（${key}），本条仅记录、不重复判定`);
      return true;
    }
    triageState.triagedAt.set(key, Date.now());
    return false;
  }

  // 判定入参：派单规则、证据、工作区变动、逐条对账材料。
  private async triageArgsOf(
    root: string,
    msg: MqMessage,
    d: Dispatch | undefined,
    same: Dispatch[],
    workspace: string[],
  ): Promise<Parameters<TriageService["triage"]>[0]> {
    // 调度层同时接收 added_reqs 与定向到目标派单（或所属链）的插话，避免按旧规则审新增要求。
    const addedReqs = d && Array.isArray(d.added_reqs) ? d.added_reqs.map(String) : [];
    return {
      root,
      msg,
      action: String(d?.action ?? ""),
      failures: same.length,
      live: LoopWorkersService.of().liveWorkers(root).length,
      capacity: Math.max(1, Number(SupervisorRecordModel.of().loadSupervisor(root)?.max_workers ?? 1) || 1),
      acceptance: String(d?.acceptance ?? ""),
      recent: same.slice(-3).map((x) => `${x.id}：${String(x.note ?? "无说明").slice(0, 140)}`),
      addedReqs,
      // 报告证据（capitalist report --evidence）；老记录缺少证据字段时由 triage 回落。
      evidence: String((d as (Dispatch & { report_evidence?: string }) | undefined)?.report_evidence ?? ""),
      workspace,
      userWords: MqService.of().userWordsFor(root, d),
      // 逐条对账材料：送达目标派单的每条要求及相应结论，见 directiveLedgerFor。
      directiveLedger: MqService.of().directiveLedgerFor(root, d),
      // 上报等裁决期间收到的答复：没有投递点，只能随本次裁决交回，判定须以这些答复为依据。
      pendingReply: String(d?.pending_reply ?? ""),
      // 关联派单：判定过程进度挂到该派单的工作进程气泡上；无派单的全局判定为空串，只进监工状态行。
      dispatchId: d ? String(d.id) : "",
    };
  }

  /**
   * 判定异步入池：同一轮调度内只做同步读盘，同步等待会阻塞收割与派单；
   * 并发由 TRIAGE_POOL_MAX 限制。`seg` 是这条申报所属的游标段，结论落地后才结束。
   */
  private scheduleTriage(
    root: string,
    taskState: TaskState,
    msg: MqMessage,
    out: (s: string) => void,
    d: Dispatch | undefined,
    same: Dispatch[],
    seg: CursorSegment,
  ): void {
    const settle = () => MqService.of().settleCursorSegment(seg);
    MqService.of().enqueueTriage(
      root,
      async () => {
        try {
          /*
           * 工作区变动在异步池内采集：git 调用走外部进程，放在调度轮次内会阻塞调度。
           * 非版本控制目录返回空数组。
           */
          const workspace = await WorkspaceFactsService.of().workspaceFacts(root);
          const verdict = await TriageService.of().triage(await MqService.of().triageArgsOf(root, msg, d, same, workspace));
          LedgerModel.of().recordEvent(root, "mq_triage", {
            msg: msg.id,
            from: msg.from,
            kind: msg.kind,
            decision: verdict.decision,
            why: verdict.why,
            say: verdict.say ?? "",
            fallback: verdict.fallback === true,
            // 记录 fallback 的真因：凭证、超时或输出缺动作行。
            error: verdict.error ?? "",
            // 记录本次判定的输入：证据有无、工作区变动行数。
            had_evidence: Boolean(msg.evidence || (d as { report_evidence?: string } | undefined)?.report_evidence),
            workspace_lines: workspace.length,
          });
          ActionLogService.of().detail(`[监工] 判定 ${msg.kind}：${verdict.decision}。${verdict.why.slice(0, 90)}`);
          VerdictService.of().applyVerdict({root, state: taskState, msg, verdict, out});
        } finally {
          // 无论判定成败，这一条均不再等待：失败时结论已记事件，游标不得随之停滞。
          settle();
        }
      },
      settle,
    );
  }

  async consumeMq(args: {
    root: string;
    policy: Policy;
    state: TaskState;
    out: (s: string) => void;
  }): Promise<void> {
    const {root, state: taskState, out} = args;
    /*
     * 落盘游标要等判定出结论才推进，期间用内存中的读取位置继续向后读取，
     * 否则同一条申报会在每轮重复读取，重复记录事件与终端明细。
     */
    const head = state.cursorRead && state.cursorRead.root === root ? state.cursorRead.offset : undefined;
    const {messages, nextOffset, skipped} = MqModel.of().readPendingMq(root, head);
    if (skipped > 0) {
      ActionLogService.of().detail(`[监工] 申报队列有 ${skipped} 行无法解析，已跳过（不影响后续消息）`);
    }
    state.cursorRead = {root, offset: nextOffset};
    if (messages.length === 0) {
      // 仍有判定在进行时不推进落盘游标：这一段由最后一条结论推进。
      if (state.cursorSegments.length === 0) MqModel.of().commitCursor(root, nextOffset);
      return;
    }

    // 先同步过滤出需要判定的条目，再按条数开一段游标：整段落地才允许越过。
    const jobs: Array<{ msg: MqMessage; d: Dispatch | undefined; same: Dispatch[] }> = [];
    for (const msg of messages) {
      MqService.of().recordMqMessage(root, msg);
      if (!MqModel.of().needsTriage(msg)) continue;
      /*
       * 去重分两道：消息 id 挡游标回退导致的重读；from|kind 时间窗挡同类连发。
       * done 只受 id 约束：打回后重报是新事实，用时间窗合并会丢失。
       */
      if (MqService.of().idSeenBefore(state, msg)) continue;
      if (MqService.of().sameKindTooSoon(state, msg)) continue;

      const dispatches = DispatchReadsModel.of().readDispatches(root);
      const d = dispatches.find((x) => x.id === msg.dispatch);
      const same = dispatches.filter(
        (x) => (x.shard ?? "") === (msg.shard ?? "") && x.status === DISPATCH_STATUS.failed,
      );
      jobs.push({msg, d, same});
    }

    if (jobs.length === 0) {
      if (state.cursorSegments.length === 0) MqModel.of().commitCursor(root, nextOffset);
      return;
    }

    const seg = MqService.of().openCursorSegment(root, nextOffset, jobs.length);
    for (const job of jobs) MqService.of().scheduleTriage(root, taskState, job.msg, out, job.d, job.same, seg);
  }
}

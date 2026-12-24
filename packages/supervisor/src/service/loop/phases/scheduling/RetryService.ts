// 调度重试阶段：回收孤儿指令、筛选可重试链并重新提交失败的派单。

import {RetryLadderService} from "../../schedule/RetryLadderService";
import {DirectiveRefRules} from "../../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../../model/rules/PrerequisitesRules";
import {DispatchPatchModel} from "../../../../model/dispatch/DispatchPatchModel";
import {LIMITS, EFFORT_LEVELS, LoopConfigService} from "../../LoopConfigService";
import {
  SUPERVISOR_STATUS,
  SupervisorRecordModel,
  SupervisorRecord
} from "../../../../model/record/SupervisorRecordModel";
import {WorkerModelSwapModel} from "../../../../model/record/WorkerModelSwapModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../../../model/record/DispatchStatusModel";
import {TextUtils} from "../../../../kernel/util/TextUtils";
import {Lang} from "../../../../kernel/Lang";
import {AgentRegistry} from "../../../../adapter/agent/AgentRegistry";
import {AUTH_REQUIRED_TEXT, FaultService} from "../../../channel/FaultService";
import {DirectivesModel} from "../../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../../DirectivesService";
import {TakeoverModel} from "../../../../model/dispatch/TakeoverModel";
import {StuckService, LIMITS as STUCK_LIMITS} from "../../../worker/StuckService";
import {type Policy, PolicyModel} from "../../../../model/policy/PolicyModel";
import {LeaseModel} from "../../../../model/policy/LeaseModel";
import {ChannelGateService} from "../../ChannelGateService";
import {ChannelModel} from "../../../../model/message/ChannelModel";
import {JsonFileUtils} from "../../../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../../../model/record/LedgerModel";
import {type PauseFile, PauseModel} from "../../../../model/record/PauseModel";
// 文件写锁供调度查询占用，避免派单命中已被占用的文件。
import {FileLockModel} from "../../../../model/record/FileLockModel";
import {IdLockTimeoutError, IdLockModel} from "../../../../model/record/IdLockModel";
import {LocalGuardRules} from "../../../../model/rules/LocalGuardRules";
import {LIMITS as GUARD_LIMITS} from "../../../../model/guard/Limits";
import {MemoryService} from "../../../context/MemoryService";
import {MemoryModel} from "../../../../model/record/MemoryModel";
import {AttachmentsRules} from "../../../../model/rules/AttachmentsRules";
import {MessagesModel} from "../../../../model/message/MessagesModel";
import {TasksModel} from "../../../../model/record/TasksModel";
import {PreemptModel} from "../../../../model/dispatch/PreemptModel";
import {TreeRebuildService} from "../../TreeRebuildService";
import {NewDispatchModel} from "../../../../model/dispatch/NewDispatchModel";
import {GroupOpsModel} from "../../../../model/dispatch/GroupOpsModel";
import {BoardRuntimeService} from "../../board/BoardRuntimeService";
import {TickService} from "../../TickService";
import {StallService} from "../../StallService";
import type {TickRuntime} from "../Types";
import {ReapService} from "../../worker/ReapService";
import {BoardStampService} from "../../board/BoardStampService";
import type {SupervisorOptions} from "../../Types";
import {FailureCascadeService} from "../../failure/FailureCascadeService";
import {RecoverPhase} from "../RecoverPhase";
import {TickMetaPhase} from "../TickMetaPhase";
import {DirectivesPhase} from "../DirectivesPhase";
import {LoopQueriesService} from "../../LoopQueriesService";
import {InboxService} from "../../InboxService";
import {SummaryService} from "../../SummaryService";
import {CopyStandardService} from "../../CopyStandardService";
import {LoopWorkerTerminateService} from "../../worker/LoopWorkerTerminateService";
import {ForestAnomaliesService} from "../../ForestAnomaliesService";
import {DependencyRules} from "../../../../model/rules/DependencyRules";
import {PathLayoutModel} from "../../../../model/record/PathLayoutModel";
import {QuotaService} from "../../QuotaService";
import {TaskStateModel} from "../../../../model/record/TaskStateModel";
import {ProcessStore} from "../../../../domain/worker/ProcessStore";
import {WorkerRegistryService} from "../../../worker/WorkerRegistryService";
import {DispatchWriteModel} from "../../../../model/dispatch/DispatchWriteModel";
import type {TaskState} from "../../../../kernel/Types";
import {DisposeService} from "../../../DisposeService";
import {ReapOrphansService} from "../../../worker/ReapOrphansService";
import {WorkerGuardService} from "../../../worker/WorkerGuardService";
import {SessionLaneService} from "../../../judge/SessionLaneService";
import {ModelPolicyService} from "../../../judge/ModelPolicyService";
import {UsageService} from "../../../usage/UsageService";
import {RootService} from "../../../bootstrap/RootService";
import {StatusLineService} from "../../../StatusLineService";
import {ReopenDispatchService} from "../../../ReopenDispatchService";
import {REOPEN_GRANT} from "../../../../domain/dispatch/ReopenRules";
import {WorkerCommand} from "../../../worker/WorkerCommand";
import {WorkerHandle, type WorkerHost} from "../../../worker/WorkerHandle";
import {BLOCKER_MARKER, BlockerPromptService} from "../../../worker/prompts/BlockerPromptService";
import {OfficialTokenService} from "../../../channel/OfficialTokenService";
import {HostPaths} from "../../../../adapter/agent/HostPaths";
import type {DispatchEx, WorkerSpawnOpts} from "../../actions/Types";
import {PauseFileService} from "../../actions/shared/PauseFileService";
import {ActionLogService} from "../../actions/shared/ActionLogService";
import {LoopIdsService} from "../../actions/shared/LoopIdsService";
import {DispatchMetaService} from "../../actions/shared/DispatchMetaService";
import {RetryStatsService} from "../../actions/shared/RetryStatsService";

interface RetryCandidate {
  // 派生链键（链首派单的 id）。
  chainId: string;
  chain: Dispatch[];
  // 链上最后一个失败派单，补派以该派单为模板。
  last: Dispatch;
  // 链上累计失败次数。
  failures: number;
  // 最近一次失败时刻（epoch 毫秒）。
  lastAt: number;
  // 已达重派硬上限：不再自动补派，需要用户改写要求或介入。
  exhausted: boolean;
  // 阻塞自动重试的裁决原因；空串表示可按退避补派。
  blockReason: "" | "pending" | "hold" | "give_up";
}

export class RetryService {
  private static instance: RetryService | null = null;

  /** 进程内单例。服务不持有状态，root 通过参数传入，多个任务根共用同一实例。 */
  static of(): RetryService {
    return (RetryService.instance ??= new RetryService());
  }

  /**
   * 重派验收规则取链上最近一次监工打回结论（`reject_note`）。
   *
   * 不能取 `review_note`：那是工作进程的申报正文，`markReported` 每次上报都会覆盖，
   * 未经打回的失败单也可能带有 `review_note`。链上没有打回记录时返回空串，不生成“上次打回的结论”段，
   * 避免把申报正文张冠李戴成驳回意见。
   */
  retryAcceptOf(chain: Dispatch[]): string {
    const ordered = chain.slice().sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    for (const r of ordered) {
      const reject = String(r.reject_note ?? "").trim();
      if (reject) return `上次打回的结论：${reject.slice(0, 240)}`;
    }
    return "";
  }

  /**
   * 悬空追加按链（lineage）判定：链上无存活派单时将最新一个改回 open，复用原上下文重新启动。
   * 每轮最多回收一条链。
   */
  rescueOrphanDirectives(root: string, out: (s: string) => void): void {
    const now = Date.now();
    const fresh = DirectivesModel.of().listDirectives(root).filter((r) => {
      if (r.consumed || typeof r.text !== "string") return false;
      const at = Date.parse(String(r.at ?? ""));
      return !Number.isFinite(at) || now - at < LIMITS.orphanRescueHours * 3600_000;
    });
    if (fresh.length === 0) return;

    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const laneOfRow = (d: Dispatch): string =>
      DirectiveRefRules.of().laneKeyOf(d as { shard?: string | null; lineage?: string; id?: string });

    // 未消费插话按指向的链归组；无法归链的不处理。
    const chains = new Map<string, { count: number; latest: number }>();
    for (const r of fresh) {
      let chain = "";
      const target = String((r as { target?: string }).target ?? "");
      if (target && !/^W-/i.test(target)) {
        const d = byId.get(target);
        if (d) chain = PrerequisitesRules.of().lineageOf(d);
      }
      if (!chain && r.lineage) chain = String(r.lineage);
      if (!chain && r.lane) {
        const hit = rows.find((d) => laneOfRow(d) === String(r.lane));
        if (hit) chain = PrerequisitesRules.of().lineageOf(hit);
      }
      if (!chain) continue;
      const at = Date.parse(String(r.at ?? "")) || 0;
      const cur = chains.get(chain);
      chains.set(chain, {count: (cur?.count ?? 0) + 1, latest: Math.max(cur?.latest ?? 0, at)});
    }

    const LIVE: ReadonlySet<string> = new Set([
      DISPATCH_STATUS.open,
      DISPATCH_STATUS.claimed,
      DISPATCH_STATUS.reported,
      DISPATCH_STATUS.review,
    ]);
    for (const [chainId, want] of chains) {
      const chain = rows
        .filter((d) => PrerequisitesRules.of().lineageOf(d) === chainId)
        .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
      if (chain.length === 0) continue;
      if (chain.some((d) => LIVE.has(String(d.status)))) continue;
      const last = chain[chain.length - 1] as Dispatch;
      if (last.status !== DISPATCH_STATUS.done && last.status !== DISPATCH_STATUS.canceled && last.status !== DISPATCH_STATUS.failed) continue;
      /*
       * 只有失败的派单能由监工重开。用户手动结束的派单体现明确意图，done 的派单已经交付，
       * 两者均不应因“有追加未读”被静默放回队列；要继续，须由用户明确重开。
       */
      if (last.status !== DISPATCH_STATUS.failed) {
        LedgerModel.of().recordEvent(root, "directive_rescue_skipped", {
          dispatch: last.id,
          status: last.status,
          count: want.count,
        });
        ActionLogService.of().detail(
          `[监工] ${last.id} 已${last.status === DISPATCH_STATUS.canceled ? "被用户结束" : "完成"}，` +
          `${want.count} 条追加未投递；如需继续执行，请明确重开该派单`,
        );
        continue;
      }
      // 同一派单 10 分钟内只回收一次，避免追加无法领取时反复重开与启动进程。
      const lastRescue = Date.parse(String((last as { rescued_at?: string }).rescued_at ?? "")) || 0;
      if (lastRescue && now - lastRescue < 10 * 60_000) continue;
      // 追加早于失败时刻的不回收：该批内容在失败前已被读取。
      const endedAt = Date.parse(String((last as { done_at?: string }).done_at ?? last.at ?? "")) || 0;
      if (want.latest && endedAt && want.latest <= endedAt) continue;

      const why = `有 ${want.count} 条未读的用户追加`;
      const fresh = ReopenDispatchService.of().reopenSettledDispatch(root, last.id, why, REOPEN_GRANT.supervisor);
      if (!fresh.ok) {
        // 失败链也只按监工授权重开：取号冲突留待下一轮，其余按“无可重开”留痕。
        if (fresh.reason === "lock_busy") continue;
        LedgerModel.of().recordEvent(root, "directive_rescue_skipped", {
          dispatch: last.id,
          status: last.status,
          count: want.count,
          reason: fresh.reason,
        });
        continue;
      }
      // 写入 rescued_at，防止重开后立即再次结束的循环。
      DispatchPatchModel.of().patchDispatch(root, fresh.dispatch.id, {rescued_at: new Date().toISOString()} as Partial<Dispatch>);
      LedgerModel.of().recordEvent(root, "directive_rescue", {
        dispatch: fresh.dispatch.id,
        source: last.id,
        from: String(last.status),
        count: want.count,
      });
      ActionLogService.of().detail(`[监工] 派单 ${last.id} ${why}，已新建派单 ${fresh.dispatch.id}`);
      return; // 每轮只处理一条链
    }
  }

  // 一条等待补派的失败链。


  /**
   * 汇总仍停在失败态的派单链。
   *
   * 链上有暂停、后续结果或存活派单时不参与失败恢复。裁决结论保留在 verdict 中，
   * 由自动补派和待命判断分别筛选，避免两处各扫一遍派单而产生判定漂移。
   */
  private failureChains(root: string): RetryCandidate[] {
    // 复验派单由重载流程按批次回填，不参与自动重派。
    const rows = DispatchReadsModel.of().readDispatches(root).filter((d) => d.source !== "reverify");
    if (rows.length === 0) return [];

    /*
     * 按 lineage 分组，不按 action：action 派发时会被重写，按文本去重无法命中。
     * 链上只要有未结束的派单（含 closed）就不再补派。
     */
    const chains = new Map<string, Dispatch[]>();
    for (const d of rows) {
      const key = PrerequisitesRules.of().lineageOf(d);
      const list = chains.get(key) ?? [];
      list.push(d);
      chains.set(key, list);
    }

    const out: RetryCandidate[] = [];
    for (const [chainId, chain] of chains) {
      const failed = chain.filter((x) => x.status === DISPATCH_STATUS.failed);
      if (failed.length === 0) continue;
      // 链上仍有暂停派单：用户未唤醒，不补派；否则会绕过暂停而重复执行。
      if (chain.some((x) => LoopQueriesService.of().isHeldUnsettled(x))) continue;
      if (chain.some((x) => LoopQueriesService.of().chainHasOutcomeOrLive(x))) continue;

      const hasVerdict = (verdict: string): boolean =>
        chain.some((x) => String((x as DispatchEx).retry_verdict ?? "") === verdict);
      const blockReason = hasVerdict("pending")
        ? "pending"
        : hasVerdict("hold")
          ? "hold"
          : hasVerdict("give_up")
            ? "give_up"
            : "";

      const last = failed.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] as Dispatch;
      const lastAt = Math.max(...failed.map((x) => Date.parse(String(x.done_at ?? x.at ?? "")) || 0));
      out.push({
        chainId,
        chain,
        last,
        failures: failed.length,
        lastAt,
        exhausted: failed.length >= FailureCascadeService.LIMITS.hardStopFailures,
        blockReason,
      });
    }
    return out;
  }

  /**
   * 等待补派的失败链。
   *
   * 判据：链上有失败派单、链上无存活派单、未被判定为放弃或暂停、无暂停标记。
   * 退避窗口内的链也算在内：补派确实要等退避窗口结束，但对“任务是否已完成”来说这条链仍属未完成。
   * 少了这一条，监工会在退避窗口里判任务完成并转待命，失败派单将不再被重派。
   */
  pendingRetryChains(root: string): RetryCandidate[] {
    return this.failureChains(root).filter((c) => c.blockReason === "");
  }

  /**
   * 待命阶段是否还有失败恢复工作。
   *
   * 模型裁决期间结论为 pending；裁决为 retry 后还要等退避窗口。这两种情况都不能转入只处理
   * 插话的待命分支，否则退避结束后没有调度轮次调用 requeueFailed，看板会一直显示待重派。
   * hold/give_up 已转人工或等待级联提问，由提问、阻塞或用户操作唤醒。
   */
  hasPendingRecovery(root: string): boolean {
    return this.failureChains(root).some((c) => {
      if (c.blockReason === "pending") return true;
      return c.blockReason === "" && !c.exhausted;
    });
  }

  requeueFailed(root: string, out: (s: string) => void): void {
    for (const {chainId, chain, last: d, failures, lastAt, exhausted} of this.pendingRetryChains(root)) {
      const de = d as DispatchEx;

      if (exhausted) {
        ActionLogService.of().detail(`[监工] 派单“${String(de.title ?? d.action).slice(0, 30)}”已失败 ${failures} 次，停止重派（改写要求后重派，或执行 capitalist fix）`);
        continue;
      }
      // 退避窗口未结束：等待下一轮，链仍视为未完成，不判定任务完成。
      if (Date.now() - lastAt < this.retryDelayMs(failures)) continue;

      const issued = LoopIdsService.of().issueDispatchId(root, d.id);
      if (!issued.id) {
        ActionLogService.of().detail(`[监工] 补派未执行（${d.id}）：${issued.error?.message ?? "取号锁被占用"}`);
        continue;
      }
      const id = issued.id;
      const accept = this.retryAcceptOf(chain);
      /*
       * 卡点经 appendSection / BLOCKER_MARKER 写入 action 的追加段：action 重启后必须读取，
       * 且会话指纹在 marker 之前截断，不计入追加段。
       */
      const prevBlocker = failures > 0 ? BlockerPromptService.of().findPreviousBlocker(root, {lineage: chainId}) : null;
      // 重派时剥离正文中的附件行并将 atts 清零，避免附件逐轮累积。
      const rec = NewDispatchModel.of().deriveDispatch(d, {
        id,
        shard: "",
        action: prevBlocker
          ? DirectivesModel.of().appendSection(AttachmentsRules.of().stripAttachments(String(d.action ?? "")), BLOCKER_MARKER, BlockerPromptService.of().blockerLines(prevBlocker))
          : AttachmentsRules.of().stripAttachments(String(d.action ?? "")),
        source: "adhoc",
        // attempt 按整条链的失败次数计算。
        attempt: failures + 1,
        urgent: true,
        atts: [],
        // 继承 lineage，供下次重派识别同一任务。
        lineage: chainId,
        // role=fix 的重派改用新会话，不复用上一次修复的上下文。
        tags: d.tags ? (d.role === "fix" ? [`fix-${id.slice(-6)}`] : d.tags) : undefined,
        // retry_accept 写入独立字段，不拼入 action：避免改变会话指纹而导致上下文丢失。
        retryAccept: accept,
        // 重派继承树边（含分组）、标题、标签、模型、角色与多前置。
        keys: ["tree", "title", "tags", "model", "role", "after"],
      });
      NewDispatchModel.of().commitDispatch(root, rec);
      LedgerModel.of().recordEvent(root, "dispatch_retry", {
        dispatch: id,
        shard: "",
        attempt: rec.attempt ?? 1,
        previous_failures: failures,
        source: "adhoc",
      });
      ActionLogService.of().detail(
        `[监工] 重派 ${id}（第 ${rec.attempt} 次，上次 ${d.note ?? "失败"}）：` +
        `${String(de.title ?? d.action).slice(0, 40)}`,
      );
    }
  }

  /**
   * 将目标派单已终结的未消费追加改回队列：判据为插话未消费、明确指向某个派单、目标派单不在进行中。
   * 无 target 的旧记录不推断归属。
   *
   * 只有失败的派单会重开新派单；完成与被用户关闭的派单保持终态，这类追加将标记为不再投递，并写明原因，
   * 否则这些派单会一直挂在队列中每轮重试一次。
   */
  drainSettledDirectives(
    root: string,
    out: (s: string) => void = () => {
    },
    policy?: Policy,
  ): string[] {
    const live: ReadonlySet<string> = new Set([
      DISPATCH_STATUS.open,
      DISPATCH_STATUS.claimed,
      DISPATCH_STATUS.reported,
      DISPATCH_STATUS.review,
    ]);
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d]));
    const reopened: string[] = [];
    const dropped = new Set<string>();

    /*
     * 派生链上已有进行中派单时不再重开。
     *
     * 重开是新建派单、旧派单保持终态，所以指令的 target 仍指向旧派单；无这条判据，同一条未消费
     * 追加会在每一轮均开一个新派单。追加本身会由新派单在启动时按 lineage 领走。
     */
    const chainOf = (d: Dispatch): string => PrerequisitesRules.of().lineageOf(d);
    const liveChains = new Set(
      rows.filter((d) => live.has(String(d.status ?? ""))).map((d) => chainOf(d)),
    );
    for (const r of DirectivesModel.of().listDirectives(root)) {
      if (r.consumed) continue;
      const target = String((r as { target?: unknown }).target ?? "");
      if (!target) continue;
      if (dropped.has(target)) continue;
      const d = byId.get(target);
      if (!d) continue;
      const st = String(d.status ?? "");
      if (live.has(st)) continue;
      if (reopened.includes(target)) continue;
      // 同一派生链已有运行中的派单：追加内容等待该派单启动后领取，不重复创建派单。
      if (liveChains.has(chainOf(d))) continue;

      /*
       * 补投递仅适用于失败的派单：完成、关闭、被接替均为终态。终态派单不再复活，但追加不能一直
       * 挂在队列里每轮重试一次，必须标记为未投递并写明原因。
       */
      if (st !== DISPATCH_STATUS.failed) {
        const why = `目标派单 ${target} 已终结（${st}），追加无处投递`;
        const marked = DirectivesService.of().dropDirectivesFor(root, target, why);
        dropped.add(target);
        if (marked.length > 0) {
          LedgerModel.of().recordEvent(root, "directive_dropped", {
            dispatch: target,
            from: st,
            count: marked.length,
            reason: why,
          });
          ActionLogService.of().detail(`[监工] 追加内容无法投递：目标派单 ${target} 已终结（${st}），${marked.length} 条已标记不再重投`);
        }
        continue;
      }
      const why = `追加内容补投递（${st} -> 重开）`;
      const fresh = ReopenDispatchService.of().reopenSettledDispatch(root, target, why, REOPEN_GRANT.supervisor);
      if (!fresh.ok) {
        ActionLogService.of().detail(
          fresh.reason === "lock_busy"
            ? `[监工] 追加补投递未执行：${target} 取号锁被占用，下一轮再试`
            : `[监工] 追加补投递未执行：${target} 不可重开（${fresh.reason}）`,
        );
        continue;
      }
      LedgerModel.of().recordEvent(root, "directive_reopen", {
        dispatch: fresh.dispatch.id,
        source: target,
        from: st,
        text: String(r.text ?? "").slice(0, 200),
      });
      ActionLogService.of().detail(`[监工] 追加的目标派单 ${target} 已终结（${st}），已新建派单 ${fresh.dispatch.id} 补投递`);
      reopened.push(fresh.dispatch.id);
      // 同一轮内这条链后续的追加均归入新派单，不再分别开派单。
      liveChains.add(chainOf(fresh.dispatch));
    }
    return reopened;
  }

  /**
   * 第 n 次失败后的等待时长：第 n 级阶梯值叠加 ±{@link retryJitterRatio} 的随机抖动，以阶梯末级为上限。
   * `rand` 供测试注入，默认使用 Math.random。
   */
  retryDelayMs(failures: number, rand: () => number = Math.random): number {
    if (failures <= 0) return 0;
    const delays = RetryLadderService.of().retryDelaysMs();
    const index = Math.min(failures - 1, delays.length - 1);
    const base = delays[index] ?? 0;
    if (!(base > 0)) return 0;
    const ratio = RetryLadderService.of().retryJitterRatio();
    const jittered = ratio > 0 ? base * (1 + (rand() * 2 - 1) * ratio) : base;
    const ceiling = delays[delays.length - 1] ?? base;
    return Math.max(0, Math.min(Math.round(jittered), Math.round(ceiling)));
  }
}

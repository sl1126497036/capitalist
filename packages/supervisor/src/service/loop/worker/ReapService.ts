/**
 * 回收与卡点处置：清理已结束派单的进程、判定停滞与卡点、刷新会话占用。
 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {WorkerLivenessUsecase} from "../../../domain/worker/WorkerLivenessUsecase";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../DirectivesService";
import {FileLockModel} from "../../../model/record/FileLockModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {workers as workersLoc} from "../../../model/record/PathLayoutModel";
import {
  STUCK_KIND,
  WORKER_STATUS,
  WorkerLiveness,
  WorkersModel,
  WorkerRecord
} from "../../../model/record/WorkersModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {ProcessStore} from "../../../domain/worker/ProcessStore";


import {ModelPolicyService} from "../../judge/ModelPolicyService";
import {MODEL_SCHEDULE_FAILED_TEXT} from "../../../model/rules/ModelIdentityRules";
import {SessionLaneService} from "../../judge/SessionLaneService";
import {UsageService, type UsageFigures} from "../../usage/UsageService";
import {StuckService, LIMITS as STUCK_LIMITS, StuckEvidence} from "../../worker/StuckService";


import {WorkerTerminateService} from "../../worker/WorkerTerminateService";
import {ActionLogService} from "../actions/shared/ActionLogService";
import type {DispatchEx} from "../actions/Types";
import {FailureCascadeService} from "../failure/FailureCascadeService";
import {StallService} from "../StallService";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";


// 本文件的阈值。调参只改这里。
export const LIMITS = Object.freeze({
  // 两次重复度探测之间的最小间隔。
  loopProbeGapMs: 10_000,
});


// 本模块的可变状态。模块外不可见。
const moduleState = {
  // 重复度探测节流表：工作进程 id -> 上次探测时刻。
  loopProbeAt: new Map<string, number>(),
  /**
   * 运行中按日志增量刷新会话占用，会话闸门据此读到运行中会话的实时数值而非仅退出时的终值。
   * 日志字节数未变则跳过；变化才经 `workerUsage` 估算写回 `ctx_used`，同一日志按 offset 增量解析。
   * `seen` 记上次处理的字节数，日志增长是重算的唯一信号。
   */
  laneUsageSeen: new Map<string, number>(),
  /**
   * 已处置过跨身份模型替换的工作进程集合，键为 `${root}::${workerId}`。
   * 运行中刷新与收尾核对均会触发本逻辑，同一进程只中止并判定失败一次；监工重启后，
   * 允许在收尾阶段补做一次处置。
   */
  modelResolvedSeen: new Set<string>(),
};


// 卡点处置结果：`kept` 保留进程，`killed` 判定失败重派，`reap` 无可送达派单、交回 reap 收尾。
export type StuckAction = "kept" | "killed" | "reap";

export class ReapService {
  private static instance: ReapService | null = null;

  static of(): ReapService {
    return (ReapService.instance ??= new ReapService());
  }

  // 判定失败时先终止工作进程并确认退出、记 worker_killed 事件，再落终态；进程已不在时不发信号、不记事件。
  killJudgedWorker(root: string, w: WorkerRecord, stale: boolean, out: (s: string) => void): void {
    // 可见窗口不由监工管理；pid 非法或为监工自身（记录损坏）时不发信号。
    if (w.mode === "visible" || w.pid <= 0 || w.pid === process.pid) return;
    const how = WorkerTerminateService.of().killTree(w.pid);
    if (how === "gone") return;
    const confirmed = how !== "unconfirmed";
    LedgerModel.of().recordEvent(root, "worker_killed", {
      worker: w.id,
      dispatch: w.dispatch,
      pid: w.pid,
      how,
      confirmed,
      stale,
    });
    ActionLogService.of().detail(
      `[监工] 工作进程 ${w.id}（pid ${w.pid}）已${how === "term" ? "软终止" : how === "kill" ? "强制终止" : "终止但未确认退出"}${
        confirmed ? "" : "可能有残留进程，需人工核查"
      }`,
    );
  }

  // 返回工作进程日志距最后一次输出的秒数；读取不到日志（未建、已删）时按无穷大处理。
  logIdleSec(log: string, nowMs = Date.now()): number {
    return WorkerLivenessUsecase.of().logIdleSec(log, nowMs);
  }

  // 按 10 秒节流探测日志重复；两次探测之间沿用工作进程记录中已判定的卡点类型，未探测不清除卡点。
  probeLooping(w: WorkerRecord, logFile: string, nowMs: number, force = false): ReturnType<StallService["looksLooping"]> {
    const last = moduleState.loopProbeAt.get(w.id) ?? 0;
    if (!force && nowMs - last < LIMITS.loopProbeGapMs) {
      if (w.stuck && (w.stuck.kind === STUCK_KIND.retry || w.stuck.kind === STUCK_KIND.error_loop)) {
        return {looping: true, sample: w.stuck.why, times: 0, tail: StuckService.of().readLogTail(logFile, 120)};
      }
      return {looping: false, sample: "", times: 0, tail: []};
    }
    moduleState.loopProbeAt.set(w.id, nowMs);
    return StallService.of().looksLooping(logFile);
  }

  /**
   * 卡点判定与干预。心跳续写或日志增长任一在窗口内发生即视为有推进，两者均过期才进入分类与干预。
   * 处置顺序固定：先清已恢复卡点；同一类干预已两次且观察窗口已过则判定失败重派；否则写一次指导到
   * `direct.jsonl`，由工作进程下次工具调用前的 hook 领取。干预按次计数，两次至少隔 {@link stuckGapSec}。
   */
  // 心跳与日志均正常、重复度也不高：清除残留卡点标记后保留进程。
  private clearStuckIfRecovered(
    root: string,
    w: WorkerRecord,
    live: WorkerLiveness,
    looping: boolean,
  ): boolean {
    if (!live.alive || looping) return false;
    if (w.stuck) {
      WorkersModel.of().saveWorker(root, {...w, stuck: undefined});
      LedgerModel.of().recordEvent(root, "stuck_cleared", {
        worker: w.id,
        dispatch: w.dispatch,
        kind: w.stuck.kind,
        attempts: w.stuck.attempts,
      });
      ActionLogService.of().detail(`[监工] 工作进程 ${w.id} 已恢复推进（${w.stuck.label}解除），卡点标记清除`);
    }
    return true;
  }

  /**
   * 写入 `direct.jsonl` 只表示排进 hook 通道；`consumed` 由领取方置位，是送达的唯一可信证据。
   * 发现已被领取时将 prev 标记为 delivered，供后续判定按“已送达未生效”处理。
   */
  private markGuidanceDelivered(root: string, w: WorkerRecord, d: Dispatch, prev: WorkerRecord["stuck"]): WorkerRecord["stuck"] {
    if (!prev?.directive_at || prev.delivered) return prev;
    const at = prev.directive_at;
    const took = DirectivesModel.of().listDirectives(root).some((r) => r.at === at && r.consumed);
    if (!took) return prev;
    const next = {...prev, delivered: true, channel: "consumed" as const};
    WorkersModel.of().saveWorker(root, {...w, stuck: next});
    LedgerModel.of().recordEvent(root, "stuck_guidance_delivered", {
      worker: w.id,
      dispatch: d.id,
      kind: next.kind,
      attempts: next.attempts,
    });
    ActionLogService.of().detail(`[监工] 给工作进程 ${w.id} 的卡点指导已被领取（${next.label}，第 ${next.attempts} 次）`);
    return next;
  }

  // 同类干预两次仍不推进：原地重复一类先经模型复查，避免将重复执行误判为死循环；确认停滞后终止进程并重开派单。
  private async killStuckWorker(input: {
    root: string;
    w: WorkerRecord;
    d: Dispatch;
    prev: NonNullable<WorkerRecord["stuck"]>;
    ev: StuckEvidence;
    live: WorkerLiveness;
    looped: ReturnType<StallService["looksLooping"]>;
  }): Promise<StuckAction> {
    const {root, w, d, prev, ev, live, looped} = input;
    if (looped.looping) {
      const verdict = await StallService.of().reviewLooping({
        root,
        worker: w.id,
        shard: String(w.shard ?? ""),
        action: String((d as { action?: string }).action ?? ""),
        tail: looped.tail,
      });
      if (verdict.reviewed && !verdict.kill) {
        WorkersModel.of().saveWorker(root, {
          ...w,
          stuck: {...prev, last_at: new Date(live.log_idle_sec === -1 ? Date.now() : Date.now()).toISOString()}
        });
        ActionLogService.of().detail(`[监工] 工作进程 ${w.id} 重复度高但模型判断仍在推进（${verdict.why}），暂不判定失败`);
        return "kept";
      }
    }
    const note =
      `停滞（${ev.label}）：同类指导已下发 ${prev.attempts} 次均未生效。` +
      `判定依据：${ev.why}。指导发送方式：${
        prev.channel === "consumed" ? "已通过 hook 通道送达" : prev.channel === "hook" ? "已写入 hook 通道但工作进程未领取" : "写入失败"
      }。`;
    ReapService.of().killJudgedWorker(root, w, true, ActionLogService.of().detail);
    WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.failed, stuck: prev});
    FailureCascadeService.of().failDispatchAndJudge(root, d, note, ActionLogService.of().detail);
    LedgerModel.of().recordEvent(root, "stuck_killed", {
      worker: w.id,
      dispatch: d.id,
      shard: d.shard ?? "",
      kind: ev.kind,
      label: ev.label,
      why: ev.why,
      attempts: prev.attempts,
      heartbeat_age_sec: live.heartbeat_age_sec,
      log_idle_sec: live.log_idle_sec,
    });
    ActionLogService.of().detail(`[监工] 工作进程 ${w.id} 判定停滞（${ev.label}，指导 ${prev.attempts} 次未生效），终止进程并重开派单 ${d.id}`);
    return "killed";
  }

  // 记录本次卡点判定与指导：两条事件一起写，`written` 表示已写入送达通道。
  private recordGuidance(input: {
    root: string;
    w: WorkerRecord;
    d: Dispatch;
    ev: StuckEvidence;
    live: WorkerLiveness;
    looped: ReturnType<StallService["looksLooping"]>;
    attempts: number;
    delivered: boolean;
    channel: string;
    text: string;
  }): void {
    const {root, w, d, ev, live, looped, attempts, delivered, channel, text} = input;
    LedgerModel.of().recordEvent(root, "stuck_detected", {
      worker: w.id,
      dispatch: d.id,
      shard: d.shard ?? "",
      kind: ev.kind,
      label: ev.label,
      why: ev.why,
      attempts,
      heartbeat_age_sec: live.heartbeat_age_sec,
      log_idle_sec: live.log_idle_sec,
      looping: looped.looping,
    });
    LedgerModel.of().recordEvent(root, "stuck_intervention", {
      worker: w.id,
      dispatch: d.id,
      kind: ev.kind,
      attempts,
      // written 表示已写入送达通道；送达另由 stuck_guidance_delivered 事件记录。
      written: delivered,
      channel,
      text: text.slice(0, 400),
    });
  }

  // 发一次指导。次数从 1 开始；同类卡点沿用同一个 since，便于看板显示卡点持续时间。
  private issueGuidance(input: {
    root: string;
    w: WorkerRecord;
    d: Dispatch;
    prev: WorkerRecord["stuck"];
    ev: StuckEvidence;
    live: WorkerLiveness;
    looped: ReturnType<StallService["looksLooping"]>;
    nowMs: number;
  }): StuckAction {
    const {root, w, d, prev, ev, live, looped, nowMs} = input;
    const attempts = (prev?.attempts ?? 0) + 1;
    const text = StuckService.of().buildIntervention(ev, live.log_idle_sec, attempts);
    let delivered = false;
    let directiveAt: string | undefined;
    try {
      const rec = DirectivesService.of().appendDirective(root, {
        text,
        target: d.id,
        shard: d.shard ?? null,
        lineage: PrerequisitesRules.of().lineageOf(d),
        lane: DirectiveRefRules.of().laneKeyOf(d as { shard?: string | null; lineage?: string; id?: string }),
        via: "capitalist",
        // 卡点指导发给工作进程，界面按转告口吻显示，不照抄原文。
        audience: "worker",
      });
      delivered = rec !== null;
      directiveAt = rec?.at;
    } catch {
      delivered = false;
    }
    const state = StuckService.of().stuckStateOf({
      ev,
      guidance: text,
      attempts,
      ...(prev?.since ? {since: prev.since} : {}),
      now: nowMs,
      // delivered 初始为 false，待领取方置 consumed 后才置真。
      delivered: false,
      channel: delivered ? "hook" : "failed",
      ...(directiveAt ? {directiveAt} : {}),
    });
    WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.running, stuck: state});
    ReapService.of().recordGuidance({root, w, d, ev, live, looped, attempts, delivered, channel: state.channel, text});
    ActionLogService.of().detail(
      `[监工] 工作进程 ${w.id} 判为卡点（${ev.label}）：心跳 ${live.heartbeat_age_sec}s、` +
      `日志 ${live.log_idle_sec < 0 ? "无" : `${live.log_idle_sec}s`} 无更新；` +
      `已下发第 ${attempts} 次指导（${delivered ? "hook 通道，等待领取" : "写入失败，需人工介入"}）`,
    );
    if (!delivered) {
      ActionLogService.of().detail(`[监工] 指导未送达工作进程 ${w.id}：看板任务卡已标注卡点与建议，需人工介入`);
    }
    return "kept";
  }

  async handleStuckWorker(
    root: string,
    w: WorkerRecord,
    opts: {
      heartbeatSec: number;
      stuckSec: number;
      nowSec: number;
      out: (s: string) => void;
      // 调用方已经做过的重复度探测，避免同一轮重复读取日志。
      looped?: ReturnType<StallService["looksLooping"]>;
    },
  ): Promise<StuckAction> {
    const nowMs = opts.nowSec * 1000;
    const live = WorkerLivenessUsecase.of().probe(w, {
      heartbeatSec: opts.heartbeatSec,
      logStallSec: opts.stuckSec,
      nowMs,
    });
    const logFile = w.log || workersLoc.output(root, w.id);
    // 心跳与日志正常的原地重复进程无法靠静默判据发现，故日志新鲜时仍按节流探测重复度。
    const looped = opts.looped ?? (live.alive ? ReapService.of().probeLooping(w, logFile, nowMs) : {
      looping: false,
      sample: "",
      times: 0,
      tail: []
    });

    if (ReapService.of().clearStuckIfRecovered(root, w, live, looped.looping)) return "kept";

    const d = w.dispatch ? DispatchReadsModel.of().readDispatches(root).find((x) => x.id === w.dispatch) : undefined;
    if (!d || (d.status !== DISPATCH_STATUS.claimed && d.status !== DISPATCH_STATUS.open)) {
      // 无可送达的派单：交回 reap 按进程与心跳收尾。
      return "reap";
    }

    const tail = [
      ...StuckService.of().readLogTail(logFile, 160),
      ...StuckService.of().readLogTail(`${logFile}.err`, 80),
    ].filter((l) => l.trim() !== "");
    const ev: StuckEvidence = StuckService.of().classifyStuck(tail, StuckService.of().repeatSignal(tail));

    const picked = w.stuck && w.stuck.kind === ev.kind ? w.stuck : undefined;
    const prev = ReapService.of().markGuidanceDelivered(root, w, d, picked);
    const gap = prev ? (nowMs - Date.parse(prev.last_at)) / 1000 : Number.POSITIVE_INFINITY;
    if (prev && gap < StuckService.of().stuckGapSec(opts.stuckSec)) return "kept";
    if (prev && prev.attempts >= 2) {
      return ReapService.of().killStuckWorker({root, w, d, prev, ev, live, looped});
    }
    return ReapService.of().issueGuidance({root, w, d, prev, ev, live, looped, nowMs});
  }

  refreshLaneUsage(root: string, dispatches: readonly Dispatch[]): void {
    const alive = new Set<string>();
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      const lane = SessionLaneService.of().laneOfWorker(w);
      if (!lane) continue;
      alive.add(w.id);
      const log = w.log || workersLoc.output(root, w.id);
      const size = StallService.of().logBytes(log);
      if (size <= 0) continue;
      if (moduleState.laneUsageSeen.get(w.id) === size) continue;
      moduleState.laneUsageSeen.set(w.id, size);
      try {
        const u = UsageService.of().workerUsage(w, dispatches);
        // 模型一致性核对不依赖上下文用量，须在 context_used 判空之前执行，避免缺少占用数据时遗漏替换处置。
        ReapService.of().handleModelResolution(root, w, u);
        if (u.context_used === null) continue;
        SessionLaneService.of().recordLaneUsage(root, lane, {
          context_used: u.context_used,
          context_window: u.context_window,
          context_model: u.model,
          replied_at: u.replied_at,
        });
      } catch {
        // 日志正写入、读到半行时跳过，下一轮日志增长后重算。
      }
    }
    // 清除不再运行的工作进程水位，避免随历史进程累积占用内存。
    for (const id of [...moduleState.laneUsageSeen.keys()]) {
      if (!alive.has(id)) moduleState.laneUsageSeen.delete(id);
    }
  }

  // 心跳超 ttl 且进程确已退出时回收文件锁；visible 模式不写心跳，不按此回收。
  private reclaimLocks(root: string): void {
    const {reclaimed} = FileLockModel.of().reap(root);
    for (const r of reclaimed) {
      LedgerModel.of().recordEvent(root, "lock_reclaimed", {path: r.path, holder: r.holder, why: r.why});
      ActionLogService.of().detail(`[监工] 回收文件锁 ${r.path}（${r.holder}：${r.why}）`);
    }
  }

  // 宿主可能未按 `--model` 执行而改用内部别名并轮转，故收尾时扫描一次日志的 model 字段，命中禁用名单则记录事件。
  private checkDeniedModels(root: string, w: WorkerRecord): void {
    try {
      const hostOfRoot = String(SupervisorRecordModel.of().loadSupervisor(root)?.worker_host ?? "");
      const bad = ModelPolicyService.of().deniedModelsUsed(root, hostOfRoot, FailureCascadeService.of().workerLogTail(root, w.id));
      if (!bad.length) return;
      LedgerModel.of().recordEvent(root, "model_fallback_detected", {
        worker: w.id,
        dispatch: w.dispatch,
        used: bad,
        note: "宿主未按 --model 执行，实际使用了禁用名单中的模型",
      });
      ActionLogService.of().detail(`[监工] 工作进程 ${w.id} 实际使用了禁用模型：${bad.join("、")}`);
    } catch {
      // 核对失败不影响收尾。
    }
  }

  /**
   * 核对请求模型与宿主实际回报模型是否为同一身份，并决定处置方式。
   *
   * 拼写变体（如 `hy4-flash-free` 与 `hy4flash-free`）已在用量层归一，本方法不处理；
   * 仅跨身份替换（如免费别名被静默解析为付费模型）才中止该派单：进程仍存活时先终止，
   * 避免继续按非预期模型产生消耗，随后将派单置为失败并写入 `give_up`，不进入重试裁决。
   * 运行中刷新与进程收尾各调用一次，按 root 与进程 id 的组合键去重。
   */
  private handleModelResolution(root: string, w: WorkerRecord, prefetched?: UsageFigures): void {
    try {
      const u = prefetched ?? UsageService.of().workerUsageRow(w, [], root);
      if (u.model_resolution !== "substituted") return;
      const key = `${root}::${w.id}`;
      if (moduleState.modelResolvedSeen.has(key)) return;
      moduleState.modelResolvedSeen.add(key);

      // 收尾路径可能已将进程记录写为终态：重新读盘，仅当进程仍处于运行态时终止并改写为失败状态，避免覆盖退出码。
      const fresh = WorkersModel.of().loadWorker(root, w.id) ?? w;
      if (fresh.status === WORKER_STATUS.running || fresh.status === WORKER_STATUS.starting) {
        ReapService.of().killJudgedWorker(root, fresh, true, ActionLogService.of().detail);
        WorkersModel.of().saveWorker(root, {
          ...fresh,
          status: WORKER_STATUS.failed,
          stop_reason: MODEL_SCHEDULE_FAILED_TEXT,
        });
      }

      const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === w.dispatch);
      const active = !!d && (d.status === DISPATCH_STATUS.claimed || d.status === DISPATCH_STATUS.open);
      if (active && d) {
        FailureCascadeService.of().failDispatchModelBlocked(
          root,
          d,
          {
            worker: w.id,
            requested: u.model_requested,
            actual: u.model_observed || u.model,
            detail: u.model_notice,
          },
          ActionLogService.of().detail,
        );
      } else {
        // 派单已结束或找不到对应派单时不再改写终态；用量行仍保留 substituted 结论，动作日志记录本次核对结果。
        ActionLogService.of().detail(`[监工] 工作进程 ${w.id} 模型核对未通过，${u.model_notice}`);
      }
    } catch {
      // 模型核对逻辑自身抛出异常时，不影响收割与回收主流程。
    }
  }

  // 结束进程并落终态：先结束进程并确认退出，再写记录，最后核对模型与记事件。
  private finishDeadWorker(root: string, w: WorkerRecord, gone: boolean): void {
    ReapService.of().killJudgedWorker(root, w, !gone, ActionLogService.of().detail);

    const status = gone ? WORKER_STATUS.exited : WORKER_STATUS.failed;
    WorkersModel.of().saveWorker(root, {...w, status, exit_code: gone ? 0 : undefined});
    LedgerModel.of().recordEvent(root, "worker_gone", {worker: w.id, dispatch: w.dispatch, pid: w.pid, stale: !gone});
    ReapService.of().checkDeniedModels(root, w);
    ReapService.of().handleModelResolution(root, w);
    ActionLogService.of().detail(`[监工] 工作进程 ${w.id} ${gone ? "已退出" : "心跳超时"}，回收`);
  }

  // 仍存活但信号过期：先判卡点、发指导，同类指导两次无效才判定失败重派。
  private async reapStuckWorker(
    root: string,
    w: WorkerRecord,
    ctx: {
      timeoutSec: number;
      stuckSec: number;
      nowSec: number;
      stale: boolean;
      looped?: Parameters<ReapService["handleStuckWorker"]>[2]["looped"];
    },
  ): Promise<void> {
    const act = await this.handleStuckWorker(root, w, {
      heartbeatSec: ctx.timeoutSec,
      stuckSec: ctx.stuckSec,
      nowSec: ctx.nowSec, out: ActionLogService.of().detail,
      ...(ctx.looped ? {looped: ctx.looped} : {}),
    });
    if (act !== "reap") return;
    // 无可送达派单且判活信号仍在时继续观察，不按死进程处理。
    if (!ctx.stale) return;
    ReapService.of().finishDeadWorker(root, w, false);
  }

  /**
   * 单个运行中进程：判定卡点 → 终止进程 → 落终态。
   * 进程已退出时同步走完；仍存活却疑似卡点的才异步等待判定。无论是否存活均要判卡点：原地重复的进程两个信号均正常。
   */
  private reapWorker(
    root: string,
    w: WorkerRecord,
    timeoutSec: number,
    stuckSec: number,
    nowSec: number,
  ): Promise<void> | void {
    // 可见窗口模式不写心跳，pid 属于启动该进程的 cmd.exe、开窗后即退出，故收尾只以进程写回的 report 为准。
    if (w.mode === "visible") return;
    const gone = w.pid > 0 && !ProcessStore.of().pidAlive(w.pid);
    const stale = !WorkerLivenessUsecase.of().aliveById(root, w.id, {heartbeatSec: timeoutSec, logStallSec: stuckSec});
    if (gone) {
      ReapService.of().finishDeadWorker(root, w, true);
      return;
    }

    // 同步预判跳过健康且无卡点记录的进程，避免对每个健康进程 await 导致 reap 提前让出执行权。
    const logFile = w.log || workersLoc.output(root, w.id);
    const looped = stale || w.stuck ? undefined : ReapService.of().probeLooping(w, logFile, Date.now());
    if (!stale && !w.stuck && !looped?.looping) return;
    return ReapService.of().reapStuckWorker(root, w, {
      timeoutSec,
      stuckSec,
      nowSec,
      stale, ...(looped ? {looped} : {})
    });
  }

  // 认领中的派单若工作进程已退出：给出结论并将该派单收尾；空串表示该派单仍需继续执行。
  private orphanReasonOf(
    root: string,
    d: Dispatch,
    timeoutSec: number,
    stuckSec: number,
    nowSec: number,
  ): { reason: string; w: WorkerRecord | null } {
    const w = d.worker ? WorkersModel.of().loadWorker(root, d.worker) : null;
    if (!w) return {reason: "工作进程记录丢失", w};
    if (w.status === WORKER_STATUS.exited || w.status === WORKER_STATUS.failed || w.status === WORKER_STATUS.done) {
      return {reason: `工作进程 ${w.status}`, w};
    }
    if (w.mode !== "visible" && w.pid > 0 && !ProcessStore.of().pidAlive(w.pid)) {
      WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.exited, exit_code: w.exit_code ?? 0});
      return {reason: "工作进程已退出", w};
    }
    if (w.mode === "visible") return {reason: "", w};
    // 与第一遍同规则：心跳或日志任一在窗口内更新即视为推进，不结束；带 stuck 标记的派单刚发过指导，不提前结束。
    const live = WorkerLivenessUsecase.of().probe(w, {
      heartbeatSec: timeoutSec,
      logStallSec: stuckSec,
      nowMs: nowSec * 1000,
    });
    if (live.alive) {
      if (w.status === WORKER_STATUS.starting) WorkersModel.of().touchWorker(root, w.id, {status: WORKER_STATUS.running});
      return {reason: "", w};
    }
    if (w.stuck) return {reason: "", w};
    ReapService.of().killJudgedWorker(root, w, true, ActionLogService.of().detail);
    WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.failed});
    return {reason: "工作进程心跳与日志均已停滞", w};
  }

  /**
   * 回收：工作进程心跳超时或进程已退出时，将其派单判为失败，等待下一轮按退避间隔重派。
   * 两遍扫描顺序固定：先按工作进程记录判定失败并标终态，再扫全部 claimed 派单就地结束。
   * 心跳超时的进程可能仍存活：先结束进程并确认退出，再判定派单失败，避免留下孤儿进程。
   * 第二遍须遍历全部 claimed 派单；分片并行时只查一个会漏掉其他无人处理的派单。
   */
  async reap(
    root: string,
    timeoutSec: number,
    out: (s: string) => void,
    stuckSec: number = STUCK_LIMITS.defaultStuckSec,
  ): Promise<void> {
    const nowSec = Date.now() / 1000;
    ReapService.of().reclaimLocks(root);

    for (const w of WorkersModel.of().listWorkers(root)) {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      const step = ReapService.of().reapWorker(root, w, timeoutSec, stuckSec, nowSec);
      if (step) await step;
    }

    /*
     * 停下等答复的派单不判失败：工作进程是按 `capitalist ask` 主动停的，再派一条派单只会从头重复同一段，
     * 且两条派单会同时改同一处。答复到达后由 `AnswerService` 重开，回收不再插手。
     */
    const awaiting = new Set(
      InboxModel.of().openInboxAsks(root).map((q) => String(q.dispatch ?? "")).filter(Boolean),
    );

    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (d.status !== DISPATCH_STATUS.claimed) continue;
      if (awaiting.has(String(d.id))) continue;
      const {reason, w} = ReapService.of().orphanReasonOf(root, d, timeoutSec, stuckSec, nowSec);
      if (!reason) continue;

      FailureCascadeService.of().failDispatchAndJudge(root, d, reason, ActionLogService.of().detail);
      LedgerModel.of().recordEvent(root, "dispatch_orphan", {
        dispatch: d.id,
        shard: d.shard ?? "",
        worker: d.worker ?? "",
        worker_status: w?.status ?? "missing",
        reason,
      });
      ActionLogService.of().detail(`[监工] 派单 ${d.id}（${d.shard || "整个派单"}）无进程认领：${reason}，结束并等待重派`);
    }
  }
}

/**
 * 停滞观测：按日志增量判断是否还在推进，判为打转则收尾或强制结束。
 */

import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {Lang} from "../../kernel/Lang";
import {LedgerModel} from "../../model/record/LedgerModel";
import {WorkersModel, WORKER_STATUS} from "../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {ChatAskService} from "../channel/ChatAskService";
import {BrainLaneService} from "../judge/BrainLaneService";
import {SupervisorModelService} from "../judge/SupervisorModelService";
import {WorkerLogService} from "../worker/WorkerLogService";
import {TailUtils} from "../../kernel/util/TailUtils";
import {ActionLogService} from "./actions/shared/ActionLogService";
import type {DispatchEx} from "./actions/Types";
import {FailureCascadeService} from "./failure/FailureCascadeService";
import {ReapService} from "./worker/ReapService";
import {existsSync, statSync} from "node:fs";


// 一个进行中派单的现场快照，用于诊断输出。
export interface InflightSnapshot {
  id: string;
  status: string;
  shard: string;
  // 从派单落地到现在多少秒。
  age_sec: number;
  worker: string;
  // 工作进程号；无记录为 0。
  pid: number;
  // 工作进程日志距最后一次写入多少秒；读不到为 -1。
  idle_sec: number;
  // 工作进程日志字节数。
  log_bytes: number;
  // 进程是否还活着。
  pid_alive: boolean;
}


// 进行中进展快照。
export interface WorkProgress {
  // 进行中（open / claimed）的派单。
  inflight: InflightSnapshot[];
  // 最后一个派单（不论状态）。
  last: { id: string; status: string; shard: string; at: string; note: string } | null;
  // 跨调度轮次的比较签名。
  sig: string;
}


// 用关键词近似判定本派单是否涉及用户可见文案；是否注入文案规范由项目记忆中是否有对应条目决定。
export const COPY_HINT_RE =
  /界面|页面|文案|提示语|提示文字|按钮|菜单|标题|标签|占位|placeholder|toast|弹窗|对话框|看板|文档|帮助|报错信息|错误提示|显示文字|措辞|\bui\b/i;

export class StallService {
  private static instance: StallService | null = null;

  static of(): StallService {
    return (StallService.instance ??= new StallService());
  }

  logBytes(log: string): number {
    try {
      return statSync(log).size;
    } catch {
      return 0;
    }
  }

  /**
   * 采一份进展快照。签名 `sig` 只含“有无前进”的信息：派单 id 与状态、工作进程日志字节数、心跳。
   * 不含时间戳与 `age_sec`，否则每轮调度均变，签名永不相等，停滞检测不会触发。
   */
  workProgress(root: string): WorkProgress {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const nowSec = Date.now() / 1000;
    const nowMs = Date.now();

    const inflight: InflightSnapshot[] = [];
    const sigParts: string[] = [];

    for (const d of rows) {
      if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
      const w = d.worker ? WorkersModel.of().loadWorker(root, d.worker) : null;
      const bytes = w ? StallService.of().logBytes(w.log) : 0;
      const idle = w ? ReapService.of().logIdleSec(w.log, nowMs) : Number.POSITIVE_INFINITY;
      const at = Date.parse(d.claimed_at ?? d.at);
      inflight.push({
        id: d.id,
        status: d.status,
        shard: d.shard ?? "",
        age_sec: Number.isFinite(at) ? Math.round(nowSec - at / 1000) : -1,
        worker: w?.id ?? "",
        pid: w?.pid ?? 0,
        idle_sec: Number.isFinite(idle) ? Math.round(idle) : -1,
        log_bytes: bytes,
        pid_alive: Boolean(w && w.pid > 0 && ProcessStore.of().pidAlive(w.pid)),
      });
      sigParts.push(`${d.id}:${d.status}:${bytes}:${w?.heartbeat_ts ?? 0}:${w?.status ?? "none"}`);
    }

    const lastRow = rows[rows.length - 1];
    const last = lastRow
      ? {
        id: lastRow.id,
        status: lastRow.status,
        shard: lastRow.shard ?? "",
        at: lastRow.done_at ?? lastRow.claimed_at ?? lastRow.at,
        note: lastRow.note ?? "",
      }
      : null;

    // 最后一个派单的 id 与状态也进签名：整批重做时派单被替换属真进展。
    sigParts.push(`last:${last?.id ?? "-"}:${last?.status ?? "-"}`);
    sigParts.push(`n:${inflight.length}`);

    return {inflight, last, sig: sigParts.join("|")};
  }

  /**
   * 报一条 stalled。
   *
   * 停滞细节（进行中时长、最后一条派单未完成的原因）只进事件记录，用 `capitalist status` /
   * `capitalist log` 查。不向终端输出：连续多少秒无进展对用户无可操作信息。
   */
  reportStalled(root: string, progress: WorkProgress, ticks: number, tickSec: number): void {
    const payload = {
      stalled_ticks: ticks,
      stalled_sec: Math.round(ticks * tickSec),
      inflight: progress.inflight,
      last_dispatch: progress.last,
    };
    LedgerModel.of().recordEvent(root, "stalled", payload);
  }

  /**
   * 强制结束进行中超过 `maxAgeSec` 的派单，下一轮重派该派单。结束后写入 `forced` 标记：重派不占退避窗口，失败计数与重派上限不变。可见窗口模式只结束派单，不结束进程。
   * @returns 被强制结束的派单 id，供调用方汇总。
   */
  forceFinishHung(root: string, maxAgeSec: number, out: (s: string) => void): string[] {
    const nowSec = Date.now() / 1000;
    const done: string[] = [];
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (d.status !== DISPATCH_STATUS.claimed) continue;
      const at = Date.parse(d.claimed_at ?? d.at);
      if (!Number.isFinite(at)) continue;
      const age = nowSec - at / 1000;
      if (age <= maxAgeSec) continue;

      const w = d.worker ? WorkersModel.of().loadWorker(root, d.worker) : null;
      if (w && w.mode !== "visible" && (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting)) {
        ReapService.of().killJudgedWorker(root, w, true, ActionLogService.of().detail);
        WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.failed});
      }
      const note = `停滞强制结束（进行中 ${Math.round(age)}s > 2×工作进程超时 ${maxAgeSec}s）`;
      if (!FailureCascadeService.of().failDispatchAndJudge(root, d, note, ActionLogService.of().detail)) continue;
      DispatchPatchModel.of().patchDispatch(root, d.id, {forced: true} as Partial<DispatchEx>);
      LedgerModel.of().recordEvent(root, "dispatch_forced_finished", {
        dispatch: d.id,
        shard: d.shard ?? "",
        worker: d.worker ?? "",
        age_sec: Math.round(age),
        limit_sec: maxAgeSec,
        reason: "stalled",
      });
      ActionLogService.of().detail(
        Lang.of().t(
          `[supervisor] dispatch ${d.id} (${d.shard || "whole shard"}) in flight ${Math.round(age)}s; finished forcibly and queued for redispatch`,
          `[监工] 派单 ${d.id}（${d.shard || "整个派单"}）进行中 ${Math.round(age)}s 未结束，强制结束并重派`,
        ),
      );
      done.push(d.id);
    }
    return done;
  }

  /**
   * 机械检测日志是否反复输出相同内容：过滤时间戳与噪声后统计重复行，次数与占比同时超阈值即判为循环。
   * 结果只作模型复查的触发器；样本不足时直接放行。
   */
  looksLooping(file: string): { looping: boolean; sample: string; times: number; tail: string[] } {
    const none = {looping: false, sample: "", times: 0, tail: [] as string[]};
    try {
      if (!existsSync(file)) return none;
      const size = statSync(file).size;
      // 样本不足时直接放行：几十行的日志重复几次不代表打转。
      if (size < 4096) return none;
      // 只读末尾 256KB：日志可能数百 MB，全量读取会阻塞调度轮次。
      const recent = TailUtils.of().tailLines(file, 300, 256 * 1024);
      // 先过滤宿主周期性噪声再统计重复；噪声表复用 workerLog.ts，避免与看板各写一份规则。
      const lines = recent
        .map((l) =>
          l
            .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "")
            .replace(/\b[0-9a-f]{8,}\b/gi, "")
            .replace(/\d+/g, "")
            .trim(),
        )
        .filter((l) => l.length >= 20 && !WorkerLogService.of().isLogNoise(l) && !l.startsWith("fetch config failed") && !l.startsWith("{"));
      if (lines.length < 80) return none;
      const count = new Map<string, number>();
      for (const l of lines) count.set(l, (count.get(l) ?? 0) + 1);
      let top = "";
      let times = 0;
      for (const [k, v] of count) if (v > times) ((times = v), (top = k));
      // 次数与占比须同时超阈值：仅次数高可能是重复改同一文件或运行同一批测试。
      const looping = times >= 15 && times / lines.length >= 0.3;
      // 日志末尾一并返回，供模型复查；重复次数不足以单独定论。
      return {
        looping,
        sample: top.slice(0, 120),
        times,
        tail: recent.slice(-120),
      };
    } catch {
      return none;
    }
  }

  /**
   * 机械检测只作触发器，是否判定失败由模型复查日志末尾后决定。
   * 通道不可用或结论含糊时放行。
   */
  async reviewLooping(args: {
    root: string;
    worker: string;
    shard: string;
    action: string;
    tail: string[];
  }): Promise<{ kill: boolean; why: string; reviewed: boolean }> {
    // thinking 行不进判定材料：占用字符预算，且判据是命令与报错是否变化。
    const clean = WorkerLogService.of().withoutThinking(args.tail);
    const shown = WorkerLogService.of().tailWithinChars(clean.lines, 3000);
    const prompt = [
      "判断工作进程是否陷入循环。",
      "",
      "【本派单任务】",
      String(args.action || "（未记录）").slice(0, 400),
      "",
      `【进程日志末尾 ${args.tail.length} 行${clean.dropped ? `（其中 ${clean.dropped} 行思考过程已略去）` : ""}】`,
      shown,
      "（以上节选已去掉思考过程并按字符上限截断，展示行数可能少于标题行数。）",
      "判断标准：日志持续更新、任务推进、产出不同结果 -> 推进；反复输出相同内容、相同命令或",
      "相同报错且无新信息 -> 循环。",
      "",
      "只回答一个词：循环 / 推进。不要解释，不要加标点。",
    ].join("\n");

    const r = await ChatAskService.of().askModel({
      prompt,
      // sessionId 走判定脑的会话，同一进程复用同一条，换代判据与其他判定一致。
      sessionId: BrainLaneService.of().brainSessionOf(args.root, `capitalist-loopcheck-${args.worker}`).id,
      cwd: args.root,
      timeoutMs: 60_000,
      effort: "high",
      model: SupervisorModelService.of().supervisorModelOf(args.root),
    });
    if (!r.ok) return {kill: false, why: `模型复查通道不可用（${r.text.slice(0, 80)}）`, reviewed: false};
    const t = r.text.trim();
    const saysLoop = /循环|loop/i.test(t);
    const saysProgress = /推进|progress|正常/i.test(t);
    if (saysLoop && !saysProgress) return {kill: true, why: t.slice(0, 120), reviewed: true};
    return {kill: false, why: t.slice(0, 120) || "（模型未说明理由）", reviewed: true};
  }
}

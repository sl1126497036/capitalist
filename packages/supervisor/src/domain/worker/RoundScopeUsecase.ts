/** 一条会话内的任务轮次范围：同一任务的派单、各轮进程和压缩上下文都在此判定，投影层只负责转换为消息结构。 */

import {DirectiveRefRules} from "../../model/rules/DirectiveRefRules";
import {Dispatch} from "../../model/record/DispatchReadsModel";
import {WorkerRecord} from "../../model/record/WorkersModel";
import {FoldModel, type FoldRecord} from "../../model/record/FoldModel";
import {HistoryBriefService} from "../../service/context/HistoryBriefService";
import {SessionLaneService} from "../../service/judge/SessionLaneService";

// 历史轮次的展示预算：派单卡与事件来自记录，体量与轮数无关；过程日志按文件读，逐轮全量读会把一次取数放大成十几份日志解析。
const HISTORY = Object.freeze({
  logBytes: 128 * 1024,
  rounds: 6,
});

// 压缩摘要的展示预算：与提示词携带的历史段保持同量级，两处使用相同的摘要正文。
const BUDGET_CHARS = 1_200;

// 换代原因的展示文案；原因取自折叠记录的 `cause`（见 SessionLaneService.pickLane）。
const REASON: Record<string, string> = {
  ctx_full: "上下文接近上限",
  ctx_stale: "距上次模型回复超过 1 小时",
  ctx_unknown: "上下文占用未知且续接次数已满",
  session_missing: "宿主会话记录缺失",
  user_new_session: "用户新建了会话",
  retired: "会话已退役",
  backfill: "补折叠历史",
};

// 一段已压缩的上下文：折叠时刻与要显示的正文。
export interface CompactedRow {
  at: string;
  text: string;
}

export class RoundScopeUsecase {
  private static instance: RoundScopeUsecase | null = null;

  static of(): RoundScopeUsecase {
    return (RoundScopeUsecase.instance ??= new RoundScopeUsecase());
  }

  /**
   * 返回会话包含的派单：按会话键、分片、派单 id 和进程 id 归集同一任务的全部轮次。
   * 若只取当前进程所属派单，前几轮的派单卡、执行过程和问答都会缺失。
   */
  laneDispatches(dispatches: readonly Dispatch[], threadKey: string, shard: string, workers: readonly WorkerRecord[] = []): Dispatch[] {
    const keys = RoundScopeUsecase.of().threadKeys(threadKey, shard, dispatches, workers);
    return dispatches.filter((d) => {
      if (keys.has(RoundScopeUsecase.of().laneKeyOf(d))) return true;
      const own = String(d.shard ?? "").trim().toLowerCase();
      return own !== "" && keys.has(own);
    });
  }

  // 派单所属的会话键；与建会话、看板会话行共用同一份实现。
  laneKeyOf(d: Dispatch): string {
    return DirectiveRefRules.of().laneKeyOf({shard: d.shard, lineage: String((d as {lineage?: string}).lineage ?? "")});
  }

  /*
   * 收集一条会话的全部匹配键。除会话键和分片外，旧链接还可能使用派单 id 或进程 id，
   * 先转换为所属派单的会话键再匹配。派生链为空的旧记录仅按 id 匹配，避免合并无归属派单。
   */
  private threadKeys(threadKey: string, shard: string, dispatches: readonly Dispatch[], workers: readonly WorkerRecord[]): ReadonlySet<string> {
    const keys = new Set<string>();
    const key = String(threadKey ?? "").trim().toLowerCase();
    const shardKey = String(shard ?? "").trim().toLowerCase();
    if (key) keys.add(key);
    if (shardKey) keys.add(shardKey);
    const worker = workers.find((w) => keys.has(String(w.id ?? "").toLowerCase()));
    const ref = String(worker?.dispatch ?? "");
    const hit = ref
      ? dispatches.find((d) => String(d.id) === ref)
      : dispatches.find((d) => keys.has(String(d.id ?? "").toLowerCase()));
    const lineage = String((hit as {lineage?: string} | undefined)?.lineage ?? "").trim();
    if (hit && (lineage || String(hit.shard ?? "").trim())) keys.add(RoundScopeUsecase.of().laneKeyOf(hit));
    return keys;
  }

  /**
   * 会话所属任务号：取当前轮次（最新进程）的派单，取不到时取会话里最新的一条派单。
   *
   * 任务号是派单号与进程号的首段（`110-1`、`110-P1` 均为 `110`），取不到时返回空串。
   */
  taskNo(lane: readonly Dispatch[], worker?: WorkerRecord): string {
    const workerDisp = String(worker?.dispatch ?? "");
    const pick =
      lane.find((d) => String(d.id) === workerDisp) ??
      [...lane].sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    return RoundScopeUsecase.of().taskNoOfRef(String(pick?.id ?? ""));
  }

  // 派单号与进程号都以任务号起头，取首段即可。
  taskNoOfRef(ref: string): string {
    return /^(\d+)-/.exec(String(ref ?? "").trim())?.[1] ?? "";
  }

  // 本会话的进程：按所属派单归拢，按启动时间升序，与消息流的时间顺序一致。
  workers(workers: readonly WorkerRecord[], related: ReadonlySet<string>): WorkerRecord[] {
    return workers
      .filter((w) => related.has(String(w.dispatch ?? "")))
      .sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  }

  /**
   * 返回需要展示执行过程的轮次：最近一轮读取完整尾部，较早轮次限制日志读取字节数，
   * 更早的轮次只保留派单卡和事件。
   *
   * 轮次较多时，逐份全量解析日志会增加会话接口耗时；日志读取范围在此统一控制。
   */
  viewRounds(rounds: readonly WorkerRecord[], latestLogBytes?: number): Array<{worker: WorkerRecord; logBytes: number | undefined; latest: boolean}> {
    const from = Math.max(0, rounds.length - HISTORY.rounds - 1);
    return rounds.flatMap((worker, i) => {
      const latest = i === rounds.length - 1;
      if (!latest && i < from) return [];
      return [{worker, logBytes: latest ? latestLogBytes : HISTORY.logBytes, latest}];
    });
  }

  /** 旧轮次清理后，根据折叠记录生成压缩留痕；派单记录仍覆盖折叠统计的轮次数时不生成。 */
  compactedRows(root: string, lane: readonly Dispatch[], taskNo: string): CompactedRow[] {
    // 仅当会话只对应一个任务时生成压缩留痕；混合多个任务的会话不按任务折叠。
    const tasks = new Set(lane.map((d) => RoundScopeUsecase.of().taskNoOfRef(String(d.id ?? ""))).filter(Boolean));
    const first = String(lane[0]?.id ?? "");
    if (tasks.size !== 1 || !taskNo || !first) return [];

    const laneName = SessionLaneService.of().laneBaseId(first);
    const gen = Number(SessionLaneService.of().readLane(root, laneName)?.gen ?? 0);
    if (gen <= 0) return [];

    const folds: FoldRecord[] = [];
    for (let g = 0; g < gen; g += 1) {
      const rec = FoldModel.of().readFoldRecord(root, laneName, g, false);
      if (rec) folds.push(rec);
    }
    if (folds.length === 0) return [];
    // 折叠记录统计的轮次数多于当前派单记录中的轮次数时，说明部分轮次已清理或归档。
    const counted = Math.max(...folds.map((r) => Number(r.metrics?.dispatches ?? 0)));
    if (counted <= lane.length) return [];

    const rows: CompactedRow[] = [];
    for (const rec of folds) {
      const body = HistoryBriefService.of().genLines(rec).join("\n").slice(0, BUDGET_CHARS);
      if (!body) continue;
      const reason = REASON[String(rec.cause ?? "")] ?? "上下文已压缩";
      rows.push({at: String(rec.at ?? ""), text: `上下文已压缩（${reason}）：\n${body}`});
    }
    return rows;
  }
}
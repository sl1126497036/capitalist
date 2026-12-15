import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {LaneState, SessionLaneService} from "./SessionLaneService";
import {createHash, randomUUID} from "node:crypto";
import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {FoldService} from "../context/FoldService";
import {LedgerModel} from "../../model/record/LedgerModel";
import {sessions} from "../../model/record/PathLayoutModel";
import {Limits} from "../../model/guard/Limits";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import type {WorkerRecord} from "../../model/record/WorkersModel";
import type {WorkerSession} from "../../adapter/agent/ContractGateway";

const LIMITS = Object.freeze({
  // 上下文的更换会话阈值：占窗口的比例。
  ctxRatio: 0.5,
  // 无法获取窗口时的回退上限（常见窗口 300k，取一半）。
  ctxFallbackLimit: 150_000,
  // 占用未知时同一代最多续接几次，超过则换代。
  ctxUnknownMaxResume: 2,
  // 会话可复用的最长时间窗：距上次更新超过时间窗即换代，避免久置会话续接时重发大段历史。
  ctxMaxAgeMs: 3600_000,
  // 生成唯一会话 id 时查重冲突的重试上限；UUID 重名概率极低，一旦冲突则抛出异常，不静默复用。
  idRetryMax: 5,
});
const APPEND_SECTION_MARKS = ["【用户插话", "【上一轮卡点"] as const;

export class LaneStateService {
  private static instance: LaneStateService | null = null;

  static of(): LaneStateService {
    return (LaneStateService.instance ??= new LaneStateService());
  }

  /** 与看板、监工超限判定共用 {@link resolveContextWindow}；会话文件中的占位窗口按 `ctx_model` 校正。 */
  laneContextWindow(st: LaneState | null): number {
    if (!st) return 0;
    const w = Limits.of().resolveContextWindow(String(st.ctx_model ?? ""), st.ctx_window);
    return w !== null && w > 0 ? w : 0;
  }

  // 本代会话的更换阈值（token）：窗口的一半，无法获取窗口时取默认值。
  laneLimit(st: LaneState | null): number {
    if (!st) return LIMITS.ctxFallbackLimit;
    const win = LaneStateService.of().laneContextWindow(st);
    return win > 0 ? Math.floor(win * LIMITS.ctxRatio) : LIMITS.ctxFallbackLimit;
  }

  // 上下文是否已接近上限：达到上限则换代，不续接。
  laneTooFull(st: LaneState | null): boolean {
    if (!st || st.ctx_used === null) return false;
    return st.ctx_used >= LaneStateService.of().laneLimit(st);
  }

  // `ctx_used` 为 null 时按续接次数判定是否达到上限。
  laneUnknownSpent(st: LaneState | null): boolean {
    if (!st || st.ctx_used !== null) return false;
    return (st.resumes ?? 0) >= LIMITS.ctxUnknownMaxResume;
  }

  // 会话是否超过续接时限：距模型最后回复超过时间窗即换代，避免续接时重发大段陈旧历史。
  laneStale(st: LaneState | null, nowMs = Date.now()): boolean {
    // 续接复用宿主侧前缀缓存，缓存有效期按模型最后一次输出计算；
    // 旧会话记录缺少 `reply_at` 时回退到 `at`。
    const last = st?.reply_at || st?.at;
    if (!last) return false;
    const at = Date.parse(last);
    return Number.isFinite(at) && nowMs - at > LIMITS.ctxMaxAgeMs;
  }

  /**
   * 会话是否仍可用：宿主中是否已有本代会话的文件。仅在「从未产出用量数值、且已经续接过一次」时校验——首次续接不检查，
   * 会话刚分配、宿主可能尚未落盘；已经续接过一次仍无文件，说明宿主从未创建该会话，再续接必然失败；
   * 有数值的会话说明确实运行过，文件暂缺可能只是布局差异，不更换。
   * 事故：首派被额度挡住，宿主从未创建会话文件，此后每次重派都续接一条不存在的会话，进程立即退出、失败被诊断为不可识别原因，重派一直被压住。
   */
  laneUsable(st: LaneState | null): boolean {
    if (!st) return false;
    if (st.ctx_used !== null) return true;
    if ((st.resumes ?? 0) < 1) return true;
    return this.hostSessionExists(st.current);
  }


  // 检查各宿主配置目录下是否已有该会话文件（防清理 .capitalist 后残留文件重名）。
  hostSessionExists(sessionId: string): boolean {
    const id = String(sessionId ?? "").trim();
    if (!id) return false;
    for (const base of this.hostProjectRoots()) {
      if (!existsSync(base)) continue;
      let projects: string[] = [];
      try {
        projects = readdirSync(base, {withFileTypes: true})
          .filter((x) => x.isDirectory())
          .map((x) => x.name);
      } catch {
        continue;
      }
      for (const p of projects) {
        try {
          if (statSync(join(base, p, `${id}.jsonl`)).isFile()) return true;
        } catch {
          // 本目录无本代会话：继续查找
        }
      }
    }
    return false;
  }


  /**
   * 宿主项目目录：会话文件位于 `<项目目录>/<会话 id>.jsonl`。
   *
   * 默认取已安装宿主的 `projects` 目录。环境变量 `CAPITALIST_HOST_PROJECTS`（冒号分隔）
   * 覆盖默认值，供测试与非常规布局使用。判定存在性须扫描这些目录，不推测具体的项目子目录名。
   */
  hostProjectRoots(): string[] {
    const custom = String(process.env.CAPITALIST_HOST_PROJECTS ?? "")
      .split(":")
      .map((x) => x.trim())
      .filter(Boolean);
    if (custom.length > 0) return custom;
    return HostDetectGateway.of().existingDirs().map((d) => join(homedir(), d.dir, "projects"));
  }
}

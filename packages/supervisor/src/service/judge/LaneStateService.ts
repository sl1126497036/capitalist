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
  // 上下文换代阈值：占用达到生效窗口的该比例即换新一代会话。
  // 默认窗口 600k，因此默认换代线为 360k；看板调整任务或默认窗口后按新窗口折算。
  ctxRatio: 0.6,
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

  /**
   * 本代生效上下文窗口（token）。
   *
   * 取值顺序：该任务会话（`st.base`）在看板设置的窗口，其次全局默认设置
   * （未设置时内置 600k），最后用模型真实窗口封顶；宿主上报的 300k 占位值
   * 与模型表由 `effectiveCtxWindow` 校正。换代判定发生在调度轮次，由调用方传入 root。
   */
  laneContextWindow(st: LaneState | null, root = ""): number {
    const model = String(st?.ctx_model ?? "");
    const reported = st?.ctx_window ?? null;
    const scope = String(st?.base ?? "");
    let configured: number | null = null;
    if (root) {
      const limits = Limits.of();
      configured = (scope ? limits.readCtxWindowChosen(root, scope) : null)
        ?? limits.readCtxWindow(root, "default");
    }
    return Limits.of().effectiveCtxWindow(model, reported, configured);
  }

  // 换代阈值（token）：生效窗口按 ctxRatio 折算。默认窗口 600k，即默认 360k。
  laneLimit(st: LaneState | null, root = ""): number {
    const win = LaneStateService.of().laneContextWindow(st, root);
    return Math.floor(win * LIMITS.ctxRatio);
  }

  // 上下文是否已达到换代线：达到则换代，不续接。
  laneTooFull(st: LaneState | null, root = ""): boolean {
    if (!st || st.ctx_used === null) return false;
    return st.ctx_used >= LaneStateService.of().laneLimit(st, root);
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

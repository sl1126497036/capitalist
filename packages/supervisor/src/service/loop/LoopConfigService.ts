/**
 * 调度参数：集中存放默认值与常量，并将命令行指定的强度归一化。
 */

// 本文件的阈值；调整参数仅在此处修改。
export const LIMITS = Object.freeze({
  defaultTick: 5,
  defaultWorkerTimeout: 900,
  // `--workers` 的默认上限；需更高并行度时显式指定。
  defaultWorkers: 3,
  /** 看板默认端口；被占用时按 {@link LIMITS.boardPortTries} 顺延。 */
  defaultBoardPort: 7788,
  boardPortTries: 20,
  /**
   * 看板重启的合并窗口与最小间隔（毫秒）。构建期间产物连续变化，合并窗口用于等待连续写入结束后再重启，
   * 最小间隔用于限制版本切换频率。两者可通过 `--board-quiet-ms` / `--board-min-gap-ms` / `CAPITALIST_BOARD_RELOAD_*` 配置。
   */
  defaultBoardReloadQuietMs: 8000,
  defaultBoardReloadMinGapMs: 60000,
  /**
   * 停滞判定窗口：连续多少个调度轮次无进展即判定为 stall。
   * 12 轮调度（默认每轮 5 秒，约一分钟）足以区分执行中的长任务与不会再返回的派单。
   */
  stallTicks: 12,
  // 同一分片连续失败上限（含首次派单）。
  redispatchLimit: 3,
  // 停止自动重派的硬失败次数。
  hardStopFailures: 8,
  // 通道不可用提示的节流窗口。
  channelNoticeMs: 60_000,
  // 悬空追加的保留期：更早的未消费插话不再回收。
  orphanRescueHours: 24,
  // 文件锁阻塞派单超过该时长后照常派发，避免整批派单因单个文件而等待。
  lockDeferMaxMs: 300_000,
  // 同一个派单“因锁延后”事件的记录间隔。
  lockDeferLogMs: 60_000,
});


/**
 * 工作进程的默认推理强度，只影响思考深度，不切换模型。
 * 取 `high` 而非宿主默认（宿主默认不推理），也不采用 `max`（长任务思考开销高、收益不明显）。
 */
export const DEFAULT_EFFORT = "high";

// 宿主 CLI 接受的推理强度取值（`--effort`）；非法值回退默认值，不传递给 CLI。
export const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export class LoopConfigService {
  private static instance: LoopConfigService | null = null;

  static of(): LoopConfigService {
    return (LoopConfigService.instance ??= new LoopConfigService());
  }

  // 校验推理强度；非法值在启动时拦截并回报，不传递给 CLI。
  normalizeEffort(v?: string): { value: string; bad: boolean } {
    const s = String(v ?? "").trim().toLowerCase();
    if (!s) return {value: DEFAULT_EFFORT, bad: false};
    if ((EFFORT_LEVELS as readonly string[]).includes(s)) return {value: s, bad: false};
    return {value: DEFAULT_EFFORT, bad: true};
  }
}

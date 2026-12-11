/**
 * 监工记录与停止请求哨兵的读写，只回答“监工是否存活、是否需要停止”两个问题，与工作进程记录、
 * 派单队列无共享数据。`supervisor.json` 与 `supervisor.stop` 分文件存放，原因见 `stopFlagPath`。
 */

import {existsSync, rmSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {runtime} from "./PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";


// 监工进程状态。`done` 表示末节点已交付、无进行中的派单，监工据此退出。
export const SUPERVISOR_STATUS = Object.freeze({
  running: "running",
  stopped: "stopped",
  done: "done",
} as const);


export type SupervisorStatus = (typeof SUPERVISOR_STATUS)[keyof typeof SUPERVISOR_STATUS];


// 监工记录。写入 `.capitalist/runtime/supervisor.json`，供监工判活与看板展示。
export interface SupervisorRecord {
  pid: number;
  status: SupervisorStatus;
  started_at: string;
  heartbeat_at: string;
  // epoch 秒；判活使用该字段，不解析 heartbeat_at
  heartbeat_ts: number;
  target: string;
  // 守卫名。
  policy: string;
  tick_sec: number;
  worker_timeout_sec: number;
  /**
   * 卡点观察窗口（秒）。心跳与日志均超过该窗口未更新才判为卡点；默认 300。
   *
   * 旧记录缺少该字段时按 {@link LIMITS.defaultLogStallSec} 处理。
   */
  stuck_sec?: number;
  ticks: number;
  // 并行度上限。每个进行中的派单占一条并发线。
  max_workers: number;
  worker_host: string;
  /**
   * 监工启动时声明的宿主（`supervise --agent`），决定对话通道用哪个 CLI、登录态取自哪一族。
   * 空值表示未声明，按环境特征推断。写入磁盘是为了让重启后的看板与独立进程读到同一份声明。
   */
  host?: string;
  /**
   * 监工进程是否持有宿主令牌（`supervise` 启动时读到）。
   *
   * 只记有无，不记值。监工取不到登录态时值为假，此后每一派单均以登录失败结束。
   * 登录态检查按 `token_injected` 区分“本次检查可通过”与“监工进程可通过”。
   */
  token_injected?: boolean;
  effort?: string;
  /**
   * 监工对话层的模型（`supervise --capitalist-model`）。
   *
   * 监工自己要运行模型：看板对话、申报判定、派单前检查。空值表示使用宿主默认模型。
   * 看板指标条回答“监工使用什么模型”、对话通道选参，均读取 `supervisor_model`。
   */
  supervisor_model?: string;
  // 默认模型（`supervise --default-model`）：未显式指定时采用该模型。
  default_model?: string;
  /**
   * 追加的禁用模型（`supervise --model-denylist "a,b"`）。
   *
   * 与平台名单取并集：只能加不能减，配置中写错一个名字也不放行已知会偏离预期的模型。
   */
  model_denylist?: string[];
  /**
   * 监工对话上下文的配置上限（token，`supervise --capitalist-context`）。
   *
   * 与模型实际上限取小：看板显示“上下文 135.0k / 300k”里的 300k 即生效值，
   * 超限重载的阈值也按生效值计算。默认见 `DEFAULT_SUPERVISOR_CONTEXT_LIMIT`；0 表示只按模型窗口。
   */
  supervisor_context_limit?: number;
  // 失败熔断的重置点：只查看重置点之后的派单，`--force` 重试时写入
  retry_from?: string;
  /**
   * 随监工启动的那份看板的地址（`--no-board` 或看板无法启动时无地址）。
   *
   * `capitalist status` 只判一次活即可读到，不必再去探测端口；监工已停时 `board_url` 不参与展示。
   */
  board_url?: string;
  note?: string;
}

export class SupervisorRecordModel {
  private static instance: SupervisorRecordModel | null = null;

  static of(): SupervisorRecordModel {
    return (SupervisorRecordModel.instance ??= new SupervisorRecordModel());
  }

  // 监工记录文件的绝对路径：`<root>/.capitalist/runtime/supervisor.json`。
  supervisorPath(root: string): string {
    return runtime.supervisor(root);
  }

  /**
   * 读监工记录。
   *
   * @returns 记录不存在、JSON 损坏、或缺 `heartbeat_ts` 时返回 null。调用方按“无监工记录”处理，不要视为监工已停。
   */
  loadSupervisor(root: string): SupervisorRecord | null {
    const rec = JsonFileUtils.of().readJson<SupervisorRecord | null>(SupervisorRecordModel.of().supervisorPath(root), null);
    if (!rec || typeof rec !== "object") return null;
    if (typeof rec.heartbeat_ts !== "number") return null;
    return rec;
  }

  /**
   * 写监工记录。整份覆盖写入，并发调用时后写者覆盖先写者。
   *
   * @throws 写入磁盘失败时抛出，调用方需自行处理。
   */
  saveSupervisor(root: string, rec: SupervisorRecord): void {
    JsonFileUtils.of().writeJson(SupervisorRecordModel.of().supervisorPath(root), rec);
  }

  /**
   * 判活窗口，单位秒。取 3 轮调度且不低于 30 秒。
   *
   * 下限用于吸收调度抖动：调度轮次过小时（调试常用 1 秒）窗口会短到将正常抖动误判为进程退出，
   * 于是 hook 在监工仍存活时误报“监工已停”。
   */
  supervisorStaleSec(rec: SupervisorRecord): number {
    return Math.max(Math.floor(rec.tick_sec * 3), 30);
  }

  /**
   * 监工是否在线：状态为 `running`、记录的 pid 仍在、且心跳在判活窗口内。
   *
   * 强制终止（`taskkill /F`、后台任务管理器结束进程）的监工不写收尾，
   * `.capitalist/runtime/supervisor.json` 停在最后一次心跳，此后 30 秒内心跳看起来仍在判活窗口内。
   * pid 判活覆盖判活窗口：pid 消失时按离线处理。
   *
   * @param nowSec 当前 epoch 秒，默认取系统时间。传入固定值可让判定可重现。
   */
  isSupervisorAlive(root: string, nowSec = Date.now() / 1000): boolean {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec || rec.status !== SUPERVISOR_STATUS.running) return false;
    if (!ProcessStore.of().pidAlive(rec.pid)) return false;
    return nowSec - rec.heartbeat_ts <= SupervisorRecordModel.of().supervisorStaleSec(rec);
  }

  /**
   * 停止请求哨兵文件的绝对路径：`<root>/.capitalist/supervisor.stop`。
   *
   * 停止请求与心跳分文件存放。监工每轮调度写心跳，写在同一文件里会被下一次心跳覆盖回
   * `running`，停止请求会丢失。哨兵只写不删，由下一次启动清除，确保多个监工均能在同一次
   * 请求后退出。
   */
  stopFlagPath(root: string): string {
    return runtime.stopFlag(root);
  }

  /**
   * 请求监工停止：写哨兵文件，并将监工记录的状态置为 `stopped`。
   *
   * @param note 停止原因，写入哨兵文件与监工记录的 `note`。
   * @returns 恒为 true。哨兵写入失败时不抛异常，下一次调度轮次的 `stopRequested` 读不到哨兵文件，
   *   停止请求不生效。
   */
  requestSupervisorStop(root: string, note = "stopped by user", force = false): boolean {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    JsonFileUtils.of().writeJson(SupervisorRecordModel.of().stopFlagPath(root), {
      at: new Date().toISOString(),
      note,
      by: process.pid,
      ...(force ? {force: true} : {}),
    });
    if (rec) {
      SupervisorRecordModel.of().saveSupervisor(root, {
        ...rec,
        status: SUPERVISOR_STATUS.stopped,
        note,
        heartbeat_at: new Date().toISOString(),
        heartbeat_ts: Date.now() / 1000,
      });
    }
    return true;
  }

  // 是否存在停止请求哨兵。监工每轮调度读一次，为真则退出。
  stopRequested(root: string): boolean {
    return existsSync(SupervisorRecordModel.of().stopFlagPath(root));
  }

  // 停止请求是否为强制；强制停止会结束运行中的工作进程。
  stopForced(root: string): boolean {
    const raw = JsonFileUtils.of().readJson<{
      force?: boolean
    } | null>(SupervisorRecordModel.of().stopFlagPath(root), null);
    return raw?.force === true;
  }

  /**
   * 清除停止请求哨兵。新一次启动调用一次，取消上一次的停止请求。
   *
   * 文件不存在时按已清除处理，不报错。
   */
  clearStopFlag(root: string): void {
    try {
      rmSync(SupervisorRecordModel.of().stopFlagPath(root), {force: true});
    } catch {
      // 文件不存在即视为已取消
    }
  }
}

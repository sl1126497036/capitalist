/**
 * 监工启动选项：命令行与看板入口共用的一份配置类型。
 */


import type {WorkerHost} from "../worker/WorkerHandle";
import {DEFAULT_EFFORT, LIMITS as CONFIG_LIMITS} from "./LoopConfigService";

/**
 * 监工进程的启动参数。
 * 除 `root` 必填（指向任务根）外，其余字段可省，取本文件常量与 `detectWorkerHost` 的默认值。
 */
export interface SupervisorOptions {
  root: string;
  /**
   * 宿主令牌（`supervise` 启动时由插件读取宿主登录态取得）。只在进程内存持有，不写文件。
   *
   * 读取失败不报错，返回空值，此后工作进程与对话通道均报“登录状态失效”。取不到时提示
   * 用户重启监工，在访问询问里选择“本次会话内始终允许”。
   */
  token?: string | undefined;
  target?: string | undefined;
  policySpec?: string | undefined;
  tickSec?: number | undefined;
  workerTimeoutSec?: number | undefined;
  /**
   * 卡点观察窗口（秒，CLI `--stuck-sec`，环境变量 `CAPITALIST_STUCK_SEC`）。
   * 心跳与日志均超过该窗口未更新才判为卡点，任一在窗口内更新即视为存活；默认 300 秒，须小于心跳超时。
   */
  stuckSec?: number | undefined;
  // 并行度上限；实际并发数还受进行中派单与卡点影响
  workers?: number | undefined;
  // 工作进程宿主；默认按宿主环境判定。命令行不再暴露该参数，保留字段供程序化调用与测试使用。
  workerHost?: WorkerHost | undefined;
  // 透传给工作进程的模型名（CLI `--worker-model`）。
  workerModel?: string | undefined;
  /** 推理强度（CLI `--effort`）；默认取 {@link DEFAULT_EFFORT}，写入 supervisor.json 供看板读取。 */
  workerEffort?: string | undefined;
  /**
   * 监工对话层的模型（CLI `--capitalist-model`）；空值取宿主默认。写进 supervisor.json 的 `supervisor_model`，
   * 供看板与对话通道读取。
   */
  supervisorModel?: string | undefined;
  /**
   * 默认模型（CLI `--default-model`）：未显式指定时采用该值，覆盖平台默认模型。
   * 空值按适配层各宿主的模型策略取，不留空交给宿主自选；宿主自选会走
   * 内部别名 `fast-model` 并轮转，导致监工与工作进程落到不同模型。
   */
  defaultModel?: string | undefined;
  // 追加的禁用模型（CLI `--model-denylist "a,b"`），与平台名单取并集。
  modelDenylist?: string | undefined;
  /**
   * 打印运行细节（CLI `--verbose`，环境变量 `CAPITALIST_VERBOSE=1`）。
   *
   * 默认只输出看板地址、一行运行状态与错误：启动参数、守护进程、守卫热加载这类
   * 运维细节不进终端，需要时用 `capitalist status` 或加 --verbose 查看。
   */
  verbose?: boolean | undefined;
  /**
   * 监工对话上下文的配置上限（CLI `--capitalist-context`，token）。
   *
   * 生效值取该值与当前模型实际上限中的较小者；不传时按
   * {@link CONFIG_LIMITS.defaultSupervisorContextLimit}。超限自动重载的阈值按生效值算。
   */
  supervisorContextLimit?: number | undefined;
  // 自定义工作进程启动命令模板（含 {prompt}），用于无标准 CLI 的宿主。
  workerCmd?: string | undefined;
  /**
   * 以独立控制台窗口启动工作进程（可见模式）。可见模式不写心跳，监工不按心跳判定失败。
   */
  workerVisible?: boolean;
  // 仅运行一个调度轮次，用于自检与 cron
  once?: boolean;
  // 测试用：运行满 N 个调度轮次后退出
  maxTicks?: number;
  // 已有监工运行中时仍强制启动，取代旧实例。
  force?: boolean;
  /**
   * 是否由监工启动工作进程。关闭时监工只派单，工作进程由外部会话用 `capitalist next` 领取；
   * 无非交互入口的宿主无法启动工作进程，强行启动只会留下未启动记录。
   */
  spawnWorkers?: boolean | undefined;
  /**
   * 是否允许监工往宿主配置里装 hook（非 Windows 默认为 true；Windows 需显式 `--with-hooks`）。
   * 工作进程的心跳续写与守卫红线拦截依赖 hook，故启用时主循环会周期补装。
   * Windows 上每次工具调用 spawn hook 会分配新控制台并闪烁；默认关闭时心跳改由 reap 的
   * pid 存活与日志增长判定。
   */
  installHooks?: boolean | undefined;
  /**
   * 是否随监工一起起看板服务（默认开）。`--no-board` 关闭后监工不再监听端口，也不做按构建重启。
   */
  board?: boolean | undefined;
  /**
   * 看板是否校验访问 key（默认不校验）。`--secure` 启用后需持 `?key=` 或已下发的 cookie。
   */
  boardSecure?: boolean | undefined;
  /**
   * 看板重启的合并窗口（毫秒）：产物版本稳定此时长后再重启。
   *
   * 默认取环境变量 `CAPITALIST_BOARD_RELOAD_QUIET_MS`，再取 {@link CONFIG_LIMITS.defaultBoardReloadQuietMs}。
   */
  boardQuietMs?: number | undefined;
  /**
   * 两次看板重启的最小间隔（毫秒）。
   *
   * 默认取环境变量 `CAPITALIST_BOARD_RELOAD_MIN_GAP_MS`，再取 {@link CONFIG_LIMITS.defaultBoardReloadMinGapMs}。
   */
  boardMinGapMs?: number | undefined;
  out?: (line: string) => void;
}

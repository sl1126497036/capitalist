// tick 阶段表的契约：阶段之间只通过跨轮的 `TickRuntime` 与每轮新建的 `TickContext` 交换数据，顺序只在 `PhaseTable` 声明。

import type {Policy} from "../../../model/policy/PolicyModel";
import type {PauseFile} from "../../../model/record/PauseModel";
import type {SupervisorRecord} from "../../../model/record/SupervisorRecordModel";
import type {TaskState} from "../../../kernel/Types";
import type {SupervisorOptions} from "../Types";
import type {WorkerSpawnOpts} from "../actions/Types";
import type {BoardRuntime} from "../board/BoardRuntimeService";
import type {WorkerHost} from "../../worker/WorkerHandle";
import type {SchedulingThrottle} from "./scheduling/SchedulingThrottle";
import type {StepInput} from "./scheduling/SchedulingStepService";

/** 调度的阶段入口：`SchedulingStepService`，阶段只经 {@link TickRuntime.deps} 调用。 */
export type StepFn = (input: StepInput) => "continue" | "done";

export interface StallState {
  sig: string;
  ticks: number;
  reported: boolean;
}

// 运行时缓存的策略文件快照：供下一轮 reloadPolicy 比对 mtime 与哈希，不含重载结果。
export interface PolicyCacheEntry {
  file: string;
  mtimeMs: number;
  hash: string;
  policy: Policy;
}

// 跨轮共享的字段，进程内保持一份。
export interface TickRuntime {
  readonly root: string;
  readonly opts: SupervisorOptions;
  readonly out: (s: string) => void;
  readonly detail: (s: string) => void;

  readonly chosenHost: WorkerHost;
  readonly wopts: WorkerSpawnOpts;
  readonly spawnWorkers: boolean;
  readonly tickSec: number;
  readonly workerTimeoutSec: number;
  readonly stuckSec: number;
  readonly maxWorkers: number;
  readonly leaseTask: string;
  readonly myLease: { instance_id: string };
  readonly policy0: Policy;
  readonly board: BoardRuntime;
  readonly printStatus: (capacity: number) => void;
  /** 调度节流表：进程内一份，跨轮保留。 */
  readonly throttle: SchedulingThrottle;

  // 以下字段跨轮可变，仅由对应阶段写入。
  rec: SupervisorRecord;
  hot: PolicyCacheEntry | null;
  lastPolicyError: string | null;
  recentChangeTicks: number[];
  concurrencyOverride: number | null;
  stopping: boolean;
  boardDownTicks: number;
  lastHookHeal: number;
  stall: StallState;
  standby: boolean;
  doneAnnounced: boolean;
  // 上一轮仍在运行的派单 id：集合从非空变为空时，据此判断这批派单是正常完成，还是被取消或清空。
  prevLive: string[];
  // 收尾复核与结束总结共用同一把锁：同一批任务仅执行一次。
  wrapUpRunning: boolean;
  // 启动补扫仅执行一次；折叠阶段在首个 tick 置为 true（默认按未补扫处理）。
  historyBackfilled?: boolean;
  // 收尾折叠仅执行一次；`stopping` 后由折叠阶段置为 true（默认按未折叠处理）。
  historyClosed?: boolean;

  // 调度入口 `SchedulingStepService.step`；阶段只经此调用，不反向 import `TickService`。
  readonly deps: { step: StepFn };
}

// 每轮一份。
export interface TickContext {
  readonly rt: TickRuntime;
  readonly tick: number;
  state: TaskState | null;
  policy: Policy;
  pause: PauseFile | null;
  capacity: number;
  verdict: "continue" | "done";
}

export type TickOutcome =
  | { kind: "next" }
  | { kind: "halt" }
  | { kind: "end-tick"; sleep: "always" | "if-more" }
  | { kind: "stop"; code: 0 | 1 };

export interface TickPhase {
  readonly name: string;
  readonly run: (ctx: TickContext) => Promise<TickOutcome> | TickOutcome;
}

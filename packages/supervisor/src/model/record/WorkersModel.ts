/**
 * worker 记录：一个 worker 一条记录的读写、进程号占位与判活，不读派单队列。
 * 取号与回收是多步编排，在 `service/worker/WorkerRegistryService.ts`；本文件只提供单点动作，包括删目录与
 * 移除索引项这两个 fs 原语——规则 16 不允许 Service 访问 fs，临界区因此留在这里。
 */

import {WorkerSeqModel} from "./WorkerSeqModel";
import {existsSync, readdirSync, rmSync, statSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {FsCacheUtils} from "../../kernel/util/FsCacheUtils";
import {workers, rootIndex, ledger} from "./PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {TasksModel} from "./TasksModel";
import {IdMapModel} from "./IdMapModel";


// 本文件的阈值。调参只改本处。
export const LIMITS = Object.freeze({
  // worker 记录的短缓存。
  workersCacheMs: 1000,
  // 回收时保留的近期 worker 条数。
  defaultKeepRecentWorkers: 50,
  // worker 记录的保留时长：一天。超过限定时长的终态记录才可回收。
  defaultWorkerRecordMaxAgeMs: 24 * 3600 * 1000,
  /**
   * 日志“还在写”的默认阈值：五分钟。
   *
   * 这是卡点判定的默认观察窗口，不是判定失败阈值。两个信号（心跳、日志）任一在此窗口内
   * 更新就算存活；两个均过期才进入卡点判定。可由 `--stuck-sec` / `CAPITALIST_STUCK_SEC` 覆盖。
   */
  defaultLogStallSec: 300,
});


// 本模块的可变状态。模块外不可见。
const state = {
  workersCache: null as { root: string; at: number; rows: WorkerRecord[] } | null,
};


/**
 * 工作进程状态。
 *
 * `suspended` 即“让位”：进程已经结束，但该派单并未失败，而是重新排入队列，下次
 * 启动时续接同一条 AI 会话（见 `WorkerHandle` 的 `resolveSession`）。该状态既不视为运行中
 * （不占并发槽），也不视为失败（不触发重派与退避）。
 *
 * `exited` 与 `failed` 均是终态，`done` 表示该派单已成功结束。
 */
export const WORKER_STATUS = Object.freeze({
  starting: "starting",
  running: "running",
  suspended: "suspended",
  exited: "exited",
  failed: "failed",
  done: "done",
} as const);


export type WorkerStatus = (typeof WORKER_STATUS)[keyof typeof WORKER_STATUS];


/**
 * 卡点类型。四类对应四种不同的处理办法，笼统归为“受阻”不利于处理：
 * `idle` 空闲等待（无新的工具调用也无新输出，等待一个不会出现的条件）、`retry` 重复无效重试（同一条命令或同一改动
 * 反复执行而结果无变化）、`external` 等待外部条件（登录、授权、验证码、配额、目录信任这类必须由人解除的门槛）、
 * `error_loop` 报错循环（同一段报错反复出现，未换输入也未换路径）。
 */
export const STUCK_KIND = Object.freeze({
  idle: "idle",
  retry: "retry",
  external: "external",
  error_loop: "error_loop",
  unknown: "unknown",
} as const);


export type StuckKind = (typeof STUCK_KIND)[keyof typeof STUCK_KIND];


// 监工对一次卡点的判定与干预记录（写入 `workers/<id>.json` 的 `stuck` 字段）。
export interface WorkerStuckState {
  kind: StuckKind;
  // 给用户看的中文类型名。
  label: string;
  // 判据摘要：判定为对应类型的依据。
  why: string;
  // 供工作进程解除卡点的办法（已写成可直接执行的句子）。
  guidance: string;
  // 第一次判为卡点的时刻（ISO）。
  since: string;
  // 同类干预已尝试次数。第二次无效即按停滞处理。
  attempts: number;
  // 最近一次干预的时刻（ISO）。两次干预之间至少隔一个观察窗口。
  last_at: string;
  // 指导是否已被工作进程领取（`direct.jsonl` 的 consumed 置位）。写入不算送达。
  delivered: boolean;
  // 送达通道：`hook` = 已写入、等待领取；`consumed` = 已被领取；`failed` = 写入失败。
  channel: "hook" | "consumed" | "failed";
  // 写入的插话时刻（ISO），用于回查是否已被领取。
  directive_at?: string;
}


// 一个工作进程的记录。写入 `.capitalist/workers/<id>.json`。
export interface WorkerRecord {
  id: string;
  host: string;
  pid: number;
  session: string;
  dispatch: string;
  shard?: string;
  /**
   * 启动时经 `--model` 参数传给宿主的模型 ID，由启动服务落盘；旧记录可能缺少该字段。
   * 仅用于与日志回报的实际模型核对一致性，不参与调度传参。
   */
  model?: string;
  started_at: string;
  heartbeat_at: string;
  heartbeat_ts: number;
  status: WorkerStatus;
  exit_code?: number | undefined;
  log: string;
  // 凭证来源的一句话描述（账号 uid 前缀 + 有效期）。刻意不含 token。
  credential?: string;
  /**
   * 启动方式。
   *
   * `visible` 表示 worker 运行于独立控制台窗口，由人可见地执行；这类工作进程不写心跳，
   * 因此监工不按心跳判定失败（见 `service/loop/worker/reap`），只认其写回的 report。
   */
  mode?: "background" | "visible";
  // 启动工作进程的监工系统进程号（pid）。
  supervisor_pid?: number;
  stuck?: WorkerStuckState | undefined;
  stop_reason?: string | undefined;
  /**
   * 工作进程实际续接或新建的 AI 会话 id（例如 `capitalist-u6-main-g2`）。必须与 `session` 分开看：`session` 是
   * 工作进程自身的记录 id（进程号 `2-P1`），由该 worker 自行续写心跳；`ai_session` 才是宿主的对话上下文标识，可被多个 worker
   * 先后复用。看板“与该进程对话”要送到 `ai_session`，调度层判断“会话是否仍被占用”也只认该字段。
   * 旧记录无该字段时按未知处理，不以 `session` 代替。
   */
  ai_session?: string;
  /** 当前进程最近一次登记的提问，用于区分“提问后正常结束回合”和其他退出路径。 */
  last_ask_id?: string;
}


/**
 * 进程号占位状态。
 *
 * `held` 已领走但还未登记（进程可能正在启动），`committed` 已真正启动，`released` 启动失败。
 * 只有 `held` 与 `committed` 算占用：启动失败的那次不消耗进程号，下次仍可用同一个号。
 */
const WORKER_NO_STATE = Object.freeze({
  held: "held",
  committed: "committed",
  released: "released",
} as const);


export type WorkerNoState = (typeof WORKER_NO_STATE)[keyof typeof WORKER_NO_STATE];


interface WorkerReserveRow {
  worker?: string;
  state?: WorkerNoState;
  at?: string;
}


// 一个工作进程的存活数值。两个信号均保留，界面和判定各自取需要的那一部分。
export interface WorkerLiveness {
  // 心跳或日志任一在阈值内更新。
  alive: boolean;
  heartbeat_age_sec: number;
  log_idle_sec: number;
  // 判定其为存活的信号；两个信号均过期时为 `none`。
  via: "heartbeat" | "log" | "none";
}

export class WorkersModel {
  private static instance: WorkersModel | null = null;

  static of(): WorkersModel {
    return (WorkersModel.instance ??= new WorkersModel());
  }

  // worker 目录的绝对路径：`<root>/.capitalist/workers`。
  workersDir(root: string): string {
    return workers.dir(root);
  }

  /**
   * 工作进程 id 会直接拼进文件名，因此必须是单段名字。
   *
   * 不做校验时，`capitalist stop-worker ../../x` 或看板转发来的非法 id 会将读 / 写引到 `.capitalist/workers`
   * 之外：读取会越权，写入的影响更大，`saveWorker` 会在任务根外生成 json 文件。id 由本模块生成，
   * 但入口（CLI 参数、HTTP 查询串）是外部输入，必须在拼路径之前挡住。
   */
  isSafeWorkerId(id: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..");
  }

  /**
   * 工作进程记录文件的绝对路径（每个工作进程目录下的 `record.json`）。
   *
   * @param id 工作进程 id，须为单段名字（字母、数字、`-` `_` `.`），且不含 `..`。
   * @throws id 不合法时抛出。id 会被直接拼进目录名，放行非法值会将读写引到
   *   `.capitalist/workers` 之外。
   */
  workerPath(root: string, id: string): string {
    if (!WorkersModel.of().isSafeWorkerId(id)) {
      throw new Error(`进程号非法：${JSON.stringify(id)}；只允许字母、数字与 - _ .，且不得含 ..`);
    }
    return workers.record(root, id);
  }

  /**
   * worker 日志文件的绝对路径（per-worker 目录下的 `output.log`）。
   *
   * @param id worker id，约束同 {@link workerPath}。
   * @throws id 不合法时抛出。
   */
  workerLogPath(root: string, id: string): string {
    if (!WorkersModel.of().isSafeWorkerId(id)) {
      throw new Error(`进程号非法：${JSON.stringify(id)}；只允许字母、数字与 - _ .，且不得含 ..`);
    }
    return workers.output(root, id);
  }

  // 读 worker 记录；id 非法或记录缺失均返回 null，调用方按“无此工作进程”处理。
  loadWorker(root: string, id: string): WorkerRecord | null {
    if (!WorkersModel.of().isSafeWorkerId(id)) return null;
    const rec = JsonFileUtils.of().readJson<WorkerRecord | null>(WorkersModel.of().workerPath(root, id), null);
    return rec && typeof rec.heartbeat_ts === "number" ? rec : null;
  }

  /**
   * 写 worker 记录。整份覆盖写入。
   *
   * @throws `rec.id` 不合法或写入磁盘失败时抛出。
   */
  saveWorker(root: string, rec: WorkerRecord): void {
    JsonFileUtils.of().writeJson(WorkersModel.of().workerPath(root, rec.id), rec);
    // 记录一旦写入，列表缓存立即失效：后续读取必须返回刚写入的记录。
    state.workersCache = null;
  }

  /**
   * 列出全部工作进程记录，按启动时间升序。
   *
   * 索引里的 id 若指向不存在的记录、或记录内容损坏，该条目被跳过，不影响其余记录。
   */
  listWorkers(root: string): WorkerRecord[] {
    const now = Date.now();
    if (state.workersCache && state.workersCache.root === root && now - state.workersCache.at < LIMITS.workersCacheMs) {
      return state.workersCache.rows.slice();
    }
    const ids = JsonFileUtils.of().readJsonl<{ id?: string }>(rootIndex.worker(root))
      .map((r) => String(r.id ?? ""))
      .filter(Boolean);
    const out: WorkerRecord[] = [];
    for (const id of ids) {
      const rec = WorkersModel.of().loadWorker(root, id);
      if (rec) out.push(rec);
    }
    const rows = out.sort((a, b) => a.started_at.localeCompare(b.started_at));
    state.workersCache = {root, at: now, rows};
    return rows.slice();
  }

  /**
   * 清空工作进程列表缓存。
   *
   * 归档会将每个工作进程的目录整体移走，缓存里的条目随即指向不存在的路径。
   * 归档后若不立即失效，`listWorkers` 会继续返回已迁走的记录。
   */
  invalidateWorkersCache(): void {
    state.workersCache = null;
  }

  /**
   * 登记工作进程：写入工作进程记录，并将 id 登记到 `index.jsonl` 索引。同一 id 不重复登记。
   *
   * 索引是整份读改写，两个进程并发登记时后写者可能覆盖先写者的条目。
   */
  registerWorker(root: string, rec: WorkerRecord): void {
    WorkersModel.of().saveWorker(root, rec);
    // 进程完成登记后：占位从 held 转为 committed，该号自此计为占用。
    WorkerSeqModel.of().markWorkerNo(root, rec.id, "committed");
    const index = rootIndex.worker(root);
    const rows = JsonFileUtils.of().readJsonl<{ id?: string }>(index);
    if (!rows.some((r) => r.id === rec.id)) JsonFileUtils.of().writeJsonl(index, [...rows, {id: rec.id}]);
    // 登记编号关系表：进程号 -> 派单号、系统 pid。
    const no = TasksModel.of().taskNoOfDispatchId(String(rec.dispatch ?? ""));
    const seq = WorkersModel.of().workerSeqOf(String(rec.id ?? ""));
    if (no > 0 && seq > 0) {
      IdMapModel.of().registerWorker(root, no, String(rec.dispatch ?? ""), seq, Number(rec.pid ?? 0));
    }
  }

  // 进程号里的序号（`2-P1` -> 1）；非新格式返回 0。
  private workerSeqOf(id: string): number {
    const m = /^\d+-P(\d+)$/.exec(String(id ?? ""));
    return m ? Number(m[1]) : 0;
  }

  /**
   * 更新心跳时间，并按需覆盖指定字段。
   *
   * @param patch 要覆盖的字段。为空时只更新心跳时间。
   * @returns 更新后的记录；记录不存在时返回 null。
   */
  touchWorker(root: string, id: string, patch: Partial<WorkerRecord> = {}): WorkerRecord | null {
    const cur = WorkersModel.of().loadWorker(root, id);
    if (!cur) return null;
    const next: WorkerRecord = {
      ...cur,
      ...patch,
      heartbeat_at: new Date().toISOString(),
      heartbeat_ts: Date.now() / 1000,
    };
    WorkersModel.of().saveWorker(root, next);
    return next;
  }

  // 工作进程记录文件是否存在（取号的旧自增分支用）。
  workerExists(root: string, id: string): boolean {
    return existsSync(WorkersModel.of().workerPath(root, id));
  }
}

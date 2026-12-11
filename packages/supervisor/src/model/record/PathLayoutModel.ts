/**
 * `.capitalist` 目录内所有路径的唯一入口：模块不许自行拼接 `join(supervisorDir, …)`，新增文件在这里加一条。
 * 根级只留 `.root` 标记；热状态进 `runtime/`、记录进 `ledger/`、模型进 `model/`、看板进 `board/`、
 * 配置进 `config/`、杂项进 `meta/`；`workers/<id>/` 存放一个工作进程的全部产物，代次映射在 `sessions/<base>.json`。
 */

import {join} from "node:path";
import {PathsModel} from "./PathsModel";
// 全局索引（工作进程索引等）存放于 `.root/` 下，与各业务目录的明细分离。
const rootIndex = {
  worker: (root: string) => join(PathsModel.of().supervisorDir(root), ".root", "index.jsonl"),
};
// 运行时热状态（监工每轮读写）。
const runtime = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime"),
  state: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "state.json"),
  supervisor: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "supervisor.json"),
  stopFlag: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "supervisor.stop"),
  pause: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "pause.json"),
  /**
   * 重构期临时冻结标记。
   *
   * 与 `pause.json` 分开：暂停是用户意图，会改派单标记并阻断派单队列；冻结只阻止
   * 新进程启动，重构结束即删除，不改变界面上的暂停开关。
   */
  restructure: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "restructure.json"),
  guard: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "guard.json"),
  guardLog: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "guard.log"),
  // 宿主登录态通道：工作进程因登录态失败时写 down，调度层据此停止派单。
  channel: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "channel.json"),
  // 收尾补派的节流与待确认状态：哪一批已补过一轮，哪一轮正等待用户确认。
  wrapup: (root: string) => join(PathsModel.of().supervisorDir(root), "runtime", "wrapup.json"),
};
// 记录（追加式记录）。
const ledger = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger"),
  tasks: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "tasks.jsonl"),
  events: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "events.jsonl"),
  /*
   * 心跳节拍单列一个文件：每轮一条，空转时也照常写入，放进事件记录会把较早的派单事件
   * 挤出读取窗口，会话里的申报、回报与裁决随之丢失。只用于人工排查，不参与事件投影。
   */
  ticks: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "ticks.jsonl"),
  violations: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "violations.jsonl"),
  review: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "review.jsonl"),
  sessions: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "sessions.json"),
  direct: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "direct.jsonl"),
  supervisorDirect: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "supervisor-direct.jsonl"),
  threadNo: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "thread-no.json"),
  // 派单号占位：号一旦发行就追加一行，作为“只增不复用”的权威依据。
  dispatchReserve: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "dispatch-reserve.jsonl"),
  // 进程号占位：领号时 held，启动成功 committed，启动失败 released（进程号可再用）。
  workerReserve: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "worker-reserve.jsonl"),
  credits: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "credits.json"),
  ledger: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "ledger.jsonl"),
  authz: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "authz.jsonl"),
  justify: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "justify.jsonl"),
  // 任务树重构记录：每次冻结到放行一条，前后对照与两份清单均记录在其中。
  restructure: (root: string) => join(PathsModel.of().supervisorDir(root), "ledger", "restructure.jsonl"),
};
// 模型与额度。
const model = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "model"),
  rotate: (root: string) => join(PathsModel.of().supervisorDir(root), "model", "rotate.json"),
  next: (root: string) => join(PathsModel.of().supervisorDir(root), "model", "next.json"),
  workerModel: (root: string) => join(PathsModel.of().supervisorDir(root), "model", "worker-model.json"),
  modelUsed: (root: string) => join(PathsModel.of().supervisorDir(root), "model", "model-used.json"),
  quota: (root: string) => join(PathsModel.of().supervisorDir(root), "model", "quota.json"),
};
// 看板运行态。
const board = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "board"),
  key: (root: string) => join(PathsModel.of().supervisorDir(root), "board", "key"),
  pid: (root: string) => join(PathsModel.of().supervisorDir(root), "board", "pid"),
  seen: (root: string) => join(PathsModel.of().supervisorDir(root), "board", "seen.json"),
  cleared: (root: string) => join(PathsModel.of().supervisorDir(root), "board", "cleared.json"),
};
/**
 * 配置与诊断。
 *
 * 旧版文件名是 `contract-prev.json`，由 `MigrateService` 在启动时改名。
 */
const config = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "config"),
  policyPrev: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "policy-prev.json"),
  authDiag: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "auth-diag.json"),
  ctxWindow: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "ctx-window.json"),
  idMap: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "id-map.json"),
  scope: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "scope.json"),
  memory: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "memory.json"),
  // 收尾补派开关：开启后，任务结束时若未达要求自动补派一轮。
  autoGap: (root: string) => join(PathsModel.of().supervisorDir(root), "config", "auto-gap.json"),
};
// 杂项状态。
const meta = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "meta"),
  preempt: (root: string) => join(PathsModel.of().supervisorDir(root), "meta", "preempt.json"),
  takeover: (root: string) => join(PathsModel.of().supervisorDir(root), "meta", "takeover.json"),
  workerNo: (root: string) => join(PathsModel.of().supervisorDir(root), "meta", "worker-no.json"),
  lastFire: (root: string) => join(PathsModel.of().supervisorDir(root), "meta", "last-fire.txt"),
};
// 工作进程：每个工作进程一个目录，一个工作进程的全部产物归入该目录。索引位于 `.root/index.jsonl`。
const workers = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "workers"),
  // 单个工作进程的目录，如 `workers/1-P1/`。
  of: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId),
  record: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId, "record.json"),
  output: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId, "output.log"),
  outputErr: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId, "output.log.err"),
  brief: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId, "brief.md"),
  // 孤立进程自检的漏检计数：与工作进程记录同目录，随任务根与工作进程目录一起回收。
  guard: (root: string, workerId: string) => join(PathsModel.of().supervisorDir(root), "workers", workerId, "guard.json"),
};
// 附件（看板贴图）与索引。
const attachments = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "attachments"),
  index: (root: string) => join(PathsModel.of().supervisorDir(root), "attachments", "index.jsonl"),
};
// 会话代次映射表。
const sessions = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "sessions"),
  lane: (root: string, base: string) => join(PathsModel.of().supervisorDir(root), "sessions", `${base}.json`),
};
// 裁决收件箱与派单队列。
const inbox = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "inbox"),
  qa: (root: string) => join(PathsModel.of().supervisorDir(root), "inbox", "qa.jsonl"),
  dispatch: (root: string) => join(PathsModel.of().supervisorDir(root), "inbox", "dispatch.jsonl"),
  // 分组记录：一行一个组，只存组自身属性；成员归属由派单上的 `group` 字段表达。
  groups: (root: string) => join(PathsModel.of().supervisorDir(root), "inbox", "groups.jsonl"),
  reject: (root: string, id: string) => join(PathsModel.of().supervisorDir(root), "inbox", `reject-${id}.json`),
};
// 申报队列。
const mq = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "mq"),
  reports: (root: string) => join(PathsModel.of().supervisorDir(root), "mq", "reports.jsonl"),
  cursor: (root: string) => join(PathsModel.of().supervisorDir(root), "mq", "cursor.json"),
};
// 越界申请记录。
const guard = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "guard"),
  requests: (root: string) => join(PathsModel.of().supervisorDir(root), "guard", "requests.jsonl"),
};
// 判定脑会话代次。
const brain = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "brain"),
  lane: (root: string, base: string) => join(PathsModel.of().supervisorDir(root), "brain", `${base}.json`),
};
/**
 * 上下文重载产物。
 *
 * 旧版文件名是 `contract-seen.json`，由 `MigrateService` 在启动时改名；
 * 不改名会让重载将同一份守卫当成新变更重新处理一次。
 */
const reload = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "reload"),
  active: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "active.json"),
  snapshot: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "snapshot.json"),
  context: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "context.md"),
  resume: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "resume.json"),
  session: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "session.json"),
  history: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "history"),
  policySeen: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "policy-seen.json"),
  ctx: (root: string) => join(PathsModel.of().supervisorDir(root), "reload", "capitalist-ctx.json"),
};
/**
 * 会话历史折叠层（派生数据，可重建）。
 *
 * 与 `sessions/`、`reload/` 并列：索引一行一代且只增，摘要在 `<lane>/gen-<n>.json`，
 * 可读渲染在同名的 `.md`。宿主会话正文不在本层，也不在任何一层。
 */
const history = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "history"),
  index: (root: string) => join(PathsModel.of().supervisorDir(root), "history", "index.jsonl"),
  // 单条 lane 的摘要目录，如 `history/capitalist-19/`。
  lane: (root: string, lane: string) => join(PathsModel.of().supervisorDir(root), "history", lane),
  fold: (root: string, lane: string, gen: number) =>
    join(PathsModel.of().supervisorDir(root), "history", lane, `gen-${gen}.json`),
  render: (root: string, lane: string, gen: number) =>
    join(PathsModel.of().supervisorDir(root), "history", lane, `gen-${gen}.md`),
};
// 锁目录。
const locks = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "locks"),
  table: (root: string) => join(PathsModel.of().supervisorDir(root), "locks", "files.json"),
  metaLock: (root: string) => join(PathsModel.of().supervisorDir(root), "locks", "files.lock"),
  reads: (root: string) => join(PathsModel.of().supervisorDir(root), "locks", "reads.jsonl"),
  lease: (root: string, task: string) => join(PathsModel.of().supervisorDir(root), "locks", `${task}.lock`),
};
// 归档目录。
const archive = {
  dir: (root: string) => join(PathsModel.of().supervisorDir(root), "archive"),
  cleared: (root: string, stamp: string) => join(PathsModel.of().supervisorDir(root), "archive", `cleared-${stamp}`),
  clear: (root: string, stamp: string) => join(PathsModel.of().supervisorDir(root), "archive", `clear-${stamp}`),
};

export class PathLayoutModel {
  private static instance: PathLayoutModel | null = null;

  static of(): PathLayoutModel {
    return (PathLayoutModel.instance ??= new PathLayoutModel());
  }

  // 任务根定位锚点目录：`.capitalist/.root`，`findRoot` 据此判定任务根，同时存放全局索引。
  rootDir(root: string): string {
    return join(PathsModel.of().supervisorDir(root), ".root");
  }

  /**
   * `.capitalist` 下需要遍历的全部目录（含根级）。
   *
   * 供启动清理这类需要遍历目录的场景使用：原子写的 `.tmp` 分散在各业务目录下，
   * 清理范围必须与写入范围一致。新增目录时在本处补充，收集点无需逐处修改。
   * 根级保留在首位，用于清理旧布局遗留的零散临时文件。
   */
  allDirs(root: string): string[] {
    return [
      PathsModel.of().supervisorDir(root),
      this.rootDir(root),
      runtime.dir(root),
      ledger.dir(root),
      model.dir(root),
      board.dir(root),
      config.dir(root),
      meta.dir(root),
      workers.dir(root),
      sessions.dir(root),
      inbox.dir(root),
      mq.dir(root),
      guard.dir(root),
      brain.dir(root),
      reload.dir(root),
      history.dir(root),
      locks.dir(root),
      archive.dir(root),
      attachments.dir(root),
    ];
  }
}

export {
  archive,
  attachments,
  board,
  brain,
  config,
  guard,
  history,
  inbox,
  ledger,
  locks,
  meta,
  model,
  mq,
  reload,
  rootIndex,
  runtime,
  sessions,
  workers
};

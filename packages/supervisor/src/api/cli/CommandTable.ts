/**
 * 命令表：命令名 → 实现。新增命令只需修改本表与 `HelpText`。
 *  迁移、安装器与调度循环按需加载。
 */

import type {Parsed} from "./CommandArgs";
import {RootCommand} from "./cmd/RootCommand";
import {WorkCommand} from "./cmd/WorkCommand";
import {StatusCommand} from "./cmd/StatusCommand";
import {ChatCommand} from "./cmd/ChatCommand";
import {PauseCommand} from "./cmd/PauseCommand";
import {RemovedCommand} from "./cmd/RemovedCommand";
import {PrecheckCommand} from "./cmd/PrecheckCommand";
import {ProcCommand} from "./cmd/ProcCommand";
import {LockCommand} from "./cmd/LockCommand";
import {ReloadCommand} from "./cmd/ReloadCommand";
import {TreeCommand} from "./cmd/TreeCommand";
import {BoardCommand} from "./cmd/BoardCommand";
import {HistoryCommand} from "./cmd/HistoryCommand";
import {RecordsCommand} from "./cmd/RecordsCommand";
import {DispatchRecordCommand} from "./cmd/DispatchRecordCommand";

// 一条命令的实现：同步或异步，返回进程退出码。
export type CommandHandler = (p: Parsed) => number | Promise<number>;

export const COMMANDS: Record<string, CommandHandler> = {
  start: (p) => RootCommand.of().cmdStart(p),
  init: (p) => RootCommand.of().cmdInit(p),
  restart: (p) => RootCommand.of().cmdRestart(p),
  "rebuild-root": (p) => RootCommand.of().cmdRebuildRoot(p),
  adopt: (p) => RootCommand.of().cmdAdopt(p),
  migrate: (p) => RootCommand.of().cmdMigrate(p),
  "set-next": (p) => RecordsCommand.of().cmdSetNext(p),
  scope: (p) => RecordsCommand.of().cmdScope(p),
  record: (p) => WorkCommand.of().cmdRecord(p),
  update: (p) => DispatchRecordCommand.of().cmdUpdate(p),
  ledger: (p) => DispatchRecordCommand.of().cmdLedger(p),
  tree: (p) => TreeCommand.of().cmdTree(p),
  ask: (p) => WorkCommand.of().cmdAsk(p),
  inbox: (p) => WorkCommand.of().cmdInbox(p),
  answer: (p) => RecordsCommand.of().cmdAnswer(p),
  block: (p) => DispatchRecordCommand.of().cmdBlock(p),
  notify: (p) => DispatchRecordCommand.of().cmdNotify(p),
  unblock: (p) => DispatchRecordCommand.of().cmdUnblock(p),
  review: (p) => RecordsCommand.of().cmdReview(p),
  correct: (p) => RecordsCommand.of().cmdCorrect(p),
  sessions: (p) => RecordsCommand.of().cmdSessions(p),
  history: (p) => HistoryCommand.of().cmdHistory(p),
  // `worker <id>` 是 `workers <id>` 的旧名，保留仅用于兼容既有脚本与手册。
  worker: (p) => RecordsCommand.of().cmdWorker(p),
  retire: (p) => RecordsCommand.of().cmdRetire(p),
  status: (p) => StatusCommand.of().cmdStatus(p),
  tasks: (p) => WorkCommand.of().cmdTasks(p),
  brief: (p) => StatusCommand.of().cmdBrief(p),
  mode: (p) => StatusCommand.of().cmdMode(p),
  gate: (p) => PrecheckCommand.of().cmdGate(p),
  "local-check": (p) => PrecheckCommand.of().cmdLocalCheck(p),
  justify: (p) => PrecheckCommand.of().cmdJustify(p),
  hosts: (p) => StatusCommand.of().cmdHosts(p),
  "supervise-stop": (p: Parsed) => ProcCommand.of().cmdSuperviseStop(p),
  next: (p: Parsed) => ProcCommand.of().cmdNext(p),
  wake: (p: Parsed) => ProcCommand.of().cmdWake(p),
  report: (p: Parsed) => ProcCommand.of().cmdReport(p),
  say: (p) => ChatCommand.of().cmdSay(p),
  // `direct` 是 `say` 的旧名，保留仅用于兼容既有脚本与插件。
  direct: (p) => ChatCommand.of().cmdSay(p),
  takeover: (p) => ChatCommand.of().cmdTakeover(p),
  release: (p) => ChatCommand.of().cmdRelease(p),
  pause: (p) => PauseCommand.of().cmdPause(p),
  resume: (p) => PauseCommand.of().cmdResume(p),
  "stop-worker": (p: Parsed) => ProcCommand.of().cmdStopWorker(p),
  cancel: (p: Parsed) => ProcCommand.of().cmdCancel(p),
  // `close` 是 `cancel` 的旧名，保留仅用于兼容既有脚本。
  close: (p: Parsed) => ProcCommand.of().cmdCancel(p),
  promote: (p: Parsed) => ProcCommand.of().cmdPromote(p),
  workers: (p: Parsed) => ProcCommand.of().cmdWorkers(p),
  board: (p) => BoardCommand.of().cmdBoard(p),
  feed: (p) => BoardCommand.of().cmdFeed(p),
  reload: (p) => ReloadCommand.of().cmdReload(p),
  lock: (p) => LockCommand.of().cmdLock(p),
  // 令牌导出已移除，`auth` 仅保留一句说明。
  auth: () => RemovedCommand.of().cmdRemoved(),

  // 以下命令的实现会被迁移、安装器与调度循环引入，因此按需加载。
  "check-update": (p) => import("./cmd/UpdateCommand").then((m) => m.UpdateCommand.of().cmdCheckUpdate(p)),
  install: (p) => import("./cmd/InstallCommand").then((m) => m.InstallCommand.of().cmdInstall(p)),
  uninstall: (p) => import("./cmd/InstallCommand").then((m) => m.InstallCommand.of().cmdUninstall(p)),
  supervise: (p) => import("./cmd/SuperviseCommand").then((m) => m.SuperviseCommand.of().cmdSupervise(p)),
  guard: (p) => import("./cmd/GuardCommand").then((m) => m.GuardCommand.of().cmdGuard(p)),
  "auth-probe": (p) => import("./cmd/AuthProbeCommand").then((m) => m.AuthProbeCommand.of().cmdAuthProbe()),
  "auth-check": (p) => import("./cmd/AuthCheckCommand").then((m) => m.AuthCheckCommand.of().cmdAuthCheck(p)),
};

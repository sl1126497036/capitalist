/** 动作注册表：全仓唯一注册处。只有本文件 import 单个动作文件，其他地方只 import 本文件与 `Types.ts`。
 *  键即动作名，`unknown` 用保留键 `__unknown__`；模块初始化时自检条目数、键与 `entry.action` 一致、无重复键、`run` 是否为函数，不符合则立即抛错。
 *  新增动作四步：建 `actions/<name>.ts` → `CAPITALIST_ACTIONS` 加名 → 本文件数组加一项 → `ReceiptsService` 加文案；不改 `TickService`。 */

import type {ActionEntry} from "./Types";
import {AmendAction} from "./AmendAction";
import {AskAction} from "./AskAction";
import {CancelAction} from "./CancelAction";
import {ConcurrencyAction} from "./ConcurrencyAction";
import {DiagnoseAction} from "./DiagnoseAction";
import {DispatchAction} from "./DispatchAction";
import {FixAction} from "./FixAction";
import {InstructAction} from "./InstructAction";
import {PauseAction} from "./PauseAction";
import {PauseTasksAction} from "./PauseTasksAction";
import {PromoteAction} from "./PromoteAction";
import {QueueAction} from "./QueueAction";
import {RebuildAction} from "./RebuildAction";
import {RedoAction} from "./RedoAction";
import {ReloadAction} from "./ReloadAction";
import {ResumeAction} from "./ResumeAction";
import {RetryAction} from "./RetryAction";
import {SetNextAction} from "./SetNextAction";
import {UnknownAction} from "./UnknownAction";
import {WakeAction} from "./WakeAction";

// 默认条目的保留键：不参与动作分派，承接空动作与旧记录动作。
const UNKNOWN_ACTION = "__unknown__";

// 注册表条目总数：19 个声明动作 + 1 条默认条目。
const ACTION_COUNT = 20;

const ENTRIES: readonly ActionEntry[] = [
  PauseAction.entry,
  PauseTasksAction.entry,
  ResumeAction.entry,
  WakeAction.entry,
  SetNextAction.entry,
  CancelAction.entry,
  AmendAction.entry,
  DispatchAction.entry,
  DiagnoseAction.entry,
  FixAction.entry,
  ReloadAction.entry,
  ConcurrencyAction.entry,
  QueueAction.entry,
  PromoteAction.entry,
  RetryAction.entry,
  RedoAction.entry,
  AskAction.entry,
  InstructAction.entry,
  RebuildAction.entry,
  UnknownAction.entry,
];

const ACTION_REGISTRY: ReadonlyMap<string, ActionEntry> = new Map(ENTRIES.map((e) => [e.action, e]));

// 初始化自检：缺项或键名不一致在装载时即暴露，避免到运行时才发现问题。
if (ENTRIES.length !== ACTION_COUNT) {
  throw new Error(`动作注册表条目数 ${ENTRIES.length}，应为 ${ACTION_COUNT}`);
}
if (ACTION_REGISTRY.size !== ACTION_COUNT) {
  throw new Error(`动作注册表键数 ${ACTION_REGISTRY.size}，应为 ${ACTION_COUNT}（存在重复键）`);
}
for (const e of ENTRIES) {
  if (ACTION_REGISTRY.get(e.action) !== e) throw new Error(`动作注册表键与条目不一致：${e.action}`);
  if (typeof e.run !== "function") throw new Error(`动作 ${e.action} 的处理器不是函数`);
}

export {ACTION_COUNT, ACTION_REGISTRY, UNKNOWN_ACTION};

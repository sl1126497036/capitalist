/**
 * tick 阶段表：顺序的唯一来源。
 *
 * 增删阶段只改本文件的数组与 `phases/` 下的文件，不修改驱动器；顺序被误改时 `phases-table` 单测直接失败。
 */

import type {TickPhase} from "./Types";
import {PreflightPhase} from "./PreflightPhase";
import {HeartbeatPhase} from "./HeartbeatPhase";
import {BoardReloadPhase} from "./BoardReloadPhase";
import {StopPhase} from "./StopPhase";
import {StatePhase} from "./StatePhase";
import {LandingPhase} from "./LandingPhase";
import {StandbyPhase} from "./StandbyPhase";
import {TickMetaPhase} from "./TickMetaPhase";
import {PolicyPhase} from "./PolicyPhase";
import {DirectivesPhase} from "./DirectivesPhase";
import {WorkersPhase} from "./WorkersPhase";
import {RecoverPhase} from "./RecoverPhase";
import {DispatchPhase} from "./DispatchPhase";
import {PostDispatchPhase} from "./PostDispatchPhase";
import {HistoryPhase} from "./HistoryPhase";

// tick 的全部阶段，顺序即执行顺序。
const TICK_PHASES: readonly TickPhase[] = [
  PreflightPhase.entry,
  HeartbeatPhase.entry,
  BoardReloadPhase.entry,
  StopPhase.entry,
  StatePhase.entry,
  // 答复落地排在待命阶段之前：待命阶段会结束本轮，其后的阶段不再执行。
  LandingPhase.entry,
  StandbyPhase.entry,
  TickMetaPhase.entry,
  PolicyPhase.entry,
  DirectivesPhase.entry,
  WorkersPhase.entry,
  RecoverPhase.entry,
  DispatchPhase.entry,
  PostDispatchPhase.entry,
  HistoryPhase.entry,
];

// 供结构守卫与看板展示；须与数组保持一致。
const TICK_PHASE_ORDER = TICK_PHASES.map((p) => p.name).join(",");

export {TICK_PHASES, TICK_PHASE_ORDER};

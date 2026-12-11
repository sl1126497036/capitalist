/** 调度动作的公共类型。动作文件只依赖本文件与 `shared/*`，不得反向 import `TickService`——那是入口，
 *  反向引用会形成初始化环；`TickService` 改为从这里 type import。 */

import type {Policy} from "../../../model/policy/PolicyModel";
import type {Dispatch} from "../../../model/record/DispatchReadsModel";
import type {TaskState} from "../../../kernel/Types";
import type {SupervisorDirective, SupervisorResult} from "../../channel/DirectService";

export type {SupervisorDirective, SupervisorResult};

// 一次指令执行所需的全部共享输入。字段只读，处理器不得改写。
export interface ActionContext {
  root: string;
  policy: Policy;
  out: (s: string) => void;
  state: TaskState;
  // 运行时动作名，保持 `CommandAction | ""` 的原值。
  action: string;
  // `d.arg` 去首尾空白后的正文。
  arg: string;
  // 指令记录原文；动作专用字段（`target`、`via`、`atts`、`msg_id`、`insert`）由处理器自取。
  d: SupervisorDirective;
  // 仅 `CAPITALIST_VERBOSE=1` 时写 stdout。
  detail: (s: string) => void;
}

export type ActionHandler = (ctx: ActionContext) => Promise<SupervisorResult> | SupervisorResult;

export interface ActionEntry {
  // 必须与注册表键一致。
  readonly action: string;
  readonly run: ActionHandler;
}

// 派单上的扩展字段（不并入核心类型定义，运行时落盘）。
export interface DispatchEx extends Dispatch {
  // 派单的中文标题；建单时写入，老记录读取时按分片映射补齐。
  title?: string;
  model?: string;
  model_fallback?: string;
  model_fallback_used?: boolean;
  required?: boolean;
  // 最近一次被用户消息唤醒的时间（ISO）。全局暂停期间每轮补标记时跳过该派单。
  wake_at?: string;
  // 停滞检测强制结束的标记；表示已确认进程不再推进，不占重派退避窗口，失败计数与重派上限照常生效。
  forced?: boolean;
  /**
   * 立即执行标记：这条派单由 `dispatch --now` 建出，置顶与抢占已生效。
   *
   * 与 `urgent` 分开记：`urgent` 只是排到队首。仅在置顶成功时写入，因此“记录中有立即执行标记”
   * 等价于“派单直接进入执行”；置顶失败时答复说明原因，不写标记。
   * 调度层仍按 `promoted_at` 排序与抢占，本字段供复核与界面标注。
   */
  now?: boolean;
}

// 传给启动器的一组参数。
export interface WorkerSpawnOpts {
  model?: string | undefined;
  // 推理强度；留空表示按宿主默认。
  effort?: string | undefined;
  cmd?: string | undefined;
  // 是否为可见窗口模式。
  visible?: boolean;
  // 宿主令牌，启动监工时传入；空表示回退读取登录态文件。
  token?: string | undefined;
}

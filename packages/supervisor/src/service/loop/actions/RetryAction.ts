/**
 * `retry`：`redo` 的旧名，按任务号重开，行为一致。
 * 旧版写成「按分片重开一条派单」，而新派单的 `shard` 恒为空（分类词记录在 `tags`），实现也只认任务号：
 * 文档与行为不一致，模型照文档写 `retry <分片>` 必然失败。保留动作名只为旧记录里未消费的指令仍可执行。
 */

import {RedoAction} from "./RedoAction";
import type {ActionEntry} from "./Types";

export class RetryAction {
  static readonly entry: ActionEntry = {
    action: "retry",
    run: (ctx) => RedoAction.of().run(ctx),
  };
}

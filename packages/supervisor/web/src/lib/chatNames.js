/**
 * 会话到派单的匹配与命名：派单匹配、状态归类统一取自 lib/thread.js，本文件只补任务名的回落顺序。
 * 只接收数据并返回数据。
 */

import {dispatchOf} from "./thread.js";
import {taskTitle} from "./taskTitle.js";

export {bucketOf, dispatchOf} from "./thread.js";

// 任务名按会话 title、分片映射、派单正文摘要依次回落；无来源时留空，不显示占位文案。
export function nameOf(thread, dispatches) {
  return taskTitle({
    title: thread?.title,
    shard: thread?.shard,
    action: dispatchOf(thread, dispatches)?.action || thread?.action || "",
  });
}

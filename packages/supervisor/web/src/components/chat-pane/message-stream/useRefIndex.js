/**
 * 消息编号索引：将会话 / 派单 / 工作进程的各类编号映射到同一条会话卡片。
 *
 * 消息里的 `#N` 按与左栏相同的队列顺序取号，不按右栏渲染先后；重派前的旧编号也
 * 指回当前行，点击跳转时先找会话，查不到再退回队列滚动定位。
 */
import {computed} from "vue";
import {numberQueue} from "../../../lib/shortId.js";
import {stripHash} from "../../../lib/no.js";
import {statusWord} from "../../../lib/status.js";
import {taskTitle} from "../../../lib/taskTitle.js";

export function useRefIndex(props, {emit}) {
  const refIndex = computed(() => {
    const ix = new Map();
    const threads = props.threads || [];
    const numbers = numberQueue(threads);
    const put = (raw, ent) => {
      const key = String(raw || "");
      if (key && !ix.has(key)) ix.set(key, ent);
    };
    for (const t0 of threads) {
      const ent = {
        no: numbers.get(t0.id) || "",
        threadId: t0.id,
        title: taskTitle(t0),
        status: statusWord(t0),
        dispatch: String(t0.dispatch || ""),
        worker: String(t0.worker || ""),
      };
      put(t0.id, ent);
      put(t0.dispatch, ent);
      put(t0.worker, ent);
      // 服务端按同一任务聚合，重派前的旧 W-/D- 编号也映射到当前行的 #序号。
      for (const raw of t0.dispatches || []) put(raw, ent);
      for (const raw of t0.workers || []) put(raw, ent);
    }
    for (const d of props.dispatches || []) {
      if (!d || ix.has(d.id)) continue;
      const t0 = threads.find((x) => x.dispatch === d.id) || threads.find((x) => !d.shard || String(x.shard || "") === String(d.shard));
      if (!t0) continue;
      const ent = ix.get(t0.id);
      if (!ent) continue;
      put(d.id, ent);
      put(d.worker, ent);
    }
    return ix;
  });

  // 跳转入口只有带编号的结果标签：优先切换到对应派单的会话，找不到会话时退回队列定位。
  // 优先按派单 id 查找：重派后编号不变、id 变化，只按编号会跳到其他任务行。
  function jumpThread(m) {
    const dispatch = String(m?.dispatch || "");
    const raw = String(m?.no ?? "");
    const hit = dispatch ? refIndex.value.get(dispatch) : null;
    const e = hit || (raw ? refIndex.value.get(stripHash(raw)) : null);
    if (e && e.threadId) {
      emit("pick", e.threadId);
      return;
    }
    // 兜底按编号在队列中定位，派单 id 不作为任务行的键。
    emit("locate", raw);
  }

  return {refIndex, jumpThread};
}

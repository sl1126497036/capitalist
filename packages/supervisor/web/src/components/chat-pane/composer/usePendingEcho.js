/*
 * 待回显值：写入成功后先按本地值显示，等轮询回来的值追上，再恢复跟随服务端。
 *
 * 轮询可能先返回写入前的旧值，直接跟随会让开关或选择器弹回去。提交时 `hold` 记下期望值，
   * 观测值与期望值相符才清除；迟迟对不上时由调用方 `release` 放弃，改为跟随服务端真实状态。
 */

import {ref, watch} from "vue";

export function usePendingEcho(read, apply) {
  const pending = ref(null);
  watch(read, (v) => {
    if (pending.value !== null) {
      if (pending.value !== v) return;
      pending.value = null;
    }
    apply(v);
  });
  return {
    // 尚未在服务端数据里看到的期望值；为 null 表示跟随服务端。
    pending,
    hold(v) {
      pending.value = v;
    },
    release() {
      pending.value = null;
    },
  };
}

/**
 * 消息流的滚动跟随。
 *
 * 距底 80px 内视为“跟随”，新消息到达时自动滚到底；用户向上翻看则停止跟随，并累计
 * 未读条数交给“回到底部”按钮。滚动位置按 root+sel 记忆，切回原会话时回到原处。
 */
import {computed, nextTick, ref, watch} from "vue";

const FOLLOW_GAP = 80;

export function useFollowScroll(props, seq) {
  const streamEl = ref(null);
  const obeyFollow = ref(true);
  const pending = ref(0);
  const seen = ref(new Set());
  const newIds = ref(new Set());
  // 按 root+sel 记录滚动位置，切回时回到原处。
  const scrollMemo = new Map();

  const memoKey = computed(() => `${props.root}|${props.sel}`);

  function distFromBottom() {
    const el = streamEl.value;
    if (!el) return 0;
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  }

  function toBottom() {
    const el = streamEl.value;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pending.value = 0;
    obeyFollow.value = true;
  }

  function onScroll() {
    const el = streamEl.value;
    if (!el) return;
    obeyFollow.value = distFromBottom() < FOLLOW_GAP;
    if (obeyFollow.value) pending.value = 0;
    scrollMemo.set(memoKey.value, el.scrollTop);
  }

  function restoreOrBottom() {
    nextTick(() => {
      const el = streamEl.value;
      if (!el) return;
      const y = scrollMemo.get(memoKey.value);
      if (typeof y === "number" && y > 0) {
        el.scrollTop = y;
        obeyFollow.value = distFromBottom() < FOLLOW_GAP;
      } else {
        toBottom();
      }
    });
  }

  // 记录本轮新出现的消息编号，卡片据此播一次高亮。
  function markNew() {
    const fresh = new Set();
    const next = new Set(seen.value);
    for (const v of seq.value) {
      if (!next.has(v.ref)) fresh.add(v.ref);
      next.add(v.ref);
    }
    seen.value = next;
    if (!fresh.size) return;
    newIds.value = new Set([...newIds.value, ...fresh]);
  }

  watch(
    () => props.messages,
    (nv, ov) => {
      const grew = (nv?.length || 0) - (ov?.length || 0);
      if (grew > 0 && !obeyFollow.value) pending.value += grew;
      markNew();
      if (obeyFollow.value) nextTick(() => toBottom());
    },
  );

  watch(
    () => memoKey.value,
    () => {
      obeyFollow.value = true;
      pending.value = 0;
      seen.value = new Set();
      newIds.value = new Set();
      restoreOrBottom();
    },
  );

  return {streamEl, obeyFollow, pending, newIds, memoKey, toBottom, onScroll, restoreOrBottom, markNew};
}

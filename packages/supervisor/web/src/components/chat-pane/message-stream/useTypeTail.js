/**
 * 正文打字机：只推进当前会话的末条正文，其余行恒显示全文。
 *
 * 目标是 {id, text}：id 换了才重置光标，text 变长就续打。文本取自 /stream 推来的末条消息，
 * 与消息列表同源，因此不必等取数就能继续出字。
 *
 * 是否逐字按编号判定：进入会话后的第一屏（非空、且不在加载中）把这一屏全部行的编号记为基线，
 * 此后只有基线之外的编号才逐字。不按“这条是不是进来之后到的”推断——切换会话时缓冲先清空、
 * 取数后到，中间那一屏若算作历史，真正的首屏就会被当成新消息整段重打一遍。
 * 末条能否逐字与基线无关：本人刚发出的那句话照样建立基线，随后到达的回复仍是新编号，正常逐字。
 *
 * 同一编号的正文变长按当前光标续打，不回到尾部重来。读者滚离底部或首屏未落地时直接给全文。
 */
import {onUnmounted, ref, watch} from "vue";
import {cpLen, cpSlice, tailStart, typeStep} from "../../../lib/typeTail.js";

// 33ms 一帧（30fps）：再快也看不出逐字，只会徒增渲染开销。
const TICK_MS = 33;

export function useTypeTail({target, ids, follow, view, booting, onGrow}) {
  // 正在打的消息 id；空串表示没有目标。
  const activeId = ref("");
  // 已揭示的码点数与当前目标的码点总数。
  const shown = ref(0);
  const total = ref(0);
  // 当前目标的完整正文：逐字切片只认这一份，避免行文本与帧文本各切一半。
  let source = "";
  let timer = 0;
  // 已对齐基线的会话键：换会话即失效，等首屏数据落地后重新建立。
  let baseView = "";
  // 基线是否建立，以及基线里的编号。只有基线之外的编号才逐字。
  let isBased = false;
  const known = new Set();

  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = 0;
  };

  const clear = () => {
    stop();
    source = "";
    activeId.value = "";
    shown.value = 0;
    total.value = 0;
  };

  const finish = () => {
    stop();
    shown.value = total.value;
  };

  // 整段显示：记下这一条为当前目标，光标停在末尾。
  const snap = (t0) => {
    stop();
    activeId.value = t0.id;
    source = String(t0.text ?? "");
    total.value = cpLen(source);
    shown.value = total.value;
  };

  const tick = () => {
    if (shown.value >= total.value) return stop();
    shown.value = Math.min(total.value, shown.value + typeStep(total.value - shown.value));
    onGrow?.();
  };

  const screenIds = () => (Array.isArray(ids.value) ? ids.value : []);

  const sync = () => {
    if (view.value !== baseView) {
      baseView = view.value;
      isBased = false;
      known.clear();
      clear();
    }
    /*
     * 缓冲被重置、首屏还没到：旧基线作废，等这一屏落地后按新屏重新建立。
     * 重建（rebuildMessages）走这条路。
     */
    if (booting.value) {
      isBased = false;
      known.clear();
      return clear();
    }
    if (!isBased) {
      const list = screenIds();
      // 空屏是切换的中间态，不是历史：据此建立基线，随后取到的整屏都会被当成新消息。
      if (!list.length) return clear();
      isBased = true;
      for (const id of list) known.add(String(id));
      const first = target.value;
      return first?.id ? snap(first) : clear();
    }
    const t0 = target.value;
    // 末行不可逐字（本人发言、状态行、申报卡）：整段显示，不回头补打上一条。
    if (!t0?.id) return clear();
    const id = String(t0.id);
    const isFresh = !known.has(id);
    known.add(id);
    source = String(t0.text ?? "");
    total.value = cpLen(source);
    if (id !== activeId.value) {
      activeId.value = id;
      // 新编号从尾部起打；已在基线里的编号（回到显示过的那一行）直接给全文。
      shown.value = isFresh ? tailStart(total.value) : total.value;
    }
    if (shown.value > total.value) shown.value = total.value;
    if (!follow.value) return finish();
    if (shown.value >= total.value) return stop();
    if (!timer) timer = window.setInterval(tick, TICK_MS);
    // 立即推进一帧：新段落开始时不先空一帧。
    tick();
  };

  watch([target, ids, follow, view, booting], sync, {immediate: true, flush: "post"});
  onUnmounted(stop);

  const isTarget = (v) => activeId.value !== "" && String(v?.m?.id ?? "") === activeId.value;

  // 当前行的可见正文；null 表示整行按原文渲染。
  const typedOf = (v) => (isTarget(v) ? cpSlice(source, shown.value) : null);

  // 当前行还在出字：正文降级为纯文本，打完再交回 Markdown。
  const typingOf = (v) => isTarget(v) && shown.value < total.value;

  return {typedOf, typingOf, stop};
}

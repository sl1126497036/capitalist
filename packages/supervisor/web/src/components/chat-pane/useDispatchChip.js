/**
 * 会话面板头上的“派单”入口：本行对应哪张派单、派发过几次、每次如何结束。
 *
 * 行上的状态只说最近一次。重派之后，前面几次的结局原先只留在监工的聊天记录里：
 * 监工说“重派已落成 #21”，面板上却查不到对应派单的任何痕迹，用户无法核对。
 * 本模块展开服务端算定的 `thread.attempts`，词与配色仍取自 `lib/status.js` 那一张表。
 */
import {computed, ref, watch} from "vue";
import {anchorPos} from "../../lib/anchor.js";
import {attemptRows} from "../../lib/status.js";

 // 弹层定位：锚点矩形与视口尺寸在本模块读取，lib/anchor.js 只做换算。
function popoverAt(el) {
  const rect = el?.getBoundingClientRect?.() || null;
  return anchorPos(rect, {vh: window.innerHeight, vw: window.innerWidth});
}

export function useDispatchChip(props) {
  const dispOpen = ref(false);
  const dispPos = ref({left: "0px", bottom: "0px"});
  const dispBtnEl = ref(null);

  const rows = computed(() => attemptRows(props.thread));
  const current = computed(() => rows.value[rows.value.length - 1] || null);
  // 编号与状态分两段显示：编号只是指认，状态词才要读。
  const curNo = computed(() => current.value?.no || "");
  const curWord = computed(() => current.value?.word || "");
  // 悬停即显示整条链，无需点开：派发过几次、前几次如何结束，清晰可见。
  const dispTip = computed(() => rows.value.map((r) => [r.no, r.word].filter(Boolean).join(" ")).join(" → "));

  function toggleDisp() {
    dispOpen.value = !dispOpen.value;
    if (!dispOpen.value) return;
    dispPos.value = popoverAt(dispBtnEl.value);
  }

  // 换到别的会话时收起：弹层里列的是上一条任务的派单，保留会指错对象。
  watch(
    () => String(props.thread?.id || ""),
    () => {
      dispOpen.value = false;
    },
  );

  return {dispOpen, dispPos, dispBtnEl, rows, curNo, curWord, dispTip, toggleDisp};
}

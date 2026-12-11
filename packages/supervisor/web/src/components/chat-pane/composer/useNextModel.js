/**
 * 派单模型（常驻设定）：输入框下的选择器。
 *
 * 写的是 `.capitalist/next_model.json`，当前值取自 `/api/supervisor` 的 next_model。
 * 待回显值走 `usePendingEcho`：轮询可能先返回写入前的旧值，观测值相符后才恢复跟随服务端。
 */
import {computed, ref} from "vue";
import {setNextModel} from "../../../lib/models.js";
import {modelLabel} from "../../../lib/usage.js";
import {t} from "../../../lib/i18n.js";
import {anchorPos} from "../../../lib/anchor.js";
import {usePendingEcho} from "./usePendingEcho.js";

// 弹层定位：锚点矩形与视口尺寸由本模块读取，lib/anchor.js 只做换算。
function popoverAt(el) {
  const rect = el?.getBoundingClientRect?.() || null;
  return anchorPos(rect, {vh: window.innerHeight, vw: window.innerWidth});
}

export function useNextModel(props, {emit}) {
  const nextOpen = ref(false);
  const nextPos = ref({left: "0px", bottom: "0px"});
  const nextBtnEl = ref(null);
  const nextValue = ref(String(props.nextModel || "").trim());
  const nextBusy = ref(null);
  const {hold, release} = usePendingEcho(
    () => String(props.nextModel || "").trim(),
    (v) => {
      nextValue.value = v;
    },
  );

  /*
   * 按钮文案：已设定时显示所选模型；未设定表示“宿主默认”，显示宿主默认模型名。
   * 两者均取不到（监工未报模型）时显示占位文案，避免按钮显示不存在的模型名。
   */
  const nextLabel = computed(() => {
    const raw = nextValue.value || props.hostDefault;
    return raw ? modelLabel(raw) : t("派单模型");
  });

  function toggleNext() {
    nextOpen.value = !nextOpen.value;
    if (!nextOpen.value) return;
    nextPos.value = popoverAt(nextBtnEl.value);
  }

  async function pickNext(m) {
    const val = String(m || "");
    if (nextBusy.value !== null) return;
    nextBusy.value = val;
    hold(val);
    try {
      const res = await setNextModel(props.root, val);
      nextValue.value = val;
      nextOpen.value = false;
      emit("live", {text: res.effective || t("已设定派单模型"), tone: ""});
    } catch (e) {
      // 回显始终无法吻合时放弃待回显值，改为跟随服务端真实数据。
      release();
      emit("live", {text: `${t("设定派单模型失败")}：${e instanceof Error ? e.message : String(e)}`, tone: "bad"});
    } finally {
      nextBusy.value = null;
    }
  }

  function closeNext() {
    nextOpen.value = false;
  }

  return {nextOpen, nextPos, nextBtnEl, nextValue, nextBusy, nextLabel, toggleNext, pickNext, closeNext};
}

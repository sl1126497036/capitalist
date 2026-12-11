/**
 * 自动补派开关：输入框底部、派单模型右侧。
 *
 * 写的是 `.capitalist/config/auto-gap.json`，当前值取自 `/api/supervisor` 的 auto_gap。
 * 待回显逻辑与派单模型共用 `usePendingEcho`：轮询可能先返回写入前的旧值，观测值相符后才恢复跟随。
 */
import {computed, ref} from "vue";
import {setAutoGap} from "../../../lib/models.js";
import {t} from "../../../lib/i18n.js";
import {usePendingEcho} from "./usePendingEcho.js";

export function useAutoGap(props, {emit}) {
  const autoOn = ref(props.autoGap === true);
  const autoBusy = ref(false);
  const {hold, release} = usePendingEcho(
    () => props.autoGap === true,
    (v) => {
      autoOn.value = v;
    },
  );

  // 开关说明：在标题之外补全规则，避免用户靠悬停猜测。
  const autoTitle = computed(() => t("开启后，任务全部结束但未达要求时将自动补派一轮"));

  async function toggleAuto() {
    if (autoBusy.value) return;
    const next = !autoOn.value;
    autoBusy.value = true;
    hold(next);
    try {
      const res = await setAutoGap(props.root, next);
      autoOn.value = next;
      emit("live", {text: res.effective || t(next ? "自动补派已开启" : "自动补派已关闭"), tone: ""});
    } catch (e) {
      // 回显始终对不上时放弃待回显值，改为跟随服务端真实状态。
      release();
      emit("live", {text: `${t("设置自动补派失败")}：${e instanceof Error ? e.message : String(e)}`, tone: "bad"});
    } finally {
      autoBusy.value = false;
    }
  }

  return {autoOn, autoBusy, autoTitle, toggleAuto};
}

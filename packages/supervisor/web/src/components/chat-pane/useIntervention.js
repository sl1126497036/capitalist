/**
 * 对话过程文案与介入状态。
 *
 * `live` 是状态条上的一次性文案（成功 / 警告 / 失败），到点自动消失；`act` 是
 * “介入中 → 已介入 → 介入完成”的状态词。两者均按会话隔离：切换会话由装配层调
 * `reset()`，避免上一个会话的提示留在新窗口。
 */
import {computed, reactive, ref, watch} from "vue";
import {t} from "../../lib/i18n.js";

export function useIntervention(props) {
  const live = reactive({text: "", tone: "", final: false});
  let toastTimer = 0;

  function pushLive(text, tone = "", final = false) {
    // 兼容旧调用：tone 传 true 表示失败。
    const tone0 = tone === true ? "bad" : tone === "warn" || tone === "bad" ? tone : "";
    live.text = text;
    live.tone = tone0;
    live.final = final === true;
    clearTimeout(toastTimer);
    // 失败保留最久，警告次之；成功提示按普通时长清除。
    toastTimer = setTimeout(
      () => {
        live.text = "";
        live.tone = "";
        live.final = false;
      },
      tone0 === "bad" ? 8000 : tone0 === "warn" ? 6000 : 4200,
    );
  }

  function clearLive() {
    clearTimeout(toastTimer);
    live.text = "";
    live.tone = "";
    live.final = false;
  }

  // 输入区与消息流的过程文案均走这一个入口。
  function onLive(v) {
    if (!v?.text) return;
    pushLive(v.text, v.tone || "");
  }

  // 介入状态随结果推进“介入中 -> 已介入 -> 介入完成”，状态词并入底部状态条，不复述派单正文。
  const act = ref(""); // "" 无 | ing 介入中 | on 已介入 | end 介入完成
  let actTimer = 0;
  const actText = computed(() => (act.value === "end" ? t("介入完成") : act.value === "on" ? t("已介入") : t("介入中")));

  function actBegin() {
    if (actTimer) clearTimeout(actTimer);
    actTimer = 0;
    act.value = "ing";
  }

  function actAnswered() {
    if (act.value !== "ing") return;
    act.value = "on";
    actTimer = window.setTimeout(() => {
      act.value = "end";
      actTimer = window.setTimeout(() => {
        act.value = "";
        actTimer = 0;
      }, 3000);
    }, 3000);
  }

  // 失败或切换会话时撤掉介入状态词，避免状态条留下过期状态。
  function actClose() {
    if (actTimer) clearTimeout(actTimer);
    actTimer = 0;
    act.value = "";
  }

  // 介入开关在输入区、状态词在消息流，均放装配层，避免两边各存一份。
  const viaSupervisor = ref(false);

  // 退出介入：开关与状态词一起清理，后续消息不再带介入标记。
  function resetIntervention() {
    viaSupervisor.value = false;
    actClose();
  }

  // 关闭介入开关即退出介入：状态条上不残留“介入中 / 已介入”，避免看起来已退出、实际仍带标记。
  watch(viaSupervisor, (on) => {
    if (!on) actClose();
  });

  watch(
    () => props.notice,
    (v) => {
      if (!v?.text) return;
      // 带 thread 的结果只显示在发起会话，不带 thread 的全局结果在所有会话显示。
      if (v.thread && String(v.thread) !== String(props.sel)) return;
      // 介入状态只认带本会话 thread 的对话结果；失败时直接结束，收到最终确认改报“已介入”并启动结束计时。
      if (act.value && v.thread && String(v.thread) === String(props.sel)) {
        if (v.bad) actClose();
        else if (v.final === true) actAnswered();
      }
      pushLive(v.text, v.bad ? "bad" : "", v.final === true);
    },
  );

  return {
    live,
    pushLive,
    clearLive,
    onLive,
    act,
    actText,
    actBegin,
    actAnswered,
    actClose,
    viaSupervisor,
    resetIntervention,
    stopTimers() {
      if (actTimer) clearTimeout(actTimer);
      actTimer = 0;
      clearTimeout(toastTimer);
    },
  };
}

<script setup>
import {computed, ref, watch} from "vue";
import {post as apiPost} from "../../../api/client.js";
import {t} from "../../../lib/i18n.js";

/*
 * 待用户确认：监工或工作进程提出的问题。
 *
 * 与权限确认分开：本弹窗的答复会作为要求送回原派单，派单已取消时重开新派单。
 * 弹窗由输入区上方的提示条唤起。只有带挂起对象的问题自动弹出，无挂起对象的问题保留在提示条中，
 * 避免打断当前对话。确认类问题必须选择选项，其他问题可以只填写文字。
 * “不再提醒”仅关闭问题，不提交答复；监工收到关闭事件后决定下一步。
 * 该按钮只在监工面板提供（`canDismiss`），工作进程会话暂不提供。
 */
const props = defineProps({
  // 当前要处理的问题；为空时不渲染。
  ask: {type: Object, default: null},
  // 是否提供“不再提醒”：目前只在监工面板提供，工作进程会话仍只有稍后处理与提交。
  canDismiss: {type: Boolean, default: false},
});
const emit = defineEmits(["close", "decided", "dismissed"]);

const tr = t;
const choice = ref("");
const note = ref("");
const busy = ref(false);
// 关闭问题与提交答复是两条路径，各自记状态：提交中的文案不能出现在关闭动作上。
const dismissing = ref(false);
const error = ref("");

const options = computed(() => (Array.isArray(props.ask?.options) ? props.ask.options : []));
// 监工提出的问题不属于任何派单，答复回到监工会话，由监工决定挂起还是继续。
const bySupervisor = computed(() => props.ask?.standalone === true);
// 确认类问题（如允许、拒绝、补派）必须选择选项，补充说明不能替代选择。
const mustChoose = computed(() => String(props.ask?.kind || "") === "confirm" && options.value.length > 0);
const canSubmit = computed(() => {
  if (busy.value || dismissing.value) return false;
  if (mustChoose.value) return choice.value !== "";
  return choice.value !== "" || note.value.trim() !== "";
});
// 提问方与所属派单只作说明，不参与提交。
const source = computed(() => {
  const who = String(props.ask?.by || "");
  const label = who === "worker" ? tr("工作进程") : who === "supervisor" ? tr("监工") : "";
  const no = String(props.ask?.no || "");
  return [label, no ? tr("派单 #{no}", {no}) : ""].filter(Boolean).join("｜");
});

// 挂起的任务号由接口下发；答复提交后由服务端解除，界面只管提示范围。
const heldLine = computed(() => {
  const list = Array.isArray(props.ask?.tasks) ? props.ask.tasks : [];
  if (list.length === 0) return "";
  return tr("答复后这些派单继续：{nos}", {nos: list.map((n) => `#${n}`).join("、")});
});

// 切换问题时清空草稿，避免上一问题的选择带入当前问题。
watch(
  () => String(props.ask?.id || ""),
  () => {
    choice.value = "";
    note.value = "";
    error.value = "";
  },
);

async function submit() {
  const it = props.ask;
  if (!it || !canSubmit.value) return;
  busy.value = true;
  error.value = "";
  try {
    const res = await apiPost("./api/asks/decision", {
      id: String(it.id),
      choice: choice.value,
      text: note.value.trim(),
    }, {quiet: true});
    if (res?.ok === false) {
      error.value = String(res.why || tr("提交失败"));
      return;
    }
    emit("decided", res);
    emit("close");
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

// 关闭问题且不提交答复；请求失败时保留弹窗并显示原因。
async function dismiss() {
  const it = props.ask;
  if (!it || !props.canDismiss || busy.value || dismissing.value) return;
  dismissing.value = true;
  error.value = "";
  try {
    const res = await apiPost("./api/asks/dismiss", {id: String(it.id)}, {quiet: true});
    if (res?.ok === false) {
      error.value = String(res.why || tr("关闭失败"));
      return;
    }
    emit("dismissed", res);
    emit("close");
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    dismissing.value = false;
  }
}

</script>

<template src="./template.html"></template>

<style scoped src="../guard-modal/styles.css"></style>
<style scoped src="./styles.css"></style>

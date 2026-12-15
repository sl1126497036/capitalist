<script setup>
import {computed, nextTick, onMounted, onUnmounted, ref, watch} from "vue";
import {
  ArrowUpOutlined,
  EnterOutlined,
  FolderOpenOutlined,
  IssuesCloseOutlined,
  LeftOutlined,
  SendOutlined,
  ThunderboltOutlined,
  ToolOutlined
} from "@ant-design/icons-vue";
import {bareNoLabel, refNo} from "../../../lib/no.js";
import {taskTitle} from "../../../lib/taskTitle.js";
import {modelLabel, modelOf} from "../../../lib/usage.js";
import {t} from "../../../lib/i18n.js";
import {endOf} from "../../../lib/status.js";
import SkillPicker from "../../skill-picker";
import Attachments from "../attachments";
import {useComposerHeight} from "./useComposerHeight.js";
import {usePathPicker} from "./usePathPicker.js";
import {useNextModel} from "./useNextModel.js";
import {useAutoGap} from "./useAutoGap.js";
import {useDragPaste} from "./useDragPaste.js";
import {useFeatureHints} from "./useFeatureHints.js";

/*
 * 输入区：草稿、附件、技能、发送与中断。
 * 高度拖动、路径弹层、派单模型、拖入粘贴、功能提示各自收在同目录 composable 里，
 * 输入区只持有随消息一起提交的状态与两个弹层的开合协调。
 */

// 局部形参 t 会遮蔽模块级文案函数，取文案统一走 tr。
const tr = t;
const props = defineProps({
  root: {type: String, default: ""},
  sel: {type: String, default: "capitalist"},
  thread: {type: Object, default: null},
  readonly: {type: Boolean, default: false},
  sending: {type: Boolean, default: false},
  held: {type: Boolean, default: false},
  // 派单正在等待用户答复：输入区不可用，避免答复被普通消息覆盖。
  waiting: {type: Boolean, default: false},
  // 用户已答复，监工正在判定并恢复原派单。
  answering: {type: Boolean, default: false},
  // 'capitalist' | 'worker'。
  mode: {type: String, default: "capitalist"},
  // 引用条：{ref, text} | null。
  quote: {type: Object, default: null},
  // 宿主模型清单由装配层加载一次后下发。
  models: {type: Array, default: () => []},
  modelNote: {type: String, default: ""},
  modelLoading: {type: Boolean, default: false},
  // 服务端下发的派单模型；空串表示宿主默认。
  nextModel: {type: String, default: ""},
  hostDefault: {type: String, default: ""},
  // 自动补派模式：{mode: 'off' | 'limited' | 'unlimited', rounds, max}，max 由服务端下发。
  autoGap: {type: Object, default: () => ({mode: "off", rounds: 0, max: 0})},
  // 监工介入开关。
  intervention: {type: Boolean, default: false},
  // 预览请求，原样转交附件区。
  previewReq: {type: Object, default: null},
});
const emit = defineEmits(["send", "handback", "capitalist", "clearQuote", "live", "toggleIntervention"]);

const isSupervisor = computed(() => props.mode === "capitalist");
const quoteLabel = computed(() => refNo(props.quote?.ref || ""));

const inputEl = ref(null);
const draft = ref("");
const attRef = ref(null);
// 已上传附件由输入区持有，提交后清空；上传队列与预览在附件组件内。
const files = ref([]);
const uploading = ref(false);
const canSend = computed(() => !props.readonly && !props.waiting && !uploading.value);

const focusInput = () => inputEl.value?.focus();
const {resizing, autosize, startResize, resetH, nudge, restore} = useComposerHeight(inputEl);
const {
  pickOpen,
  pickBtnEl,
  pickPos,
  pickOutside,
  pickEntries,
  pickLoading,
  pickPathInput,
  pickCanUp,
  togglePick,
  pickOpenDir,
  pickGoUp,
  pickInto,
  onPickInput,
  pickJump,
  sizeText,
  closePick
} = usePathPicker({
  draft,
  autosize,
  focus: focusInput,
});
const {
  nextOpen,
  nextPos,
  nextBtnEl,
  nextValue,
  nextBusy,
  nextLabel,
  toggleNext,
  pickNext,
  closeNext
} = useNextModel(props, {emit});
const {
  gapOpen,
  gapPos,
  gapBtnEl,
  gapBoxEl,
  gapInputEl,
  gapValue,
  gapDraft,
  gapBusy,
  gapLabel,
  gapMax,
  toggleGap,
  focusGapInput,
  closeGap,
  onGapInput,
  pickGap
} = useAutoGap(props, {emit});
const {dragging, onDragEnter, onDragOver, onDragLeave, onPaste, onDrop} = useDragPaste({
  draft,
  attRef,
  autosize,
  focus: focusInput,
});
const {hintIdx, hintText} = useFeatureHints();

// 已选技能由 SkillPicker 通过 v-model 维护，输入区只持有该数组：随消息一起提交、发送后清空。
const pickedSkills = ref([]);

// 取消某个已选技能（输入区标签上的 ×）。
function removeSkill(name) {
  pickedSkills.value = pickedSkills.value.filter((x) => x !== name);
}

// 草稿变化后按内容重算高度：多行输入与粘贴均需随之增高。
watch(draft, () => {
  nextTick(autosize);
});

/* pointerdown 捕获阶段按下即关闭弹层，排除弹层自身与触发按钮，避免点击后又被 click 重新打开。
   技能弹层由 SkillPicker 自行处理，不在此列。 */
function closePops(e) {
  if (!nextOpen.value && !pickOpen.value && !gapOpen.value) return;
  const t0 = e.target;
  if (!(t0 instanceof Element)) return;
  if (t0.closest(".pickbox") || t0.closest(".pickbtn")) return;
  closeNext();
  closePick();
  closeGap();
}

// 附件路径按一行一个拼进正文，供工作进程按路径读取。
function withAttachments(text, list = files.value) {
  if (!list.length) return text;
  const lines = list.map((a) => `[附件] ${a.path}`).join("\n");
  return `${text}\n\n${lines}`.trim();
}

function submit() {
  if (!canSend.value) return;
  const text = draft.value.trim();
  if (!text && !files.value.length) return;
  const shown = text || tr("查看这些图片");
  const atts = files.value.slice();
  const payload = withAttachments(shown, atts);
  // 引用对象整体下发，后端按 ref 取不到原文时用摘要回落。
  const quoteOut = props.quote ? {ref: props.quote.ref, text: props.quote.text} : null;
  const meta = {
    text: shown,
    attachments: atts.map((a) => ({path: a.path, url: a.url, thumb: a.thumb || "", name: a.name})),
    // 监工介入开启时消息交由监工处理，不直接登记给工作进程。
    via: props.intervention && !isSupervisor.value ? "capitalist" : "",
    // 选中的技能随消息下发：监工面板进派单正文，工作进程会话并入补充内容。
    skills: pickedSkills.value.slice(),
  };
  const fire = () => {
    emit("send", payload, quoteOut, meta);
    draft.value = "";
    files.value = [];
    /*
     * 技能按条生效：消息发出后清空输入区，否则下一条会沿用同一批技能。
     * 已选内容改由发出后的气泡展示。
     */
    pickedSkills.value = [];
    // 附件批次随消息发出后，上一批的失败重试不并入新草稿。
    attRef.value?.reset();
    emit("clearQuote");
  };
  fire();
}

// Enter 发送、Shift+Enter 换行；输入法组字期间不触发发送。
function onKey(e) {
  if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    nudge(e.key === "ArrowUp" ? "up" : "down");
    return;
  }
  if (e.key !== "Enter") return;
  if (e.isComposing || e.keyCode === 229) return;
  if (e.shiftKey) return;
  e.preventDefault();
  submit();
}

// 平台标记只写入提示行的 data-os，不参与键位判定。
const isMac =
  typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(`${navigator.platform || ""} ${navigator.userAgent || ""}`);

function openSupervisor() {
  emit("capitalist");
  nextTick(() => inputEl.value?.focus());
}

const placeholder = computed(() => {
  if (props.readonly) return tr("没有可发送的进程：先在左栏选择");
  if (props.answering) return tr("答复已收到，正在恢复执行…");
  if (props.waiting) return tr("该派单正在等待答复：请在上方提交答复，提交后自动继续");
  if (!isSupervisor.value) {
    const st = String(props.thread?.status || "");
    /*
     * 按结束码取词，不依据进程状态推断：进程已退出时无法区分已取消、异常还是待重派，
     * 一律显示“已取消”会与左栏状态位和记录不一致。服务端对这几种结局均支持发消息置回执行。
     */
    const end = endOf(props.thread);
    if (end.kind === "done") return tr("该派单已完成，消息将唤醒原派单继续执行");
    if (end.kind === "canceled") return tr("该派单已取消，消息将唤醒原派单继续执行");
    if (end.kind === "failed") return tr("该派单异常结束，消息将重开原派单继续执行");
    if (end.kind === "judging") return tr("该派单正在等待裁决，消息将并入原派单");
    if (end.kind === "retry") return tr("该派单等待重派，消息将随下一次执行带入");
    if (st === "paused") return tr("该派单已暂停，消息将随唤醒后的执行带入");
    if (st === "queued" || st === "open") return tr("该派单正在排队，此时发送的内容将在启动时带入");
    if (!["running", "starting"].includes(st)) return tr("消息将在原会话中回复");
    return tr("给执行中的进程发消息，不打断当前执行");
  }
  return tr("给监工派单或发送消息");
});

// 引用条上的 ×：只清装配层的引用，不动草稿。
function clearQuote() {
  emit("clearQuote");
}

defineExpose({focus: focusInput});

onMounted(() => {
  restore();
  document.addEventListener("pointerdown", closePops, true);
});

onUnmounted(() => {
  document.removeEventListener("pointerdown", closePops, true);
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

<script setup>
import {computed, inject, nextTick, onMounted, onUnmounted, ref, watch} from "vue";
import {XProvider} from "ant-design-x-vue";
import theme from "ant-design-vue/es/theme";
import {
  DeleteOutlined,
  EditOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons-vue";
import {modelOf} from "../../lib/usage.js";
import {day, shortRoot} from "../../lib/fmt.js";
import {refNo} from "../../lib/no.js";
import {bucketOf} from "../../lib/thread.js";
import {nameOf} from "../../lib/chatNames.js";
import {isLightTheme} from "../../lib/theme.js";
import {themeId} from "../../platform/theme.js";
import {t} from "../../lib/i18n.js";
import MetricBar from "../metric-bar";
import MessageStream from "./message-stream";
import Composer from "./composer";
import GuardModal from "./guard-modal";
import GuardHistory from "./guard-history";
import AskModal from "./ask-modal";
import {useIntervention} from "./useIntervention.js";
import {useModelPick} from "./useModelPick.js";
import {useDispatchChip} from "./useDispatchChip.js";
import {useCtxWindow} from "./useCtxWindow.js";
import {useUsageCells} from "./useUsageCells.js";
import {useMemory, MEM_KINDS} from "./useMemory.js";

/*
 * 装配层：只持有跨子组件的状态（引用、预览请求、缩略图缓存、折叠与高度），
 * 过程文案、模型切换、上下文窗口、用量数据、记忆面板各自收在 composable 里。
 * 装配层不拼文案、不算数据，只将结果经 streamProps / composerProps 下发。
 */

// 局部形参 t 会遮蔽模块级文案函数，取文案统一走 tr。
const tr = t;
// 页顶浮层由 App 统一提供：命令失败一律走同一个出口，不再写进弹层里的小字。
const notify = inject("notify", () => {
});

const props = defineProps({
  // "capitalist" 或会话 id
  sel: {type: String, default: "capitalist"},
  // 监工在线状态；离线时空态显示“没有消息”。
  offline: {type: Boolean, default: false},
  root: {type: String, default: ""},
  title: {type: String, default: ""},
  messages: {type: Array, default: () => []},
  // 服务端总数大于已渲染条数时表示窗口被截断。
  total: {type: Number, default: 0},
  truncated: {type: Boolean, default: false},
  canLoadOlder: {type: Boolean, default: false},
  // 选中的会话；监工模式下为 null。
  thread: {type: Object, default: null},
  threads: {type: Array, default: () => []},
  // 分组条数取 /api/threads 的 counts 聚合。
  counts: {type: Object, default: () => ({})},
  // 会话接口可能不带 action，任务名由派单记录回落生成。
  dispatches: {type: Array, default: () => []},
  capitalist: {type: Object, default: () => ({})},
  // 当前任务的验收面板：{ acceptance: 判据原文, directives: [{ref,text}] 未给结论的插话 }。
  acceptance: {type: Object, default: () => ({acceptance: "", directives: []})},
  // 调度暂停态：与顶栏“暂停/恢复调度”按钮同源（指令成功后立即翻转），横幅随之变化。
  paused: {type: Boolean, default: false},
  canInterject: {type: Boolean, default: false},
  running: {type: Number, default: -1},
  // 上层回传的执行结果 { text, bad }
  notice: {type: Object, default: null},
  sending: {type: Boolean, default: false},
  readonly: {type: Boolean, default: false},
  reload: {type: Object, default: null},
  typing: {type: Boolean, default: false},
  loading: {type: Boolean, default: false},
  // 首份结果落地前只显示载入指示；零条才显示空态，失败走失败提示。
  msgPending: {type: Boolean, default: false},
  // 对话回显：{会话键: {text}}。
  liveOut: {type: Object, default: () => ({})},
  // /stream 推来的末条消息 {id, message}，供正文打字机续打。
  tailMsg: {type: Object, default: null},
  // 正在等待对话回复的会话集合，按会话精确显示生成中，不受并行发送影响。
  talkBusy: {type: Set, default: () => new Set()},
  queueCollapsed: {type: Boolean, default: false},
  /**
   * 权限裁决队列：监工无法判定、等用户裁决的申请，按先后顺序。
   *
   * 有申请时在消息面板内弹出授权确认框，逐条给出申请编号、涉及对象与事由；
   * 判定完成前输入区不可用，裁决回写由 GuardModal 提交、装配层刷新队列。
   */
  guardQueue: {type: Array, default: () => []},
  /**
   * 待用户裁决的问题：监工或工作进程提出的问题。
   *
   * 按会话键过滤到当前会话；有未处理的问题时在输入区上方提示，点开才弹窗。
   */
  asks: {type: Array, default: () => []},
});
const emit = defineEmits(["send", "capitalist", "handback", "hold", "wake", "pick", "toggleQueue", "close", "done", "loadOlder", "refresh", "pause", "locate", "guardDecided", "askDecided", "askDismissed", "new-session", "revoke"]);

// 判断问题是否带有可恢复对象：所属派单仍存在，或答复会解除部分任务的挂起。
// 监工发起的问题没有可恢复对象，答复只进入监工会话，不打断当前工作。
function holdsWork(a) {
  return Boolean(a && (a.dispatch || (Array.isArray(a.tasks) && a.tasks.length > 0)));
}

// 当前会话的待裁决问题：带挂起对象的排在前面，其余按记录顺序取第一条。
const orderedAsks = computed(() => {
  const sel = String(props.sel || "");
  const list = (props.asks || []).filter((a) => a && a.id && (!a.thread || a.thread === sel));
  return [...list].sort((a, b) => Number(holdsWork(b)) - Number(holdsWork(a)));
});
const pendingAsk = computed(() => orderedAsks.value[0] || null);
/*
 * 只有带挂起对象的问题自动弹窗并锁定输入区。
 *
 * 如果只在提示条保留一行，用户可能直接在输入框继续发消息，而调度正在等待答复；
 * 答复延迟可能导致进程退出、本轮执行中断，答复也可能被送到其他派单。
 * “稍后处理”只收起弹窗，输入区仍保持锁定，提交答复后解锁。
 * 无挂起对象的问题（监工发起的提问）只显示在提示条，不锁定输入区，因为没有调度在等待该答复。
 */
const askOpen = ref(false);
watch(
  () => `${String(pendingAsk.value?.id || "")}:${holdsWork(pendingAsk.value)}`,
  () => {
    askOpen.value = Boolean(pendingAsk.value) && holdsWork(pendingAsk.value);
  },
  {immediate: true},
);
// 存在带挂起对象的问题时，提交答复前不能发送普通消息；答复判定落地期间同样锁定输入。
const answeringAsk = computed(() => String(props.thread?.ask_state || "") === "answering");
const waitingOnAsk = computed(() => orderedAsks.value.some(holdsWork) || answeringAsk.value);
// 提示条需显示答复将解除哪些任务的挂起，无须点开弹窗查看。
const heldLine = computed(() => {
  const list = Array.isArray(pendingAsk.value?.tasks) ? pendingAsk.value.tasks : [];
  return list.length ? tr("挂起 {nos}", {nos: list.map((n) => `#${n}`).join("、")}) : "";
});

// 会话标题取任务根目录最后一段；根不可用时退回“监工”，不拼出“-监工”。
const supervisorTitle = computed(() => {
  const name = shortRoot(props.root);
  return name ? tr("{name}-监工", {name}) : tr("监工");
});

// 任务卡标题按会话 title、分片映射、派单正文摘要依次回落；无来源时留空，不显示占位文案。
const cardTitle = computed(() => {
  if (props.title) return props.title;
  if (isSupervisor.value) return supervisorTitle.value;
  return nameOf(props.thread, props.dispatches);
});

function readToken(name) {
  if (typeof document === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const xTheme = computed(() => {
  // 依赖 themeId 重算以读取新写入的 CSS 变量；浅色判断用 isLightTheme，薄雾灰也按浅色处理。
  const light = isLightTheme(themeId.value);
  return {
    algorithm: light ? theme.defaultAlgorithm : theme.darkAlgorithm,
    token: {
      colorPrimary: readToken("--accent"),
      colorBgBase: readToken("--bg-deep"),
      colorBgContainer: readToken("--surface"),
      colorText: readToken("--t2"),
      colorTextSecondary: readToken("--t4"),
      colorBorder: readToken("--line"),
      borderRadius: 8,
      fontFamily: readToken("--font"),
    },
  };
});

const isSupervisor = computed(() => props.sel === "capitalist");

const chatEl = ref(null);
const composerRef = ref(null);

// 引用条：{ ref, text }
const quote = ref(null);
// 引用条上的编号：只有合法的消息编号才显示，派单号与过程块 id 不补 `#`。
const quoteLabel = computed(() => refNo(quote.value?.ref || ""));

// 消息流点“#”只发事件，写入引用条由装配层完成。
function onQuote(q) {
  quote.value = q ? {ref: q.ref, text: q.text} : null;
  nextTick(() => composerRef.value?.focus());
}

// 预览请求由消息流发起，输入区透传给附件区；seq 递增触发重新打开。
const previewReq = ref(null);

// 缩略图缓存由附件区写入、消息流只读，经装配层中转。
const thumbs = ref({});
const meta = ref({});

function onCache(v) {
  if (!v) return;
  if (v.thumbs) thumbs.value = {...v.thumbs};
  if (v.meta) meta.value = {...v.meta};
}

const {
  live,
  clearLive,
  onLive,
  act: supervisorAct,
  actText: supervisorActText,
  actBegin: supervisorActBegin,
  actClose: supervisorActClose,
  viaSupervisor,
  resetIntervention,
  stopTimers: stopInterventionTimers,
} = useIntervention(props);

const {
  hostModels,
  modelNote,
  modelLoading,
  hostDefault,
  curModel,
  modelBusy,
  modelOpen,
  modelPos,
  modelBtnEl,
  headInfo,
  ensureModels,
  toggleModel,
  pickModel,
} = useModelPick(props, {notify});

const {dispOpen, dispPos, dispBtnEl, rows, curNo, curWord, toggleDisp} = useDispatchChip(props);

const {ctxPick, threadScope, localWinFor, openCtxWindow, chooseCtxWindow} = useCtxWindow(props, {emit});
const {usageBriefCells, supervisorUsageCells} = useUsageCells(props, {isSupervisor, threadScope, localWinFor});

const {
  memOpen,
  memBtnEl,
  memPos,
  memLoading,
  memError,
  memEntries,
  memStats,
  memLimits,
  memEditing,
  memDraft,
  memDraftKind,
  memSaving,
  memAskDel,
  memKindLabel,
  memStartNew,
  memStartEdit,
  memSave,
  memDelete,
  memToggle,
} = useMemory(props, {isSupervisor});

// 模板里的名字沿用面板既有叫法，避免改动模板。
const toggleMem = memToggle;

const held = computed(() => Boolean(props.thread?.held));

/*
 * 待确认的动作：`{title, text, ok, danger, run}`。
 *
 * 取消与手动完成都会将派单定为终态，必须经一次明确的确认；两者共用一个模态，样式与顶栏的
 * 新会话确认框一致（`.askwrap` / `.askbox` 在全局样式里）。只存当前会话的确认项，切换窗口时清空，
 * 否则会把上一个会话的确认带到另一个会话上。
 */
const ask = ref(null);
// 权限记录弹窗开关：由页头“权限记录”入口打开，切换会话或根时关闭。
const guardOpen = ref(false);

/*
 * 切换窗口时清除仅属于当前窗口的状态：过程文案、介入、关闭确认与引用条。
 *
 * 引用条存的是某个会话里的消息编号，切换到其他会话或任务根后，同一编号查不到原文，
 * 引用出去只会得到一条指向别处的引用，因此随窗口一并清除。
 * 草稿、附件与已选技能不受影响：这些数据不由编号标识，切换窗口后继续同一话题是常事，清除只会让用户重新输入。
 */
watch(
  () => `${props.root}\u0000${props.sel}`,
  () => {
    live.text = "";
    live.tone = "";
    live.final = false;
    supervisorActClose();
    resetIntervention();
    ask.value = null;
    guardOpen.value = false;
    quote.value = null;
  },
);
/*
 * 取消可用范围：运行、排队、暂停均可取消，取消同时结束进程。
 * 已完成（服务端分桶 `done`）的任务不再显示取消与手动完成：两者的动作都是将派单定为终态，
 * 对已有结局的任务只会得到“任务已结束”。判定用分桶而不是状态名——进程已退出的完成件状态仍是
 * `exited`，按状态判断会将已收尾任务误判为未收尾。
 */
const CANCELABLE = new Set(["running", "starting", "claimed", "queued", "open", "paused", "exited"]);
const completedSel = computed(() => bucketOf(props.thread) === "done");
const canCancelSel = computed(() => !completedSel.value && CANCELABLE.has(String(props.thread?.status || "")));

// 手动完成：由用户判定派单已完成。未到终态即可点击，异常的派单也可以由用户收尾。
const canFinishSel = computed(() => canCancelSel.value);

// 取消：二次确认后再提交，确认框里写明会终止进程与不再重派。
function cancelSelTap() {
  const t0 = props.thread || {};
  ask.value = {
    title: t("取消该派单"),
    text: t("结束该派单，监工不再重新派单。是否确认？"),
    ok: t("确认取消"),
    danger: true,
    run: () => emit("close", {id: t0.dispatch || t0.id || "", shard: t0.shard || "", title: cardTitle.value}),
  };
}

// 手动完成：由用户判定任务收尾，同样经确认后提交，避免误点把进行中的任务判成完成。
function finishSel() {
  const t0 = props.thread || {};
  ask.value = {
    title: t("手动完成"),
    text: t("将该任务单标记为已完成，监工不再验收。是否确认？"),
    ok: t("手动完成"),
    danger: false,
    run: () => emit("done", {id: t0.dispatch || t0.id || "", shard: t0.shard || "", title: cardTitle.value}),
  };
}

// 确认：先关闭弹窗再提交，请求进行中不留下可重复点击的确认框。
function askYes() {
  const pending = ask.value;
  ask.value = null;
  pending?.run?.();
}

// 未完成任务优先读 /api/threads 的 counts，缺失时退回当前列表状态；失败件按未完成计。
const pendingTasks = computed(() => {
  const c = props.counts || {};
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if (Object.keys(c).length) return n(c.running) + n(c.queued) + n(c.review) + n(c.failed) > 0;
  const done = new Set(["done", "canceled", "exited", "finished"]);
  return (props.threads || []).some((t) => !done.has(String(t?.status || "")));
});

/*
 * 顶部一排空间不足时整块收起，不做半截裁字：用量格 → 小标签 → 模型 → 判据文字。
 * 逐级加宽只会把“已完成”裁成“已完”，因此按整块收起处理，与监工面板指标格的收缩思路一致。
 */
const headEl = ref(null);
const headLevel = ref(0);
let headFrame = 0;

/*
 * 逐个检查元素是否被自身容器裁切。
 *
 * 标题按设计即为渐隐裁切，跳过；判据文字、模型名、用量格各自裁切其内容，
 * 只测量外层按钮会遗漏这些内层裁切，因此连同整棵子树一起测量，溢出可见的元素不计入裁切。
 */
function headClipped(el) {
  for (const n of el.querySelectorAll("*")) {
    if (n.offsetParent === null || n.closest(".ctitle")) continue;
    if (getComputedStyle(n).overflowX === "visible") continue;
    if (n.scrollWidth > n.clientWidth + 1) return true;
  }
  return false;
}

function fitHead() {
  const el = headEl.value;
  if (!el) return;
  /*
   * 消息仍在拉取时暂不测量：此时的派单、判据、模型尚未定稿，测得的宽度偏窄，
   * 会将标题行一路收至最低级别，待数据到齐后才恢复，用户会看到一次整块塌陷。
   */
  if (props.loading) return;
  // 直接修改属性以测量真实布局，测完再写回响应式状态，免去等待下一帧渲染。
  let lv = 0;
  for (; lv < 4; lv += 1) {
    el.dataset.head = String(lv);
    if (!headClipped(el)) break;
  }
  headLevel.value = lv;
  el.dataset.head = String(lv);
}

function queueFitHead() {
  if (headFrame) return;
  headFrame = requestAnimationFrame(() => {
    headFrame = 0;
    fitHead();
  });
}

const SQUEEZE_H = 420;
const chatH = ref(0);
const squeezed = computed(() => chatH.value > 0 && chatH.value < SQUEEZE_H);
// 辅助面板一律默认收起，由标题行控制展开；矮屏时自动收起以避免遮挡消息区。
const auxOpen = ref(false);
watch(squeezed, (v) => {
  if (v) auxOpen.value = false;
});
watch(isSupervisor, () => {
  auxOpen.value = false;
  dispOpen.value = false;
  guardOpen.value = false;
  /*
   * 切回监工窗口时立即退出介入：介入是“在工作进程会话中请监工代为答复”的临时状态，
   * 若保留介入状态，下一条消息仍会按工作进程会话下发，监工窗口中的派单会被当作会话内要求折算为追加。
   */
  resetIntervention();
});
let squeezeRo = null;

const accStd = computed(() => String(props.acceptance?.acceptance || ""));
const accDirs = computed(() => (Array.isArray(props.acceptance?.directives) ? props.acceptance.directives : []));

// pointerdown 捕获阶段按下即关闭页头弹层，排除弹层自身与触发按钮；输入区弹层由输入区自行处理。
function closePops(e) {
  if (!modelOpen.value && !memOpen.value && !dispOpen.value) return;
  const t0 = e.target;
  if (!(t0 instanceof Element)) return;
  if (t0.closest(".pickbox") || t0.closest(".pickbtn") || t0.closest(".memb") || t0.closest(".dispbtn")) return;
  modelOpen.value = false;
  memOpen.value = false;
  dispOpen.value = false;
}

// 标题点击回到监工窗口，并将焦点交给输入框。
function openSupervisor() {
  emit("capitalist");
  nextTick(() => composerRef.value?.focus());
}

/*
 * 发消息时先显示“介入中”，再交给父级。
 *
 * 不按进程是否存活拦截：介入也能用于已结束的任务（服务端将原派单置回执行）。若按存活状态拦截，
 * 在已结束的任务上开启介入再发消息，气泡只会继续显示“异常”，用户无法判断消息是否已被监工接手。
 */
function onSend(payload, quoteOut, meta0) {
  if (meta0?.via === "capitalist") supervisorActBegin();
  emit("send", payload, quoteOut, meta0);
}

// 三个子组件的传参由装配层汇总：跨模块状态仅经装配层下发。
const streamProps = computed(() => ({
  messages: props.messages,
  sel: props.sel,
  root: props.root,
  thread: props.thread,
  threads: props.threads,
  dispatches: props.dispatches,
  liveOut: props.liveOut,
  tailMsg: props.tailMsg,
  talkBusy: props.talkBusy,
  typing: props.typing,
  loading: props.loading,
  msgPending: props.msgPending,
  total: props.total,
  truncated: props.truncated,
  canLoadOlder: props.canLoadOlder,
  offline: props.offline,
  mode: isSupervisor.value ? "capitalist" : "worker",
  live,
  act: supervisorAct.value ? supervisorActText.value : "",
  // 只有“介入中”跳动；“已介入 / 介入完成”是结果态，静态展示，避免结束后仍像在处理。
  actDots: supervisorAct.value === "ing",
  held: held.value,
  thumbs: thumbs.value,
  meta: meta.value,
  pendingTasks: pendingTasks.value,
  capActivity: props.capitalist?.activity || null,
  sending: props.sending,
  reload: props.reload,
  squeezed: squeezed.value,
}));

const composerProps = computed(() => ({
  root: props.root,
  sel: props.sel,
  thread: props.thread,
  readonly: props.readonly,
  sending: props.sending,
  held: held.value,
  waiting: waitingOnAsk.value,
  answering: answeringAsk.value,
  mode: isSupervisor.value ? "capitalist" : "worker",
  quote: quote.value,
  models: hostModels.value,
  modelNote: modelNote.value,
  modelLoading: modelLoading.value,
  nextModel: String(props.capitalist?.next_model || "").trim(),
  hostDefault: hostDefault.value,
  // 自动补派模式：服务端下发 {mode, rounds} 与轮次上限；字段缺失时按不补派处理，上限由前端取默认值。
  autoGap: {
    mode: String(props.capitalist?.auto_gap?.mode || "off"),
    rounds: Number(props.capitalist?.auto_gap?.rounds || 0),
    max: Number(props.capitalist?.auto_gap_max_rounds || 0),
  },
  intervention: viaSupervisor.value,
  previewReq: previewReq.value,
}));

// 手动暂停才显示“继续”。提问等待和答复判定由问题面板与答复链路驱动，不提供手动唤醒按钮。
const pausedSel = computed(
  () => String(props.thread?.status || "") === "paused" && !props.thread?.ask_state,
);

function resumeSel() {
  const t0 = props.thread;
  if (!t0) return;
  emit("wake", {id: t0.id, shard: t0.shard || "", title: t0.title || ""});
}

onMounted(() => {
  void ensureModels();
  squeezeRo = new ResizeObserver((entries) => {
    chatH.value = entries[0]?.contentRect.height || 0;
    queueFitHead();
  });
  if (chatEl.value) squeezeRo.observe(chatEl.value);
  document.addEventListener("pointerdown", closePops, true);
  nextTick(fitHead);
});

// 标题、派单编号与模型名变化时，顶部一行的宽度随之改变，重新测量一次。
watch([cardTitle, curNo, curWord, headInfo, isSupervisor], () => nextTick(queueFitHead));
// 拉取期间跳过了测量，数据到齐后补一次。
watch(
  () => props.loading,
  (v) => {
    if (!v) nextTick(queueFitHead);
  },
);

onUnmounted(() => {
  squeezeRo?.disconnect();
  squeezeRo = null;
  if (headFrame) cancelAnimationFrame(headFrame);
  headFrame = 0;
  stopInterventionTimers();
  document.removeEventListener("pointerdown", closePops, true);
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

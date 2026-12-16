<script setup>
/**
 * 监工指标条：运行、排队、异常、已验收与并行度来自 /api/supervisor.tasks 的聚合，与左栏、顶栏同源。
 * 接口缺项显示“—”，不按 0 处理。
 */
import {computed, inject, nextTick, onMounted, onUnmounted, ref, watch} from "vue";
import {fmtTokens, modelLabel} from "../../lib/usage.js";
import {numOr} from "../../lib/thread.js";
import {t} from "../../lib/i18n.js";
import {get as apiGet, post as apiPost} from "../../api/client.js";
import {loadModels, setSupervisorModel, setConcurrency} from "../../lib/models.js";
import {archiveStamp} from "../../lib/stamp.js";

const props = defineProps({
  // `/api/supervisor`：running / queued / tasks / usage 均由本模块读取。
  capitalist: {type: Object, default: () => ({})},
  // 指令按任务根下发（/api/capitalist-command 的 root）；多监工时各面板只作用于各自的任务根。
  root: {type: String, default: ""},
  // 上层传入时以传入值为准，否则取 /api/supervisor 的 paused；接口有缓存，操作成功后由上层先更新显示。
  paused: {type: Boolean, default: null},
});

const emit = defineEmits(["pause", "refresh", "new-session"]);
// 页顶浮层由 App 统一提供：模型切换失败走同一个出口，弹层里不再保留会被覆盖的错误小字。
const notify = inject("notify", () => {
});

const busy = ref(false);
const note = ref("");
const noteBad = ref(false);
let noteTimer = 0;

// 操作提示：成功不显示（界面状态已经体现结果），失败显示 6 秒。
function flash(text, bad = false) {
  clearTimeout(noteTimer);
  if (!bad) {
    note.value = "";
    return;
  }
  note.value = text;
  noteBad.value = true;
  noteTimer = setTimeout(() => (note.value = ""), 6000);
}

const paused = computed(() => (props.paused === null ? Boolean(props.capitalist?.paused) : props.paused));

// 用加载态防止重复提交，请求返回后才退出。
const pausePending = ref("");

const pauseLabel = computed(() => {
  if (pausePending.value === "resume") return t("恢复中…");
  if (pausePending.value === "pause") return t("暂停中…");
  return paused.value ? t("恢复调度") : t("暂停调度");
});

/**
 * 刚切换成功的目标模型（`""` 为宿主默认）：轮询带回 supervisor_model 之前先显示目标模型，
 * 否则关闭蒙版时顶栏仍是旧模型，会被误认为切换未生效。
 */
const modelPending = ref(null);

// 监工对话层模型只取 supervisor_model，与派单模型互不影响；提交后尚未从服务端读回时，以所选值为准。
const rawModel = computed(() => {
  const seen = String(props.capitalist?.supervisor_model || "").trim();
  if (modelPending.value !== null && modelPending.value !== seen) return modelPending.value;
  return seen;
});

// 服务端返回的值与所选值一致后清除临时值，恢复使用服务端数据。
watch(
  () => String(props.capitalist?.supervisor_model || "").trim(),
  (v) => {
    if (modelPending.value !== null && modelPending.value === v) modelPending.value = null;
  },
);

// 切换进行中：值为正在切换的目标模型（"" 为宿主默认），null 为空闲。期间面板显示蒙版并禁用各行。
const modelBusy = ref(null);

// 显式指定的监工模型；空 = 宿主默认。列表打勾用。
const supervisorCur = rawModel;

// 宿主配置的默认模型（`/api/models` 的 default_model，取自宿主的 settings.json）。
const hostModelsDefault = ref("");

/**
 * 监工实际使用的默认模型：先取接口解析出的生效值（调用时实际传给宿主的模型），
 * 再退回宿主配置的默认值。顺序不能反：平台会显式传入默认模型，宿主配置未必等于实际调用。
 * 也不回落最近一次派单的模型：那是工作进程模型，会干扰顶栏显示。
 */
const hostDefault = computed(
  () =>
    String(props.capitalist?.supervisor_model_effective || "").trim() ||
    hostModelsDefault.value,
);

// 按原 id 展示；路由别名换算成实际模型，解析失败时原样显示。
const modelLabelText = computed(() => {
  // 未显式指定时显示默认的具体模型，与弹层标“默认”的那行一致。
  const raw = rawModel.value || hostDefault.value;
  if (!raw) return t("宿主默认");
  return modelLabel(raw);
});

// 发送监工指令，失败时抛出带原因的 Error；忙碌状态与提示由调用方管理。
async function command(action) {
  const d = await apiPost("./api/capitalist-command", {action, root: props.root || undefined});
  // HTTP 200 中的业务拒绝（`ok:false`）按失败处理，提示文字取返回值里的原因。
  if (d?.ok === false) throw new Error(d.error || d.reason || t("操作未生效"));
  return d;
}

async function post(action) {
  if (busy.value) return;
  busy.value = true;
  try {
    const d = await command(action);
    flash(d.effective || t("已登记待调度"), false);
  } catch (e) {
    flash(t("操作未生效：{m}", {m: e instanceof Error ? e.message : String(e)}), true);
  } finally {
    busy.value = false;
  }
}

// 成功后立即 emit 目标状态用于显示，不等轮询（接口有缓存），随后以服务端值为准；失败时清除加载态并显示原因。
async function togglePause() {
  if (busy.value) return;
  const action = paused.value ? "resume" : "pause";
  pausePending.value = action;
  busy.value = true;
  try {
    const d = await command(action);
    emit("pause", action === "pause");
    emit("refresh");
    flash(d.effective || t("已登记待调度"), false);
  } catch (e) {
    flash(t("操作未生效：{m}", {m: e instanceof Error ? e.message : String(e)}), true);
  } finally {
    busy.value = false;
    pausePending.value = "";
  }
}

// 重启按 root 作用于当前监工。
const confirmAsk = ref(null);
// “重建任务根”的勾选状态：每次打开确认框时重置为未勾选。
const askRebuild = ref(false);

function confirmYes() {
  const run = confirmAsk.value?.run;
  confirmAsk.value = null;
  run?.();
}

function restartSupervisor() {
  confirmAsk.value = {
    title: t("重启监工"),
    text: t("当前进程立即退出，正在执行的工作进程一并结束，随后自动重启；任务记录、任务树与看板地址不变"),
    ok: t("重启"),
    danger: false,
    // 先显示蒙版再发请求：监工收到命令即退出，期间界面没有反馈；由 App 监听事件显示全屏提示，/api/supervisor 恢复后关闭。
    run: () => {
      window.dispatchEvent(new CustomEvent("capitalist:restarting"));
      return post("restart");
    },
  };
}

// 监工对话层模型由本面板更换（supervisor.json 的 supervisor_model），下一轮调用生效；输入区下拉更换派单模型。
const modelOpen = ref(false);
// 指标条在顶部，弹层向下展开，位置从按钮下缘起算。
const modelPos = ref({left: 0, top: 0});
const modelBtnEl = ref(null);
const hostModels = ref([]);
const modelNote = ref("");
const modelLoading = ref(false);

async function ensureModels() {
  modelLoading.value = true;
  try {
    const v = await loadModels();
    hostModels.value = v.models;
    hostModelsDefault.value = v.default_model || "";
    modelNote.value = v.reason || "";
  } finally {
    modelLoading.value = false;
  }
}

async function toggleModels() {
  modelOpen.value = !modelOpen.value;
  if (!modelOpen.value) return;
  const r = modelBtnEl.value?.getBoundingClientRect();
  if (r) modelPos.value = {left: r.left, top: r.bottom + 6};
  if (!hostModels.value.length) void ensureModels();
}

// 点空白处关闭：用 pointerdown 捕获阶段，并排除 .mpick / .mval，否则 click 会再次打开弹层。
function onDocDown(e) {
  if (!modelOpen.value && !concOpen.value) return;
  const t = e.target;
  if (!(t instanceof Element)) return;
  if (t.closest(".mpick") || t.closest(".mval")) return;
  modelOpen.value = false;
  concOpen.value = false;
}

onMounted(() => document.addEventListener("pointerdown", onDocDown, true));
onUnmounted(() => document.removeEventListener("pointerdown", onDocDown, true));

async function pickSupervisorModel(m) {
  const val = String(m || "");
  // 请求进行中不接受第二次点击：面板已被蒙版盖住，组件再拦截一次。
  if (modelBusy.value !== null) return;
  modelBusy.value = val;
  try {
    const res = await setSupervisorModel(props.root, val);
    // 先显示所选值，再关闭面板：蒙版消失时顶栏已经是新模型，中间不留空窗。
    modelPending.value = val;
    emit("refresh");
    modelOpen.value = false;
    // 两分钟超时后清除临时值：超时说明服务端值一直没更新（重派未发生），恢复以服务端为准。
    setTimeout(() => {
      if (modelPending.value === val) modelPending.value = null;
    }, 120_000);
    flash(res.effective || t("模型已切换"), false);
  } catch (e) {
    notify(t("切换模型失败：{why}", {why: e instanceof Error ? e.message : String(e)}), true);
  } finally {
    modelBusy.value = null;
  }
}

function shutdown() {
  confirmAsk.value = {
    title: t("关停监工"),
    text: t("进程立即退出，正在执行的工作进程一并结束。恢复需要重新执行 capitalist supervise。"),
    ok: t("关停"),
    danger: true,
    run: () => post("stop"),
  };
}

// 新建会话与清空任务列表互不影响：清空只归档任务卡，会话单独由本面板更换。
function newSession() {
  // 归档时间戳在打开弹窗时生成，提示中的目录名与实际归档目录一致。
  const stamp = archiveStamp();
  askRebuild.value = false;
  confirmAsk.value = {
    // 标题与按钮同名，正文只说明操作影响，不展开监工会话与派单会话的内部实现。
    title: t("新会话"),
    text: t("将新建监工会话，任务和产物不受影响，是否确认？"),
    ok: t("新建"),
    danger: false,
    // 附加选项默认不勾选，避免扩大常规“新会话”操作的影响范围。
    option: {
      label: t("重建任务根"),
      hint: t("将清空.capitalist并恢复默认，旧数据归档到 .capitalist_{stamp}", {stamp}),
    },
    run: () => (askRebuild.value ? emit("new-session", {rebuild: true, stamp}) : emit("new-session")),
  };
}

const count = (v) => {
  const n = numOr(v);
  return n === null ? "—" : n.toLocaleString("en-US");
};
const tokens = (v) => {
  const n = numOr(v);
  if (n === null) return "—";
  return fmtTokens(n) || String(n);
};

// 任务统计读 /api/supervisor 的 tasks，与左栏筛选、顶栏同源。
const taskStats = computed(() => props.capitalist?.tasks || {});
const stat = (k) => (Number.isFinite(Number(taskStats.value?.[k])) ? Number(taskStats.value[k]) : null);

const run = computed(() => stat("running"));
// 人工提问等待期间进程会退出，但并发槽仍保留；并行数按“运行进程 + 等待答复占槽”展示。
const held = computed(() => stat("held") ?? 0);
const occupied = computed(() => (run.value === null ? null : run.value + held.value));

// 并行度上限取监工写入的 max_workers（--workers 或面板指令值）。
const par = computed(() => {
  const n = numOr(props.capitalist?.parallel);
  return n === null ? null : n;
});

const usage = computed(() => props.capitalist?.usage || {});

// 并行度经监工既有的 concurrency 指令通道（/api/capitalist-command）提交，与命令行等价；非正整数不提交。
const concOpen = ref(false);
const concVal = ref("");
const concBtnEl = ref(null);
const concEl = ref(null);
const concPos = ref({left: 0, top: 0});
let concAnchorRect = null;

// 输入合法的条件：是 ≥1 的整数；空串单独提示“未填写”。
const concN = computed(() => (/^\d+$/.test(String(concVal.value).trim()) ? Number(String(concVal.value).trim()) : null));
const concInvalid = computed(() => concN.value === null || concN.value < 1);

function openConc() {
  if (par.value === null) return;
  concVal.value = String(par.value);
  // v-for 内的 ref 在 Vue 里是数组（ref_for: true），须按数组取值，否则 getBoundingClientRect 抛错。
  const el = Array.isArray(concBtnEl.value) ? concBtnEl.value[0] : concBtnEl.value;
  concAnchorRect = el?.getBoundingClientRect() || null;
  // 先按按钮下缘给初始位置，避免首帧浮层出现在左上角；渲染完成后按实际尺寸修正。
  if (concAnchorRect) concPos.value = {left: concAnchorRect.left, top: concAnchorRect.bottom + 6};
  concOpen.value = true;
  void nextTick(placeConc);
}

// 按渲染后的实际宽高将浮层限制在视口内（保留 8px 边距），下方容纳不下时改到按钮上方。
function placeConc() {
  const r = concAnchorRect;
  if (!r) return;
  const w = concEl.value?.offsetWidth || 200;
  const h = concEl.value?.offsetHeight || 150;
  const edge = 8;
  const gap = 6;
  const left = Math.min(Math.max(edge, r.left), Math.max(edge, window.innerWidth - w - edge));
  let top = r.bottom + gap;
  if (top + h > window.innerHeight - edge) top = Math.max(edge, r.top - h - gap);
  concPos.value = {left, top};
}

// 步进按钮每次加减 1，上限由后端判定。
function stepConc(d) {
  const base = concN.value ?? par.value ?? 1;
  concVal.value = String(Math.max(1, base + d));
}

async function submitConc() {
  if (concInvalid.value || busy.value) return;
  try {
    const res = await setConcurrency(props.root, concN.value);
    concOpen.value = false;
    flash(res.effective || "", false);
  } catch (e) {
    // 后端拒绝时回显原因，浮层保留。
    flash(t("操作未生效：{m}", {m: e instanceof Error ? e.message : String(e)}), true);
  }
}

// 指标按任务进程、流量与上下文两组排列，组间用 sep 插入分隔线。
const cells = computed(() => [
  {
    k: t("并行"),
    // 由模板的 vparts 分段渲染，分子（运行中与等待答复保留的槽位）与分母分别配色。
    v: par.value === null ? "—" : `${occupied.value === null ? "—" : occupied.value}/${par.value}`,
    vparts:
      par.value === null || occupied.value === null
        ? null
        : [{t: String(occupied.value), cls: "run"}, {t: `/${par.value}`}],
    na: par.value === null,
    btn: par.value !== null,
    tip: par.value === null
      ? t("并行度不可用")
      : held.value > 0
        ? t("运行中 {run}，等待答复保留 {held} 个槽位；点击调整并行度", {run: run.value ?? 0, held: held.value})
        : t("调整并行度"),
  },
  {
    k: t("排队中"),
    v: count(stat("queued")),
    tone: "warn",
    na: stat("queued") === null,
    tip: t("已派出、尚未领取的派单数（统计口径同左栏“排队”）"),
  },
  {
    k: t("异常"),
    v: count(stat("failed")),
    tone: (stat("failed") ?? 0) > 0 ? "bad" : "",
    na: stat("failed") === null,
    tip: t("异常任务数"),
  },
  {
    k: t("已验收"),
    v: count(stat("accepted")),
    tone: "ok",
    na: stat("accepted") === null,
    tip: t("验收通过的项数"),
  },
  {sep: true},
  {
    k: t("上行"),
    v: tokens(usage.value.total_input_tokens),
    tone: "vio",
    na: numOr(usage.value.total_input_tokens) === null,
    tip: t("当前任务中所有工作进程的累计输入用量"),
  },
  {
    k: t("下行"),
    v: tokens(usage.value.total_output_tokens),
    tone: "vio",
    na: numOr(usage.value.total_output_tokens) === null,
    tip: t("当前任务中所有工作进程的累计输出用量"),
  },
]);
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

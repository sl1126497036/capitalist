<script setup>
import {computed, nextTick, onMounted, onUnmounted, reactive, ref, watch} from "vue";
import {Bubble} from "ant-design-x-vue";
import {
  ArrowDownOutlined,
  CheckOutlined,
  CopyOutlined,
  FileImageOutlined,
  LinkOutlined,
  NumberOutlined,
  ToolOutlined,
  UndoOutlined
} from "@ant-design/icons-vue";
import {
  blockParts,
  clock,
  cmdLabel,
  durWords,
  evtReceipt,
  evtTag,
  hhmm,
  mqKindLabel,
  msgRef
} from "../../../lib/fmt.js";
import {logRowsOf, stripInjected} from "../../../lib/msgNoise.js";
import {bareNoLabel, noLabel} from "../../../lib/no.js";
import {plainLine} from "../../../lib/markdown.js";
import {taskTitle} from "../../../lib/taskTitle.js";
import {lang, t} from "../../../lib/i18n.js";
import {
  foldedOf as foldOf,
  groupRuns,
  isBlock,
  liveRowOf,
  mdOf,
  placementOf,
  rowsOf,
  seqOf,
  typeTextRow
} from "../../../lib/chatRows.js";
import {stateRow as buildStateRow, stateRowBase} from "../../../lib/chatState.js";
import {runOf} from "../../../lib/thread.js";
import {endOf} from "../../../lib/status.js";
import {isTick, lineCount, viewOf} from "../../../lib/chatView.js";
import {attSrc} from "../../../lib/attachments.js";
import EmptyState from "../../empty-state";
import MsgText from "../../msg-text";
import {useFollowScroll} from "./useFollowScroll.js";
import {useTypeTail} from "./useTypeTail.js";
import {useCopyMsg} from "./useCopyMsg.js";
import {useRefIndex} from "./useRefIndex.js";
import {useStatLabel} from "./useStatLabel.js";

/*
 * 消息流：将 messages 投影成卡片行并渲染。
 *
 * 滚动跟随、正文打字机、复制、编号索引、尾标文案均在同目录 composable 里；
 * 消息流只做投影与折叠表的持有，不发请求（附件图片只在复制时按路径取一次）。
 */

// 局部形参 t 会遮蔽模块级文案函数，取文案统一走 tr。
const tr = t;

const props = defineProps({
  // 原样透传的消息数组。
  messages: {type: Array, default: () => []},
  sel: {type: String, default: "capitalist"},
  root: {type: String, default: ""},
  thread: {type: Object, default: null},
  threads: {type: Array, default: () => []},
  dispatches: {type: Array, default: () => []},
  // 实时正文：{会话键: {id, role, text, at, wait?}}，本轮正文还没落成消息时先占末尾一行。
  liveOut: {type: Object, default: () => ({})},
  // /stream 推来的末条消息 {id, message}；正文打字机据此续打，不等取数。
  tailMsg: {type: Object, default: null},
  talkBusy: {type: Set, default: () => new Set()},
  typing: {type: Boolean, default: false},
  loading: {type: Boolean, default: false},
  msgPending: {type: Boolean, default: false},
  total: {type: Number, default: 0},
  truncated: {type: Boolean, default: false},
  canLoadOlder: {type: Boolean, default: false},
  // 已向前展开过更早的时间窗：与 canLoadOlder 独立，到达本代边界后仍可收起回默认窗。
  olderExpanded: {type: Boolean, default: false},
  offline: {type: Boolean, default: false},
  // 'capitalist' | 'worker'：由装配层判定，不再直接读 sel。
  mode: {type: String, default: "capitalist"},
  // 装配层下发的过程文案 {text, tone, final}。
  live: {type: Object, default: () => ({text: "", tone: "", final: false})},
  // 介入状态词："" | 介入中 | 已介入 | 介入完成。
  act: {type: String, default: ""},
  held: {type: Boolean, default: false},
  // path -> 缩略图 dataURL，来自附件模块经装配层中转。
  thumbs: {type: Object, default: () => ({})},
  // path -> {name, thread, tag}。
  meta: {type: Object, default: () => ({})},
  // 装配层按 counts / threads 算好，消息流不再摸 counts。
  pendingTasks: {type: Boolean, default: false},
  // 监工活动 {kind, ...}，重载态与指示气泡据此出词。
  capActivity: {type: Object, default: null},
  sending: {type: Boolean, default: false},
  reload: {type: Object, default: null},
  squeezed: {type: Boolean, default: false},
});
const emit = defineEmits(["loadOlder", "collapseOlder", "pick", "locate", "quote", "preview", "live", "revoke"]);

const isSupervisor = computed(() => props.mode === "capitalist");

const view = computed(() =>
  viewOf(props.messages, {
    supervisor: isSupervisor.value,
    held: props.held,
    root: props.root,
    thumbs: props.thumbs,
    meta: props.meta,
  }),
);

const rdupOpen = reactive({});

// 当前展开撤回浮层的气泡；同时只允许一个，避免两处确认提示叠在消息流里。
const revokeOpen = reactive({});

function canRevoke(v) {
  // 可撤与否由服务端按派单状态和对话结算状态判定；本地回声在发送瞬间临时放行。
  return (v.c === "user" || v.c === "human") && v.m.revocable === true && !v.m.revoked;
}

// 确认浮层按影响分类说明：已派单会停进程并留下半成品文件；未派单只阻止后续派发。
function revokeAsk(v) {
  const m = v.m || {};
  if (m.revoke_scope === "dispatch" || (!m.revoke_scope && m.dispatched)) {
    return t("将取消对应派单并停止执行进程；中断前已写入的文件会保留，可能只完成一部分。确认撤回？");
  }
  return t("撤回后不再派单。确认撤回？");
}

function revokeTap(v) {
  if (!canRevoke(v)) return;
  const opened = Object.keys(revokeOpen).find((k) => revokeOpen[k]);
  if (opened && opened !== v.ref) revokeOpen[opened] = false;
  revokeOpen[v.ref] = !revokeOpen[v.ref];
}

function revokeNo(v) {
  revokeOpen[v.ref] = false;
}

function revokeYes(v) {
  revokeOpen[v.ref] = false;
  emit("revoke", {id: v.m.id});
}

function toggleRedispatch(ref) {
  rdupOpen[ref] = !rdupOpen[ref];
}

const hugeOpen = reactive({});

function toggleHuge(ref) {
  hugeOpen[ref] = !hugeOpen[ref];
}

const dbgOpen = reactive({});

function toggleDbg(ref) {
  dbgOpen[ref] = !dbgOpen[ref];
}

const thinkOpen = reactive({});

function toggleThink(ref) {
  thinkOpen[ref] = !thinkOpen[ref];
}

// 工具结果默认收起，展开态按消息 id 记录；与思考块的展开表分开，互不影响。
const toolOpen = reactive({});

function toggleTool(ref) {
  toolOpen[ref] = !toolOpen[ref];
}

/*
 * 轨迹整段收起，只留一行摘要。收起时过程不占版面，正文照常逐字输出；
 * 展开与收起由读者点击决定，运行中也不自动铺开。
 */
const traceOpen = reactive({});

function isTraceOpen(v) {
  return traceOpen[v.key] === true;
}

function toggleTrace(v) {
  if (traceOpen[v.key] === true) {
    traceOpen[v.key] = false;
    settleType();
    stopType();
    return;
  }
  traceOpen[v.key] = true;
  // 历史轨迹不打字：翻记录、刷新、切会话都直接给全文，只有本次执行还在跑才演一遍。
  if (traceLive(v)) beginLast(v);
}

// 轨迹摘要：几段思考、几个工具，再加一段有意义的耗时。
function traceSum(v) {
  const tools = v.items.filter((it) => it.c === "tool").length;
  const thinks = v.items.length - tools;
  const parts = [];
  if (thinks > 0) parts.push(tr("{n} 段思考", {n: thinks}));
  if (tools > 0) parts.push(tr("{n} 个工具", {n: tools}));
  const dur = traceDur(v);
  if (dur) parts.push(dur);
  return parts.join(" · ");
}

// 耗时仅在足够长时显示：几秒钟的调用无需展示耗时，较短的轨迹块只保留动作摘要。
function traceDur(v) {
  const a = Date.parse(v.at);
  const b = Date.parse(v.endAt || "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return "";
  const sec = Math.round((b - a) / 1000);
  return sec < 15 ? "" : durWords(sec);
}

/*
 * 展开后的轨迹按步骤分节：工具调用作小标题，结果作正文，节内不再二次展开。
 * 思考段不逐条列出：状态气泡已经滚动展示推理，按段铺开只会把轨迹压成一片灰字，
 * 摘要里的段数保留，读者据此知道这段过程里有多少推理。
 */
function traceSections(v) {
  const out = [];
  for (const it of v.items) {
    if (it.c !== "tool") continue;
    out.push({
      ref: it.ref,
      title: String(it.text || it.m?.cmd || "").trim(),
      body: stripInjected(it.m?.result),
      bad: it.m?.status === "bad",
      cut: it.m?.result_truncated === true,
    });
  }
  return out;
}

/*
 * 段内开合：默认全部折叠，只露小标题。
 * 运行中由打字机逐段接手——打完一段折回，展开下一段；读者点过任一段即接管，自动推进停下。
 */
const secOpen = reactive({});
const secTyped = reactive({});
const secChars = reactive({});
const secOwned = reactive({});

// 段正文：打字中的段按已揭示的码点数截断，其余给全文。
function secBody(sec) {
  const shown = secChars[sec.ref];
  return shown === undefined ? sec.body : Array.from(sec.body).slice(0, shown).join("");
}

function isSecOpen(sec) {
  return secOpen[sec.ref] === true;
}

// 打字中的段在屏幕上有一根游标，读者据此知道这段还在推进。
function secTyping(sec) {
  return secChars[sec.ref] !== undefined;
}

/*
 * 段间单开：展开一段即收起其余段。
 * 段落正文长短不一，同时铺开两段就超出一屏，读者还得自己找回到刚才那段。
 */
function toggleSec(v, sec) {
  const was = secOpen[sec.ref] === true;
  // 点开任一段即视为接管：正在打的段立刻补齐，后续段落不再自动推进。
  secOwned[v.key] = true;
  settleType();
  stopType();
  for (const s of traceSections(v)) secOpen[s.ref] = false;
  secOpen[sec.ref] = !was;
  // 段的开合改变窗口内容高度，渐隐边要跟着重算。
  nextTick(() => measureTview(v.key));
}

/*
 * 打字机只服务最后一段：每段字数不同，步长按段长折算到约 80 帧，
 * 长短段的推进节奏一致，也不会让一段整篇的正文拖上几分钟。
 */
const TYPE_TICK_MS = 30;
const TYPE_FRAMES = 80;

let typeTimer = 0;
// 正在打的那一段：{v, sec, cps, total, step, shown}。
let typeRun = null;

const runLive = computed(() => runOf(props.thread)?.live === true);
const lastKey = computed(() => String([...seq.value].reverse().find((x) => x.c === "trace")?.key || ""));

/*
 * 只有本次执行还在跑、且这段轨迹是最后一段（还在长）才打字。
 * 历史消息无论从哪条路点开都直接给全文——回放旧记录不是打字机的用途。
 */
function traceLive(v) {
  return runLive.value && String(v.key) === lastKey.value && secOwned[v.key] !== true;
}

function stopType() {
  if (!typeTimer) return;
  clearInterval(typeTimer);
  typeTimer = 0;
}

// 中断时补齐半截正文：读者不会停在半句话上。
function settleType() {
  const r = typeRun;
  typeRun = null;
  if (!r) return;
  delete secChars[r.sec.ref];
  secTyped[r.sec.ref] = true;
}

function beginSection(v, sec) {
  const cps = Array.from(sec.body);
  typeRun = {v, sec, total: cps.length, step: Math.max(2, Math.ceil(cps.length / TYPE_FRAMES)), shown: 0};
  secOpen[sec.ref] = true;
  secChars[sec.ref] = 0;
  followTview(v.key);
  if (!typeTimer) typeTimer = window.setInterval(tickType, TYPE_TICK_MS);
}

function tickType() {
  const r = typeRun;
  // 没有在打的段就收掉定时器，等新段到位再由 traceSig 唤起，不空转轮询。
  if (!r) return stopType();
  // 跑完了还在等新段：最后一段保持展开，不空出一截。
  if (!traceLive(r.v)) {
    settleType();
    return stopType();
  }
  r.shown = Math.min(r.total, r.shown + r.step);
  secChars[r.sec.ref] = r.shown;
  followTview(r.v.key);
  if (r.shown < r.total) return;
  secTyped[r.sec.ref] = true;
  delete secChars[r.sec.ref];
  typeRun = null;
  nextSection(r.v);
}

// 尚在展开、且还在长的轨迹（同时最多一条）。
function liveOpenTrace() {
  for (let i = seq.value.length - 1; i >= 0; i -= 1) {
    const v = seq.value[i];
    if (v.c !== "trace") continue;
    return traceOpen[v.key] === true && traceLive(v) ? v : null;
  }
  return null;
}

// 接手下一段：其他段折回，只留正在打的一段。没有新段就等，不提前折回已展开的段。
function nextSection(v) {
  if (!traceLive(v)) return stopType();
  const secs = traceSections(v);
  const next = secs.find((s) => !secTyped[s.ref] && s.body);
  if (!next) return;
  for (const s of secs) if (s.ref !== next.ref) secOpen[s.ref] = false;
  beginSection(v, next);
}

/*
 * 展开时的起点是最新一段：其余各段直接按已读处理，不从头逐段重演。
 * 读者展开时关心的是「现在在做什么」，前面的步骤按需点开看全文。
 */
function beginLast(v) {
  const secs = traceSections(v).filter((s) => s.body);
  const last = secs[secs.length - 1];
  if (!last) return;
  for (const s of secs) if (s.ref !== last.ref) secTyped[s.ref] = true;
  if (secTyped[last.ref]) return;
  beginSection(v, last);
}

/*
 * 轨迹窗口跟随：新段展开时贴到窗口底部，读者滚开过就不再抢滚动条。
 */
const tviews = new Map();
const tFollow = reactive({});
/*
 * 上下是否还有内容：窗口定高，内容会被切成半行。
 * 有内容的一侧渐隐，读者才分得清这是还能往下翻，而不是排版断掉。
 */
const tEdge = reactive({});

function measureTview(key) {
  const el = tviews.get(key);
  if (!el) return;
  const up = el.scrollTop > 2;
  const down = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
  const cur = tEdge[key];
  // 值没变就不写：ref 回调每次渲染都会跑，写响应式状态会再触发一轮渲染。
  if (cur && cur.up === up && cur.down === down) return;
  tEdge[key] = {up, down};
}

function bindTview(key, el) {
  if (!el) {
    tviews.delete(key);
    delete tEdge[key];
    return;
  }
  tviews.set(key, el);
  measureTview(key);
}

function onTviewScroll(key, ev) {
  const el = ev?.target;
  if (!el) return;
  tFollow[key] = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  measureTview(key);
}

function followTview(key) {
  if (tFollow[key] === false) return;
  tFollow[key] = true;
  const el = tviews.get(key);
  if (el) el.scrollTop = el.scrollHeight;
  measureTview(key);
}


// 折叠判定交给 lib，开合表留在组件。
const foldedOf = (v) => foldOf(v, thinkOpen);

/*
 * 实时正文：服务端还在推、还没落成消息的那一条，接在消息流末尾。
 *
 * 落成后的消息用同一个编号，出现即让位；动作轮的正文被并进指令卡，
 * 那张卡片到达时同样让位，界面表现为同一位置换成卡片，正文不先消失。
 */
const liveRow = computed(() => {
  const live = props.liveOut?.[props.sel];
  if (!live || !live.id) return null;
  const id = String(live.id);
  if (props.messages.some((m) => String(m?.id ?? "") === id)) return null;
  if (live.card && props.messages.some((m) => cardArrived(m, live.card))) return null;
  return liveRowOf(live);
});

// 动作轮落成的指令卡：`id` 是消息编号，`link` 与它同值，按两者之一认领。
function cardArrived(m, card) {
  const one = String(card);
  return String(m?.id ?? "") === one || String(m?.link ?? "") === one;
}

// 一条消息一段；连续的思考与工具在渲染时合成一段执行轨迹。
const seq = computed(() => {
  const base = seqOf(view.value);
  const one = liveRow.value;
  return one ? [...base, one] : base;
});
const grouped = computed(() => groupRuns(seq.value));

/*
 * 新段落到位时接手下一段：签名含段数与末段长度，轨迹长出工具结果就会变。
 * 打字机在段尾停掉定时器，靠段信号重新唤起，免得一张开着的看板占着空转的定时器。
 * 放在 seq 之后：取值要读 seq，声明顺序颠倒会在 setup 里踩到暂存死区。
 */
const traceSig = computed(() => {
  const v = liveOpenTrace();
  if (!v) return "";
  const secs = traceSections(v);
  const last = secs[secs.length - 1];
  return `${v.key}|${secs.length}|${last ? last.ref + ":" + (last.body || "").length : ""}`;
});

watch(traceSig, () => {
  const v = liveOpenTrace();
  if (v && !typeRun) nextSection(v);
});

const {streamEl, obeyFollow, pending, newIds, toBottom, onScroll, restoreOrBottom} = useFollowScroll(props, seq);

const rows = computed(() => rowsOf(grouped.value, {
  newIds: newIds.value,
  workerWord: tr("工作进程"),
  capitalWord: tr("监工"),
  meWord: tr("我")
}));
/*
 * 正文打字机的目标是最后一条消息，判据在 lib/chatRows.js：过程块让位给最近一条正文，
 * 而这一条本身不可打字（本人发言、派单、状态、申报卡）时就整段显示，不回头补打上一条。
 */
const typeRow = computed(() => typeTextRow(seq.value));

/*
 * 打字用的正文：默认是这一行显示出来的文本。
 * 帧比列表新，同一编号时采用帧文本，打字不必等下一轮取数；但帧文本是投影原文，
 * 正文摘过附件行或剥过前缀时两者不同源，仍以显示文本为准，避免打出来的和最终看到的不一致。
 */
function typeTextOf(v) {
  const base = String(v?.text ?? "");
  const tail = props.tailMsg;
  if (!tail || String(tail.id) !== String(v?.m?.id ?? "")) return base;
  if (base !== String(v?.m?.text ?? "")) return base;
  return String(tail.message?.text ?? base);
}

const typeTarget = computed(() => {
  const v = typeRow.value;
  const id = String(v?.m?.id ?? "");
  return id ? {id, text: typeTextOf(v)} : null;
});

/*
 * 本屏全部行的编号：打字机按这份编号建立基线，与末条能否逐字无关。
 * 末条是本人发言或派单卡时照样记进基线，随后到达的回复才不会被视为首屏整段显示。
 */
const typeIds = computed(() => seq.value.map((v) => String(v?.m?.id ?? "")).filter(Boolean));

// 换会话后首份数据是历史：view 一变就重新对齐，msgsPending 期间不逐字。
const typeView = computed(() => `${props.root}|${props.sel}`);
const typeBooting = computed(() => props.msgPending === true);

const {typedOf, typingOf, stop: stopTypeTail} = useTypeTail({
  target: typeTarget,
  ids: typeIds,
  follow: obeyFollow,
  view: typeView,
  booting: typeBooting,
  onGrow: () => {
    if (obeyFollow.value && streamEl.value) streamEl.value.scrollTop = streamEl.value.scrollHeight;
  },
});

const {copied, copy, copyMsg} = useCopyMsg(props);
const {refIndex, jumpThread} = useRefIndex(props, {emit});
const {stat, statTone, failText, saystTipOn, stamp} = useStatLabel();

/*
 * 过程信息的时间接在末行末尾，不另起一行：过程信息多为一句一段，
 * 每段末尾再附一行时间，整片日志会被切成等距的碎块。
 *
 * 同一段输出的后续片段不重复标注，末条另有运行摘要，时间已包含在摘要胶囊中。
 */
function endTail(v) {
  // 只有过程信息把时间接在末行；整段回复是气泡，时间落在尾标。
  if (v.c !== "worker" || !v.proc || v.grp) return "";
  // 同一段输出的末条另有运行摘要，时间已含在摘要里；进度通报是独立一条，末尾仍要给出时刻。
  if (v.tail && v.m.event !== "mq_message") return "";
  return stamp(v.m.at);
}

const logOpen = ref(false);
const logRows = computed(() => (isSupervisor.value ? logRowsOf(props.messages.filter((m) => !isTick(m))) : []));

// 当前工具动作：取最后一条工具行的摘要，供底部状态气泡使用。
const activity = computed(() => {
  let last = null;
  for (const v of view.value) if (v.c === "tool") last = v.m;
  if (!last) return "";
  const rs = String(last.text || "").split("\n").filter((x) => x.trim() !== "");
  if (!rs.length) return "";
  return rs[rs.length - 1];
});

const thinkLine = computed(() => {
  // 监工面板不展示工作进程的推理内容，会话隔离。
  if (isSupervisor.value) return "";
  let line = "";
  for (const m of props.messages) {
    if (m?.role !== "worker" || m?.kind !== "thinking") continue;
    const rs = String(m.text || "").split("\n").filter((x) => x.trim() !== "");
    if (rs.length) line = rs[rs.length - 1].trim();
  }
  return line;
});

// 进程退出时展示最后一条输出，没有则显示空态。
function diedText() {
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    const m = props.messages[i];
    if (m?.role !== "worker") continue;
    const rs = String(m.text || "").split("\n").filter((x) => x.trim() !== "");
    if (rs.length) return rs[rs.length - 1].trim();
  }
  return String(props.thread?.last || "").trim() || tr("日志中未记录原因");
}

const lastAt = computed(() => {
  const arr = view.value.filter((v) => v.m.at);
  return arr.length ? arr[arr.length - 1].m.at : "";
});

const headMeta = computed(() => {
  const t0 = lastAt.value ? clock(lastAt.value) : "—";
  return tr("共 {n} 条消息，最近 {t}", {n: view.value.length, t: t0});
});

// 缩略图加载失败时退成文件名小卡，不留空框。
const badThumbs = ref(new Set());

function markBadThumb(path) {
  const p = String(path || "");
  if (!p || badThumbs.value.has(p)) return;
  const next = new Set(badThumbs.value);
  next.add(p);
  badThumbs.value = next;
}

let previewSeq = 0;

// 预览只发事件，开关与缩放属于附件区。
function openZoom(list, index = 0) {
  previewSeq += 1;
  emit("preview", {list, index, seq: previewSeq});
}

function quoteOf(v) {
  /*
   * 按钮已按可引用判据隐藏，组件再校验一次：没有引用目标的一律不接受，
   * 否则引用条上没有编号，提交后提示词会多出一个内容指纹。
   * 引用目标由 chatView 给出：消息编号优先，其次取派单号。
   */
  const ref = String(v.quoteRef || "");
  if (!ref) return;
  /*
   * 引用条只放一行字，取渲染后的文字。
   * 卡片标题在源码里写作 `## #98 进度`，直接截首行会把 `##` 一起带进引用条；
   * 只有标记、没有文字的行（如空标题）跳过，继续看下一行。
   */
  const first = String(v.m.text || "")
    .split("\n")
    .map((line) => (mdOf(v) ? plainLine(line) : line))
    .map((line) => line.trim())
    .find(Boolean) || "";
  emit("quote", {ref, text: first.slice(0, 160)});
}

function jumpTo(ref) {
  const box = streamEl.value;
  if (!box) return;
  const safe = String(ref).replace(/["\\]/g, "\\$&");
  const el = box.querySelector(`[data-mref="${safe}"]`);
  if (!el) {
    // 引用失败只表示消息不在当前窗口，显示提示，不按异常上报。
    emit("live", {text: tr("原消息不在当前窗口，可展开更早的消息查找"), tone: "warn"});
    return;
  }
  el.scrollIntoView({block: "center"});
  el.classList.add("flash");
  window.setTimeout(() => el.classList.remove("flash"), 1200);
}

/*
 * 末条的运行区间与耗时。
 *
 * 只在结案后出现：已完成、已取消、异常都算结束，待裁决与待重派虽已停跑但未结案，
 * 结案码取自 status.js 的 endOf，与状态条、左栏同一张表。
 * 起止写成一段区间，同日只写一个日期，跨天才在结束端补日期；耗时按分秒写，见 fmt.durWords。
 */
function dayOf(d) {
  return lang.value === "en" ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getMonth() + 1}月${d.getDate()}日`;
}

function hmOf(d) {
  const p2 = (v) => String(v).padStart(2, "0");
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

// 结案码：已完成、已取消、异常。待裁决与待重派还在流程里，不算结案。
const ENDED = new Set(["done", "canceled", "failed"]);

const runLine = computed(() => {
  if (!ENDED.has(endOf(props.thread).kind)) return null;
  const r = runOf(props.thread);
  if (!r) return null;
  const start = new Date(r.start);
  const end = r.end ? new Date(r.end) : null;
  const sameDay = Boolean(end) && start.toDateString() === end.toDateString();
  const to = end ? (sameDay ? hmOf(end) : `${dayOf(end)} ${hmOf(end)}`) : "";
  return {
    span: to ? `${dayOf(start)} ${hmOf(start)} – ${to}` : `${dayOf(start)} ${hmOf(start)}`,
    dur: r.secs === null ? "" : durWords(r.secs),
  };
});

const emptyState = computed(() => {
  // 离线状态优先返回无消息提示。
  if (props.offline) return {h: tr("没有消息"), d: ""};
  if (isSupervisor.value) {
    if (!props.root) return {h: tr("尚未选择任务根"), d: tr("从上方监工条选择一个任务根")};
    // 时间窗内为空、但服务端确认当前会话代还有更早记录时，不能提示“从未创建”，引导用顶部按钮展开。
    if (props.canLoadOlder) {
      return {h: tr("当前时间窗内暂无监工消息"),
        // d: tr("更早的记录已折叠，可点击顶部按钮展开")
      };
    }
    return {h: tr("暂无监工记录，发送指令创建新的任务单"), d: ""};
  }
  if (!props.thread) return {h: tr("从左侧选择一个进程"), d: ""};
  return {h: tr("该进程尚无消息"), d: tr("进程启动后，执行输出将显示在本面板。")};
});

const stateRow = computed(() =>
  buildStateRow(
    stateRowBase({
      live: props.live,
      supervisor: isSupervisor.value,
      capActivity: props.capActivity,
      sending: props.sending,
      root: props.root,
      pendingTasks: props.pendingTasks,
      thread: props.thread,
      typing: props.typing,
      talkBusy: props.talkBusy,
      sel: props.sel,
      activity: activity.value,
      diedText: diedText(),
      tr,
    }),
    props.act,
    tr("思考中"),
  ),
);

const blockText = (v) => String((v && v.m && v.m.text) ?? "");
/*
 * 申报卡的抬头：`mq_message` 既承载提问也承载回报，方向段都是工作进程发出的 `W2S`。
 * 抬头统一成“谁说的：说的什么”，类型由工作进程按模板填（询问、报告申报、授权申请等），
 * 两次申报才区分得开；监工答复申报另记 `mq_triage`，抬头写“监工：答复申报”。
 */
// 进度通报只是申报的前置说明，不是待答复的正式来件，抬头与正文分开叫。
const mqTitle = (m) => {
  if (m?.mqkind === "progress") return tr("工作进程：进度通报");
  const label = mqKindLabel(m?.mqkind);
  return label ? tr("工作进程：{k}", {k: label}) : tr("工作进程：申报");
};
const blockTag = (v) => {
  // 申报归工作进程，标签写明来源，不混进监工消息。
  if (v.m.event === "mq_message") {
    return v.m.mqkind === "progress" ? tr("工作进程：进度通报") : tr("工作进程：申报");
  }
  // 派单卡不是监工记录：带回派单号，便于读者识别这块是任务正文。
  if (v.m.kind === "dispatch") {
    const no = noLabel(v.m.no);
    return no ? tr("派单 {no}", {no}) : tr("派单");
  }
  if (v.m.role === "supervisor") return evtTag(v.m);
  if (v.m.kind === "thinking") return tr("思考过程");
  return tr("工作进程输出");
};

onMounted(() => {
  restoreOrBottom();
});

onUnmounted(() => {
  stopTypeTail();
  stopType();
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

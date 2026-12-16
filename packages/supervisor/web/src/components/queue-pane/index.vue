<script setup>
import {computed, onMounted, onUnmounted, reactive, ref, watch} from "vue";
import {
  CloseOutlined,
  DeleteOutlined,
  PlayCircleOutlined,
  SearchOutlined,
  ThunderboltOutlined
} from "@ant-design/icons-vue";
import {dur, hhmm, shortRoot} from "../../lib/fmt.js";
import {t} from "../../lib/i18n.js";
// 局部形参 t 会遮蔽模块级文案函数，取文案统一走 tr。
const tr = t;
import {isAlive, queueCompare} from "../../lib/queueOrder.js";
// 会话相关的只读换算（筛选归类、派单匹配、启动时刻、数值转换）统一在 lib/thread.js。
import {bucketOf, dispatchOf, numOr, startedAt} from "../../lib/thread.js";
import {get as apiGet, post as apiPost} from "../../api/client.js";
import {numberQueue} from "../../lib/shortId.js";
import {noLabel, bareNoLabel, stripHash} from "../../lib/no.js";
// 结局词与状态条、详情面板共用 lib/status.js。
import {askHoldWord, endOf, settled} from "../../lib/status.js";
import {taskTitle} from "../../lib/taskTitle.js";
// 单位与模型名的换算统一在 lib/usage.js。
import {fmtCtx, modelOf, spendOf, totalUsageText} from "../../lib/usage.js";
// 状态词将动作名映射成中文，判定由服务端完成。
import {workerDoingText} from "../../lib/doing.js";
import {readJson, readStored, writeJson, writeStored} from "../../platform/storage.js";
import EmptyState from "../empty-state";

const props = defineProps({
  threads: {type: Array, default: () => []},
  // 派单记录用于区分进程退出与派单任务结束：被打回重排的任务同样处于 exited。
  dispatches: {type: Array, default: () => []},
  current: {type: String, default: ""},
  total: {type: Number, default: 0},
  // counts 为服务端全量聚合，不受筛选、搜索与折叠影响。
  counts: {type: Object, default: () => ({})},
  capitalist: {type: Object, default: () => ({})},
  paused: {type: Boolean, default: false},
  // 暂停/恢复后等待列表门状态追平的蒙版："pause" | "resume" | ""，由 store 状态机控制开关。
  pauseSync: {type: String, default: ""},
  supervisorUnread: {type: Number, default: 0},
  collapsed: {type: Boolean, default: false},
  root: {type: String, default: ""},
  /**
   * busyKey 标记正在执行动作的卡片：取消、清除、置顶、唤醒共用这一个键，
   * 命中会话键或派单 id 均算命中。收到响应后由上层清空，蒙版随之关闭。
   */
  busyKey: {type: String, default: ""},
  // 待用户裁决的问题与权限申请：命中任一即在该任务行标出，用户点进会话处理。
  asks: {type: Array, default: () => []},
  guardQueue: {type: Array, default: () => []},
});
const emit = defineEmits(["pick", "capitalist", "refresh", "close", "promote", "wake", "stats", "clear", "clearCard", "forest"]);


const supervisorTitle = computed(() => {
  const name = shortRoot(props.root);
  return name ? tr("{name}-监工", {name}) : tr("监工");
});


// 暂停分类不提供清空：暂停任务的处理方式是唤醒或关闭，归档会使对应派单离开待办队列，语义与“清空列表”不同。
// 待裁决同理：派单正等监工结论，归档后监工定位不到该派单，裁决会落空。
const canClear = computed(
  () => filter.value !== "paused" && filter.value !== "review" && (counts.value[filter.value] || 0) > 0,
);
const clearAsk = ref(false);

// 清空只归档记录，不结束运行中的进程；数量按任务卡计算，与后端返回保持一致。
const clearBody = computed(() => {
  const n = counts.value[filter.value] || 0;
  const base = tr("将清空 {n} 个任务卡：派单与进程记录移进归档目录，列表不再显示。", {n});
  if (filter.value === "all") {
    return `${base}${tr("任务记录一并归档，进度从头开始；运行中的进程不会结束。")}`;
  }
  if (filter.value === "run") return tr("这 {n} 个进程不会被终止，记录移出列表，完成后重新出现。", {n});
  if (filter.value === "queue") return tr("这 {n} 张排队中的派单将从队列撤下，监工不再派发。", {n});
  if (filter.value === "bad") return `${base}${tr("这些进程的日志将移至归档目录。")}`;
  return base;
});

function doClear() {
  clearAsk.value = false;
  // 先按当前筛选取范围再提交，筛选名不在前端改写。
  emit("clear", filter.value);
  // 清空后一律回到“全部”：原分类可能已被清空甚至因计数归零从菜单消失，留在原分类只会看到空列表。
  filter.value = "all";
}

const q = ref("");
const filter = ref("all");
const menuOpen = ref(false);
const fbox = ref(null);


function cell(t) {
  const s = String(t?.status || "");
  /*
   * 结局先于动作词：结束码由服务端按派单记录算定（含已完成、已取消、异常、待裁决、待重派），
   * 进程已退出时 `doing` 只是最后一帧，据此显示会将“已放弃重派”误读为“还在汇报”。
   */
  const end = endOf(t);
  if (end.kind) return {tone: end.tone, kind: "word", text: end.word};
  // 用户已提交答复时，后端还要完成结论判定和原派单恢复；这不是普通手动暂停。
  const askHold = askHoldWord(t);
  if (askHold) return {tone: "run", kind: "word", text: askHold};
  /*
   * 暂停先于动作词判定：调度暂停后进程不再推进，`doing` 只是暂停前最后一帧，
   * 据此显示会被误读为“还在汇报”，与右侧详情里的“暂停中”不一致。
   */
  if (s === "paused") return {tone: "warn", kind: "word", text: tr("暂停中")};
  if (s === "running" || s === "starting" || s === "claimed") {
    // 是否存活以后端 alive 字段为准（另核对 pid）；文案用“进程已退出”，不用“无响应”。
    if (t?.alive === false) return {tone: "bad", kind: "word", text: tr("进程已退出")};
    // 状态位按日志动作映射成词，读不出时显示“运行中”；耗时放在第二行。
    if (t?.doing) return {tone: "run", kind: "word", text: workerDoingText(t.doing)};
    return {tone: "run", kind: "word", text: tr("运行中")};
  }
  // 排队区分等待前置任务与普通排队；stuck_on 与 stuck_on_no 由后端下发，前端不读 after 字段、不自行推导。
  if (s === "queued" || s === "open") {
    const no = String(t?.stuck_on_no || "").trim();
    if (no) {
      // 多个前置时给出剩余总数：首个编号会随完成逐个前移，只显示编号会被误读为等待目标被改动。
      const waitCount = Number(t?.stuck_wait_count ?? 0);
      const text = waitCount > 1
        ? tr("等待 #{no} 等 {n} 项", {no: bareNoLabel(no), n: waitCount})
        : tr("等待 #{no}", {no: bareNoLabel(no)});
      return {tone: "warn", kind: "word", text};
    }
    const id = String(t?.stuck_on || "").trim();
    if (id) {
      // 阻塞点是组时附注第一个未完成的成员：组是概括，成员号只作细节。
      const m = String(t?.stuck_member_no || "").trim();
      const isGroup = /^G\d+$/i.test(id.replace(/^#/, ""));
      const text =
        isGroup && m
          ? tr("等待 #{no}（#{m} 未完成）", {no: bareNoLabel(id), m: bareNoLabel(m)})
          : tr("等待 #{no}", {no: bareNoLabel(id)});
      return {tone: "warn", kind: "word", text};
    }
    // 等 "*" 屏障：没有具名卡点，只说清还有几个任务未结束。
    const barrier = Number(t?.stuck_barrier?.alive ?? 0);
    if (barrier > 0) return {tone: "warn", kind: "word", text: tr("等待其余 {n} 个任务", {n: barrier})};
    return {tone: "warn", kind: "word", text: tr("排队")};
  }
  if (s === "suspended") return {tone: "warn", kind: "word", text: tr("已让位")};
  if (s === "failed" || s === "missing" || s === "orphan" || s === "gone") {
    // 没有派单记录可查：结局不明时按异常显示，不依据进程状态推断“待重派”。
    return {tone: "bad", kind: "word", text: tr("异常")};
  }
  if (s === "held") return {tone: "warn", kind: "word", text: tr("接管中")};
  /*
   * 没有派单记录的兜底：只说进程事实，不推断结局。
      * 记录正常存在时上面已按结束码出词，不会走到兜底分支。
   */
  if (s === "done" || s === "finished") return {tone: "done", kind: "word", text: tr("已完成")};
  if (s === "exited") return {tone: "warn", kind: "word", text: tr("进程已退出")};
  return {tone: "idle", kind: "word", text: tr("待调度")};
}

// 运行时长从调度时刻算起；duration_sec 为下限，重启后可能滞后。
function liveSecs(t) {
  const start = Date.parse(t?.started_at || "");
  const fromServer = Number(t?.duration_sec) > 0 ? Number(t.duration_sec) : 0;
  if (!Number.isFinite(start)) return fromServer > 0 ? fromServer : null;
  return Math.max(fromServer, Math.round((Date.now() - start) / 1000));
}

// 已结束时长优先取 duration_sec，缺失时按首末消息时间计算，均缺失则为 null。
function endedSecs(t) {
  const d = Number(t?.duration_sec);
  if (d > 0) return d;
  const start = Date.parse(t?.started_at || "");
  const last = Date.parse(t?.last_at || "");
  if (Number.isFinite(start) && Number.isFinite(last) && last > start) {
    return Math.round((last - start) / 1000);
  }
  return null;
}


function ctxOf(t) {
  const u = t?.usage;
  if (!u || typeof u.context_used !== "number") return "";
  return fmtCtx(u.context_used, u.context_window, u.context_over === true);
}

function metaOf(t) {
  const st = String(t?.status || "");
  const secs = isAlive(t)
    ? liveSecs(t)
    // 排队与暂停均未运行，耗时无数据；暂停可能持续较长时间，不按结束态计算时长。
    : st === "queued" || st === "open" || st === "paused"
      ? null
      : endedSecs(t);
  const sp = spendOf(t?.usage, {creditHost: creditHost.value});
  return {
    at: hhmm(t?.started_at || ""),
    durText: secs === null ? "" : dur(secs),
    spend: sp.num,
  };
}


const localSupervisor = ref({});
const dispatches = ref([]);
let hydTimer = 0;

async function hydrate() {
  if (hasSupervisor.value) return;
  // 轮询兜底数据：失败保留空对象，不打扰用户。
  try {
    localSupervisor.value = (await apiGet("./api/supervisor")) || {};
  } catch {
  }
  if (!dispatches.value.length) {
    try {
      dispatches.value = (await apiGet("./api/state"))?.dispatches || [];
    } catch {
    }
  }
}


function procTitle(t) {
  return taskTitle(
    {title: t?.title, shard: t?.shard, action: dispatchOf(t, dispatches.value)?.action || ""},
  );
}

function shownName(t) {
  return procTitle(t);
}


const FILTERS = computed(() => {
  const out = [
    {key: "all", label: tr("全部"), tone: ""},
    {key: "run", label: tr("运行中"), tone: "run"},
    {key: "queue", label: tr("排队"), tone: "warn"},
    // 待裁决单独一类：等监工结论，与排队等名额不是同一件事。
    {key: "review", label: tr("待裁决"), tone: "warn"},
    // 暂停分类在启动后固定列出，与队列状态无关。
    {key: "paused", label: tr("暂停中"), tone: "warn"},
    {key: "bad", label: tr("异常"), tone: "bad"},
    {key: "done", label: tr("已完成"), tone: "done"},
  ];
  if ((counts.value.canceled || 0) > 0) out.push({key: "canceled", label: tr("已取消"), tone: "cancel"});
  return out;
});

const curFilter = computed(() => FILTERS.value.find((f) => f.key === filter.value) || FILTERS.value[0]);

// 派单编号参与搜索：后端 no 字段，输入 46 或 #46 均命中；# 前缀经统一入口剥掉后按子串匹配。
function searchMatch(t) {
  const raw = q.value.trim().toLowerCase();
  if (!raw) return true;
  const key = stripHash(raw).toLowerCase();
  const no = String(t?.no || "").trim() || numbering.value.get(t.id) || "";
  const label = noLabel(no);
  const hay = `${procTitle(t)} ${t.shard || ""} ${t.id || ""} ${t.worker || ""} ${no ? `${no} ${label}` : ""}`.toLowerCase();
  return hay.includes(key);
}

function visible(t) {
  return showStale.value || !staleOf(t) || String(q.value || "").trim() !== "";
}

function matchThread(t) {
  if (filter.value !== "all" && bucketOf(t) !== filter.value) return false;
  return searchMatch(t);
}

const base = computed(() => props.threads.filter(searchMatch).filter(visible));

const list = computed(() =>
  base.value
    .filter((t) => filter.value === "all" || bucketOf(t) === filter.value)
    .slice()
    .sort(queueCompare),
);

// 各分类计数取 /api/threads 的 counts，total 由服务端构造为各状态之和。
const counts = computed(() => {
  const s = props.counts || {};
  return {
    all: numOr(s.total, 0),
    run: numOr(s.running, 0),
    queue: numOr(s.queued, 0),
    review: numOr(s.review, 0),
    paused: numOr(s.paused, 0),
    bad: numOr(s.failed, 0),
    done: numOr(s.done, 0),
    canceled: numOr(s.canceled, 0),
  };
});

watch(
  counts,
  (v) => emit("stats", {...v}),
  {immediate: true, deep: true},
);

/*
 * 已取消分类按计数出现。清空后该分类计数归零、菜单项消失，筛选必须跟着回到“全部”：
 * 保留旧分类名会使列表按已不存在的分类过滤，标签显示“全部”而内容为空。
 *
 * 本 watch 必须放在 counts 之后：watch 注册时同步求值一次 getter，提前注册会读到尚未
 * 初始化的 counts，setup 直接抛错，整个左栏空白。
 */
watch(
  () => FILTERS.value.map((f) => f.key),
  (keys) => {
    if (!keys.includes(filter.value)) filter.value = "all";
  },
);

const STALE_MS = 3 * 60 * 60 * 1000;
const TOUCH_KEY = "capitalist.thread.touched";
const touched = ref(readJson(TOUCH_KEY, {}));
const showStale = ref(false);

function staleOf(t) {
  const s = String(t.status || "");
  // 暂停由用户设置，保留时长不表示数据陈旧，不自动折叠。
  if (s === "running" || s === "starting" || s === "queued" || s === "claimed" || s === "paused") return false;
  const at = Date.parse(String(t.last_at || t.started_at || "")) || 0;
  if (!at || Date.now() - at < STALE_MS) return false;
  return !touched.value[String(t.id || "")];
}

function touchThread(id) {
  const key = String(id || "");
  if (!key) return;
  touched.value = {...touched.value, [key]: Date.now()};
  writeJson(TOUCH_KEY, touched.value);
}

const staleCount = computed(() => props.threads.filter(searchMatch).filter(staleOf).length);


// 按队列顺序统一取号，使任务行与消息引用读到同一个号。
const numbering = computed(() => numberQueue(props.threads));

/*
 * 任务键与后端 laneKeyOf 规则一致：有分片取分片名，无分片取 x 加派生链尾 6 位，
 * 两者均没有才用 main。同一任务的重派共用一个键，键里只含分片或派生链。
 */
function taskKeyOf(t) {
  const shard = String(t?.shard || "").trim().toLowerCase();
  if (shard) return shard;
  const lineage = String(t?.lineage || t?.id || "").trim();
  return lineage ? `x${lineage.slice(-6)}` : "main";
}

function histRowOf(t) {
  const c = cell(t);
  const m = metaOf(t);
  return {
    t,
    short: numbering.value.get(t.id) || "",
    tone: c.tone,
    word: c.kind === "word" ? c.text : "",
    at: m.at ? `${m.at} ${tr("启动")}` : tr("启动：未记录"),
    durText: m.durText,
    spend: m.spend,
    tip: tipOf(t),
  };
}

// 待确认的派单 id 与会话键：两类来源合并成一个集合，行内只做包含判断。
const pendingConfirm = computed(() => {
  const out = new Set();
  for (const a of props.asks || []) {
    if (a?.dispatch) out.add(String(a.dispatch));
    if (a?.thread) out.add(String(a.thread));
  }
  for (const g of props.guardQueue || []) {
    if (g?.dispatch) out.add(String(g.dispatch));
  }
  return out;
});

// 监工提问不挂派单，asks 里找不到归属行，只能单独标在监工卡上。
const supervisorNeedConfirm = computed(() => (props.asks || []).some((a) => a?.standalone === true));

function rowOf(t, history) {
  const c = cell(t);
  const m = metaOf(t);
  const ids = [t.id, ...history.map((h) => h.id)];
  // 问题与申请按派单 id 记，重派后的新派单也要能对上，因此将各次的派单 id 一并计入。
  const keys = [...ids, String(t.dispatch || ""), ...history.map((h) => String(h.dispatch || ""))];
  return {
    t,
    title: shownName(t),
    short: numbering.value.get(t.id) || "",
    retry: history.length,
    history: history.map(histRowOf),
    ids,
    // 行内标记：该任务下有待用户确认的问题或权限申请。
    needConfirm: keys.some((x) => pendingConfirm.value.has(String(x))),
    tone: c.tone,
    word: c.kind === "word" ? c.text : "",
    at: m.at,
    durText: m.durText,
    model: modelOf(t?.usage?.model || t?.model),
    stuck: t?.stuck || null,
    // 未读只判断有无新回复、界面不显示数字；排队分类尚无回复，不显示未读点。
    unreadDot: (Number(t?.unread) || 0) > 0 && bucketOf(t) !== "queue",
    tip: tipOf(t),
  };
}

function groupByTask(threads) {
  const groups = new Map();
  for (const t of threads) {
    const key = taskKeyOf(t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const out = [];
  for (const arr of groups.values()) {
    // 最近一次派单取启动时间最晚的一个；时间相同按 id 排序，轮询之间不跳动。
    arr.sort((a, b) => startedAt(b) - startedAt(a) || (String(b.id) < String(a.id) ? -1 : 1));
    out.push({latest: arr[0], history: arr.slice(1)});
  }
  return out;
}

const rows = computed(() =>
  groupByTask(list.value)
    .map(({latest, history}) => rowOf(latest, history))
    .sort((a, b) => queueCompare(a.t, b.t)),
);

const histOpen = reactive({});

function toggleHist(id) {
  const key = String(id || "");
  if (!key) return;
  histOpen[key] = !histOpen[key];
}

const shown = computed(() => rows.value);

function pickFilter(key) {
  filter.value = key;
  menuOpen.value = false;
  // 切换筛选分类时收起确认框，避免沿用上一个分类的计数。
  clearAsk.value = false;
}


const closing = ref("");

// 后端 cancelTask 只拦截已完成与已取消，运行、排队、暂停、exited 未结束与已上报（report）均能取消；异常分类执行清除。
function canClose(t) {
  // 已取消与异常分类只提供清除：同一张卡片同时给出取消与清除，会使操作者误以为需再次取消。
  const b = bucketOf(t);
  if (b === "done" || b === "canceled" || b === "bad") return false;
  const s = String(t?.status || "");
  if (s === "running" || s === "starting" || s === "claimed" || s === "queued" || s === "open") return true;
  // 暂停任务可能已经过时，支持直接关闭，无需先唤醒。
  if (s === "paused") return true;
  if (s === "failed" || s === "missing" || s === "orphan" || s === "gone") return false;
  if (s === "exited") return !settled(t);
  return String(t?.doing || "") === "report";
}

function canPromote(t) {
  const s = String(t?.status || "");
  return s === "queued" || s === "open";
}

// 只有暂停任务能唤醒：其余状态没有暂停标记，调用后端会按 409 拒绝。
function canWake(t) {
  return String(t?.status || "") === "paused";
}

function wakeLabel() {
  return props.paused ? t("单步执行") : t("唤醒");
}

function wakeTip() {
  return props.paused
    ? t("全局调度仍暂停，仅允许当前派单进入调度；结束后不自动启动后续派单")
    : t("只解除该派单，转为待调度");
}

// 同一后端动作在排队行称“取消”、运行中行称“关闭”。
function closeWord(t) {
  return canPromote(t) ? tr("取消") : tr("关闭");
}

function closeTip(t) {
  return canPromote(t)
    ? tr("从队列撤下，监工不再派发")
    : tr("结束并停止重派，运行中进程先终止");
}

const promoting = ref("");

// 首次点击只进入确认状态：立即执行会让运行中的进程挂起、排队中的任务被越过。
function promoteTap(r) {
  promoting.value = promoting.value === r.t.id ? "" : r.t.id;
  closing.value = "";
  clearing.value = "";
  waking.value = "";
}

function promoteConfirm(r) {
  emit("promote", {id: r.t.dispatch || r.t.id, shard: r.t.shard || "", title: r.title});
  promoting.value = "";
}

/**
 * 立即执行的确认问话：等屏障的派单要说清排在几个任务之后。
 *
 * 这一类派单的前置是“其余任务全部结束”，插队等于越过这些任务，
 * 确认前必须让用户知道代价；普通排队中的派单维持原来的两次点击。
 */
function promoteAsk(t) {
  const n = Number(t?.stuck_barrier?.alive ?? 0);
  return n > 0 ? tr("当前任务单排在 {n} 个任务之后，确认要立即执行？", {n}) : "";
}

const waking = ref("");

// 唤醒需要两次点击确认：旧任务可能已经过时，确认后重新进入调度。
function wakeTap(r) {
  waking.value = waking.value === r.t.id ? "" : r.t.id;
  promoting.value = "";
  closing.value = "";
  clearing.value = "";
}

function wakeConfirm(r) {
  emit("wake", {id: r.t.dispatch || r.t.id, shard: r.t.shard || "", title: r.title});
  waking.value = "";
}

function closeTap(r) {
  closing.value = closing.value === r.t.id ? "" : r.t.id;
  promoting.value = "";
  clearing.value = "";
  waking.value = "";
}

function closeConfirm(r) {
  emit("close", {id: r.t.dispatch || r.t.id, shard: r.t.shard || "", title: r.title});
  closing.value = "";
}


// 清除只写标记让卡片离开列表，历史记录保留；异常分类先结束再打标记，运行中与排队不提供清除。
function canClearCard(t) {
  const b = bucketOf(t);
  return b === "done" || b === "canceled" || b === "bad";
}

const clearing = ref("");

function clearTip(t) {
  return bucketOf(t) === "bad"
    ? tr("结束并停止重派，记录保留")
    : tr("移出列表，记录保留");
}

function clearTap(r) {
  clearing.value = clearing.value === r.t.id ? "" : r.t.id;
  promoting.value = "";
  closing.value = "";
  waking.value = "";
}

function clearConfirm(r) {
  emit("clearCard", {key: r.t.id, dispatch: r.t.dispatch || r.t.id, title: r.title});
  clearing.value = "";
}


// 卡片悬停显示结局原因、上下文与消耗，以空格分隔；消耗值统一由 spendOf 计算。
function tipOf(t) {
  const parts = [];
  // 状态位只有一个词，失败与取消的缘由放在悬停提示里，不必翻到右侧面板即可查看。
  const why = String(t?.end_reason || "").trim();
  if (why) parts.push(tr("原因：{v}", {v: why}));
  const ctx = ctxOf(t);
  const sp = spendOf(t?.usage, {creditHost: creditHost.value}).text;
  parts.push(ctx ? tr("上下文 {v}", {v: ctx}) : tr("上下文：未上报"));
  // 积分制宿主无积分数据时整项省略。
  if (sp) parts.push(tr("消耗 {v}", {v: sp}));
  else if (!creditHost.value) parts.push(tr("消耗：未上报"));
  return parts.join(" ");
}


const hasSupervisor = computed(() => Boolean(props.capitalist && Object.keys(props.capitalist).length));

const supervisorView = computed(() => (hasSupervisor.value ? props.capitalist : localSupervisor.value));

/*
 * 宿主是否按积分计费：载荷带 `credit_unit` 即为积分制（未派发 worker 时服务端以账号额度单位填充）。
 * 积分制下无积分数据时不显示消耗，不回退为 token。
 */
const creditHost = computed(() => Boolean(String(supervisorView.value?.usage?.credit_unit ?? "").trim()));

const supervisorState = computed(() => {
  const s = supervisorView.value || {};
  if (!s.online) {
    return {state: s.status === "heartbeat-timeout" ? "timeout" : "stopped", ...supervisorBadge(s)};
  }
  return {state: "online", ...supervisorBadge(s)};
});

function supervisorBadge(s) {
  if (!s || !s.status) return {badge: "—", cls: ""};
  if (s.online) return {badge: "", cls: ""};
  if (s.status === "heartbeat-timeout") return {badge: tr("心跳超时"), cls: "bad"};
  return {badge: tr("已停"), cls: ""};
}

const supervisorMeta = computed(() => {
  const s = supervisorView.value || {};
  if (!s || !s.status) return "—";
  const alive = typeof s.running === "number" ? s.running : 0;
  const queued = typeof s.queued === "number" ? s.queued : 0;
  const review = typeof s.tasks?.review === "number" ? s.tasks.review : 0;
  const bits = [alive > 0 ? tr("运行中 {n}", {n: alive}) : tr("空闲")];
  if (queued > 0) bits.push(tr("排队 {n}", {n: queued}));
  // 待裁决数量单列：该状态不属于排队，卡片上写的是“待裁决”，计数需与卡片一致。
  if (review > 0) bits.push(tr("待裁决 {n}", {n: review}));
  const used = supervisorUsage.value;
  if (used) bits.push(tr("累计 {v}", {v: used}));
  if (!s.online) bits.push(tr("已停"));
  return bits.join(" ");
});

// 当前任务根的累计消耗：积分制宿主只报积分，无数据时留空（不回退为 token）。
const supervisorUsage = computed(() => totalUsageText(supervisorView.value?.usage));

const supervisorCtx = computed(() => {
  const c = supervisorView.value?.context;
  if (!c || typeof c.used !== "number") return "";
  const cap = typeof c.limit === "number" && c.limit > 0 ? c.limit : c.window;
  const lim = typeof cap === "number" && cap > 0 ? cap : 0;
  return fmtCtx(c.used, lim, c.over === true);
});

// 未读角标超过 99 时显示 99+，避免撑宽窄 tab。
function capNum(n) {
  const v = Number(n) || 0;
  return v > 99 ? "99+" : String(v);
}

const supervisorUnreadShown = computed(() => Math.max(0, Number(props.supervisorUnread) || 0));

/*
 * 监工行只认监工模型：显式选定值优先，其次取解析出的实际生效模型。
 * 不回落最近一次派单的模型：那是工作进程模型，与监工模型是两个不同的值，混用会使两处显示颠倒。
 */
const supervisorModel = computed(() => {
  const s = supervisorView.value || {};
  const raw =
    String(s.supervisor_model || "").trim() || String(s.supervisor_model_effective || "").trim();
  return raw ? modelOf(raw) : null;
});
const supervisorModelTip = computed(() => {
  const s = supervisorView.value || {};
  const explicit = String(s.supervisor_model || "").trim();
  if (explicit) return tr("监工模型：{m}", {m: explicit});
  const effective = String(s.supervisor_model_effective || "").trim();
  return effective ? tr("监工模型：{m}（宿主默认）", {m: effective}) : tr("宿主默认");
});


const FOLD_KEY = "cap.board.queue.folded";
const folded = ref(false);

function readFold() {
  folded.value = readStored(FOLD_KEY) === "1";
}

function saveFold() {
  writeStored(FOLD_KEY, folded.value ? "1" : "0");
}

watch(folded, saveFold);


const rowsEl = ref(null);
let savedScroll = 0;

watch(
  () => props.collapsed,
  (v, was) => {
    if (v) {
      savedScroll = rowsEl.value ? rowsEl.value.scrollTop : 0;
      return;
    }
    if (!was) return;
    // 等宽度过渡结束后再恢复滚动位置。
    setTimeout(() => {
      if (rowsEl.value) rowsEl.value.scrollTop = savedScroll;
    }, 260);
  },
);

// 按任务编号滚动定位并短暂高亮（1.2 秒后移除）；编号缺失、任务不在当前列表或整栏收起时静默返回。
function revealByNo(no) {
  /*
   * 入参可能是任务号（`2`），也可能是派单号 / 进程号（`2-3`、`2-P1`）；
      * 卡片按任务号定位，统一取第一段任务号，避免 `Number("2-3")` 得 NaN 后直接失效。
   */
  const want = Number(String(no ?? "").replace(/^#/, "").trim().split("-")[0]);
  if (!Number.isFinite(want) || want <= 0) return;
  const hit = rows.value.find((r) => Number(r.short) === want);
  if (!hit) return;
  const box = rowsEl.value;
  if (!box) return;
  const safe = String(hit.t.id).replace(/"/g, '\\"');
  const el = box.querySelector(`[data-tid="${safe}"]`);
  if (!el) return;
  el.scrollIntoView({block: "center", behavior: "smooth"});
  el.classList.add("flash");
  window.setTimeout(() => el.classList.remove("flash"), 1200);
}

defineExpose({revealByNo});


function onDocClick(e) {
  if (!menuOpen.value) return;
  if (fbox.value && !fbox.value.contains(e.target)) menuOpen.value = false;
}

function onDocKey(e) {
  if (e.key === "Escape") menuOpen.value = false;
}

function stopHydrate() {
  if (hydTimer) {
    clearInterval(hydTimer);
    hydTimer = 0;
  }
}

onMounted(() => {
  readFold();
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onDocKey);
  if (!hasSupervisor.value) {
    hydrate();
    hydTimer = setInterval(hydrate, 8000);
  }
});
watch(hasSupervisor, (v) => {
  if (v) stopHydrate();
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  document.removeEventListener("keydown", onDocKey);
  stopHydrate();
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

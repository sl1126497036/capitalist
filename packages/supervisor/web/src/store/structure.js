/**
 * 结构数据获取：会话列表、任务、指标、看板状态、待裁决申请，以及将这些数据串起来的整块刷新。
 *
 * 每个接口单独回退，一处失败不影响其余部分；会话列表先返回就先发送消息请求，
 * 不让右栏等待结构计算。代次标记在每次 await 之后复核，延迟到达的结果一律丢弃。
 */
import {t} from "../lib/i18n.js";

export function installStructure(store) {
  store.loadThreads = (thenMessages = false) => loadThreads(store, thenMessages);
  store.loadStructure = (thenMessages = false) => loadStructure(store, thenMessages);
  store.loadGuard = () => loadGuard(store);
  store.loadAsks = () => loadAsks(store);
  store.onGuardDecided = (verdict) => onGuardDecided(store, verdict);
  store.onAskDecided = (res) => onAskDecided(store, res);
  store.onAskDismissed = () => onAskDismissed(store);
  store.load = () => load(store);
}

async function loadThreads(store, thenMessages) {
  const my = store.epoch();
  const withRoot = store.root.value ? {root: store.root.value} : {};
  const thrRes = await store.safe(`./api/threads?${store.q({...withRoot, limit: 500})}`, {threads: []});
  if (my !== store.epoch()) return;
  store.threads.value = thrRes?.threads || [];
  store.threadCounts.value = thrRes?.counts || {};
  // 全局调度门状态随列表同一份响应更新，暂停/恢复蒙版以该状态追平目标态为准。
  store.threadGate.value = thrRes?.gate ?? null;
  store.threadTotal.value = Number(thrRes?.counts?.total ?? thrRes?.total ?? store.threads.value.length);
  store.ensureSel();
  if (thenMessages) store.firstMessages = store.loadMessages();
}

async function loadStructure(store, thenMessages) {
  const my = store.epoch();
  const withRoot = store.root.value ? {root: store.root.value} : {};
  // 先判定在线状态；离线时不请求列表与会话接口。
  const supervisorRes = await store.safe(`./api/supervisor?${store.q(withRoot)}`, {});
  if (my !== store.epoch()) return;
  store.capitalist.value = supervisorRes || {};
  store.capitalistLoaded.value = true;
  if (!supervisorRes?.online) return goOffline(store);
  const thrP = loadThreads(store, thenMessages);
  const [taskRes, metRes, ovRes, stRes] = await Promise.all([
    store.safe("./api/tasks", {tasks: []}),
    store.safe(`./api/metrics?${store.q(withRoot)}`, {}),
    // overview 失败只影响顶栏数据条，不影响结构。
    store.safe("./api/overview", null),
    store.safe(`./api/state?${store.q(withRoot)}`, null),
  ]);
  await thrP;
  if (my !== store.epoch()) return;
  store.tasks.value = taskRes?.tasks || [];
  adoptFirstRoot(store);
  store.metrics.value = metRes || {};
  store.overview.value = ovRes;
  store.boardState.value = stRes;
  store.pollTick();
  store.ensureSel();
}

/**
 * 离线时切到“未启动”态：任务、消息、指标、流式行清空；
 * 顶栏数据条（额度 / 内存）与调度无关，离线时仍继续刷新。
 */
async function goOffline(store) {
  store.threads.value = [];
  store.threadCounts.value = {};
  store.threadTotal.value = 0;
  store.tasks.value = [];
  store.messages.value = [];
  store.msgPending.value = false;
  store.liveOut.value = {};
  store.metrics.value = {};
  store.boardState.value = null;
  store.putNotice(null);
  store.overview.value = await store.safe("./api/overview", null);
}

// 任务根默认取第一项；确定后立即补发首份消息请求。没有任务根时移除加载指示。
function adoptFirstRoot(store) {
  if (!store.root.value && store.tasks.value.length) {
    store.root.value = store.tasks.value[0].root || "";
    store.loadMessages();
  }
  if (!store.root.value) store.msgPending.value = false;
}

// 获取等待用户裁决的权限申请。失败保留上一次结果，不将面板清空。
async function loadGuard(store) {
  try {
    const res = await store.getJson("./api/guard");
    store.guardQueue.value = Array.isArray(res?.escalated) ? res.escalated : [];
  } catch {
    // 轮询失败时沿用上一次队列：确认框不该因一次请求失败而短暂消失、输入区反复解锁。
  }
}

/**
 * 获取待用户裁决的问题。失败保留上一次结果：弹窗不该因一次请求失败消失。
 */
async function loadAsks(store) {
  try {
    const res = await store.getJson("./api/asks");
    store.askQueue.value = Array.isArray(res?.asks) ? res.asks : [];
  } catch {
    // 沿用上一次队列。
  }
}

/**
 * 授权确认框提交成功后由面板回调。
 *
 * 请求与失败提示均在组件内完成（失败时在弹窗内修改），本层只刷新队列并给出顶部提示：
 * 裁决写进申请记录后，对应申请应当立刻从队列消失，输入区随之恢复。
 */
async function onGuardDecided(store, verdict) {
  await store.loadGuard();
  store.setNotice({text: verdict === "allow" ? t("本次已允许") : t("已拒绝"), bad: false});
}

/**
 * 问题裁决提交成功后的回调：重新获取问题队列，并提示答复是否恢复了执行。
 */
async function onAskDecided(store, res) {
  // 同时刷新会话行：问题关闭后到答复落地前，界面要显示“正在续接”，不能回跳成普通暂停。
  await Promise.all([store.loadAsks(), store.loadThreads()]);
  const text = res?.resumed
    ? t("已答复，派单 {id} 恢复执行", {id: res.resumed})
    : res?.pending
      ? t("答复已提交，正在恢复执行")
      : t("已答复");
  store.setNotice({text, bad: false});
}

/**
 * 用户点击“不再提醒”后刷新问题队列，并显示关闭成功提示。
 * 关闭事件由服务端写入记录，界面只负责刷新和回执。
 */
async function onAskDismissed(store) {
  await store.loadAsks();
  store.setNotice({text: t("已关闭该问题，不再提醒"), bad: false});
}

async function load(store) {
  const my = store.epoch();
  try {
    await store.loadStructure(true);
    await store.firstMessages;
    // 权限裁决与待裁决问题并行获取，失败不影响主视图。
    void store.loadGuard();
    void store.loadAsks();
    store.pruneEchoes();
    if (store.errKind.value === "request") {
      store.err.value = "";
      store.errKind.value = "";
    }
  } catch (e) {
    store.errKind.value = "request";
    store.err.value = t("请求失败 {m}", {m: e instanceof Error ? e.message : String(e)});
  } finally {
    // 加载态由切换栏位开启、由本层结束；请求更新代次后不结束，避免提前关闭新一栏的加载态。
    if (my === store.epoch()) store.loading.value = false;
  }
}

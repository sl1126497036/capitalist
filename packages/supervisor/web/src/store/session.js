/**
 * 结构通道：任务根、监工状态、指标、会话列表、待裁决申请，以及当前选中项。
 *
 * 结构按周期轮询、各接口单独处理失败；消息由另一条通道（store/messages.js）负责，
 * 本模块仅在切换选中项、离线、清空等结构性事件上通知其重置缓冲。
 */
import {computed, ref, watch} from "vue";
import {t} from "../lib/i18n.js";
import {deliveryOf} from "../lib/statusParts.js";
import {dispatchOf} from "../lib/thread.js";

export function installSession(store) {
  installRootState(store);
  installSelection(store);
  installPauseSync(store);
  installDerived(store);
}

// 任务根与监工状态的持有者：暂停态先本地显示，接口值追平后交还服务端。
function installRootState(store) {
  store.tasks = ref([]);
  store.root = ref("");
  store.capitalist = ref({});
  // 首帧未获取到 /api/supervisor 前按连接中处理。
  store.capitalistLoaded = ref(false);
  store.metrics = ref({});
  store.boardState = ref(null);
  store.overview = ref(null);
  store.guardQueue = ref([]);
  // 待用户裁决的问题，含选项与所属派单；与权限申请分开，两者来源不同、提交接口也不同。
  store.askQueue = ref([]);

  // 服务端缓存使暂停或恢复成功后立即重新拉取仍可能返回旧值：指令成功时先本地显示目标态，接口值追平后交还服务端。
  store.pauseOverride = ref(null);
  let pauseTimer = 0;
  store.pausedView = computed(() =>
    store.pauseOverride.value === null ? Boolean(store.metrics.value?.paused) : store.pauseOverride.value,
  );
  store.applyPause = (v) => {
    const want = Boolean(v);
    clearTimeout(pauseTimer);
    store.pauseOverride.value = Boolean(store.metrics.value?.paused) === want ? null : want;
    if (store.pauseOverride.value !== null) {
      pauseTimer = window.setTimeout(() => {
        store.pauseOverride.value = null;
      }, 12000);
    }
    // 列表行状态受接口缓存影响会晚于指令返回，蒙版等到 threads 的门状态追平再撤。
    store.beginPauseSync(want);
    store.load();
  };
  watch(
    () => Boolean(store.metrics.value?.paused),
    (v) => {
      if (store.pauseOverride.value !== null && v === store.pauseOverride.value) {
        clearTimeout(pauseTimer);
        store.pauseOverride.value = null;
      }
    },
  );

  // 当前宿主：获取监工记录里的 worker_host 与注册表标签；缺失时返回空字符串，顶栏不显示空白占位。
  store.boardHost = computed(() => String(store.metrics.value?.supervisor?.worker_host ?? "").trim());
  store.boardHostLabel = computed(() => String(store.metrics.value?.supervisor?.worker_host_label ?? "").trim());
}

// 选中项：默认监工面板；会话内的选择在切换任务根时按 viewByRoot 保留。
function installSelection(store) {
  store.threads = ref([]);
  // /api/threads 的 counts：左栏筛选与任务分组的数据源。
  store.threadCounts = ref({});
  store.threadTotal = ref(0);
  // /api/threads 顶层的全局调度门状态 {paused, at}，由 loadThreads 随列表一起更新。
  store.threadGate = ref(null);
  store.sel = ref("capitalist");
  let autoPicked = false;
  store.viewByRoot = new Map();

  store.ensureSel = () => {
    if (autoPicked) return;
    autoPicked = true;
    const id = store.sel.value;
    if (id !== "capitalist" && !store.threads.value.some((t) => t.id === id)) store.sel.value = "capitalist";
  };

  // 切换任务根：更新代次、清空右栏、恢复该任务根上次的选中项，再整块重新拉取。
  store.pickRoot = (r) => {
    if (r === store.root.value) return;
    store.viewByRoot.set(store.root.value, store.sel.value);
    store.nextEpoch();
    store.root.value = r;
    // 切换任务根后历史时间窗回到默认 24 小时，不沿用上一根手动展开的时间窗。
    store.resetSupervisorWindow();
    store.msgDropBuffers();
    autoPicked = true;
    store.sel.value = store.viewByRoot.get(r) || "capitalist";
    store.putNotice(null);
    store.loading.value = true;
    store.load();
  };

  store.pickThread = (id) => {
    if (id === store.sel.value) return;
    store.nextEpoch();
    store.sel.value = id;
    store.msgDropBuffers();
    store.putNotice(null);
    store.loading.value = true;
    store.load();
  };

  store.pickSupervisor = () => {
    if (store.sel.value === "capitalist") return;
    store.nextEpoch();
    store.sel.value = "capitalist";
    store.msgDropBuffers();
    store.putNotice(null);
    store.loading.value = true;
    // 进入监工会话时未读立即清零，不等待下一轮轮询。
    store.markSupervisorSeen(store.supervisorTotal.value);
    store.load();
  };
}

/**
 * 暂停/恢复后左栏列表的同步蒙版状态。
 *
 * 指令成功只代表门闩已落盘，`/api/threads` 还有服务端缓存与轮询间隔，列表行可能短暂停在旧文案。
 * 蒙版不按请求返回关闭，而是等列表响应中的 `gate.paused` 等于本次目标态；超时、切换任务根时兜底撤除，
 * 避免缓存异常或切走任务后蒙版一直停留。连续点击暂停/恢复时以最后一次目标为准，旧响应不会提前关闭。
 */
function installPauseSync(store) {
  // 可见蒙版："pause" | "resume" | null。逻辑等待目标另存，短时间追平时不渲染蒙版，避免一闪而过。
  store.pauseSync = ref(null);
  let pendingWant = null;
  let showTimer = 0;
  let syncTimer = 0;
  // 超过此时长仍未追平才显示蒙版；正常一次刷新内完成时界面不被遮挡。
  const SHOW_DELAY_MS = 250;
  const SYNC_WAIT_MS = 12_000;

  const clearTimers = () => {
    if (showTimer) {
      window.clearTimeout(showTimer);
      showTimer = 0;
    }
    if (syncTimer) {
      window.clearTimeout(syncTimer);
      syncTimer = 0;
    }
  };

  store.cancelPauseSync = () => {
    pendingWant = null;
    clearTimers();
    store.pauseSync.value = null;
  };

  store.beginPauseSync = (wantPaused) => {
    clearTimers();
    pendingWant = wantPaused;
    showTimer = window.setTimeout(() => {
      store.pauseSync.value = wantPaused ? "pause" : "resume";
    }, SHOW_DELAY_MS);
    syncTimer = window.setTimeout(() => {
      // 超时后撤除蒙版并提示：轮询最终会让列表一致，不能因一次缓存异常长时间遮挡操作。
      if (pendingWant === null) return;
      store.cancelPauseSync();
      store.setNotice?.({text: t("调度状态同步较慢，列表稍后自动刷新"), bad: false});
    }, SYNC_WAIT_MS);
  };

  watch(
    () => store.threadGate.value,
    (gate) => {
      if (pendingWant === null || !gate || typeof gate.paused !== "boolean") return;
      if (gate.paused === pendingWant) store.cancelPauseSync();
    },
  );

  // 切换任务根后旧根的门状态不能用于关闭新根的蒙版；直接撤除，新根按自身数据展示。
  watch(() => store.root.value, () => store.cancelPauseSync());
}

// 由结构与消息派生给模板的只读视图。
function installDerived(store) {
  store.curThread = computed(() => store.threads.value.find((t) => t.id === store.sel.value) || null);
  store.isSupervisor = computed(() => store.sel.value === "capitalist");
  store.alive = computed(() => ["running", "starting"].includes(String(store.curThread.value?.status || "")));

  // /api/state 的 dispatch.action 已截断，完整派单正文取自会话里当前派单的 dispatch 消息，消息未到时才回退到快照。
  // 同一会话可能包含多条派单卡（重派后新旧派单共用会话），取当前派单对应的消息；
  // 旧实现取第一条派单消息，可能把上一轮正文当作当前轮正文。
  store.orderAction = computed(() => {
    const t = store.curThread.value;
    if (!t) return "";
    const cards = store.messages.value.filter((m) => m?.kind === "dispatch" && String(m?.text || "").trim());
    const full = cards.find((m) => String(m?.id) === String(t.dispatch || "")) || cards[cards.length - 1];
    return String(full?.text || dispatchOf(t, store.boardState.value?.dispatches)?.action || t.action || "");
  });

  /*
   * 验收面板的取材：判据原文与尚未给出结论的插话，均由服务端随派单卡下发。
   * 不从派单正文正则解析编号条目，也不读 `/api/state` 的检查项：两处规则已不存在。
   * 同一会话可能带多条派单卡（重派后新旧同会话），取会话当前的派单，缺字段时退到最新一条。
   */
  store.orderPanel = computed(() => {
    const t = store.curThread.value;
    if (!t) return {acceptance: "", directives: []};
    const cards = store.messages.value.filter((m) => m?.kind === "dispatch");
    const card = cards.find((m) => String(m?.id) === String(t.dispatch || "")) || cards[cards.length - 1];
    return {
      acceptance: String(card?.acceptance || ""),
      directives: Array.isArray(card?.open_directives) ? card.open_directives : [],
    };
  });

  // 生成中：会话存活且最近动作在 20 秒内，与活动条同一规则。
  store.typing = computed(() => {
    if (!store.alive.value) return false;
    const list = store.messages.value;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const idle = list[i]?.idle_sec;
      if (typeof idle === "number") return idle < 20;
    }
    return true;
  });

  /*
   * 有待裁决的申请时输入框不可用：工作进程暂停在该操作上等待结论，此时发消息既不会被接收，
   * 也会被误认为已更换话题。裁决完成即恢复。
   */
  store.readonly = computed(() => store.guardQueue.value.length > 0);

  // 状态行只统计服务端给出的运行中进程数（包括即将启动与已领取的），不受筛选与搜索影响。
  store.runningCount = computed(() => Number(store.threadCounts.value?.running || 0));

  /*
   * 离线原因：lost 心跳失联 / ended 上一轮已结束 / never 未启动。
   * 服务端将所有非 running 归类为 status:"stopped"，只能依据 last_status 区分后两种。
   */
  store.offlineKind = computed(() => {
    const s = store.capitalist.value || {};
    if (String(s.status || "") === "heartbeat-timeout") return "lost";
    const last = String(s.last_status || "");
    if (last === "done" || last === "exited" || last === "finished") return "ended";
    return "never";
  });

  store.offlineView = computed(() => offlineViewOf(store.capitalist.value || {}, store.conn.value, store.offlineKind.value));
}

// 离线态提示按状态组织；看板连接失败时单独提示数据可能过期。
function offlineViewOf(s, conn, kind) {
  if (conn === "fail") return {title: t("看板连接失败"), desc: t("接口未响应，页面数据可能已过期。")};
  if (kind === "lost") {
    return {
      title: t("监工心跳失联"),
      desc: t("心跳已 {n} 秒未更新，进程可能已退出。重新启动监工后可继续。", {n: Number(s.heartbeat_age_sec || 0)}),
    };
  }
  if (kind === "ended") return {title: t("上一轮已结束"), desc: t("上一轮任务已结束。继续任务需重新启动监工。")};
  return {title: t("监工未启动"), desc: t("派单与查看消息需先启动监工。")};
}

/**
 * 消息通道：会话缓冲、实时末条、本地回显、监工未读水位。
 *
 * 获取数据有两条路径：任务会话按 since 游标追加，监工流按时间窗整段合并。游标只在
 * “服务端结果可信”时前进；截断、失败、跳号、换会话均回退到全量校正，宁可多取一次，也不遗漏任何一段。
 */
import {computed, ref} from "vue";
import {t} from "../lib/i18n.js";
import {deliveryOf} from "../lib/statusParts.js";
import {mergeMessages} from "../lib/chatMerge.js";
import {
  ECHO_TTL,
  pruneEchoes as pruneEchoList,
  pushEcho as appendEcho,
  shownMessages as mergeEchoes
} from "../lib/echoes.js";
import {readStored, writeStored} from "../platform/storage.js";

// 插话在此时限内仍未送达，获取数据时继续执行全量校正；超过时限按旧消息处理，避免每轮全量取数。
const STALE_INTERJECT_MS = 10 * 60 * 1000;
// 监工流默认只取最近 24 小时；每点一次“展开更早”，时间窗再向前扩大 24 小时。
const SUPERVISOR_DEFAULT_HOURS = 24;
const SUPERVISOR_OLDER_STEP_HOURS = 24;
// 监工流没有 unread 字段，前端按事件总数记录水位、以差值计算未读；总数因时间窗滑出而变小时同步下调水位，不显示负数。
const CAPITALIST_SEEN_KEY = "cap.board.capitalist.seen";

export function installMessages(store) {
  store.messages = ref([]);
  store.msgTotal = ref(0);
  store.msgTruncated = ref(false);
  // 监工流时间窗之外、且仍属于当前会话代的事件存在时置真；值为真时顶部显示“展开更早”按钮。
  store.msgHasOlder = ref(false);
  // 当前缓冲获取到第一份结果前只显示加载指示，避免刷新时先闪现空态；请求失败不清空为空态，改用失败提示。
  store.msgPending = ref(true);
  // 监工流当前时间窗（小时）：默认 24，展开更早时按步长向前扩大，收起时恢复默认。
  store.supervisorHours = ref(SUPERVISOR_DEFAULT_HOURS);
  // 已在默认窗之外向前展开过，用于控制“收起旧记录”按钮；是否还能继续展开由 msgHasOlder 决定。
  store.supervisorOlderExpanded = computed(() => store.supervisorHours.value > SUPERVISOR_DEFAULT_HOURS);
  // 对话流式正文的回显：键为会话键，由 chat.js 按累计正文写入，消息落地后退出显示。
  store.liveOut = ref({});
  // /stream 推来的末条消息（{id, message}）：打字机据此续打，不进缓冲。
  store.tailMsg = ref(null);

  installCursors(store);
  installEchoes(store);
  installSupervisorUnread(store);
  store.loadMessages = () => loadMessages(store);
  store.rebuildMessages = () => {
    // 清空代次键，下一次取数按全量重建；同时清屏，避免旧内容停留至请求返回。
    store.msgKey = "";
    store.msgSince = 0;
    store.msgForceFull = true;
    store.msgReset();
    void store.loadMessages();
  };
  // 每点一次“展开更早”，时间窗向前扩大一个 24 小时区间并整窗重拉；
  // 窗口外是否仍有当前会话代的记录由服务端判定，前端不按条数或时间自行推断。
  store.loadOlder = () => {
    store.supervisorHours.value += SUPERVISOR_OLDER_STEP_HOURS;
    store.msgSince = 0;
    store.msgForceFull = true;
    store.loadMessages();
  };
  // 收起额外展开的旧记录：时间窗恢复默认区间后整窗重拉，不做本地裁剪，避免与服务端结果不一致。
  store.collapseOlder = () => {
    if (store.supervisorHours.value === SUPERVISOR_DEFAULT_HOURS) return;
    store.supervisorHours.value = SUPERVISOR_DEFAULT_HOURS;
    store.msgSince = 0;
    store.msgForceFull = true;
    store.loadMessages();
  };
}

// 游标与代次键：换会话、失败、截断、跳号均需要将这些键清零。
function installCursors(store) {
  store.msgSince = 0;
  store.msgKey = "";
  // 每 5 轮结构刷新触发一次消息全窗口校正。
  store.msgPollSeq = 0;
  store.msgForceFull = false;
  store.firstMessages = Promise.resolve();

  // 换会话即整体替换缓冲：消息流按会话隔离，保留其他会话的消息会混入当前窗口。
  store.msgReset = () => {
    store.messages.value = [];
    store.msgTotal.value = 0;
    store.msgTruncated.value = false;
    store.msgHasOlder.value = false;
    store.msgPending.value = true;
    store.tailMsg.value = null;
  };
  // 仅清空内容、不改变加载状态：切换栏位后随即会重新取数。
  store.msgDropBuffers = () => {
    store.messages.value = [];
    store.msgTotal.value = 0;
    store.msgTruncated.value = false;
  };
  // 结构轮询的收尾：每 5 轮补一次全窗口校正。
  store.pollTick = () => {
    store.msgPollSeq += 1;
    if (store.msgPollSeq % 5 === 0) store.msgForceFull = true;
  };
}

// 本地回显：发送后立刻显示，服务端保存后按同文与时间认领（规则见 lib/echoes.js）。
function installEchoes(store) {
  store.echoes = ref([]);
  let echoSeq = 0;

  store.pushEcho = (thread, text, attachments, skills, extra = {}) => {
    echoSeq += 1;
    const item = {
      id: `L-${Date.now().toString(36)}-${echoSeq}`,
      at: new Date().toISOString(),
      thread,
      text,
      attachments,
      skills,
      // 监工消息在服务端编号返回前也允许撤回：撤回按“尚未派单”处理，编号经 accepted 帧补齐。
      ...(extra.revocable ? {revocable: true, revoke_scope: extra.revoke_scope || "pending"} : {})
    };
    const next = appendEcho(store.echoes.value, item);
    store.echoes.value = next;
    // appendEcho 会复制成新对象，返回入列后的最后一条，调用方才能直接改到响应式回声。
    return next[next.length - 1];
  };
  store.pruneEchoes = () => {
    store.echoes.value = pruneEchoList(store.echoes.value, Date.now(), ECHO_TTL);
  };
  store.shownMessages = computed(() => mergeEchoes(store.messages.value, store.echoes.value, store.sel.value));
}

// 监工未读：总数来自服务端，水位记录在本地。
function installSupervisorUnread(store) {
  store.supervisorTotal = ref(0);
  store.supervisorSeen = ref(Number(readStored(CAPITALIST_SEEN_KEY) || 0) || 0);
  store.supervisorUnread = computed(() => Math.max(0, store.supervisorTotal.value - store.supervisorSeen.value));

  store.markSupervisorSeen = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return;
    const changed = v !== store.supervisorSeen.value;
    store.supervisorTotal.value = v;
    store.supervisorSeen.value = v;
    if (changed) writeStored(CAPITALIST_SEEN_KEY, v);
  };

  // 不在监工会话时每 10 秒获取一条事件以读取 total；首次取值只作基线，总数变小时下调水位。
  store.peekSupervisorTotal = async () => {
    if (store.isSupervisor.value || !store.root.value || store.pageHidden) return;
    const d = await store.safe(`./api/capitalist-events?${store.q({root: store.root.value, limit: 1})}`, null);
    const n = Number(d?.total);
    if (!Number.isFinite(n)) return;
    if (!store.supervisorSeen.value || n < store.supervisorSeen.value) {
      store.supervisorSeen.value = n;
      writeStored(CAPITALIST_SEEN_KEY, n);
    }
    store.supervisorTotal.value = n;
  };
}

// 消息请求失败时显示全局“请求失败”提示。
function failRequest(store, error) {
  store.errKind.value = "request";
  store.err.value = t("请求失败 {m}", {m: error});
}

// 消息请求成功后清除“请求失败”类异常条，脚本异常保留。
function okRequest(store) {
  if (store.errKind.value !== "request") return;
  store.err.value = "";
  store.errKind.value = "";
}

async function loadMessages(store) {
  /*
      * 调度进程未运行时不请求会话。SSE 与 400ms 抖动刷新仍会触发本模块，
   * 离线后忽略延迟到达的历史响应。
   */
  if (!store.capitalist.value?.online) {
    store.messages.value = [];
    store.msgPending.value = false;
    return;
  }
  // 实时通道按会话定位：换会话要重建连接，连接目标没变时这一步直接返回。
  store.syncStream?.();
  const my = store.epoch();
  const key = `${store.root.value}|${store.sel.value}`;
  if (key !== store.msgKey) {
    store.msgKey = key;
    store.msgSince = 0;
    store.msgForceFull = true;
    store.msgReset();
  }
  if (store.isSupervisor.value) return loadSupervisorStream(store, my, key);
  return loadThreadMessages(store, my, key);
}

// 监工流：无 since 游标，按 supervisorHours 时间窗做全窗口合并；hours=0 表示不限。
async function loadSupervisorStream(store, my, key) {
  if (!store.root.value) {
    store.messages.value = [];
    return;
  }
  const withRoot = {root: store.root.value};
  const res = await store.tryJson(`./api/capitalist-events?${store.q({
    ...withRoot,
    limit: 400,
    hours: store.supervisorHours.value
  })}`);
  // 返回时若已切换会话，结果属于上一栏，不写入缓冲。
  if (my !== store.epoch() || key !== store.msgKey) return;
  if (!res.ok) {
    store.msgPending.value = false;
    failRequest(store, res.error);
    return;
  }
  okRequest(store);
  store.msgPending.value = false;
  const d = res.data;
  const list = d?.messages || [];
  const total = Number(d?.total || list.length);
  store.messages.value = mergeMessages(store.messages.value, list);
  store.msgTotal.value = total;
  store.msgTruncated.value = false;
  // 窗口之外是否还有事件由服务端判定，前端不依据条数推断。
  store.msgHasOlder.value = Boolean(d?.has_older);
  // 查看监工会话时水位更新到最新，未读清零。
  store.markSupervisorSeen(total);
}

// 任务会话：按 since 游标追加，必要时全量校正。
async function loadThreadMessages(store, my, key) {
  const t = store.curThread.value;
  if (!t) {
    // 选中进程未出现在返回窗口时保留右栏内容，不清空。
    if (!store.threads.value.length) store.messages.value = [];
    // 未选中进程时按已有结果移除加载指示，不停留在加载中。
    store.msgPending.value = false;
    return;
  }
  const full = forceFullOf(store);
  store.msgForceFull = false;
  const res = await store.tryJson(threadUrl(store, t, full));
  if (my !== store.epoch() || key !== store.msgKey) return;
  if (!res.ok) {
    // 请求失败改用失败提示；游标作废，下次改用全量取数补齐缺口。
    store.msgPending.value = false;
    store.msgSince = 0;
    failRequest(store, res.error);
    return;
  }
  okRequest(store);
  store.msgPending.value = false;
  const d = res.data;
  store.messages.value = mergeMessages(store.messages.value, d.messages || []);
  store.msgTotal.value = Number(d.total || store.messages.value.length);
  store.msgTruncated.value = Boolean(d.truncated);
  // 响应被截断说明服务端窗口已滑动移出，游标失效，回退到全量取数。
  if (d.truncated) store.msgSince = 0;
  else if (typeof d.next_since === "number") store.msgSince = d.next_since;
}

/**
 * 需要全量取数的三种情形：游标为空、上一轮标记需要校正、
 * 近期插话仍处于待送达状态（送达状态只有全量取数才携带每条消息的最新值）。
 */
function forceFullOf(store) {
  if (store.msgForceFull || !store.msgSince) return true;
  return store.messages.value.some((m) => {
    if (m?.role !== "user" || m?.kind !== "say" || deliveryOf(m) !== "pending") return false;
    const at = Date.parse(String(m.at || ""));
    return Number.isFinite(at) && Date.now() - at < STALE_INTERJECT_MS;
  });
}

function threadUrl(store, t, full) {
  const withRoot = store.root.value ? {root: store.root.value} : {};
  const since = full ? {} : {since: store.msgSince};
  return `./api/thread?${store.q({...withRoot, id: t.id, shard: t.shard || "", limit: 300, ...since})}`;
}

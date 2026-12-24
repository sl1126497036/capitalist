/**
 * 卡片动作：取消、清除、置顶、唤醒、按筛选清空、新建会话、交还监工。
 *
 * 全部经由同一条路径执行，顺序固定：显示蒙版 → 发送请求 → 刷新列表 → 显示提示 → 关闭蒙版。
 */
import {ref} from "vue";
import {t} from "../lib/i18n.js";

// 操作蒙版至少停留此时长，避免请求过快时蒙版一闪而过。
const BUSY_MIN_MS = 320;

export function installCards(store) {
  /*
   * 所有卡片动作共用一个忙碌标记：取消、清除、置顶、唤醒均会修改队列，
   * 服务端响应与列表刷新不会同时完成。请求期间显示蒙版，用户由此得知动作已被接受。
   */
  store.cardBusy = ref("");

  /*
   * 整页阻塞蒙版：给不在任何卡片上的动作（新建会话）用。卡片动作有 `cardBusy` 定位到那一行，
   * 新建会话改的是全局会话，没有对应卡片，若不铺一层蒙版，用户点完只有长时间无反应。
   */
  store.globalBusy = ref(false);

  // 整页蒙版的副标题：由调用动作的模块传入；未传入时使用新建会话的默认说明。
  store.busyNote = ref("");

  /**
   * 看板动作的统一执行路径。
   *
   * @param key    显示蒙版的卡片键；空串表示不显示卡片蒙版
   * @param action 接口动作名
   * @param body   除 action 外的请求字段
   * @param toast  true 时经页顶浮层显示，false 时经页面提示条显示
   * @param mask   true 时铺整页蒙版，用于没有对应卡片的动作
   * @param maskNote 整页蒙版的副标题；空串表示使用默认文案
   * @param text   (data, ok) => 提示文案；返回空串则不显示
   * @param after  列表刷新之后、显示提示之前执行的收尾（如切回监工消息流）
   */
  store.applyAction = async ({key = "", action, body = {}, toast = false, mask = false, maskNote = "", text, after}) => {
    if (store.cardBusy.value || store.globalBusy.value) return null;
    const startedAt = Date.now();
    if (key) store.cardBusy.value = key;
    if (mask) {
      store.globalBusy.value = true;
      store.busyNote.value = maskNote;
    }
    try {
      const r = await store.postJson("./api/command", {action, ...body});
      // 先刷新列表再显示提示：若提示先出现，用户会在“卡片尚未变化”的画面上看到结果。
      await store.load();
      if (after) after(r);
      const msg = String(text?.(r.data, r.ok) ?? "");
      if (msg) {
        if (toast) store.showToast(msg, !r.ok);
        else store.setNotice({text: msg, bad: !r.ok});
      }
      return r;
    } finally {
      /* 蒙版至少停留 {@link BUSY_MIN_MS}：请求过快以致无法看出变化时，一闪而过的蒙版反而像故障。 */
      if (key || mask) await holdBusy(startedAt);
      store.cardBusy.value = "";
      store.globalBusy.value = false;
      store.busyNote.value = "";
    }
  };

  store.onCloseTask = ({id, shard, title}) => onCloseTask(store, {id, shard, title});
  store.onDoneTask = ({id, shard, title}) => onDoneTask(store, {id, shard, title});
  store.onPromoteTask = ({id, shard, title}) => onPromoteTask(store, {id, shard, title});
  store.onWakeTask = ({id, shard, title}) => onWakeTask(store, {id, shard, title});
  store.onClearThreads = (bucket) => onClearThreads(store, bucket);
  store.onNewSession = (opts) => onNewSession(store, opts);
  store.onRevokeMsg = ({id}) => onRevokeMsg(store, {id});
  store.onClearCard = ({key}) => onClearCard(store, key);
}

function holdBusy(startedAt) {
  const left = BUSY_MIN_MS - (Date.now() - startedAt);
  return left > 0 ? new Promise((r) => setTimeout(r, left)) : Promise.resolve();
}

// 取消任务：后端将派单置为 canceled（运行中的先结束再 SIGTERM，排队中的直接移除），操作人记为用户。
function onCloseTask(store, {id, shard}) {
  if (!id) return null;
  return store.applyAction({
    key: id,
    action: "cancel",
    // key 仅用于卡片忙碌状态，请求体必须携带 id：后端按 body.id 查找会话。
    body: {id, shard: shard || ""},
    // 取消与清除的结果经页面级浮层显示，不进入会话流，避免被监工视为用户消息读入。
    toast: true,
    text: (d, ok) =>
      ok
        ? d.effective || `${t("已取消")} ${d.dispatch || id} ${t("监工不再重新派单")}`
        : `${t("取消失败")} ${d.error || d.reason || t("未知原因")}`,
    after: () => {
      // 关闭当前选中的会话时回到监工消息流。
      if (store.sel.value && (store.sel.value === id || store.curThread.value?.dispatch === id)) store.pickSupervisor();
    },
  });
}

// 手动完成：用户判定派单已完成，派单直接进入完成状态，操作人记为用户。
function onDoneTask(store, {id, shard}) {
  if (!id) return null;
  return store.applyAction({
    key: id,
    action: "confirm-dispatch",
    body: {id, shard: shard || ""},
    toast: true,
    text: (d, ok) =>
      ok
        ? `${t("已完成")} ${d.dispatch || id}`
        : `${t("完成失败")} ${d.error || d.reason || t("未知原因")}`,
  });
}

/*
 * 撤回一条已发出的指令：未派发的由服务端即时结案，已创建的派单在服务端作废（原因“用户撤回”）。
 * 结果只经浮层提示，不回写消息正文——历史消息要保留原文，撤回语义由尾标表达。
 */
function onRevokeMsg(store, {id}) {
  if (!id) return null;
  return store.applyAction({
    action: "revoke",
    body: {id},
    toast: true,
    text: (d, ok) =>
      ok
        ? d.detail || t("已撤回")
        : `${t("撤回失败")} ${d.error || d.reason || t("未知原因")}`,
  });
}

// 置顶：确认框在 QueuePane，本模块只发送指令并按结果提示；提示内容取自后端返回的 preempt 与越单数，前端不做判定。
function onPromoteTask(store, {id, shard, title}) {
  if (!id) return null;
  return store.applyAction({
    key: id,
    action: "promote",
    body: {id, shard: shard || ""},
    text: (d, ok) =>
      ok
        ? d.effective || d.detail || `${t("已置顶")} ${title || d.dispatch || id}`
        : `${t("插队失败")} ${d.error || d.reason || t("未知原因")}`,
  });
}

// 唤醒：提示由服务端返回，说明只解除这一个任务、全局暂停仍然生效。
function onWakeTask(store, {id, shard, title}) {
  if (!id) return null;
  return store.applyAction({
    key: id,
    action: "wake",
    body: {id, shard: shard || ""},
    text: (d, ok) =>
      ok
        ? d.effective || d.detail || `${t("已唤醒")} ${title || d.dispatch || id}`
        : `${t("唤醒失败")} ${d.error || d.reason || t("未知原因")}`,
  });
}

/*
 * bucket 取自界面的筛选名（all / run / queue / paused / bad / done / canceled）：
 * 后端按同一筛选查询会话，只归档这些会话引用的派单任务与进程记录。
 */
function onClearThreads(store, bucket) {
  return store.applyAction({
    action: "clear-threads",
    body: {bucket: String(bucket || "all")},
    toast: true,
    text: (d, ok) => (ok ? d.effective || t("已清空") : `${t("清空失败")} ${d.error || d.reason || t("未知原因")}`),
    // 派单记录已归档：派单卡要从监工消息流中退出显示，对话本身由后端保留，因此重建消息缓冲而非清空记录。
    after: () => store.rebuildMessages(),
  });
}

// 新建会话只更换监工与派单任务的会话，不改动任务卡和任务记录；随后重建整个消息缓冲。
// 勾选“重建任务根”时，改为归档旧根并由服务端重启监工；新根按默认状态生成，重启期间由全屏蒙版展示进度。
// 会话换代需要逐条折叠上一代消息，耗时可达数秒；没有对应卡片展示忙碌状态，因此使用整页蒙版。
function onNewSession(store, opts) {
  const rebuild = Boolean(opts?.rebuild);
  return store.applyAction({
    action: "new-session",
    body: rebuild ? {rebuild: true, stamp: String(opts?.stamp || "")} : {},
    toast: true,
    mask: true,
    maskNote: rebuild ? t("正在重建任务根，完成后自动恢复。") : "",
    text: (d, ok) => {
      if (!ok) return `${t(rebuild ? "重建失败" : "新建失败")} ${d.error || t("未知原因")}`;
      if (d.effective) return d.effective;
      return rebuild ? t("已开始重建任务根") : t("已新建监工会话");
    },
    after: () => {
      if (!rebuild) return store.rebuildMessages();
      // 监工即将退出，显示重启蒙版并说明“界面暂停、完成后自动恢复”，避免界面直接进入离线状态。
      window.dispatchEvent(new CustomEvent("capitalist:restarting"));
      return store.rebuildMessages();
    },
  });
}

// 清除单张卡片：后端先结束对应任务（异常任务）再写入标记，不删除记录；结果只经页顶浮层显示。
function onClearCard(store, key) {
  if (!key) return null;
  return store.applyAction({
    key,
    action: "clear-thread",
    body: {key},
    toast: true,
    text: (d, ok) => (ok ? d.effective || t("已清除该任务卡") : `${t("清除失败")} ${d.error || d.reason || t("未知原因")}`),
    after: () => {
      if (store.sel.value === key) store.pickSupervisor();
    },
  });
}

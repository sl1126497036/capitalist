/**
 * 看板 store 的唯一入口。
 *
 * 各层仅经 `store` 访问彼此的状态与方法，不互相 import：分层顺序即依赖顺序，
 * `install*` 仅负责挂载，不在装载期读取其他层的值（模板里的 computed 均是懒求值）。
 *
 * 层与职责：
 *   api       查询串、读取失败回退、写操作返回结构、请求代次更新
 *   chrome    错误条、页面级提示、浮层、标签页标题、异常处理、重启蒙版、复制命令
 *   session   任务根、监工状态、指标、会话列表、待裁决申请、选中项与派生视图
 *   messages  会话缓冲、逐字缓冲、本地回显、监工未读水位
 *   structure 结构数据获取（会话/任务/指标/状态/申请）与整块刷新
 *   stream    /stream 信号、轮询节拍、页面可见性
 *   cards     卡片动作的统一执行路径
 *   chat      流式对话、插话、交还监工、发送期间活行
 */
import {onMounted, onUnmounted, ref} from "vue";
import {configureClient} from "../api/client.js";
import {useQueueWidth} from "../composables/useQueueWidth.js";
import {installApi} from "./api.js";
import {installChrome, installCommandCopy, installErrorTraps, installRestartMask, installTitle} from "./chrome.js";
import {installSession} from "./session.js";
import {installMessages} from "./messages.js";
import {installStructure} from "./structure.js";
import {installStream} from "./stream.js";
import {installCards} from "./cards.js";
import {installChat} from "./chat.js";

export function useBoardStore() {
  const store = {};
  installApi(store);
  installChrome(store);
  installSession(store);
  installMessages(store);
  installStructure(store);
  installStream(store);
  installCards(store);
  installChat(store);
  installTitle(store);
  installErrorTraps(store);
  installRestartMask(store);
  installCommandCopy(store);
  Object.assign(store, useQueueWidth());
  installNavigation(store);
  installLifecycle(store);
  return store;
}

// 左栏定位与任务根快捷键：编号到卡片的匹配在 QueuePane 内，本模块仅转交事件。
function installNavigation(store) {
  store.queuePane = ref(null);
  store.onLocateTask = (no) => {
    store.queuePane.value?.revealByNo(no);
  };
  store.onHotkey = (e) => {
    if (!e.ctrlKey || e.key !== "Tab" || !store.tasks.value.length) return;
    e.preventDefault();
    const i = store.tasks.value.findIndex((t) => t.root === store.root.value);
    const step = e.shiftKey ? -1 : 1;
    const next = store.tasks.value[(i + step + store.tasks.value.length) % store.tasks.value.length];
    if (next) store.pickRoot(next.root);
  };
}

function installLifecycle(store) {
  let onRestartingBound = null;

  onMounted(() => {
    /*
     * 注入两个提示出口：接口失败只允许经这两个函数呈现。
     * 气泡直接修改 notice，不经过 setNotice——后者会推进对话代次，使正在进行的响应作废。
     */
    configureClient({
      notify: (text) => store.showToast(text, true),
      bubble: (text) => store.putNotice({text, bad: true}),
    });
    store.applyTitle();
    store.readQueue();
    store.load().then(() => {
      store.startTimers();
      store.syncStream();
    });
    document.addEventListener("visibilitychange", store.onVisibility);
    window.addEventListener("keydown", store.onHotkey);
    window.addEventListener("error", store.onScriptError);
    window.addEventListener("unhandledrejection", store.onRejection);
    onRestartingBound = store.onRestarting;
    window.addEventListener("capitalist:restarting", onRestartingBound);
  });

  onUnmounted(() => {
    store.nextEpoch();
    store.disposeStream();
    document.removeEventListener("visibilitychange", store.onVisibility);
    window.removeEventListener("keydown", store.onHotkey);
    window.removeEventListener("error", store.onScriptError);
    window.removeEventListener("unhandledrejection", store.onRejection);
    if (onRestartingBound) window.removeEventListener("capitalist:restarting", onRestartingBound);
  });
}

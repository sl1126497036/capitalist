/**
 * 页面外壳层：错误条、页面级提示、页顶浮层、标签页标题、快捷键、异常处理、重启蒙版、复制命令。
 *
 * 这些均是“整个页面只有一份”的状态，与看板数据无关；`notice` 的写入权也在本层，
 * 因为对话活行与一次性提示要共用同一个槽位并靠代次区分先后。
 */
import {computed, onUnmounted, ref, watch} from "vue";
import {lang, t} from "../lib/i18n.js";
import {copyPlainText} from "../platform/clipboard.js";

const PORT = (typeof location !== "undefined" && location.port) || "";
const pageTitle = () => t("capitalist 监工看板") + (PORT ? ` :${PORT}` : "");

export function installChrome(store) {
  store.err = ref("");
  store.errKind = ref("");
  // 切换会话后，从消息清空到新数据返回之间保持加载状态，避免先闪现空态。
  store.loading = ref(true);

  store.notice = ref(null);
  let talkSeq = 0;

  // 写一次性提示时将代次推进一格，避免仍在运行的旧对话响应覆盖较新的提示。
  store.setNotice = (next) => {
    talkSeq += 1;
    store.notice.value = next;
  };
  // 对话活行直接修改 notice，不推进代次：活行本身就是最新一路的输出。
  store.putNotice = (next) => {
    store.notice.value = next;
  };
  store.openTalk = () => {
    talkSeq += 1;
    return talkSeq;
  };
  store.talkCurrent = (mine) => mine === talkSeq;

  store.toast = ref(null);
  let toastTimer = 0;
  // 清除类操作反馈使用页顶浮层并自动消失；bad 为 true 时停留更久。
  store.showToast = (text, bad = false) => {
    store.toast.value = {text, bad};
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      store.toast.value = null;
    }, bad ? 6000 : 4000);
  };
  // 页顶浮层的唯一出口：子组件 inject("notify") 报告操作结果与失败原因。
  store.notify = (text, bad = false) => {
    const msg = String(text ?? "").trim();
    if (msg) store.showToast(msg, bad);
  };

  store.forestOpen = ref(false);
  store.historyOpen = ref(false);
}

// 标签页标题随任务根与界面语言更新；标题里的路径仅取末段。
export function installTitle(store) {
  store.applyTitle = () => {
    const p = String(store.root.value || "").replace(/[\\/]+$/, "");
    const name = p.split(/[\\/]/).pop() || "";
    document.title = name ? `${name}-${t("监工")} capitalist` : pageTitle();
  };
  watch(store.root, store.applyTitle);
  // 切换界面语言时重写标签页标题，其中的界面文案需随语言更新。
  watch(lang, store.applyTitle);
}

// 全局异常处理：覆盖模板与事件回调抛出的错误，记录来源与文件行号。
export function installErrorTraps(store) {
  store.onScriptError = (e) => {
    const at = e?.filename ? `（${e.filename}:${e.lineno || 0}）` : "";
    store.errKind.value = "script";
    store.err.value = `${t("脚本异常")} ${e?.message || t("未知错误")}${at}`;
  };
  store.onRejection = (e) => {
    const r = e?.reason;
    store.errKind.value = "promise";
    store.err.value = `${t("未处理的 Promise")} ${r?.message || String(r || t("未知原因"))}`;
  };
}

// 监工自动重载：蒙版覆盖视口并拦截指针与键盘，标记恢复为 false 后随轮询自动撤除。
export function installRestartMask(store) {
  store.restartMask = ref(false);
  let restartTimer = 0;
  // 用户点击重启时 metric-bar 派发 capitalist:restarting；监工重新上线 2 秒后撤除，另设 30 秒上限。
  store.onRestarting = () => {
    store.restartMask.value = true;
    clearTimeout(restartTimer);
    restartTimer = window.setTimeout(() => {
      store.restartMask.value = false;
    }, 30_000);
  };
  watch(
    () => Boolean(store.capitalist.value?.online),
    (online) => {
      if (!online || !store.restartMask.value) return;
      clearTimeout(restartTimer);
      restartTimer = window.setTimeout(() => {
        store.restartMask.value = false;
      }, 2000);
    },
  );
  store.ctxMask = computed(() => Boolean(store.capitalist.value?.reload?.active) || store.restartMask.value);

  /*
   * 阻塞蒙版：重载、重启和新建会话共用同一层，场景不同，提示文案也不同。
   * 优先使用动作写入的 busyNote，缺省时由本层生成；模板只负责渲染，不判断场景。
   */
  store.busyMask = computed(() => {
    if (store.globalBusy.value) {
      return {title: t("加载中…"), note: store.busyNote.value || t("正在新建会话，任务与产物不受影响。")};
    }
    if (!store.ctxMask.value) return null;
    return {
      title: t("重启中…"),
      note: t("重启期间界面暂停，完成后自动恢复调度。如未恢复，请重新执行 capitalist supervise。"),
    };
  });
  onUnmounted(() => clearTimeout(restartTimer));
}

// 启动命令以可选中的纯文本呈现，复制失败不提示错误。
export function installCommandCopy(store) {
  store.SUPERVISE_CMD = "capitalist supervise";
  store.cmdCopied = ref(false);
  let cmdTimer = 0;
  store.copySupervise = async () => {
    store.cmdCopied.value = await copyPlainText(store.SUPERVISE_CMD);
    if (!store.cmdCopied.value) return;
    clearTimeout(cmdTimer);
    cmdTimer = window.setTimeout(() => {
      store.cmdCopied.value = false;
    }, 1600);
  };
  onUnmounted(() => clearTimeout(cmdTimer));
}

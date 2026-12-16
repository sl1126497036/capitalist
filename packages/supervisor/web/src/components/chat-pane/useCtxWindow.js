/**
 * 上下文窗口预设（300k / 600k / 1M）。
 *
 * 监工、全局默认与各任务各存一份，按作用域隔离；任务设置由后端按任务号归并，
 * 换代或重派后的新工作进程继续沿用。刚写入的值在服务端返回前先用作分母，
 * 避免蒙版关闭后指标回到旧预设。模型窗口不支持所选预设时后端返回 409，原因直接
 * 显示在弹层内，不另开提示通道。
 */
import {reactive, ref, watch} from "vue";
import {get as apiGet, post as apiPost} from "../../api/client.js";

export function useCtxWindow(props, {emit}) {
  const ctxPick = reactive({
    open: false,
    // 作用域：supervisor 是监工；工作进程传自身 id，由后端归并到所属任务。
    scope: "supervisor",
    window: 600000,
    presets: [300000, 600000, 1000000],
    model: "",
    warn: "",
    want: 0,
    // 设置请求进行中：整块面板显示蒙版，收到响应（成功 / 409 / 异常）后关闭，期间不接受重复提交。
    applying: false,
  });

  // 当前会话的窗口作用域：传当前工作进程 id，后端按任务号归并；没有 worker 记录（尚未派发）时使用默认预设。
  function threadScope() {
    return String(props.thread?.worker || "") || "default";
  }

  /* 刚写入的窗口值：服务端返回前先用新值做分母，避免蒙版关闭后指标回到旧预设。
     只对写入时所属的作用域生效，切换到其他会话不会误用。 */
  const ctxWinLocal = ref(0);
  const ctxWinScope = ref("");
  watch(
    () => [props.thread?.usage?.context_window, props.capitalist?.context?.limit, props.capitalist?.context?.window],
    () => {
      const want = ctxWinLocal.value;
      if (!want) return;
      const scope = ctxWinScope.value;
      const win = scope === "supervisor" ? 0 : Number(props.thread?.usage?.context_window);
      const lim = scope === "supervisor" ? Number(props.capitalist?.context?.limit || props.capitalist?.context?.window) : 0;
      if (win === want || lim === want) {
        ctxWinLocal.value = 0;
        ctxWinScope.value = "";
      }
    },
  );

  // 写入后尚未从服务端读回的本地值，只在所属作用域内生效。
  function localWinFor(scope) {
    return ctxWinLocal.value && ctxWinScope.value === scope ? ctxWinLocal.value : 0;
  }

  async function openCtxWindow(scope = "supervisor") {
    const s = String(scope || "supervisor");
    try {
      const d = await apiGet(`./api/ctx-window?scope=${encodeURIComponent(s)}`);
      ctxPick.scope = String(d.scope || s);
      ctxPick.window = Number(d.window) || 600000;
      ctxPick.presets = Array.isArray(d.presets) && d.presets.length ? d.presets : ctxPick.presets;
      ctxPick.model = String(d.model || "");
    } catch {
      // 读不到当前预设时按默认预设打开，写入仍以服务端判定为准。
    }
    ctxPick.warn = "";
    ctxPick.open = true;
  }

  async function chooseCtxWindow(w, force = false) {
    if (ctxPick.applying) return;
    ctxPick.applying = true;
    try {
      const d = await apiPost("./api/ctx-window", {
        window: w,
        force: Boolean(force),
        scope: ctxPick.scope
      }, {quiet: true});
      if (d.ok) {
        ctxPick.window = w;
        ctxWinLocal.value = w;
        ctxWinScope.value = String(d.scope || ctxPick.scope);
        ctxPick.open = false;
        ctxPick.warn = "";
        emit("refresh");
      }
    } catch (e) {
      // 模型不支持属于功能拒绝：原样显示后端原因，直接显示在弹层内，不另开提示通道。
      if (e?.code === "rule_rejected") {
        ctxPick.want = w;
        ctxPick.warn = String(e.message || t("当前模型可能不支持所选窗口"));
      }
    } finally {
      ctxPick.applying = false;
    }
  }

  return {ctxPick, threadScope, localWinFor, openCtxWindow, chooseCtxWindow};
}

/**
 * 工作进程会话的模型切换。
 *
 * 模型清单只加载一次，页头与输入区共读；切换成功后先按所选值显示，等服务端值与
 * 所选值一致后再恢复，避免轮询使按钮回退到旧模型。
 */
import {computed, ref, watch} from "vue";
import {loadModels, setWorkerModel} from "../../lib/models.js";
import {modelOf} from "../../lib/usage.js";
import {t} from "../../lib/i18n.js";
import {anchorPos} from "../../lib/anchor.js";

 // 弹层定位：锚点矩形与视口尺寸在本模块读取，lib/anchor.js 只做换算。
function popoverAt(el) {
  const rect = el?.getBoundingClientRect?.() || null;
  return anchorPos(rect, {vh: window.innerHeight, vw: window.innerWidth});
}

export function useModelPick(props, {notify}) {
  const hostModels = ref([]);
  const modelNote = ref("");
  const modelLoading = ref(false);

  // 默认模型取监工接口的 model 字段：最近一次派单实际运行的模型，未显式指定时即宿主默认。
  const hostDefault = computed(() => String(props.capitalist?.model || "").trim());
  const curModel = computed(() => String(props.thread?.usage?.model || props.thread?.model || ""));

  // 切换进行中：值为正在切换的那一行（"" 为宿主默认），null 为空闲；期间弹层显示“切换中…”并禁用其它行。
  const modelBusy = ref(null);
  // 模型切换后先按所选值显示，等服务端值一致后再恢复；与派单模型的处理方式相同。
  const modelPending = ref(null);

  async function ensureModels() {
    if (hostModels.value.length || modelLoading.value) return;
    modelLoading.value = true;
    try {
      const v = await loadModels();
      hostModels.value = v.models;
      // 仅在模型清单不完整时提示（例如 claude 只给示例别名）。
      modelNote.value = v.reason;
    } finally {
      modelLoading.value = false;
    }
  }

  // 标题右侧在工作进程会话报模型；监工的任务数由顶栏展示。
  const headInfo = computed(() => {
    const observed = String(props.thread?.usage?.model || props.thread?.model || "");
    if (modelPending.value !== null && modelPending.value !== observed) {
      if (!modelPending.value) return t("默认");
      const want = modelOf(modelPending.value);
      return want ? `${want.name}${want.ver ? ` ${want.ver}` : ""}` : modelPending.value;
    }
    const m = modelOf(observed);
    return m ? `${m.name}${m.ver ? ` ${m.ver}` : ""}` : t("模型未记录");
  });

  const modelOpen = ref(false);
  const modelPos = ref({left: "0px", bottom: "0px"});
  const modelBtnEl = ref(null);

  async function toggleModel() {
    modelOpen.value = !modelOpen.value;
    if (!modelOpen.value) return;
    modelPos.value = popoverAt(modelBtnEl.value);
    await ensureModels();
  }

  async function pickModel(m) {
    const val = String(m || "");
    // 请求进行中时记录所点行并显示“切换中…”、禁用其它行；返回后按钮立即显示新模型，不等下一轮轮询。
    if (modelBusy.value !== null) return;
    modelBusy.value = val;
    try {
      const res = await setWorkerModel(props.root, props.sel, val);
      modelNote.value = "";
      // 先显示所选值，再关闭面板：蒙版关闭时标题行已经是新模型。
      modelPending.value = val;
      modelOpen.value = false;
      // 后端返回生效范围：已有进程时这一轮仍用原模型，必须提示用户，不能仅凭按钮已变化判断。
      notify(res.effective || t("模型已切换"), false);
      // 两分钟后清除临时值，恢复显示服务端值：重派未发生时服务端值不变，避免按钮一直停留在所选值。
      setTimeout(() => {
        if (modelPending.value === val) modelPending.value = null;
      }, 120_000);
    } catch (e) {
      notify(`${t("切换模型失败")}：${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      modelBusy.value = null;
    }
  }

  watch(
    () => String(props.thread?.usage?.model || props.thread?.model || ""),
    (v) => {
      if (modelPending.value !== null && modelPending.value === v) modelPending.value = null;
    },
  );

  return {
    hostModels,
    modelNote,
    modelLoading,
    hostDefault,
    curModel,
    modelBusy,
    modelOpen,
    modelPos,
    modelBtnEl,
    headInfo,
    ensureModels,
    toggleModel,
    pickModel,
  };
}

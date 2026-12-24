/**
 * 自动补派模式：输入框底部、派单模型右侧。
 *
 * 模式写入 `.capitalist/config/auto-gap.json`，当前值取自 `/api/supervisor` 的 auto_gap。
 * 待回显逻辑与派单模型共用 `usePendingEcho`：轮询可能先返回写入前的旧值，待返回值与目标一致后才恢复跟随。
 */
import {computed, inject, nextTick, ref} from "vue";
import {setAutoGap} from "../../../lib/models.js";
import {t} from "../../../lib/i18n.js";
import {anchorPos} from "../../../lib/anchor.js";
import {usePendingEcho} from "./usePendingEcho.js";

// 弹层宽度与 styles.css 的 .gapbox 一致；贴右边缘时据此收紧左偏移。
const GAP_BOX_W = 288;

// 首帧高度估算：弹层渲染后按实测高度重算，估算值只用于第一次定位。
const GAP_BOX_H = 245;

// 补派轮次下限。
const GAP_MIN_ROUNDS = 1;

// 轮次上限的默认值：上限由服务端下发（`AutoGapModel.MAX_ROUNDS`）。
const GAP_MAX_FALLBACK = 99;

// 模式键：模式与轮次一起参与回显比对，换轮次也算一次切换。
function gapKeyOf(value) {
  const mode = String(value?.mode || "off");
  return mode === "limited" ? `limited:${Number(value?.rounds || 1)}` : mode;
}

// 由模式键还原模式；无法识别的内容按不补派处理。
function gapValueOf(key) {
  if (key === "unlimited") return {mode: "unlimited", rounds: 0};
  if (key.startsWith("limited:")) {
    const rounds = Number(key.slice("limited:".length));
    if (!Number.isSafeInteger(rounds) || rounds < 1) return {mode: "off", rounds: 0};
    return {mode: "limited", rounds};
  }
  return {mode: "off", rounds: 0};
}

export function useAutoGap(props, {emit}) {
  // 页顶浮层通知由 App 注入；注入缺失时由 reportBad 回落到输入区气泡。
  const notify = inject("notify", null);

  const gapOpen = ref(false);
  const gapPos = ref({left: "0px", bottom: "0px"});
  const gapBtnEl = ref(null);
  const gapBoxEl = ref(null);
  const gapInputEl = ref(null);
  // 已生效模式与草稿输入分开：输入过程中标签保持不变。
  const gapValue = ref(gapValueOf(gapKeyOf(props.autoGap)));
  // 只在指定轮次的模式下预填当前轮次；不补派与无限制留空。
  const gapDraft = ref(gapValue.value.mode === "limited" ? String(gapValue.value.rounds) : "");
  const gapBusy = ref("");
  const {hold, release} = usePendingEcho(
    () => gapKeyOf(props.autoGap),
    (key) => {
      gapValue.value = gapValueOf(key);
      gapDraft.value = gapValue.value.mode === "limited" ? String(gapValue.value.rounds) : "";
    },
  );

  // 按钮文案：显示当前模式。规则说明置于弹层各选项下方，不放悬停提示。
  const gapLabel = computed(() => {
    if (gapValue.value.mode === "unlimited") return t("自动补派 无限制");
    if (gapValue.value.mode === "limited") return t("自动补派 {n} 轮", {n: gapValue.value.rounds});
    return t("自动补派 关闭");
  });

  // 轮次上限：以服务端下发的值为准，字段缺失时取默认值 99。
  const gapMax = computed(() => {
    const n = Number(props.autoGap?.max);
    return Number.isSafeInteger(n) && n >= GAP_MIN_ROUNDS ? n : GAP_MAX_FALLBACK;
  });

  // 定位：宽度按 .gapbox 的固定宽度，高度优先用实测值，渲染前先用估算值。
  function placeGap() {
    const rect = gapBtnEl.value?.getBoundingClientRect?.() || null;
    const height = gapBoxEl.value?.getBoundingClientRect?.().height || GAP_BOX_H;
    gapPos.value = anchorPos(rect, {
      height,
      width: GAP_BOX_W,
      vh: window.innerHeight,
      vw: window.innerWidth,
    });
  }

  function toggleGap() {
    gapOpen.value = !gapOpen.value;
    if (!gapOpen.value) return;
    placeGap();
    // 弹层高度随文案与语言变化，渲染后按实测高度再定位一次，避免向上翻转时越过视口顶部。
    nextTick(placeGap);
  }

  // 点击档名只把焦点交给数字框；配置只在「应用」与回车时写入，点击该行不改配置。
  function focusGapInput() {
    gapInputEl.value?.focus?.();
  }

  function closeGap() {
    gapOpen.value = false;
  }

  // 输入原样保留：合法性与范围在提交时判定，不在这里改写数值。
  function onGapInput(event) {
    gapDraft.value = String(event.target.value ?? "");
  }

  // 报错出口：校验失败与保存失败均为操作错误，优先使用页顶浮层；浮层缺失时回落到输入区气泡，避免静默失败。
  function reportBad(text) {
    if (typeof notify === "function") notify(text, true);
    else emit("live", {text, tone: "bad"});
  }

  async function pickGap(mode) {
    if (gapBusy.value) return;
    // 轮次留空时按最小值提交：选中该模式即采用最小轮次。
    const draft = String(gapDraft.value).trim();
    let rounds = mode === "limited" ? (draft ? Number(draft) : GAP_MIN_ROUNDS) : 0;
    // 超过上限的整数按上限落盘，输入框同步显示修正后的值，避免填了 177 却悄悄存成别的数。
    if (mode === "limited" && Number.isSafeInteger(rounds) && rounds > gapMax.value) {
      rounds = gapMax.value;
      gapDraft.value = String(rounds);
    }
    const inRange =
      Number.isSafeInteger(rounds) && rounds >= GAP_MIN_ROUNDS && rounds <= gapMax.value;
    if (mode === "limited" && !inRange) {
      // 小数、科学计数与小于下限的值一并拒绝，不改写用户输入。
      reportBad(t("补派轮次须为 1–{max} 的整数", {max: gapMax.value}));
      return;
    }
    const next = {mode, rounds: mode === "limited" ? rounds : 0};
    const key = gapKeyOf(next);
    gapBusy.value = key;
    hold(key);
    try {
      const res = await setAutoGap(props.root, next.mode, next.rounds);
      gapValue.value = next;
      gapDraft.value = next.mode === "limited" ? String(next.rounds) : "";
      gapOpen.value = false;
      emit("live", {text: res.effective || t("自动补派已保存"), tone: ""});
    } catch (e) {
      // 回显始终无法对应时放弃待回显值，改为跟随服务端真实状态。
      release();
      reportBad(`${t("自动补派设置失败")}：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      gapBusy.value = "";
    }
  }

  return {
    gapOpen,
    gapPos,
    gapBtnEl,
    gapBoxEl,
    gapInputEl,
    gapValue,
    gapDraft,
    gapBusy,
    gapLabel,
    gapMax,
    toggleGap,
    focusGapInput,
    closeGap,
    onGapInput,
    pickGap,
  };
}

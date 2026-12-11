<script setup>
import {computed, onMounted, onUnmounted, ref, watch} from "vue";
import {FileImageOutlined, LeftOutlined, RightOutlined} from "@ant-design/icons-vue";
import {get as apiGet} from "../../../api/client.js";
import {attSrc} from "../../../lib/attachments.js";
import {t} from "../../../lib/i18n.js";
import {useUpload} from "./useUpload.js";

/*
 * 附件区：已选列表、上传失败重试、大图预览。
 * 上传流水线在 useUpload 里；本组件只持有预览窗口的状态，并将归属数据经缓存事件转给装配层。
 */

// 局部形参 t 会遮蔽模块级文案函数，取文案统一走 tr。
const tr = t;

const props = defineProps({
  root: {type: String, default: ""},
  sel: {type: String, default: ""},
  readonly: {type: Boolean, default: false},
  // 消息流发来的预览请求：{list, index, seq}；每次递增 seq 均会重新打开。
  previewReq: {type: Object, default: null},
});
const emit = defineEmits(["update:files", "update:uploading", "live", "cache"]);

// 已上传附件数组由输入区持有，提交后清空。
const files = defineModel("files", {type: Array, default: () => []});
const uploading = defineModel("uploading", {type: Boolean, default: false});

// 上传失败与过程文案均经装配层转出，本组件不直接写状态条。
function say(text, tone = "") {
  emit("live", {text, tone});
}

// 本地回显的 attachments 带 dataUrl，历史消息只有路径；归属数据由 /api/attachments 补。
const attMeta = ref({});

function cache() {
  emit("cache", {thumbs: thumbMap.value, meta: attMeta.value});
}

const {thumbMap, uploadFails, uploadingCount, addFiles, retryUploads, reset} = useUpload(props, {files, say, cache});

watch(
  uploadingCount,
  (n) => {
    uploading.value = n > 0;
  },
  {immediate: true},
);

async function loadAttMeta() {
  try {
    const d = await apiGet("./api/attachments");
    attMeta.value = d.items && typeof d.items === "object" ? d.items : {};
  } catch {
    // 归属信息取不到时不画角标，不阻断消息渲染。
  }
  cache();
}

function remove(i) {
  files.value.splice(i, 1);
}

defineExpose({addFiles, reset});

const zoom = ref(null); // { items: [{url,name,path}], i }
const zoomStage = ref(null);
const zoomFail = ref(false);
const zoomTries = ref(0);
const zoomSize = ref({w: 0, h: 0});
let zoomNat = {w: 0, h: 0};
let zoomTimer = 0;

const zoomItem = computed(() => (zoom.value ? zoom.value.items[zoom.value.i] || null : null));
const zoomCount = computed(() => zoom.value?.items.length || 0);
const zoomSrc = computed(() => {
  const it = zoomItem.value;
  if (!it?.url) return "";
  // 重试时加一次性参数绕过缓存；data URL 不能带查询参数，且本身不走网络缓存。
  if (!zoomTries.value || String(it.url).startsWith("data:")) return it.url;
  return `${it.url}${it.url.includes("?") ? "&" : "?"}r=${zoomTries.value}`;
});

function zoomList(list) {
  return (list || [])
    .map((a) => {
      const path = String(a?.path || "");
      const url = attSrc(path, a?.full, props.root) || String(a?.url || "");
      return {url, path, name: String(a?.name || path.split(/[\\/]/).pop() || tr("附件"))};
    })
    .filter((x) => x.url);
}

function openZoom(list, index = 0) {
  const items = zoomList(list);
  if (!items.length) return;
  zoomNat = {w: 0, h: 0};
  zoomFail.value = false;
  zoomTries.value = 0;
  zoomScale.value = 1;
  zoomSize.value = {w: 0, h: 0};
  zoom.value = {items, i: Math.min(Math.max(index, 0), items.length - 1)};
  armZoomTimer();
}

function closeZoom() {
  clearTimeout(zoomTimer);
  zoom.value = null;
  zoomFail.value = false;
  zoomSize.value = {w: 0, h: 0};
}

function stepZoom(d) {
  const z = zoom.value;
  if (!z || z.items.length < 2) return;
  z.i = (z.i + d + z.items.length) % z.items.length;
  zoomNat = {w: 0, h: 0};
  zoomFail.value = false;
  zoomTries.value = 0;
  zoomScale.value = 1;
  zoomSize.value = {w: 0, h: 0};
  armZoomTimer();
}

function retryZoom() {
  zoomFail.value = false;
  zoomScale.value = 1;
  zoomSize.value = {w: 0, h: 0};
  zoomTries.value += 1;
  armZoomTimer();
}

// 加载超时同样按失败处理，避免只等 onerror 时界面停留在空态。
function armZoomTimer() {
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => {
    if (zoom.value && !zoomSize.value.w) zoomFail.value = true;
  }, 8000);
}

const zoomScale = ref(1); // 用户缩放倍率（1 = 初始“半屏”档）
const zoomBase = ref(1); // 初始半屏档相对原图的倍率
const zoomPct = computed(() => Math.round(zoomBase.value * zoomScale.value * 100));

function fitZoom() {
  const nat = zoomNat;
  if (!nat.w || !nat.h) return;
  const halfW = (window.innerWidth || 1280) * 0.5;
  const halfH = (window.innerHeight || 800) * 0.5;
  zoomBase.value = Math.min(1, halfW / nat.w, halfH / nat.h);
  applyZoom();
}

function applyZoom() {
  const nat = zoomNat;
  if (!nat.w || !nat.h) return;
  const k = zoomBase.value * zoomScale.value;
  zoomSize.value = {w: Math.max(1, Math.round(nat.w * k)), h: Math.max(1, Math.round(nat.h * k))};
}

function stepScale(factor) {
  if (!zoomSize.value.w) return;
  const next = Math.min(6, Math.max(0.25, zoomScale.value * factor));
  if (next === zoomScale.value) return;
  zoomScale.value = next;
  applyZoom();
}

// 滚轮缩放仅在按住 Ctrl 时生效，普通滚动仍用于查看长图。
function onZoomWheel(e) {
  if (!e.ctrlKey) return;
  e.preventDefault();
  stepScale(e.deltaY < 0 ? 1.2 : 1 / 1.2);
}

function resetScale() {
  zoomScale.value = 1;
  applyZoom();
}

function onZoomLoad(e) {
  clearTimeout(zoomTimer);
  const img = e?.target;
  zoomNat = {w: img?.naturalWidth || 0, h: img?.naturalHeight || 0};
  // naturalWidth 为 0 表示解码失败，不能按加载成功处理。
  if (!zoomNat.w || !zoomNat.h) {
    zoomFail.value = true;
    return;
  }
  zoomFail.value = false;
  zoomScale.value = 1;
  fitZoom();
}

function onZoomError() {
  clearTimeout(zoomTimer);
  zoomFail.value = true;
  zoomSize.value = {w: 0, h: 0};
}

// 点空白关闭预览，点滚动条不关闭。
function onZoomBlank(e) {
  const el = e.currentTarget;
  if (e.target !== el) return;
  if (typeof e.offsetX === "number" && e.offsetX >= el.clientWidth) return;
  closeZoom();
}

function onZoomKey(e) {
  if (!zoom.value) return;
  if (e.key === "Escape") {
    e.stopPropagation();
    closeZoom();
    return;
  }
  if (e.key === "ArrowLeft") stepZoom(-1);
  if (e.key === "ArrowRight") stepZoom(1);
  if (e.key === "+" || e.key === "=") stepScale(1.25);
  if (e.key === "-") stepScale(1 / 1.25);
  if (e.key === "0") resetScale();
}

function onZoomResize() {
  fitZoom();
}

watch(zoom, (v) => {
  const on = Boolean(v);
  window.removeEventListener("keydown", onZoomKey);
  window.removeEventListener("resize", onZoomResize);
  if (on) {
    window.addEventListener("keydown", onZoomKey);
    window.addEventListener("resize", onZoomResize);
  }
});

// 预览请求只经装配层中转：消息流发 preview，输入区透传，本组件按 seq 打开。
watch(
  () => props.previewReq,
  (v) => {
    if (!v) return;
    openZoom(v.list, Number(v.index) || 0);
  },
);

onMounted(() => {
  void loadAttMeta();
});

onUnmounted(() => {
  clearTimeout(zoomTimer);
  window.removeEventListener("keydown", onZoomKey);
  window.removeEventListener("resize", onZoomResize);
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

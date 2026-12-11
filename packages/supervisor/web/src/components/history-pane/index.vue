<script setup>
/**
 * 会话历史面板：列表 / 详情 / 检索，含“含归档”开关。
 *
 * 数据只从统一请求入口 `api/client.js` 取：列表与检索均打 `/api/history`，
 * 详情打 `/api/history/<lane>/<gen>`；不在组件内直接 fetch。
 */
import {computed, onMounted, onUnmounted, ref, watch} from "vue";
import {get as apiGet} from "../../api/client.js";
import {t} from "../../lib/i18n.js";

const props = defineProps({
  root: {type: String, default: ""},
  open: {type: Boolean, default: false},
});
const emit = defineEmits(["close"]);

const IN_BROWSER = typeof window !== "undefined" && typeof fetch === "function";

const rows = ref([]);
const detail = ref(null);
const keyword = ref("");
const lane = ref("");
const archived = ref(false);
const loading = ref(false);
const error = ref("");
const note = ref("");

const title = computed(() => String(detail.value?.lane ?? ""));
const empty = computed(() => !loading.value && !error.value && rows.value.length === 0 && !detail.value);

function withRoot(url) {
  if (!props.root) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}root=${encodeURIComponent(props.root)}`;
}

async function load() {
  loading.value = true;
  error.value = "";
  detail.value = null;
  const parts = [`limit=50`];
  if (archived.value) parts.push("archived=1");
  if (lane.value.trim()) parts.push(`lane=${encodeURIComponent(lane.value.trim())}`);
  try {
    const data = await apiGet(withRoot(`./api/history?${parts.join("&")}`));
    rows.value = Array.isArray(data?.rows) ? data.rows : [];
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function search() {
  const q = keyword.value.trim();
  if (!q) return load();
  loading.value = true;
  error.value = "";
  detail.value = null;
  const parts = [`q=${encodeURIComponent(q)}`, "limit=50"];
  if (archived.value) parts.push("archived=1");
  if (lane.value.trim()) parts.push(`lane=${encodeURIComponent(lane.value.trim())}`);
  try {
    const data = await apiGet(withRoot(`./api/history/search?${parts.join("&")}`));
    rows.value = Array.isArray(data?.rows) ? data.rows : [];
    note.value = rows.value.length ? "" : t("无匹配结果，可更换关键词或清空检索。");
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function openDetail(row) {
  if (!row || row.evicted) return;
  loading.value = true;
  error.value = "";
  try {
    detail.value = await apiGet(
      withRoot(`./api/history/${encodeURIComponent(row.lane)}/${encodeURIComponent(row.gen)}`),
    );
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function back() {
  detail.value = null;
}

function clearSearch() {
  keyword.value = "";
  note.value = "";
  load();
}

function onKey(e) {
  if (!props.open) return;
  if (e.key === "Escape") emit("close");
}

watch(
  () => props.open,
  (v) => {
    if (v && IN_BROWSER) load();
  },
  {immediate: true},
);

onMounted(() => document.addEventListener("keydown", onKey));
onUnmounted(() => document.removeEventListener("keydown", onKey));

// 六段固定顺序，空段不显示。
const SECTIONS = [
  ["decision", "决策结论"],
  ["requirement", "需求"],
  ["blocker", "卡点"],
  ["artifact", "产出物"],
  ["failure", "失败"],
  ["open", "未完成"],
];

function sectionItems(rec, type) {
  return (rec?.items || []).filter((i) => i.type === type);
}

function fmtAt(at) {
  const s = String(at || "");
  return s.length >= 16 ? s.slice(0, 16).replace("T", " ") : s;
}
</script>

<template src="./template.html"></template>
<style scoped src="./styles.css"></style>

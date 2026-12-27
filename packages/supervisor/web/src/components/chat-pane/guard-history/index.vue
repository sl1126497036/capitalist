<script setup>
import {computed, onMounted, onUnmounted, ref} from "vue";
import {get as apiGet} from "../../../api/client.js";
import {day, hhmm} from "../../../lib/fmt.js";
import {guardNo} from "../../../lib/no.js";
import {t} from "../../../lib/i18n.js";

/*
 * 权限记录：查看全部权限申请与裁决明细。
 *
 * 会话气泡仅保留按派单聚合后的批准摘要，具体申请、事由与裁决说明在本弹窗中展示；
 * 打开时按当前工作进程的任务号读取 `GET /api/guard/history?task=<任务号>`，按最近发生时间倒序显示；
 * 空列表与读取失败均在弹窗内提示。
 */
const props = defineProps({
  // 当前工作进程所属任务号；权限记录按任务号归属，不混入其他任务的申请。
  taskNo: {type: String, default: ""},
});
const emit = defineEmits(["close"]);

const tr = t;
const records = ref([]);
const loading = ref(true);
const error = ref("");

const STATUS = {
  allowed: {label: "已批准", tone: "ok"},
  denied: {label: "已拒绝", tone: "bad"},
  escalated: {label: "待用户确认", tone: "warn"},
  open: {label: "待处理", tone: "info"},
  void: {label: "已作废", tone: "idle"},
};

const KIND = {
  outside: "允许范围外",
  delete: "删除",
  search: "大范围搜索",
  script: "脚本审核",
};

const ACTION = {
  read: "读取",
  write: "写入",
  delete: "删除",
  command: "命令",
};

const countText = computed(() => tr("共 {n} 条", {n: records.value.length}));

function statusLabel(status) {
  return tr(STATUS[String(status || "")]?.label || "未知状态");
}

function statusTone(status) {
  return STATUS[String(status || "")]?.tone || "idle";
}

function kindLabel(kind) {
  return tr(KIND[String(kind || "")] || "允许范围外");
}

function actionLabel(action) {
  return tr(ACTION[String(action || "")] || "读取");
}

// 已裁决取裁决时间，未裁决取申请时间；两者均按本机时区显示。
function whenOf(r) {
  const decided = Number(r?.decidedTs || 0);
  const d = decided > 0 ? new Date(decided * 1000) : new Date(String(r?.at || ""));
  if (Number.isNaN(d.getTime())) return "";
  return `${day(d)} ${hhmm(d)}`;
}

function decidedBy(r) {
  if (r?.status !== "allowed" && r?.status !== "denied") return "";
  return r?.by === "user" ? tr("用户裁决") : tr("监工自动裁决");
}

async function load() {
  loading.value = true;
  error.value = "";
  const taskNo = String(props.taskNo || "").trim().replace(/^0+(?=\d)/, "");
  if (!taskNo) {
    records.value = [];
    loading.value = false;
    return;
  }
  try {
    const d = await apiGet(`./api/guard/history?task=${encodeURIComponent(taskNo)}`, {quiet: true});
    records.value = Array.isArray(d?.records) ? d.records : [];
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function onKey(e) {
  if (e.key === "Escape") emit("close");
}

onMounted(() => {
  void load();
  window.addEventListener("keydown", onKey);
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKey);
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

<script setup>
import {computed, ref, watch} from "vue";
import {post as apiPost} from "../../../api/client.js";
import {guardNo} from "../../../lib/no.js";
import {t} from "../../../lib/i18n.js";

/*
 * 授权确认：监工无法判定、转给用户的越界与删除申请。
 *
 * 有申请就弹出，盖住消息面板，逐条给出申请编号、涉及对象与事由；批准按一次有效，
 * 拒绝可附理由，理由随裁决写回同一份申请记录并下发工作进程。裁决提交后本组件立刻隐藏对应申请，
 * 队列由装配层重取，避免旧数据上重复提交。
 */
const props = defineProps({
  // 待裁决申请，顺序即记录顺序；取第一条未裁决的展示。
  queue: {type: Array, default: () => []},
});
const emit = defineEmits(["decided"]);

const tr = t;

// 已提交成功的申请编号：装配层重取队列前先在本组件里隐藏。
const decided = ref(new Set());
const busy = ref(false);
// 正在填写拒绝理由的申请编号；空串表示处于批准/拒绝二选一状态。
const denyId = ref("");
const denyWhy = ref("");
const error = ref("");

const items = computed(() => (props.queue || []).filter((x) => x && x.id && !decided.value.has(String(x.id))));
const cur = computed(() => items.value[0] || null);

const paths = computed(() => (Array.isArray(cur.value?.paths) ? cur.value.paths.filter(Boolean) : []));
const reason = computed(() => String(cur.value?.reason || "").trim());
const why = computed(() => String(cur.value?.why || "").trim());
const command = computed(() => String(cur.value?.command || "").trim());
const kindLabel = computed(() => {
  const kind = cur.value?.kind;
  if (kind === "delete") return tr("删除");
  if (kind === "search") return tr("大范围搜索");
  if (kind === "script") return tr("脚本审核");
  return tr("允许范围外");
});
// 标题旁的一句话说明：不同申请种类的动作性质不同，避免搜索与脚本申请都显示成“范围外操作”。
const kindHint = computed(() => {
  const kind = cur.value?.kind;
  if (kind === "delete") return tr("工作进程请求执行一次删除操作");
  if (kind === "search") return tr("工作进程请求发起一次大范围搜索");
  if (kind === "script") return tr("工作进程请求执行一段待审核脚本");
  return tr("工作进程请求执行一次范围外的操作");
});
const step = computed(() => tr("第 {n} / {m} 项", {n: 1, m: items.value.length}));

// 换一条申请时清理上一条的拒绝草稿与失败提示，避免理由落到别的申请上。
watch(
  () => String(cur.value?.id || ""),
  () => {
    denyId.value = "";
    denyWhy.value = "";
    error.value = "";
  },
);

// 队列刷新后清理已不在队列里的编号，decided 不随会话累积。
watch(
  () => (props.queue || []).map((x) => String(x?.id || "")).join("\n"),
  () => {
    const live = new Set((props.queue || []).map((x) => String(x?.id || "")));
    const rest = [...decided.value].filter((id) => live.has(id));
    if (rest.length !== decided.value.size) decided.value = new Set(rest);
  },
);

function startDeny() {
  if (!cur.value || busy.value) return;
  denyId.value = String(cur.value.id);
  denyWhy.value = "";
  error.value = "";
}

function cancelDeny() {
  denyId.value = "";
  denyWhy.value = "";
  error.value = "";
}

// 提交一次裁决：批准不带理由，拒绝理由为选填项。失败时在弹窗内显示错误，并保留草稿。
async function decide(verdict) {
  const it = cur.value;
  if (!it || busy.value) return;
  const whyText = verdict === "deny" ? denyWhy.value.trim() : "";
  const id = String(it.id);
  busy.value = true;
  error.value = "";
  try {
    await apiPost("./api/guard/decision", verdict === "deny" ? {id, verdict, why: whyText} : {
      id,
      verdict
    }, {quiet: true});
    decided.value = new Set([...decided.value, id]);
    denyId.value = "";
    denyWhy.value = "";
    emit("decided", verdict);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

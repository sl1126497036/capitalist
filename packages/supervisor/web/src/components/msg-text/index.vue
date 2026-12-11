<script setup>
import {computed, onMounted, onUnmounted, ref} from "vue";
import {splitMessageRefs} from "../../lib/msgRefs.js";
import {parseMarkdown} from "../../lib/markdown.js";
import {t} from "../../lib/i18n.js";
import {noLabel, bareNoLabel, stripHash} from "../../lib/no.js";
import MdBlocks from "./MdBlocks.js";

const props = defineProps({
  text: {type: String, default: ""},
  // Map<原始编号, { no, threadId, title, status, dispatch, worker }>
  refs: {type: Map, default: () => new Map()},
  // 是否按受控 Markdown 渲染；结构化事件正文保持纯文本。
  md: {type: Boolean, default: false},
  // 尾随时间戳：接在正文最后一行末尾，不单独占行。
  tail: {type: String, default: ""},
});
const emit = defineEmits(["pick"]);

const segs = computed(() => splitMessageRefs(props.text));
const blocks = computed(() => (props.md ? parseMarkdown(props.text) : []));

/*
 * 尾随时间戳接在最后一块的末行末尾，而不是另起一行：过程信息多为一句一段，
 * 单独成行会使每段末尾多出半行空白，也不易判断时间戳对应的段落。
 *
 * 末块是代码块或分隔线时无处内嵌，退回独立一段。块结构由解析层产出，
 * 本模块只改末块并整体替换，避免动到解析结果本身。
 */
const shownBlocks = computed(() => {
  const list = blocks.value;
  if (!props.tail) return list;
  const tail = {t: "tail", text: props.tail};
  if (!list.length) return [{t: "p", inlines: [tail]}];
  const last = list[list.length - 1];
  const head = list.slice(0, -1);
  if (Array.isArray(last.inlines)) {
    return [...head, {...last, inlines: [...last.inlines, tail]}];
  }
  if (Array.isArray(last.items) && last.items.length) {
    const items = last.items.slice();
    const i = items.length - 1;
    items[i] = {...items[i], inlines: [...(items[i].inlines || []), tail]};
    return [...head, {...last, items}];
  }
  return [...head, last, {t: "p", inlines: [tail]}];
});

function entry(raw) {
  const m = props.refs;
  if (!m) return null;
  // 带 `#` 的编号（服务端已补 `#`）剥 `#` 后查表，跳转与详情卡不受影响。
  const key = stripHash(raw);
  return typeof m.get === "function" ? m.get(key) : m[key] || null;
}

// 引用片段的显示标签：带 `#` 的编号（服务端已给最终号）只补零不查表，不带 `#` 的按映射补 `#`。
function refLabel(raw) {
  const s = String(raw ?? "");
  if (s.startsWith("#")) return noLabel(s);
  const e = entry(s);
  return e ? noLabel(e.no) : s;
}


const card = ref(null);
const pos = ref({});

function openRef(ev, raw) {
  const e = entry(raw);
  if (!e) return;
  const r = ev.currentTarget.getBoundingClientRect();
  const W = 272;
  const H = 218;
  const gap = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.max(gap, Math.min(r.left, vw - W - gap));
  let top = r.bottom + gap;
  if (top + H > vh - gap) top = Math.max(gap, r.top - H - gap);
  pos.value = {left: `${left}px`, top: `${top}px`, width: `${W}px`};
  card.value = {...e, raw};
}

function close() {
  card.value = null;
}

function go() {
  const id = card.value?.threadId;
  close();
  if (id) emit("pick", id);
}

function onKey(e) {
  if (e.key === "Escape") close();
}

function onDown(e) {
  if (!card.value) return;
  const t = e.target;
  if (t instanceof Element && (t.closest(".mrc") || t.closest(".mref"))) return;
  close();
}

// 滚动后收起卡片，避免与锚点错位。
function onScroll() {
  if (card.value) close();
}

onMounted(() => {
  document.addEventListener("keydown", onKey);
  document.addEventListener("pointerdown", onDown, true);
  window.addEventListener("scroll", onScroll, true);
});

onUnmounted(() => {
  document.removeEventListener("keydown", onKey);
  document.removeEventListener("pointerdown", onDown, true);
  window.removeEventListener("scroll", onScroll, true);
});
</script>

<template src="./template.html"></template>

<style scoped src="./styles.css"></style>

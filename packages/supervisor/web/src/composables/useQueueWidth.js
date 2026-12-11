/**
 * 左栏宽度与开合：宽度写在外壳的 `--w-left`，开合只改一个类名。
 * 宽度持久化在 localStorage，收起状态另存一个键（与左栏任务列表折叠互不影响）。
 * 只负责状态与指针/键盘换算，渲染由 QueuePane 与外框决定。
 */
import {ref, watch} from "vue";
import {clampWidth as clampLimit, dragWidth} from "../lib/splitter.js";
import {readStored, writeStored} from "../platform/storage.js";

const QUEUE_KEY = "cap.board.queue.collapsed";
const QUEUE_WIDTH_KEY = "cap.board.queue.width";

export const WIDTH_DEFAULT = 330;
export const WIDTH_MIN = 260;
export const WIDTH_MAX = 720;

export function useQueueWidth() {
  const queueCollapsed = ref(false);
  const queueWidth = ref(WIDTH_DEFAULT);
  const dragging = ref(false);
  const leftEl = ref(null);
  // 起点按指针绝对位移计算，初始宽度须取左栏外壳，取 .body 会按整行宽计算。
  let dragFrom = null;

  function clampWidth(px) {
    return clampLimit(px, WIDTH_MIN, WIDTH_MAX, WIDTH_DEFAULT);
  }

  function readQueueWidth() {
    queueWidth.value = clampWidth(readStored(QUEUE_WIDTH_KEY) || WIDTH_DEFAULT);
  }

  function saveQueueWidth() {
    writeStored(QUEUE_WIDTH_KEY, queueWidth.value);
  }

  const resetWidth = () => {
    queueWidth.value = WIDTH_DEFAULT;
    saveQueueWidth();
  };

  function onResizeStart(e) {
    // 仅识别主键（左键 / 触控笔尖）；按下右键、中键不视为开始拖动。
    if (e.button !== undefined && e.button !== 0) return;
    const rect = leftEl.value?.getBoundingClientRect?.();
    dragFrom = {x: e.clientX, width: rect ? rect.width : queueWidth.value};
    dragging.value = true;
    e.currentTarget?.setPointerCapture?.(e.pointerId);
    // 拖拽期间禁用文本选择，避免右栏轮询刷新时选区干扰拖动。
    document.body.style.userSelect = "none";
    e.preventDefault();
  }

  function onResizeMove(e) {
    if (!dragFrom) return;
    queueWidth.value = dragWidth({
      startX: dragFrom.x,
      startWidth: dragFrom.width,
      x: e.clientX,
      min: WIDTH_MIN,
      max: WIDTH_MAX
    });
  }

  function onResizeEnd(e, save) {
    if (!dragFrom) return;
    dragFrom = null;
    dragging.value = false;
    document.body.style.userSelect = "";
    e?.currentTarget?.releasePointerCapture?.(e.pointerId);
    if (save) saveQueueWidth();
  }

  // 指针在窗口外松开时接收不到 pointerup，由 pointercancel 与失焦事件解除文本选择锁定。
  function onResizeCancel() {
    if (!dragFrom) return;
    onResizeEnd(null, true);
  }

  function onResizeKey(e) {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === "ArrowLeft") queueWidth.value = clampWidth(queueWidth.value - step);
    else if (e.key === "ArrowRight") queueWidth.value = clampWidth(queueWidth.value + step);
    else if (e.key === "Home") queueWidth.value = WIDTH_DEFAULT;
    else return;
    e.preventDefault();
    saveQueueWidth();
  }

  // 启动时读取一次：宽度与收起状态。
  function readQueue() {
    readQueueWidth();
    queueCollapsed.value = readStored(QUEUE_KEY) === "1";
  }

  watch(queueCollapsed, (v) => writeStored(QUEUE_KEY, v ? "1" : "0"));

  function toggleQueue() {
    queueCollapsed.value = !queueCollapsed.value;
  }

  return {
    leftEl,
    queueWidth,
    queueCollapsed,
    dragging,
    clampWidth,
    readQueue,
    saveQueueWidth,
    resetWidth,
    onResizeStart,
    onResizeMove,
    onResizeEnd,
    onResizeCancel,
    onResizeKey,
    toggleQueue,
  };
}

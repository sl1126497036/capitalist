/**
 * 输入框高度：内容自适应 + 上沿拖动 + 双击复位。
 *
 * 高度落在 localStorage（`capitalist.chat.inputH`），低于默认行高时不保存，避免将
 * 压缩后的高度记下来。拖动时以按下时的高度为基准换算，方向与屏幕 y 轴相反。
 */
import {ref} from "vue";
import {readStored, removeStored, writeStored} from "../../../platform/storage.js";

const HKEY = "capitalist.chat.inputH";
const H_MAX = 320;
const H_MIN = 44;

export function useComposerHeight(inputEl) {
  const userH = ref(0);
  const resizing = ref(false);
  let dragFrom = null;

  // 输入框高度随内容增长，上限 6 行，超出后内部滚动。
  function autosize() {
    const el = inputEl.value;
    if (!el) return;
    el.style.height = "auto";
    const want = Math.max(H_MIN, el.scrollHeight, userH.value || 0);
    el.style.height = `${Math.min(want, H_MAX)}px`;
  }

  function saveH() {
    if (userH.value > H_MIN) writeStored(HKEY, userH.value);
    else removeStored(HKEY);
  }

  function startResize(e) {
    if (typeof e.button === "number" && e.button !== 0) return;
    const el = inputEl.value;
    if (!el) return;
    e.preventDefault();
    dragFrom = {y: e.clientY, h: Math.round(el.offsetHeight)};
    resizing.value = true;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // 不支持指针捕获时仍由 window 监听处理拖动。
    }
    window.addEventListener("pointermove", onResizeMove);
    window.addEventListener("pointerup", endResize, {once: true});
    window.addEventListener("pointercancel", endResize, {once: true});
  }

  function onResizeMove(e) {
    if (!dragFrom) return;
    // clientY 变小时高度增加，方向与屏幕 y 轴相反。
    const next = dragFrom.h + (dragFrom.y - e.clientY);
    userH.value = next <= H_MIN ? 0 : Math.min(H_MAX, Math.round(next));
    autosize();
  }

  function endResize() {
    if (!dragFrom) return;
    dragFrom = null;
    resizing.value = false;
    window.removeEventListener("pointermove", onResizeMove);
    saveH();
  }

  function resetH() {
    userH.value = 0;
    saveH();
    autosize();
  }

  // Alt+↑/↓ 以一次 22px 调整高度，与拖动共用同一份落盘。
  function nudge(dir) {
    const el = inputEl.value;
    const base = userH.value || el?.offsetHeight || H_MIN;
    userH.value = Math.min(H_MAX, Math.max(H_MIN, base + (dir === "up" ? 22 : -22)));
    saveH();
    autosize();
  }

  // 挂载时恢复上次高度并量一次内容高度。
  function restore() {
    const v = Number(readStored(HKEY) || 0);
    if (v > H_MIN) userH.value = Math.min(v, H_MAX);
    autosize();
  }

  return {userH, resizing, autosize, startResize, resetH, nudge, restore};
}

/**
 * 主题模块的浏览器侧：读取 URL / 存储、写入 `<html data-theme>` 与 colorScheme、持久化显式选择。
 * 主题清单与「浅色与否」的判定在 `lib/theme.js`，本文件不重复定义。
 */
import {ref} from "vue";
import {DEFAULT_THEME, isLightTheme, normalizeTheme, themeById} from "../lib/theme.js";
import {readStored, writeStored} from "./storage.js";

const KEY = "capitalist.theme";

// 当前主题 id，模板直接读取以同步下拉选中态。
export const themeId = ref(DEFAULT_THEME);

// `?theme=` 仅用于预览，取值非法时返回空字符串。
function fromQuery() {
  try {
    const p = new URLSearchParams(location.search).get("theme");
    return normalizeTheme(p, "");
  } catch {
    return "";
  }
}

// 写入 `<html>`：data-theme 供 CSS，colorScheme 供原生控件；浅色主题一并切换滚动条、autofill 与日期选择器。
export function applyTheme(id, {persist = true} = {}) {
  const next = normalizeTheme(id);
  const root = document.documentElement;
  root.setAttribute("data-theme", next);
  root.style.colorScheme = isLightTheme(next) ? "light" : "dark";
  // 先修改 DOM，再修改响应式值：ChatPane 的 antd 主题依赖 computed(themeId) 读取新样式，顺序颠倒会取得上一套色值。
  themeId.value = next;
  if (persist) writeStored(KEY, next);
}

// 启动取值优先级：URL 预览、持久化值、默认。
export function initTheme() {
  applyTheme(fromQuery() || normalizeTheme(readStored(KEY), "") || DEFAULT_THEME, {persist: false});
}

// 显式选择立即生效并持久化。
export function setTheme(id) {
  applyTheme(id, {persist: true});
}

export {themeById};

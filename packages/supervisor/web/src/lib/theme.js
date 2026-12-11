/**
 * 主题清单与判定，只做数据与换算：清单、浅色判定、id 归一、按 id 取条目。
 * 写 `<html data-theme>`、读存储与 URL 在 `platform/theme.js`；色值由 styles/themes.css 的令牌提供，组件不存颜色。
 */

// 默认主题取薄雾灰；index.html 的 data-theme 保持一致，避免首帧用上无主题的配色。
export const DEFAULT_THEME = "mist";

// 浅色主题集合，供原生控件与 antd 算法判断。
const LIGHT_IDS = new Set(["dawn", "mist"]);

export function isLightTheme(id) {
  return LIGHT_IDS.has(id);
}

/*
 * `sw` 为每套主题自带的小样，不随当前主题切换；色值内联，与 data-theme 无关。
 * 顺序固定为底色 / 主色 / 深色。
 */
export const THEMES = [
  {id: "nebula", label: "星云深空", en: "Nebula", sw: ["#172140", "#6b9dff", "#a78bfa"]},
  {id: "mist", label: "薄雾灰", en: "Mist", sw: ["#e3e2dd", "#3d6180", "#20272e"]},
  {id: "cyan", label: "冷青终端", en: "Cyan Terminal", sw: ["#0a2430", "#3ad2e6", "#081820"]},
  {id: "dawn", label: "晨光白", en: "Dawn", sw: ["#edf1f7", "#4b5fe0", "#101a28"]},
];

const IDS = new Set(THEMES.map((t) => t.id));

/*
 * 合法 id 原样返回，否则返回 `fallback`（未指定时为默认主题）。
 *
 * `fallback` 为空串表示「没有明确值」，此时返回空串由调用方继续回落：`?theme=` 预览与存储读取都靠这一点，
 * 若在本函数一律补默认主题，`a || b || 默认` 的链会在第一段就短路，存储里的选择永远读不到。
 */
export function normalizeTheme(id, fallback = DEFAULT_THEME) {
  const v = String(id ?? "").trim();
  if (IDS.has(v)) return v;
  const f = String(fallback ?? "").trim();
  if (!f) return "";
  return IDS.has(f) ? f : DEFAULT_THEME;
}

export function themeById(id) {
  return THEMES.find((t) => t.id === id) || THEMES.find((t) => t.id === DEFAULT_THEME) || THEMES[0];
}

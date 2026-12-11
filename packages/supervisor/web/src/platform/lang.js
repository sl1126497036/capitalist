/**
 * 语言模块的浏览器侧：读取显式选择与系统语言、写入 `<html lang>`、持久化用户选择。
 * 文案表与 `t()` 在 `lib/i18n.js`；本文件仅负责确定初始值来源与选择结果的存储位置。
 */
import {watch} from "vue";
import {lang, normalizeLang, pickLang} from "../lib/i18n.js";
import {readStored, writeStored} from "./storage.js";

const KEY = "cap.board.lang";

// navigator.languages 首选项：zh 前缀为中文，其余为英文；读取失败返回空字符串。
function systemLang() {
  try {
    const list = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language];
    return normalizeLang(list[0], "");
  } catch {
    return "";
  }
}

function setDocumentLang(v) {
  if (typeof document !== "undefined") document.documentElement.lang = v === "en" ? "en" : "zh-CN";
}

// 启动判定：显式选择 -> 系统语言 -> 中文。
export function initLang() {
  lang.value = pickLang(readStored(KEY), systemLang());
  setDocumentLang(lang.value);
}

// 显式选择：立即生效并持久化，此后系统语言变化也不覆盖用户选择。
export function chooseLang(next) {
  lang.value = normalizeLang(next);
  writeStored(KEY, lang.value);
}

export function toggleLang() {
  chooseLang(lang.value === "en" ? "zh" : "en");
}

// 语言可能由别处直接修改 ref，`<html lang>` 在此统一同步一次。
watch(lang, setDocumentLang);

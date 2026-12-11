/**
 * 剪贴板适配：纯文本（含旧版回退）与富文本 + 位图。`navigator.clipboard` 与
 * `document.execCommand` 只在本文件使用，上层只得到"成功 / 失败"两种结果。
 */

// 纯文本：优先使用异步剪贴板，不可用时回退到隐藏 textarea + execCommand。
export async function copyPlainText(text) {
  const s = String(text || "");
  try {
    if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(s);
    return true;
  } catch {
    return legacyCopy(s);
  }
}

function legacyCopy(s) {
  const ta = document.createElement("textarea");
  ta.value = s;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
}

/**
 * 富文本 + 位图：`png` 可选，转码失败由调用方决定是否降级；
 * 剪贴板不支持 `write` 或 `ClipboardItem` 时直接抛出异常，交由调用方回退到纯文本。
 */
export async function copyRich({plain, html, png}) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("no clipboard");
  const payload = {
    "text/plain": new Blob([plain], {type: "text/plain"}),
    "text/html": new Blob([html], {type: "text/html"}),
  };
  if (png) payload["image/png"] = png;
  await navigator.clipboard.write([new ClipboardItem(payload)]);
}

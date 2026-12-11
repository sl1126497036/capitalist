/**
 * 复制消息：纯文本，或将附件图片一起写进剪贴板。
 *
 * 带附件时写三类内容：text/plain 含路径行、text/html 内嵌 <img>、image/png 为首位图；
 * 剪贴板不支持富文本或位图转码失败时只减少对应条目，不影响文字；整体失败退回纯文本。
 */
import {reactive} from "vue";
import {get as apiGet} from "../../../api/client.js";
import {attSrc} from "../../../lib/attachments.js";
import {t} from "../../../lib/i18n.js";
import {copyPlainText, copyRich} from "../../../platform/clipboard.js";
import {dataUrlOf, pngOf} from "../../../platform/blob.js";

const COPIED_MS = 1600;

export function useCopyMsg(props) {
  const copied = reactive({});
  const copyTimers = new Map();

  function flashCopied(ref, label) {
    if (!ref) return;
    copied[ref] = label;
    clearTimeout(copyTimers.get(ref));
    copyTimers.set(
      ref,
      window.setTimeout(() => {
        delete copied[ref];
        copyTimers.delete(ref);
      }, COPIED_MS),
    );
  }

  async function copy(text, ref) {
    const ok = await copyPlainText(text);
    flashCopied(ref, ok ? t("已复制") : t("复制失败"));
  }

  // 附件图读成 data URL：本地 `data:` 直接用，否则经接口取回二进制再编码。
  async function attDataUrl(a) {
    const url = attSrc(a.path, a.full, props.root) || String(a.url || "");
    if (!url) return "";
    if (String(url).startsWith("data:")) return url;
    const r = await apiGet(url, {raw: true, quiet: true});
    return await dataUrlOf(r.blob());
  }

  async function copyMsg(v, ref) {
    const text = String(v.text || "");
    const atts = (Array.isArray(v.atts) ? v.atts : []).filter((a) => a?.path || a?.url);
    if (!atts.length) return copy(text, ref);
    const pathLines = atts.map((a) => `[附件] ${a.path || a.name}`).join("\n");
    const plain = text ? `${text}\n\n${pathLines}` : pathLines;
    try {
      const urls = [];
      for (const a of atts) {
        const u = await attDataUrl(a);
        if (u) urls.push(u);
      }
      if (!urls.length) throw new Error("no image");
      const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const html = `${text ? `<div>${esc(text).replace(/\n/g, "<br>")}</div>` : ""}${urls.map((u) => `<img src="${u}">`).join("")}`;
      // 位图转码失败仅减少 image/png 条目，不影响文字与富文本两路。
      let png = null;
      try {
        png = await pngOf(urls[0]);
      } catch {
        // 只留文字与富文本。
      }
      await copyRich({plain, html, png});
      flashCopied(ref, t("已复制"));
    } catch {
      // 图片写入剪贴板失败时退回纯文本，并给出提示。
      await copy(plain, ref);
    }
  }

  return {copied, copy, copyMsg};
}

/**
 * 附件上传：选图、压缩略图、上传、失败重试。
 *
 * 只负责“一张图如何变成附件项”；列表、预览与角标留在组件。上传走 `api/client`，
 * 失败按可重试处理，不抛给调用方：超时、断网与后端拒绝均在气泡中就地重试。
 */
import {ref} from "vue";
import {post as apiPost} from "../../../api/client.js";
import {t} from "../../../lib/i18n.js";
import {readJson, writeJson} from "../../../platform/storage.js";
import {dataUrlOf} from "../../../platform/blob.js";

const THUMB_KEY = "capitalist.chat.thumbs";
// 单张上限与后端一致为 8MB，超限即拒绝。
const MAX_IMAGE_BYTES = 8_000_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const THUMB_MAX = 120;
const THUMB_KEEP = 80;

function loadThumbs() {
  return readJson(THUMB_KEY, {});
}

export function useUpload(props, {files, say, cache}) {
  const thumbMap = ref(loadThumbs());
  let draftGen = 0;
  // 上传失败的图保留 File 供重试，不并入 files，避免写入空路径。
  const uploadFails = ref([]);
  const uploadingCount = ref(0);

  function saveThumb(path, url) {
    if (!path || !url) return;
    const next = {...thumbMap.value, [path]: url};
    const keys = Object.keys(next);
    // 只保留最近 80 张：localStorage 配额超限时写入会失败。
    if (keys.length > THUMB_KEEP) for (const k of keys.slice(0, keys.length - THUMB_KEEP)) delete next[k];
    thumbMap.value = next;
    // 写入失败只影响下次打开时的缩略图回显。
    writeJson(THUMB_KEY, next);
  }

  // 原图可能超过 localStorage 配额，上传后压成 120px 缩略图存本地。
  async function shrink(dataUrl) {
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = rej;
        i.src = dataUrl;
      });
      const w0 = img.width || THUMB_MAX;
      const h0 = img.height || THUMB_MAX;
      const scale = Math.min(1, THUMB_MAX / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const g = c.getContext("2d");
      if (!g) return "";
      g.drawImage(img, 0, 0, w, h);
      return c.toDataURL("image/jpeg", 0.72);
    } catch {
      return "";
    }
  }

  async function uploadOne(file, gen = draftGen) {
    if (file.size > MAX_IMAGE_BYTES) {
      // 尺寸超限按琥珀提示处理，不用错误红。
      say(t("图片 {n}MB，超过 8MB 上限", {n: (file.size / 1048576).toFixed(1)}), "warn");
      return;
    }
    const dataUrl = await dataUrlOf(file);
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, UPLOAD_TIMEOUT_MS);
    let data;
    try {
      // 上传要保留“重试”入口，故静默请求，由本模块按气泡就地呈现。
      data = await apiPost(
        "./api/upload",
        {name: file.name || "clipboard.png", dataUrl, thread: String(props.sel || ""), tag: t("截图")},
        {signal: ac.signal, quiet: true},
      );
    } catch (e) {
      // 超时、断网与后端拒绝均按可重试失败处理；服务端拒绝的文案取信封。
      if (!timedOut && e?.name === "ClientError") {
        say(`${t("上传失败")} ${e.message}`, "bad");
      } else {
        say(
          timedOut
            ? t("上传超时（{n} 秒）：图片未上传，点击“重试”重新上传", {n: UPLOAD_TIMEOUT_MS / 1000})
            : t("上传中断：连接已断开，点击“重试”继续"),
          "bad",
        );
      }
      if (gen === draftGen) uploadFails.value = [...uploadFails.value, {file, name: file.name || "clipboard.png"}];
      return;
    } finally {
      clearTimeout(timer);
    }
    if (!data.path) {
      say(`${t("上传失败")} ${data.error || t("未返回附件路径")}`, "bad");
      if (gen === draftGen) uploadFails.value = [...uploadFails.value, {file, name: file.name || "clipboard.png"}];
      return;
    }
    const path = String(data.path);
    const thumb = await shrink(dataUrl);
    if (thumb) saveThumb(path, thumb);
    // 草稿发出后附件即从输入区移除。
    if (gen !== draftGen) return;
    files.value = [
      ...files.value,
      {
        path,
        url: dataUrl,
        thumb,
        bytes: Number(data.bytes || 0),
        name: file.name || "clipboard.png",
      },
    ];
    cache();
  }

  async function runUploads(list, gen = draftGen) {
    if (!list.length) return;
    uploadingCount.value += 1;
    try {
      await Promise.all(list.map((f) => uploadOne(f, gen)));
    } finally {
      uploadingCount.value -= 1;
    }
  }

  // 输入区的粘贴、拖入与“图片/路径”均只调用此写入口。
  async function addFiles(list) {
    const fs = Array.from(list || []).filter(Boolean);
    if (!fs.length) return;
    await runUploads(fs, draftGen);
  }

  function retryUploads() {
    const list = uploadFails.value.map((x) => x.file);
    uploadFails.value = [];
    void runUploads(list, draftGen);
  }

  // 草稿发出后由输入区调用：上一批失败重试不并入新草稿。
  function reset() {
    uploadFails.value = [];
    draftGen += 1;
  }

  return {thumbMap, uploadFails, uploadingCount, addFiles, retryUploads, reset, saveThumb};
}

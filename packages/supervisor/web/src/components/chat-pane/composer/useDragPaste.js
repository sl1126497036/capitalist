/**
 * 输入区的拖入与粘贴。
 *
 * 浏览器仅提供 File，取不到完整路径：图片交给附件区上传，其它文件仅在有 `file.path`
 * 时插路径，否则提示改用“图片/路径”；文本与 URI 直接插进草稿。
 */
import {nextTick, ref} from "vue";
import {t} from "../../../lib/i18n.js";

export function useDragPaste({draft, attRef, autosize, focus}) {
  const dragging = ref(false);

  function dragCarriesSomething(dt) {
    const types = Array.from(dt?.types || []);
    return types.includes("Files") || types.includes("text/plain") || types.includes("text/uri-list");
  }

  function onDragEnter(e) {
    if (dragCarriesSomething(e.dataTransfer)) dragging.value = true;
  }

  function onDragOver(e) {
    if (!dragCarriesSomething(e.dataTransfer)) return;
    dragging.value = true;
    // 声明拖放目标，避免部分平台显示禁止光标。
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }

  function onDragLeave(e) {
    // 子元素间移动同样触发 dragleave，指针仍在 composer 内时不收起高亮。
    const to = e.relatedTarget;
    if (to instanceof Node && e.currentTarget instanceof Node && e.currentTarget.contains(to)) return;
    dragging.value = false;
  }

  function insertText(parts) {
    const add = parts.map((s) => String(s || "").trim()).filter(Boolean);
    if (add.length === 0) return;
    const cur = String(draft.value || "");
    const needSpace = cur.length > 0 && !/\s$/.test(cur);
    draft.value = `${cur}${needSpace ? " " : ""}${add.join(" ")}`;
    nextTick(() => {
      autosize();
      focus();
    });
  }

  // 粘贴：只取图片，其余交给输入框的默认行为。
  async function onPaste(e) {
    const items = Array.from(e.clipboardData?.items || []);
    const list = items
      .filter((it) => it.kind === "file" && String(it.type || "").startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!list.length) return;
    e.preventDefault();
    await attRef.value?.addFiles(list);
  }

  async function onDrop(e) {
    dragging.value = false;
    const dt = e.dataTransfer;
    if (!dt) return;

    const list = Array.from(dt.files || []);
    if (list.length > 0) {
      const images = list.filter((f) => String(f.type || "").startsWith("image/"));
      if (images.length === list.length) {
        await attRef.value?.addFiles(images);
        return;
      }
      const paths = list.map((f) => String(f.path || "")).filter(Boolean);
      if (paths.length === list.length) {
        insertText(paths);
        return;
      }
      insertText([t("（拖入的 {list} 无本机路径，请用“图片/路径”选择）", {list: list.map((f) => f.name).join(t("、"))})]);
      return;
    }

    const text = String(dt.getData("text/plain") || "").trim();
    if (text) insertText([text]);
  }

  return {dragging, onDragEnter, onDragOver, onDragLeave, onPaste, onDrop, insertText};
}

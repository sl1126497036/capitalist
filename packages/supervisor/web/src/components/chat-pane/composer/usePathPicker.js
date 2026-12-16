/**
 * 路径选择弹层：列任务根内目录、逐级下钻、键入联动、将相对路径插进草稿。
 *
 * 浏览器取不到文件完整路径，所以路径由后端 `/api/fs-list` 列出来拼；插入草稿的
 * 是任务根内相对路径（工作进程的 cwd 即任务根）。每次按键均请求目录开销过大，
 * 键入联动按 140ms 合并。
 */
import {computed, nextTick, ref} from "vue";
import {get as apiGet} from "../../../api/client.js";

export function usePathPicker({draft, autosize, focus}) {
  const pickOpen = ref(false);
  const pickAbs = ref("");
  const pickRel = ref("");
  const pickEntries = ref([]);
  const pickLoading = ref(false);
  // 路径栏可编辑：任务根外文件无法逐级点选，可粘贴绝对路径后回车跳转。
  const pickPathInput = ref("");
  const pickOutside = ref(false);
  // .chint 为 overflow:hidden，弹层须用 fixed 相对视口定位才不被裁切。
  const pickBtnEl = ref(null);
  const pickPos = ref({left: 0, bottom: 0});

  // Windows 盘符根之上没有上一级。
  const pickCanUp = computed(() => {
    const p = pickAbs.value;
    if (!p) return false;
    const up = p.replace(/[\\/]+[^\\/]*$/, "");
    return up.length > 0 && up !== p;
  });

  // 取一层的目录内容，不写回输入框：键入联动与显式跳转共用同一份取数。
  async function fetchPick(rel) {
    const q = rel ? `?path=${encodeURIComponent(rel)}` : "";
    return apiGet(`./api/fs-list${q}`, {quiet: true});
  }

  function applyPick(d) {
    pickAbs.value = String(d.path || "");
    pickRel.value = String(d.rel || "");
    pickOutside.value = Boolean(d.outside);
    pickEntries.value = Array.isArray(d.entries) ? d.entries : [];
  }

  async function loadPick(rel) {
    pickLoading.value = true;
    try {
      const d = await fetchPick(rel);
      applyPick(d);
      pickPathInput.value = pickRel.value;
    } catch (e) {
      pickEntries.value = [];
      pickAbs.value = e instanceof Error ? e.message : String(e);
    } finally {
      pickLoading.value = false;
    }
  }

  /**
   * 键入联动：将输入拆成“目录 + 前缀”，列出对应目录内容并按前缀过滤。
   * 层级尚未输入完整时保留上一次的列表，避免列表骤然变空。
   * 输入以分隔符结尾表示进入这一层，不按前缀过滤。
   */
  let pickTyping = 0;

  function onPickInput(v) {
    pickPathInput.value = String(v || "");
    window.clearTimeout(pickTyping);
    pickTyping = window.setTimeout(() => void pickFollow(pickPathInput.value), 140);
  }

  async function pickFollow(raw) {
    const v = String(raw || "");
    const endsWithSep = /[\\/]$/.test(v);
    const dir = endsWithSep ? v.replace(/[\\/]+$/, "") || "/" : v.replace(/[\\/][^\\/]*$/, "");
    const prefix = endsWithSep ? "" : v.split(/[\\/]/).pop() || "";
    try {
      const d = await fetchPick(dir);
      applyPick(d);
      const all = Array.isArray(d.entries) ? d.entries : [];
      pickEntries.value = prefix
        ? all.filter((e) => String(e.name || "").toLowerCase().startsWith(prefix.toLowerCase()))
        : all;
    } catch {
      // 目标层级不存在或不可读：保留上一次的列表。
    }
  }

  // 回车跳转时相对路径按任务根解析，绝对路径直接传入（后端按 isAbsolute 判定）。
  function pickJump() {
    const v = String(pickPathInput.value || "").trim();
    if (!v) return;
    // 取消进行中的键入联动，否则会将刚跳转的目录按旧前缀重新过滤。
    window.clearTimeout(pickTyping);
    void loadPick(v);
  }

  function togglePick() {
    pickOpen.value = !pickOpen.value;
    if (!pickOpen.value) return;
    const r = pickBtnEl.value?.getBoundingClientRect();
    if (r) pickPos.value = {left: r.left, bottom: window.innerHeight - r.top + 6};
    void loadPick(pickRel.value);
  }

  function pickOpenDir(rel) {
    void loadPick(rel);
  }

  // 上一级按绝对路径计算，可退到盘符根。
  function pickGoUp() {
    const p = pickAbs.value;
    if (!p) return;
    const up = p.replace(/[\\/]+[^\\/]*$/, "");
    if (!up || up === p) return;
    void loadPick(up);
  }

  function pickInto(rel) {
    const p = String(rel || "");
    if (!p) return;
    const cur = String(draft.value || "");
    const needSpace = cur.length > 0 && !/\s$/.test(cur);
    draft.value = `${cur}${needSpace ? " " : ""}${p}`;
    pickOpen.value = false;
    nextTick(() => {
      autosize();
      focus();
    });
  }

  function sizeText(n) {
    const v = Number(n) || 0;
    if (v >= 1048576) return `${(v / 1048576).toFixed(1)}M`;
    if (v >= 1024) return `${Math.round(v / 1024)}k`;
    return `${v}B`;
  }

  function closePick() {
    pickOpen.value = false;
  }

  return {
    pickOpen,
    pickBtnEl,
    pickPos,
    pickRel,
    pickOutside,
    pickEntries,
    pickLoading,
    pickPathInput,
    pickCanUp,
    loadPick,
    togglePick,
    pickOpenDir,
    pickGoUp,
    pickInto,
    onPickInput,
    pickJump,
    sizeText,
    closePick,
  };
}

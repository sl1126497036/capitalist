/**
 * 长期记忆面板：读、增、改、删。
 *
 * 记忆会进入派单提示词，所以必须可见可改；记忆与任务记录相互独立：读 GET /api/memory，
 * 写 POST {op:add|update|delete}。本模块只在监工模式下拉取，切换任务根后重新读一次。
 */
import {ref, watch} from "vue";
import {get as apiGet, post as apiPost} from "../../api/client.js";
import {t} from "../../lib/i18n.js";

// 记忆分 habit 与 blocker 两类：habit 存用户习惯与运行环境，blocker 存项目中反复出现的卡点。
export const MEM_KINDS = [
  {id: "habit", label: "习惯 / 环境"},
  {id: "blocker", label: "卡点"},
];

export function useMemory(props, {isSupervisor}) {
  const open = ref(false);
  const btnEl = ref(null);
  const pos = ref({left: "0px", bottom: "0px"});
  const loading = ref(false);
  const error = ref("");
  const entries = ref([]);
  const stats = ref(null);
  const limits = ref(null);
  // 正在编辑的 id；"new" 表示新增，空串表示不在编辑。
  const editing = ref("");
  const draft = ref("");
  const draftKind = ref("habit");
  const saving = ref(false);
  const askDel = ref("");

  function kindLabel(k) {
    return k === "blocker" ? t("卡点") : t("习惯 / 环境");
  }

  async function loadMemory() {
    loading.value = true;
    error.value = "";
    try {
      const q = props.root ? `?root=${encodeURIComponent(props.root)}` : "";
      const d = await apiGet(`./api/memory${q}`, {quiet: true});
      entries.value = Array.isArray(d.entries) ? d.entries : [];
      stats.value = d.stats || null;
      limits.value = d.limits || null;
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      loading.value = false;
    }
  }

  function toggleMem() {
    open.value = !open.value;
    if (!open.value) return;
    editing.value = "";
    askDel.value = "";
    const r = btnEl.value?.getBoundingClientRect();
    if (r) pos.value = {left: Math.max(8, r.left - 240), bottom: window.innerHeight - r.top + 6};
    void loadMemory();
  }

  // 记忆条数在监工模式挂载时拉取、切换任务根后刷新；增删改由 send 直接更新 stats。
  watch(
    () => [isSupervisor.value, props.root],
    ([capitalist]) => {
      if (capitalist) void loadMemory();
    },
    {immediate: true},
  );

  function startNew() {
    editing.value = "new";
    draft.value = "";
    draftKind.value = "habit";
    askDel.value = "";
  }

  function startEdit(e) {
    editing.value = String(e.id || "");
    draft.value = String(e.note || "");
    // 仅显式 blocker 归为卡点，其余一律按 habit 处理。
    draftKind.value = e.kind === "blocker" ? "blocker" : "habit";
    askDel.value = "";
  }

  async function send(payload) {
    saving.value = true;
    error.value = "";
    try {
      const d = await apiPost("./api/memory", {root: props.root, ...payload}, {quiet: true});
      entries.value = Array.isArray(d.entries) ? d.entries : [];
      stats.value = d.stats || null;
      limits.value = d.limits || null;
      return true;
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function save() {
    const note = String(draft.value || "").trim();
    if (!note) {
      error.value = t("正文不能为空");
      return;
    }
    const id = editing.value;
    const ok = await send(id === "new" ? {op: "add", note, kind: draftKind.value} : {
      op: "update",
      id,
      note,
      kind: draftKind.value
    });
    if (ok) editing.value = "";
  }

  async function remove(entry) {
    if (askDel.value !== entry.id) {
      askDel.value = String(entry.id);
      return;
    }
    const ok = await send({op: "delete", id: entry.id});
    if (ok) askDel.value = "";
  }

  return {
    memOpen: open,
    memBtnEl: btnEl,
    memPos: pos,
    memLoading: loading,
    memError: error,
    memEntries: entries,
    memStats: stats,
    memLimits: limits,
    memEditing: editing,
    memDraft: draft,
    memDraftKind: draftKind,
    memSaving: saving,
    memAskDel: askDel,
    memKindLabel: kindLabel,
    memStartNew: startNew,
    memStartEdit: startEdit,
    memSave: save,
    memDelete: remove,
    memToggle: toggleMem,
    loadMemory,
  };
}

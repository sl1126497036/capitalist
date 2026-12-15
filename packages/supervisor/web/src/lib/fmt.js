/**
 * 展示层格式化：只改写已有字段，不推断、不补值，缺数据的指标由调用方以破折号显示。
 * 事件标签与指令名取自服务端 service/context/TermsService.ts 的中英对照表。
 */
import {CMD_ZH, EVENT_ZH, EVENT_ZH_FALLBACK, MQ_KIND_ZH} from "../../../src/service/context/TermsService.ts";
import {lang, t} from "./i18n.js";
import {rejectTail} from "./rejectTail.js";
import {noLabel, bareNoLabel} from "./no.js";
import {deliveryOf} from "./statusParts.js";

// 时间格式随界面语言：英文用 en-GB（24 小时制、日/月顺序），中文用 zh-CN。
const locale = () => (lang.value === "en" ? "en-GB" : "zh-CN");

// 回落标签（“其他事件”）。正文与该标签相同的消息按空消息移除。
export const BLANK_LABEL = EVENT_ZH_FALLBACK;

export function clock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(locale(), {hour12: false});
}

export function hhmm(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(locale(), {hour12: false, hour: "2-digit", minute: "2-digit"});
}

// 日期（`2026-12-15`）：按本机时区取，直接截 ISO 会得到 UTC 日期，本地凌晨会显示成前一天。
export function day(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// 秒 -> 12:34 / 1:02:03，用于进程行右侧时长（等宽数字）。
export function dur(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const p2 = (v) => String(v).padStart(2, "0");
  return h > 0 ? `${h}:${p2(m)}:${p2(s)}` : `${p2(m)}:${p2(s)}`;
}

/**
 * 秒 -> 人读的时长：一分钟内报秒，一小时内报分秒，再长报时分。
 *
 * 与 {@link dur} 的钟点形态不同，本函数用于正文里的叙述位置：`01:52` 会被读成时刻。
 */
export function durWords(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  if (n < 60) return t("{n} 秒", {n});
  if (n < 3600) {
    const m = Math.floor(n / 60);
    const s = n % 60;
    return s ? t("{m} 分 {s} 秒", {m, s}) : t("{n} 分", {n: m});
  }
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return m ? t("{h} 小时 {m} 分", {h, m}) : t("{h} 小时", {h});
}

// 监工方块的状态点色号。
export function supervisorTone(task) {
  const s = String(task?.status || "");
  if (Number(task?.blocked || 0) > 0 || s === "blocked" || s === "failed") return "bad";
  if (s === "running") return "run";
  if (s === "queued") return "wait";
  if (s === "done") return "done";
  return "idle";
}

// 内容指纹（djb2）；服务端未给 id 时作为回落身份，避免同秒消息冲突。
export function hash(s) {
  let h = 5381;
  const str = String(s == null ? "" : s);
  for (let i = 0; i < str.length; i += 1) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * 消息引用 ref：有 id 用 id，否则用内容指纹。
 * 列表 `:key`、`data-id` 锚点与引用角标共用同一身份；缺 id 时不用指纹会导致节点复用。
 */
export function msgRef(m) {
  if (m && m.id) return String(m.id);
  return String(hash(`${m?.role}|${m?.at}|${String(m?.text || "").slice(0, 64)}`));
}


/**
 * 监工事件类型 -> 界面标签。事件名经 src/service/context/TermsService.ts 转换，不直接显示。
 * 未收录的事件显示“监工记录”，不套用“其他事件”回落词。
 */
export function evtTag(m) {
  return t(EVENT_ZH[String(m?.event || "")] || "监工记录");
}

/**
 * 申报类型 -> 界面标签，供申报卡抬头区分内容。
 *
 * 类型是工作进程按模板填的枚举；未收录的类型原样显示，读不出含义也仍能看出两次申报不同。
 */
export function mqKindLabel(kind) {
  const k = String(kind || "").trim();
  return k ? t(MQ_KIND_ZH[k] || k) : "";
}

// 指令动作 -> 中文名。dispatch 依据事件的 urgent 字段区分“插队派单”与“已派单”，不二次推断。
export function cmdLabel(action, urgent) {
  if (String(action || "") === "dispatch") {
    return urgent === true ? t("插队派单") : t("已派单");
  }
  return t(CMD_ZH[String(action || "")] || "其他指令");
}

export function evtText(m) {
  return String(m?.text || "");
}

// 指令结果尾标：已执行 / 失败；落到派单时附任务编号。
export function evtReceipt(m) {
  if (m?.event !== "supervisor_cmd") return "";
  const base = m.ok ? t("已执行") : t("失败");
  // `no` 由服务端按任务编号表下发；缺失时只显示结论。
  const no = noLabel(m?.no);
  return no ? `${base} ${no}` : base;
}

// 消息判据：派单消息两处均算监工消息，其余按当前视图判。
export function isSupervisorSpeech(m, supervisorView) {
  if (!m || m.role !== "supervisor") return false;
  if (m.kind === "dispatch") return true;
  if (supervisorView) return m.event === "supervisor_answer";
  return false;
}

/**
 * 用户指令与追加卡片的生效状态词。`no` 由服务端下发，仅已落到派单的状态带号。
 * 失败时 reason 优先、为空回落 detail，与 rejectTail 及 stat() 同一取值顺序。
 */
export function sayStatus(s, no, reason, detail) {
  // 编号一律经 lib/no.js 取：`n` 带 `#`，直接拼在句尾；`b` 不带 `#`，填 `#{no}` 占位。
  const n = noLabel(no);
  const b = bareNoLabel(no);
  const withNo = (base) => (n ? `${base} ${n}` : base);
  /*
   * 入参是服务端写的状态码（`executed` / `rejected` / `pending`），不是界面文案。
   * 按整串比对，不做分隔符解析：一旦解析，服务端更换措辞就会导致状态整片失效。
   */
  const v = String(s || "");
  if (v === "executed") return withNo(t("已执行"));
  if (v === "rejected") {
    const why = rejectTail(reason, detail);
    return why ? `${t("失败")}：${why}` : t("失败");
  }
  // 暂停期建的派单也算“待调度”，带上编号才看得出落到哪个派单。
  if (v === "pending") return withNo(t("待调度"));
  // 撤回是终态：指令已取消，落到哪个派单仍然标出来，方便回头核对。
  if (v === "revoked") return withNo(t("已撤回"));
  if (v === "已并入派单") {
    return b ? t("已并入派单 #{no}", {no: b}) : t("已并入派单");
  }
  if (v === "已送达执行中的进程") {
    return b ? t("已送达 #{no}；执行中的进程已收到", {no: b}) : t("已送达；执行中的进程已收到");
  }
  if (v === "未投递") return t("未投递");
  if (v === "随派单启动带入") return t("随派单启动带入");
  if (v === "已登记，进程下一次动作时送达") return t("已登记待送达");
  if (v === "已登记，随归属单带入") return t("已登记待带入");
  if (v === "待补投递") return t("待补投递");
  return "";
}

// 插话送达短词：三档各一个词，气泡尾标只显示短词。
const INTERJECT_WORD = {ok: "已送达", pending: "待送达", bad: "未送达"};

/**
 * 用户插话的尾标：一个短词、一种配色、一段悬停原因。
 *
 * 状态只读服务端下发的 `delivery`，不解析 `status` 文案；`status` 文案仅供展示。未送达时将 `status` 文案带入悬停提示。
 */
export function interjectStatus(m) {
  // 撤回优先于送达：送到过也已经被用户收回，尾标必须说撤回。
  if (m?.revoked) return {text: t("已撤回"), tone: "revoked", why: ""};
  const tone = deliveryOf(m);
  const why = tone === "bad" ? String(m?.status || "").trim() || rejectTail(m?.reason, m?.detail) : "";
  return {text: t(INTERJECT_WORD[tone]), tone, why};
}


function firstRow(text) {
  const rows = String(text == null ? "" : text).split("\n");
  for (const r of rows) if (r.trim() !== "") return r.trim();
  return "";
}

function lastRow(text) {
  const rows = String(text == null ? "" : text).split("\n");
  for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].trim() !== "") return rows[i].trim();
  return "";
}

function clip(s, n) {
  const v = String(s || "");
  return v.length > n ? `${v.slice(0, n)}…` : v;
}

/**
 * 折叠块头行：摘要 + 行数 + 隐藏行数。三类块共用同一头行，使高度与对齐一致；
 * 隐藏的调试行须标出“隐藏 N 行”。
 */
export function blockParts(m) {
  const rows = String(m?.text || "").split("\n").filter((x) => x.trim() !== "");
  const n = typeof m?.lines === "number" && m.lines > 0 ? m.lines : rows.length;
  const live = ["running", "starting", "claimed"].includes(String(m?.status || ""));
  let sum;
  if (m?.kind === "thinking") {
    // 思考块摘要取末句；仅运行中给状态词，结束后仍给内容。
    const last = clip(lastRow(m.text), 72) || (live ? t("正在思考…") : t("（无正文）"));
    sum = n > 1 ? `${last} ${t("{n} 行", {n})}` : last;
  } else if (m?.kind === "tool") sum = lastRow(m.text) || t("（无命令原文）");
  else sum = firstRow(m.text);
  const meta = `${typeof m?.hidden === "number" && m.hidden > 0 ? t("隐藏 {n} 行 ", {n: m.hidden}) : ""}${t("{n} 行", {n})}`;
  return {sum, meta, lines: n};
}

export function shortRoot(root) {
  const s = String(root || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  return i >= 0 ? s.slice(i + 1) : s;
}

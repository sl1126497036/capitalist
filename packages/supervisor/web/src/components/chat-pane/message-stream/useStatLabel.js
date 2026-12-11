/**
 * 气泡尾标与悬停提示。
 *
 * 用户插话只关注“是否送达”，三档短词与配色统一由 lib 提供；派单卡按编号对齐结果，
 * 缺失时只显示状态词。申报只看监工有没有回过话：已回执 / 待回执，点击由模板跳到那条回执。
 * 尾标宽度不随细节变化，细节只在悬停提示里出现。
 */
import {bareNoLabel, noLabel} from "../../../lib/no.js";
import {evtReceipt, interjectStatus, sayStatus} from "../../../lib/fmt.js";
import {rejectTail} from "../../../lib/rejectTail.js";
import {lang, t} from "../../../lib/i18n.js";

export function useStatLabel() {
  function interjectOf(v) {
    return interjectStatus(v.m);
  }

  function stat(v) {
    /*
     * 用户插话只回答是否送达。三档固定短词，任何状态均有值。
     * 派单号、并入过程、落实结论均不进入气泡，否则同一句话的宽度和内容会来回变化。
     */
    if (v.c === "user" || v.c === "human") {
      // 用户发的是调度指令且被拒：结论在正文，尾标不再留「待送达」。
      if (isRejected(v)) return failText(v) ? "" : t("失败");
      return interjectOf(v).text;
    }
    // 监工派单卡按编号对齐结果，缺失时只显示状态词。
    if (v.c === "supervisorsay") {
      // 拒绝原因整段在正文里显示，尾标只留状态词与编号，避免窄栏省略号将原因截成半句。
      // 拒因已在正文成句（“失败：…”），尾标不再重复同一个词。
      if (String(v.m.status || "") === "rejected") {
        if (failText(v)) return "";
        return v.m.no ? `${t("失败")} ${noLabel(v.m.no)}` : t("失败");
      }
      const s0 = sayStatus(v.m.status, v.m.no, v.m.reason, v.m.detail);
      if (!s0 && v.m.no) return noLabel(v.m.no);
      return s0;
    }
    /*
     * 申报是工作进程的来件，尾标只答监工有没有回过话：有受理结论为已回执，
     * 需结论而尚无的为待回执，进度类本就不必回、不留尾标。
     */
    if (v.m.event === "mq_message") {
      const q = String(v.m.status || "");
      if (q === "done") return t("已回执");
      if (q === "pending") return t("待回执");
      return "";
    }
    // 监工发给工作进程的话没有送达状态：投递结果由回执卡说明，气泡尾标只记时刻。
    if (v.m.event === "supervisor_cmd") return evtReceipt(v.m);
    const s = String(v.m.status || "");
    if (s === "pending") return t("待调度");
    if (s === "executed") return v.m.no ? t("已执行 #{no}", {no: bareNoLabel(v.m.no)}) : t("已执行");
    // 失败尾标优先取 reason，其次 detail，两者皆空只显示“失败”；字段由 supervisor_cmd 事件与 SC- 指令卡下发。
    if (s === "rejected") {
      const tail = rejectTail(v.m.reason, v.m.detail);
      return tail ? `${t("失败")}：${tail}` : t("失败");
    }
    return "";
  }

  // 被拒指令的原因：整段放正文。尾标只有一行，长原因会被省略号截断，在消息流底部还会被卡片边缘遮挡。
  function failText(v) {
    if (!isRejected(v)) return "";
    return rejectTail(v.m.reason, v.m.detail);
  }

  // 指令被拒：监工自行下发的答复，或用户发的指令被监工判为无法执行。
  function isRejected(v) {
    return String(v.m.status || "") === "rejected";
  }

  // 尾标配色档：只取固定几档，样式表按档上色。没有状态词的气泡也就没有档，不能拿状态文案当类名。
  function statTone(v) {
    if (isRejected(v)) return "rejected";
    if (v.c === "user" || v.c === "human") return interjectOf(v).tone;
    // 申报的回执状态只有两档：已回执取完成色，待回执沿用告警色。
    if (v.m.event === "mq_message") {
      const q = String(v.m.status || "");
      if (q === "done") return "ok";
      if (q === "pending") return "pending";
      return "";
    }
    const s = String(v.m.status || "");
    if (s === "pending") return "pending";
    if (s === "executed") return "executed";
    return "";
  }

  // 悬停提示：未送达总给原因，其余仅在文案被截断时给全文。
  function saystTipOn(e, v) {
    const el = e.currentTarget;
    if (!(el instanceof Element)) return;
    const mine = v.c === "user" || v.c === "human" ? interjectOf(v) : null;
    const tip = mine ? [mine.text, mine.why].filter(Boolean).join("：") : stat(v);
    const want = (mine && mine.why) || el.scrollWidth > el.clientWidth + 1;
    if (want && tip) el.setAttribute("data-tip", tip);
    else el.removeAttribute("data-tip");
  }

  function stamp(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const p2 = (v) => String(v).padStart(2, "0");
    const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    return lang.value === "en" ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }

  return {interjectOf, stat, statTone, failText, saystTipOn, stamp};
}

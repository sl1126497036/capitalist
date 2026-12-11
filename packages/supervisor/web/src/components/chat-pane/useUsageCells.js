/**
 * 用量格：将会话 / 监工的 usage 数据转换成可渲染的格子。
 *
 * 只做数据到文案的换算，不发请求；缺值时保留格子并标记 `na`，由样式弱化，
 * 避免同一行在不同状态下宽度反复变化。
 */
import {computed} from "vue";
import {fmtCtx, fmtTokens, modelOf, spendOf} from "../../lib/usage.js";
import {dur} from "../../lib/fmt.js";
import {t} from "../../lib/i18n.js";

export function useUsageCells(props, {isSupervisor, threadScope, localWinFor}) {
  const usageCells = computed(() => {
    const t0 = props.thread || {};
    const u = t0.usage || {};
    const m = modelOf(u.model || t0.model);
    const winNow = localWinFor(threadScope()) || u.context_window;
    const ctx = fmtCtx(u.context_used, winNow, u.context_over === true);
    const ctxNote = [u.context_estimate ? t("按消息文本估算") : "", u.context_over ? t("用量已超上限") : ""]
      .filter(Boolean)
      .join("；");
    const spend = spendOf(u);
    const st = String(t0.status || "");
    const queued = st === "queued" || st === "open";
    const secs = Number.isFinite(Number(u.duration_ms))
      ? Math.round(Number(u.duration_ms) / 1000)
      : Number.isFinite(Number(t0.duration_sec))
        ? Number(t0.duration_sec)
        : null;
    const tok = (v) => (Number.isFinite(Number(v)) ? fmtTokens(v) : "");
    return [
      {
        k: t("模型"),
        v: m ? `${m.name}${m.ver ? ` ${m.ver}` : ""}` : t("未记录"),
        na: !m,
        tip: m ? t("实际调用 {m}", {m: m.raw}) : t("派单与日志均没有模型字段")
      },
      {
        key: "ctx",
        k: t("上下文"),
        v: ctx || t("未上报"),
        na: !ctx,
        pick: "ctx",
        tip: ctx ? ctxNote : t("日志没有上下文数据")
      },
      {
        k: t("输入"),
        v: tok(u.input_tokens) ? t("{n} token", {n: tok(u.input_tokens)}) : t("未上报"),
        na: !tok(u.input_tokens),
        tip: ""
      },
      {
        k: t("输出"),
        v: tok(u.output_tokens) ? t("{n} token", {n: tok(u.output_tokens)}) : t("未上报"),
        na: !tok(u.output_tokens),
        tip: ""
      },
      {
        key: "dur",
        k: t("耗时"),
        v: queued ? t("未开始") : secs === null ? t("无采样") : dur(secs),
        na: queued || secs === null,
        tip: queued ? t("排队中的派单不计耗时") : ""
      },
      {key: "spend", k: t("消耗"), v: spend.text || t("未上报"), na: !spend.text, tip: spend.tip},
    ];
  });

  // 工作进程标题行的用量格复用 usageCells，固定上下文 / 耗时 / 消耗三格；无数据时保留格子并由 na 样式弱化。
  const usageBriefCells = computed(() => usageCells.value.filter((c) => ["ctx", "dur", "spend"].includes(c.key)));

  function supervisorCtxText(c) {
    if (!c || typeof c.used !== "number") return "";
    const fallback =
      typeof c.limit === "number" && c.limit > 0 ? c.limit : typeof c.window === "number" && c.window > 0 ? c.window : 0;
    const lim = localWinFor("supervisor") || fallback;
    return fmtCtx(c.used, lim, c.over === true);
  }

  // 上下文与累计拆成“小标签 + 数值”，由 MetricBar 的 end 插槽渲染，排在流量类指标之后。
  const supervisorUsageCells = computed(() => {
    if (!isSupervisor.value) return [];
    const s = props.capitalist || {};
    const u = s.usage || {};
    const ctx = supervisorCtxText(s.context);

    // 按 `credit_unit` 显示累计值；`total_credit` 为 null 时显示“—”。
    const unit = String(u.credit_unit || "").trim();
    const isCredit = unit !== "";
    const raw = u.total_credit;
    const creditNum = raw === null || raw === undefined ? null : Number(raw);
    const credit = creditNum !== null && Number.isFinite(creditNum) && creditNum > 0 ? creditNum : null;
    const tokens = fmtTokens(u.total_tokens);
    const total = isCredit
      ? credit !== null
        ? `${Math.round(credit).toLocaleString("en-US")} ${t(unit || "积分")}`
        : ""
      : tokens
        ? `${tokens} ${t("token")}`
        : "";
    // 累计无数据时整格省略；上下文栏缺值时保留占位。
    const cells = [{k: t("上下文"), v: ctx || "—", na: !ctx, pick: "ctx"}];
    if (total) cells.push({k: t("累计"), v: total});
    return cells;
  });

  return {usageCells, usageBriefCells, supervisorUsageCells};
}

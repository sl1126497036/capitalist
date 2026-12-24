/**
 * 文本渲染：将事件与记录压成单行，并将内部编号换成界面编号。纯字符串处理。
 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {MessageSnapshotService, ThreadMessage} from "./MessageSnapshotService";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {zh} from "./ZhService";
import {WorkerLogService} from "../../worker/WorkerLogService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {MsgViewService} from "./MsgViewService";


export const MQ_KIND_LABEL: Record<string, string> = {
  stuck: "卡住",
  question: "询问方向",
  risk: "红线风险",
  deviation: "执行偏差",
  quality: "质量自评",
  blocked: "外部阻塞",
  progress: "进展",
  done: "报告完成",
};


export const MQ_DECISION_LABEL: Record<string, string> = {
  continue: "继续，不干预",
  nudge: "已纠正方向",
  requeue: "已重开该派单",
  pause_shard: "已暂停该分片",
  escalate: "已转人工裁决",
  accept: "报告通过",
  reject: "报告驳回",
};

export class MessageRenderService {
  private static instance: MessageRenderService | null = null;

  static of(): MessageRenderService {
    return (MessageRenderService.instance ??= new MessageRenderService());
  }

  // 只缓存全量页：不同 limit 只是同一份数据去掉末尾，无需分别计算。

  toolSummary(e: Record<string, unknown>): { text: string; cmd: string } {
    const tool = String(e.tool ?? "");
    const cmd = String(e.cmd ?? "");
    const verb =
      /^(Read|NotebookRead)$/.test(tool) ? "查文件"
        : /^(Write)$/.test(tool) ? "写文件"
          : /^(Edit|MultiEdit|NotebookEdit)$/.test(tool) ? "改文件"
            : /^(Grep|Search)$/.test(tool) ? "搜索"
              : /^(Glob)$/.test(tool) ? "找文件"
                : WorkerLogService.of().isShellTool(tool) ? "执行命令"
                  : tool || "工具调用";
    const desc = String(e.desc ?? "").trim().replace(/\s+/g, " ");
    if (desc !== "") return {text: desc.slice(0, 80), cmd};
    let short = cmd.trim().replace(/\s+/g, " ");
    if (WorkerLogService.of().isShellTool(tool)) {
      const {intent, waiting} = WorkerLogService.of().summarizeCommand(short);
      if (intent !== "") short = intent;
      else if (waiting) return {text: "等待", cmd};
    }
    short = short.slice(0, 80);
    return {text: short ? `${verb} ${short}` : verb, cmd};
  }

  /**
   * 进程号在显示时加 `#` 前缀（`2-P1` -> `#02-P1`）。
   *
   * 仅用于内部日志与排查。界面不展示进程号：看板文本统一经 {@link maskWorkerIds}
   * 改成任务号，工作进程叙述中出现的编号也会一并改写。
   */
  workerLabel(id: string): string {
    const s = String(id ?? "").trim();
    if (!s) return s;
    if (/^\d+-P\d+$/.test(s)) return IdFormatUtils.of().workerNoLabel(s);
    return s;
  }

  targetFromText(root: string, text: string): string {
    const m = /#\s*(\d{1,3})(?!\d)/.exec(String(text ?? ""));
    if (!m) return "";
    const no = Number(m[1]);
    if (!Number.isFinite(no) || no <= 0) return "";
    try {
      return String(ThreadNoService.of().dispatchOfThreadNo(root, no)?.id ?? "");
    } catch {
      return "";
    }
  }

  mqMessageText(e: Record<string, unknown>, rep: Record<string, unknown> | undefined): string {
    const body = String(rep?.text ?? e.text ?? "").trim();
    const evidence = String(rep?.evidence ?? e.evidence ?? "").trim();
    return [body, evidence ? `证据：\n${evidence}` : ""].filter(Boolean).join("\n\n");
  }

  mqTriageText(e: Record<string, unknown>): string {
    const decision = MQ_DECISION_LABEL[String(e.decision ?? "")] ?? "已处理";
    const why = String(e.why ?? "").trim();
    const say = String(e.say ?? "").trim();
    // 裁决层在模型彻底没给理由、DO 正文也为空时会落这句占位文案（内部记录与运行日志仍保留该文案）；
    // 卡片面向用户，不展示没有信息量的占位理由。
    const placeholderWhy = "(模型未给出理由)";
    // 三种情况不单独渲染理由行：理由为空；理由与答复是同一句（省略 WHY 时用同一正文兜底）；只剩占位文案。
    const whyLine = why && why !== say && why !== placeholderWhy ? `理由：${why}` : "";
    return [`处理结论：${decision}`, whyLine, say ? `答复：${say}` : ""]
      .filter(Boolean)
      .join("\n");
  }

  cmdReceiptText(e: Record<string, unknown>): string {
    const label = zh.cmd(e.action);
    // 指令参数里可能带分类标签（`[supervisor-copy] …`），那是调度用的会话键，不进界面。
    const arg = DirectiveRefRules.of().splitDirectiveTag(String(e.arg ?? "").trim()).body;
    const ok = e.ok === true;
    const reason = String(e.reason ?? "").trim();
    const detail = String(e.detail ?? "").trim();
    return [
      `指令：${label}${arg ? ` - ${arg}` : ""}`,
      `结果：${ok ? "已执行" : "失败"}`,
      !ok && reason ? `原因：${reason}` : "",
      detail ? `说明：${detail}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  verdictText(
    e: Record<string, unknown>,
    mq?: Map<string, Record<string, unknown>>,
    nos?: Map<string, string>,
    opts: { customPolicy?: boolean } = {},
  ): string {
    const name = String(e.event ?? e.kind ?? "");
    if (name === "mq_message") return MessageRenderService.of().mqMessageText(e, mq?.get(String(e.id ?? "")));
    if (name === "mq_triage") return MessageRenderService.of().mqTriageText(e);
    if (name === "supervisor_cmd") return MessageRenderService.of().maskDispatchIds(MessageRenderService.of().cmdReceiptText(e), nos);
    return MessageRenderService.of().maskDispatchIds(MessageSnapshotService.of().describeEvent(e, opts), nos);
  }

  // 正则转义，供编号按字面量匹配。
  private escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  maskDispatchIds(text: string, nos?: Map<string, string>): string {
    if (!text || !nos || nos.size === 0) return text;
    let out = text;
    /*
     * `nos` 的值统一为裸编号（不带 `#`）。新派单号（`2-2`）显示成派单号 `#02-2`，
     * 旧格式派单显示成任务号 `#02`；两者均经补 `#` 的统一规则，不各自拼。
     *
     * 已被 `#` 前缀的编号不再替换：正文若已被上游补过 `#`，二次替换会生成 `##3-1`。
     * 前后须为非编号字符，避免从 `13-1`、`3-12` 这类更长串里切出片段；
     * 字母同样算标识符的一部分：会话键 `x92-1` 不是派单号，补 `#` 会将其写成 `x#92-1`，
     * 让人以为那是可抄写的编号。
     */
    for (const [id] of nos) {
      if (!id) continue;
      const raw = nos.get(id);
      if (!raw) continue;
      // 新派单号显示成派单号 `#02-2`，旧格式派单显示成任务号 `#02`；均经 idMap 统一补 `#` 与两位任务号。
      const label = /^\d+-\d+$/.test(id)
        ? IdFormatUtils.of().dispatchNoLabel(id)
        : /^\d+$/.test(raw)
          ? IdFormatUtils.of().taskNoLabel(Number(raw))
          : `#${raw}`;
      out = out.replace(new RegExp(`(?<![\\w#-])${MessageRenderService.of().escapeRe(id)}(?![\\d-])`, "g"), label);
    }
    return out;
  }

  /**
   * 将进程号换成任务号：`6-P1` 换成 `#06`。界面只显示任务号与派单号，进程号是调度内部标识。
   * 进程号会经监工分诊文本、工作进程叙述与目录路径进入界面，来源太多，只能在出口统一改写。
   * 仅供内部使用；外部统一走 {@link maskBoardText} / {@link maskThreadMessage}，避免出现第二套规则。
   * 已带 `#` 的不替换，前后一位不能是字母、数字、下划线或 `-`；路径中的进程号同样替换，
   * 替换后路径仍指向真实目录。
   */
  private maskWorkerIds(text: string): string {
    const s = String(text ?? "");
    if (!s) return s;
    return s.replace(/(?<![\w#-])(\d{1,4})-P(\d{1,4})(?![\w-])/g, (_m, no: string) =>
      IdFormatUtils.of().taskNoLabel(Number(no)),
    );
  }

  /**
   * 任意界面文本的出口：进程号换成任务号，再按编号表给派单号补 `#`。
   *
   * 用于不属于消息对象的零散文本，如会话摘要的说明字段与概览提示。
   * 顺序固定：先替换进程号，再改写派单号。反序会先将 `6-1` 变成 `#06-1`，进程号
   * 前一位成了 `-`，反而躲开匹配。
   */
  maskBoardText(text: string, nos?: Map<string, string>): string {
    /*
     * 旧派单正文里的 `[@行号]` 标记已停用：插话编号统一为消息编号，历史正文里的这段不再显示。
     * 只去除方括号内的行号，不改动 `PARENT: @1` 这类结构指令写法。
     */
    const clean = String(text ?? "").replace(/\[@\d+\]\s*/g, "");
    return MessageRenderService.of().maskDispatchIds(MessageRenderService.of().maskWorkerIds(clean), nos);
  }

  /**
   * 界面消息的唯一出口。所有下发到前端的消息均在这里改写一次，调用方只传消息，不判断字段；
   * 新增可读字段也要在这里登记，否则会出现第二套规则。
   * 正文与说明文字（`text`、`reason`、`detail`、引用与指令）均做脱敏和编号替换；
   * 命令与工具名只替换进程号，不动派单号，否则用户照抄界面上的命令会执行失败。
   */
  maskThreadMessage(m: ThreadMessage, nos?: Map<string, string>): ThreadMessage {
    const body = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    const raw = (v: unknown): string => MessageRenderService.of().maskWorkerIds(String(v ?? ""));
    return {
      ...m,
      text: body(m.text),
      tool: raw(m.tool),
      cmd: raw(m.cmd),
      ...(m.reason ? {reason: body(m.reason)} : {}),
      ...(m.detail ? {detail: body(m.detail)} : {}),
      ...(m.quote ? {quote: body(m.quote)} : {}),
      ...(m.quote_text ? {quote_text: body(m.quote_text)} : {}),
      ...(m.action ? {action: body(m.action)} : {}),
      ...(m.arg ? {arg: body(m.arg)} : {}),
      ...(m.acceptance ? {acceptance: body(m.acceptance)} : {}),
      // 工具结果是文件或命令的原文，按正文同样的规则改写编号。
      ...(m.result ? {result: body(m.result)} : {}),
      /*
       * 插话编号是命令里照抄的标识，只替换进程号、不动派单号：改动后 `--outcome` 就对不上记录。
       */
      ...(Array.isArray(m.open_directives)
        ? {open_directives: m.open_directives.map((x) => ({ref: raw(x.ref), text: body(x.text)}))}
        : {}),
      ...(Array.isArray(m.debug) ? {debug: m.debug.map((x) => body(x))} : {}),
    };
  }

  /**
   * 答复正文的流式出口：过滤控制行后逐块交给遮盖出口，判据与 `stripControlLines` 相同。
   * 正文收到即推、不等换行；整段攒齐再发会失去逐字显示效果。行首可能构成控制行时暂缓推送。
   * 行内动作段随行尾处理；写在行中间的极少数会实时显示，收尾时由落成正文覆盖。
   */
  replyStream(send: (d: Record<string, unknown>) => void, nos?: Map<string, string>): {
    onDelta: (d: { kind?: string; text?: string }) => void;
    flush: () => void;
  } {
    const look = MsgViewService.of();
    const mask = MessageRenderService.of().maskStream(send, nos);
    // 尚未换行的当前行，以及已经推送的字符数。
    let line = "";
    let shown = 0;
    // 推过正文后另起一行才补换行：整篇拼接后与 `stripControlLines` 的结果逐字相同。
    let wrote = false;
    const push = (text: string, fresh: boolean): void => {
      if (!text.trim()) return;
      mask.onDelta({kind: "text", text: fresh && wrote ? `\n${text}` : text});
      wrote = true;
    };
    /*
     * 收一行：行首尚未推送时整行过滤；已经逐字推送过则不再重发。
     */
    const endLine = (): void => {
      if (!shown) push(look.visibleLine(line), true);
      line = "";
      shown = 0;
    };
    return {
      onDelta: (d: { kind?: string; text?: string }): void => {
        // 思考与工具帧不含控制行，原样交给遮盖出口，不参与分行缓冲。
        if (String(d?.kind ?? "") !== "text") {
          mask.onDelta(d);
          return;
        }
        const chunk = String(d.text ?? "");
        let from = 0;
        for (let i = 0; i < chunk.length; i += 1) {
          if (chunk[i] !== "\n") continue;
          line += chunk.slice(from, i);
          endLine();
          from = i + 1;
        }
        line += chunk.slice(from);
        if (look.controlHeadPending(line) || shown >= line.length) return;
        push(line.slice(shown), shown === 0);
        shown = line.length;
      },
      flush: (): void => {
        endLine();
        mask.flush();
      },
    };
  }

  /**
   * 流式增量的出口：`onDelta` 逐字输出模型正文，进程号可能被切成两块（`6-` 与 `P1`），逐块改写会漏掉，故保留一段尾部缓冲、
   * 与下一块拼接后再判断。尾部 12 个字符足以覆盖 `9999-P9999` 这一最长形态，代价是首字延迟十余个字符，影响可忽略。
   * 只缓冲正文与思考两类；工具帧原样转发（工具名不含编号）。调用方在流结束时必须调用 `flush()`，否则尾部内容不会输出。
   */
  private maskStream(send: (d: Record<string, unknown>) => void, nos?: Map<string, string>) {
    const TAIL = 12;
    let pending = "";
    let kind = "text";
    const flush = (): void => {
      if (!pending) return;
      const text = MessageRenderService.of().maskBoardText(pending, nos);
      pending = "";
      if (text) send({kind, text});
    };
    return {
      onDelta: (d: { kind?: string; text?: string }): void => {
        const k = String(d?.kind ?? "");
        if (k !== "text" && k !== "thinking") {
          send(d as Record<string, unknown>);
          return;
        }
        if (k !== kind) {
          flush();
          kind = k;
        }
        pending += String(d.text ?? "");
        if (pending.length <= TAIL) return;
        const cut = pending.length - TAIL;
        const head = MessageRenderService.of().maskBoardText(pending.slice(0, cut), nos);
        pending = pending.slice(cut);
        if (head) send({kind, text: head});
      },
      flush,
    };
  }

  fingerprint(e: object): string {
    const r = e as Record<string, unknown>;
    const s = [
      String(r.at ?? ""),
      String(r.event ?? r.kind ?? ""),
      String(r.tool ?? ""),
      String(r.cmd ?? ""),
      String(r.dispatch ?? ""),
      String(r.worker ?? ""),
      String(r.text ?? r.reason ?? r.note ?? ""),
    ].join("|");
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
}

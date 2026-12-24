/** 单个会话的详情：消息流、行动记录与文件锁视图。 */

import {FileLockModel} from "../../../model/record/FileLockModel";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {MessageLogsService} from "../message/MessageLogsService";
import {MessageStreamService} from "../message/MessageStreamService";
import {MessageIncrementRules} from "../message/MessageIncrementRules";
import {DELIVERED} from "../message/IdentityService";
import {MessageRenderService} from "../message/MessageRenderService";
import {MsgViewService} from "../message/MsgViewService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import type {ThreadKind, ThreadMessage, ThreadRole} from "../message/MessageSnapshotService";
import {SourcesService} from "../message/SourcesService";
import {ThreadStateService} from "./ThreadStateService";
import {RELAY_PREFIX} from "../../context/TermsService";


// 事件尾读上限：只读最近 2MB，历史消息由会话记录负责。
const EVENTS_TAIL_BYTES = 2_000_000;

// 同一句话的两次记录在 5 秒内算同一条；已执行答复与本条消息在 10 秒内算同一条。
const SAME_SAID_MS = 5_000;

const SAME_ACTED_MS = 10_000;


// 文件锁数值：只报前 20 把与总数，面板据此显示占用概览。
interface LockView {
  count: number;
  items: Array<{ path: string; mode: string; holder: string; since: string; age_sec: number }>;
}


// `/api/thread` 的响应主体：消息已合并、已掩码。
interface ThreadDetail {
  since: number;
  total: number;
  truncated: boolean;
  next_since: number;
  messages: ThreadMessage[];
}

export class ThreadFlowService {
  private static instance: ThreadFlowService | null = null;

  static of(): ThreadFlowService {
    return (ThreadFlowService.instance ??= new ThreadFlowService());
  }

  buildLockView(root: string): LockView {
    try {
      const {locks} = FileLockModel.of().lockStatus(root);
      const nowMs = Date.now();
      return {
        count: locks.length,
        items: locks.slice(0, 20).map((e) => {
          const beat = Date.parse(e.beat);
          return {
            path: e.path,
            mode: e.mode,
            holder: e.holder,
            since: e.since,
            age_sec: Number.isFinite(beat) ? Math.max(0, Math.round((nowMs - beat) / 1000)) : -1,
          };
        }),
      };
    } catch {
      return {count: 0, items: []};
    }
  }

  /**
   * 当前会话的对话记在哪些 thread 标识下。
   *
   * 工作进程会话与其派单分片一一对应：有分片按分片匹配，无分片时按 lineage 尾段匹配
   * 重派前的旧会话，避免同一任务重派后对话断成两段。
   */
  private talkIdsOf(root: string, id: string, shard: string): Set<string> {
    const workers = WorkersModel.of().listWorkers(root);
    const {
      shard: sh,
      lineageTail: linTail
    } = ThreadStateService.of().parseThreadKey(id, shard, workers.map((w) => String(w.shard ?? "")));
    const rows = linTail ? DispatchReadsModel.of().readDispatches(root) : [];
    return new Set([
      id,
      ...workers
        .filter((w) => {
          if (sh) return String(w.shard ?? "").trim().toLowerCase() === sh;
          if (String(w.shard ?? "").trim()) return false;
          if (!linTail) return true;
          const d = w.dispatch ? rows.find((x) => x.id === w.dispatch) : undefined;
          return String((d as { lineage?: string } | undefined)?.lineage ?? "").endsWith(linTail);
        })
        .map((w) => w.id),
    ]);
  }

  // 已执行答复（`acted: true`）：正文与某条消息同源时并入该条，剩余的另起一条。
  private mergeActedEcho(
    e: Record<string, unknown>,
    role: ThreadRole,
    baseMessages: readonly ThreadMessage[],
    threadId: string,
    touched?: Map<string, number>,
  ): ThreadMessage | null {
    const replyText = String(e.reply ?? "");
    const body = String((e as { dispatch_text?: unknown }).dispatch_text ?? e.want ?? "");
    // 派单正文可能带任务编号前缀（如 `#03 ...`），而转告气泡只落正文本身；比对与去重统一用两种形态。
    const bodyClean = body.replace(/^\s*#\s*\d{1,4}\s*/, "");
    const bodyVariants = [body, bodyClean].filter(Boolean);
    const leftovers = (bodyVariants.length ? bodyVariants : [body]).map((b) =>
      MsgViewService.of().stripDispatchEcho(replyText, b),
    );
    const leftover = leftovers.reduce((best, cur) => (cur.length < best.length ? cur : best), replyText);
    const atN = Date.parse(String(e.at ?? "")) || 0;
    // 同一时间窗内才算同一条。
    const near = (m: ThreadMessage): boolean => Math.abs((Date.parse(String(m.at ?? "")) || 0) - atN) < SAME_ACTED_MS;
    const hit = body
      ? baseMessages.find((m) => {
        if (!near(m)) return false;
        if (m.kind === "say" && m.role === "supervisor") {
          /*
           * 追加气泡的正文就是追加原文。监工发送给工作进程时会添加转告前缀，旧记录使用
           * `amend <正文>` 格式；三种形态对应同一次追加，补充说明据此并入气泡。
           */
          const said = TextUtils.bodyKey(m.text);
          return bodyVariants.some((b) =>
            said === TextUtils.bodyKey(b) || said === TextUtils.bodyKey(`${RELAY_PREFIX}${b}`) || said === TextUtils.bodyKey(`amend ${b}`),
          );
        }
        if (m.kind === "verdict") {
          const vt = String(m.text ?? "");
          return vt.startsWith("派单 ") && vt.includes("追加内容") && TextUtils.bodyKey(vt).includes(TextUtils.bodyKey(bodyClean));
        }
        if (m.kind === "dispatch") {
          const textKey = TextUtils.bodyKey(String(m.text ?? ""));
          return bodyVariants.some((b) => textKey.includes(TextUtils.bodyKey(b)));
        }
        return false;
      })
      : undefined;
    if (hit) {
      if (leftover) {
        hit.text = `${hit.text}\n${leftover}`;
        // 记录被补充说明改写的目标气泡及其答复时刻，增量取数据此把改写后的气泡重新下发。
        const replyAt = SourcesService.of().atTs(e.at);
        touched?.set(hit.id, Math.max(touched?.get(hit.id) ?? 0, replyAt));
      }
      return null;
    }
    if (!leftover) return null;
    const chMsgId = String((e as { msg_id?: unknown }).msg_id ?? "").trim();
    return {
      id: chMsgId || String(MessageRenderService.of().fingerprint(e)),
      at: String(e.at ?? ""),
      role,
      kind: "say",
      text: leftover,
      tool: "",
      cmd: "",
      status: "",
      thread: threadId,
    } as ThreadMessage;
  }

  // 同一条用户消息在两条路径各生成一条时判定为同一条。
  private sameSaid(a: ThreadMessage, b: ThreadMessage): boolean {
    if (String(a.role) !== "user" || String(b.role) !== "user") return false;
    const ka = String(a.text ?? "").trim();
    if (!ka || ka !== String(b.text ?? "").trim()) return false;
    const ta = Date.parse(String(a.at ?? "")) || 0;
    const tb = Date.parse(String(b.at ?? "")) || 0;
    return Math.abs(ta - tb) < SAME_SAID_MS;
  }

  /**
   * 合成单条会话的消息流。
   *
   * @param root 任务根。
   * @param id 会话 id。
   * @param shard 分片标识，空串表示按 lineage 归属。
   * @param opts 分页：`limit` 为条数上限，`since` 为增量起点。
   */
  buildThreadDetail(
    root: string,
    id: string,
    shard: string,
    opts: { limit: number; since: number },
  ): ThreadDetail {
    const sinceSec = Number.isFinite(opts.since) && opts.since > 0 ? opts.since : 0;
    /*
     * 合并与去重以完整窗口为依据，增量游标只负责裁剪最终返回的消息。
     * 若以经 since 裁剪后的消息做匹配，目标气泡落在游标之前时，已并入的答复会被误判为新消息，
     * 每轮增量都重新下发，界面上表现为气泡短暂出现后消失。
     */
    const base = MessageStreamService.of().messages(root, id, shard, {limit: opts.limit});
    const talkIds = ThreadFlowService.of().talkIdsOf(root, id, shard);
    const talkRows = MessageLogsService.of().readJsonlFromTail(SourcesService.of().eventsFile(root), EVENTS_TAIL_BYTES).filter((e) => {
      const n = String(e.event ?? e.kind ?? "");
      return (n === "supervisor_chat_ask" || n === "supervisor_reply") && talkIds.has(String(e.thread ?? ""));
    });

    // 并入补充说明后正文被改写的消息编号及其答复时刻，供下方的增量裁剪判断是否重新下发。
    const touched = new Map<string, number>();
    const saidRows = base.messages.filter((m) => m.role === "user" && m.kind === "say");
    const said = new Set(saidRows.map((m) => TextUtils.bodyKey(m.text)));

    const talk = talkRows
      .filter((e) => {
        const isAsk = String(e.event ?? e.kind) === "supervisor_chat_ask";
        if (!isAsk) return true;
        if (!said.has(TextUtils.bodyKey(e.text))) return true;
        const askAt = Date.parse(String(e.at ?? "")) || 0;
        return !saidRows.some((m) => {
          if (TextUtils.bodyKey(m.text) !== TextUtils.bodyKey(e.text)) return false;
          const sayAt = Date.parse(String(m.at ?? "")) || 0;
          return Math.abs(askAt - sayAt) < SAME_SAID_MS;
        });
      })
      .map((e) => {
        const isAsk = String(e.event ?? e.kind) === "supervisor_chat_ask";
        // 角色以写入时的 from 字段为准，旧记录缺该字段时才按事件名判定。
        const from = String((e as { from?: unknown }).from ?? "");
        const role: ThreadRole =
          from === "user" || from === "supervisor" || from === "worker" ? (from as ThreadRole) : ((isAsk ? "user" : "supervisor") as ThreadRole);
        if (!isAsk && (e as {
          acted?: unknown
        }).acted === true) return ThreadFlowService.of().mergeActedEcho(e, role, base.messages, id, touched);
        const chMsgId = String((e as { msg_id?: unknown }).msg_id ?? "").trim();
        return {
          id: chMsgId || String(MessageRenderService.of().fingerprint(e)),
          at: String(e.at ?? ""),
          role,
          kind: "say" as ThreadKind,
          text: isAsk ? String(e.text ?? "") : String(e.reply ?? ""),
          tool: "",
          cmd: "",
          status: "",
          // 对话层的提问写入事件记录时，收件方/监工/工作进程已读取，状态恒为已送达。
          ...(isAsk ? {delivery: DELIVERED} : {}),
          ref: "",
          unread: false,
          thread: id,
          // 技能随提问一同落盘，气泡按所选名单出标签；正文只保留用户原文。
          ...(isAsk && Array.isArray((e as { skills?: unknown }).skills)
            ? {skills: ((e as { skills: unknown[] }).skills ?? []).map((x) => String(x)).filter(Boolean)}
            : {}),
          // 引用随事件原样下发，写入时已持久化，重建与实时发送同一规则。
          ...(isAsk && String((e as { quote?: unknown }).quote ?? "")
            ? {
              quote: String((e as { quote?: unknown }).quote),
              ...(String((e as { quote_text?: unknown }).quote_text ?? "")
                ? {quote_text: String((e as { quote_text?: unknown }).quote_text)}
                : {}),
            }
            : {}),
        } as ThreadMessage;
      })
      .filter((m): m is ThreadMessage => m !== null)
      .filter((m) => m.text.trim() !== "");

    const baseKept = base.messages.filter((m) => !talk.some((t0) => ThreadFlowService.of().sameSaid(m, t0)));
    const combined = [...baseKept, ...talk]
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .map((m) => MessageRenderService.of().maskThreadMessage(m, ThreadNoService.of().dispatchNoTable(root)));

    // 增量裁剪与消息投影共用同一套规则：工具结果晚到、答复补充说明的改写、运行中进程尾部片段都要补发。
    const fresh = MessageIncrementRules.of().visibleOf(combined, {
      since: sinceSec,
      live: base.live,
      touched,
    });
    const limit = Math.min(Math.max(Number(opts.limit) || 400, 1), 2000);
    const messages = fresh.length > limit ? fresh.slice(fresh.length - limit) : fresh;

    // 游标只前进不后退；无新增时停在调用方传入的位置，避免前端反复触发全量取数。
    const nextSince = MessageIncrementRules.of().cursorOf(messages, sinceSec, touched);
    const total = base.total + talk.length;
    /*
     * 全量取数时窗口装不下全部消息，或增量重放的新消息/被窗口裁掉的旧消息超过上限，才标记截断。
     * 增量起点早于窗口最早一条时，窗口前被裁掉的消息可能落在游标之后；此时必须标记，由前端转全量补齐。
     */
    const windowStart = base.messages.length > 0 ? SourcesService.of().atTs(base.messages[0]!.at) : 0;
    const clippedWindow = base.total > base.messages.length && windowStart > sinceSec;
    const truncated = sinceSec > 0 ? fresh.length > messages.length || clippedWindow : total > messages.length;

    ThreadStateService.of().markThreadSeen(root, id);
    return {since: opts.since, total, truncated, next_since: nextSince, messages};
  }
}

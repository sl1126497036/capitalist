/** 引用与插话：解析引用目标、写入带引用的指令，并调用 CLI 完成命令。 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../../loop/DirectivesService";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {MsgIdModel} from "../../../model/message/MsgIdModel";
import {TasksModel} from "../../../model/record/TasksModel";
import {ChatDirectionService} from "../chat/ChatDirectionService";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {REOPEN_GRANT} from "../../../domain/dispatch/ReopenRules";
import {PauseService, type PauseOutcome, type ResumeOutcome} from "../../loop/PauseService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {MessageStreamService} from "../message/MessageStreamService";
import {ThreadsService} from "../thread/ThreadsService";
import {spawnSync} from "node:child_process";
import {join} from "node:path";


// 已结束且可重派的四种状态；open / claimed 由调用处单独放行。
const REDISPATCH_FROM: ReadonlySet<string> = new Set([
  DISPATCH_STATUS.done,
  DISPATCH_STATUS.failed,
  DISPATCH_STATUS.review,
  DISPATCH_STATUS.canceled,
]);

export class CmdQuoteService {
  private static instance: CmdQuoteService | null = null;

  static of(): CmdQuoteService {
    return (CmdQuoteService.instance ??= new CmdQuoteService());
  }

  /**
   * 命令引用与派单操作：定位被引用的指令、改写引用、重开派单、调用 CLI。
   *
   * 是命令层的执行细节，不组装视图，也不发 HTTP。
   */
  quoteDispatchLabel(root: string, msgId: string): string {
    const id = String(msgId ?? "").trim();
    if (!id) return "";
    const hits = DispatchReadsModel.of().readDispatches(root).filter((x) => {
      // 引用目标就是对应派单本身（旧引用存派单号）。
      if (String(x.id ?? "") === id) return true;
      const list = Array.isArray((x as { src_msgs?: string[] }).src_msgs)
        ? ((x as { src_msgs?: string[] }).src_msgs as string[])
        : [];
      return list.includes(id) || String((x as { src_msg?: string }).src_msg ?? "") === id;
    });
    if (hits.length === 0) return "";
    const noTable = ThreadNoService.of().dispatchNoTable(root);
    const nos = hits.map((d) => noTable.get(String(d.id)) ?? "").filter(Boolean);
    return nos.length ? nos.map((n) => IdFormatUtils.of().dispatchNoLabel(n)).join("、") : "";
  }

  sayArgsOf(input: {
    text: string;
    thread?: string;
    msgId?: string;
    shard?: string;
    lineage?: string;
    dispatch?: string;
    // 随消息携带的技能名，写入插话记录的 skills 字段，气泡据此出标签。
    skills?: string[];
  }): string[] {
    const args = ["say", input.text];
    // 排队行的会话 id 是 shard:<分片>，写 --thread 前先还原成分片。
    const rawThread = String(input.thread ?? "").trim();
    const fromThread = /^shard:(.+)$/.exec(rawThread)?.[1] ?? "";
    const thread = fromThread ? "" : rawThread;
    const shard = String(input.shard ?? "").trim() || fromThread;
    const lineage = String(input.lineage ?? "").trim();
    const dispatch = String(input.dispatch ?? "").trim();
    if (dispatch) args.push("--target", dispatch);
    else if (thread) args.push("--target", thread);
    if (lineage) args.push("--lineage", lineage);
    if (shard) args.push("--shard", shard);
    if (thread) args.push("--thread", thread);
    if (input.msgId) args.push("--msg-id", input.msgId);
    const skills = (input.skills ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
    if (skills.length) args.push("--skills", skills.join(","));
    return args;
  }

  writeQuotedDirect(
    root: string,
    input: {
      text: string;
      shard?: string;
      thread?: string;
      quote: string;
      quoteText: string;
      msgId?: string;
      lineage?: string;
      target?: string;
      // 随该插话下发的技能名；气泡按所选名单出标签。
      skills?: string[];
      // 请求声明的承接方；默认按会话归属判定，与对话路由读同一个入口。
      via?: string;
    },
  ): boolean {
    /*
     * 写入统一经 appendDirective 入口处理自身编号、`at` 同毫秒顺延与 `direct_inject`
     * 事件，并按会话归属记录方向。若自行拼装记录写盘，同一毫秒连续写入两条时引用会指向同一行，
     * 结论也会写到相邻记录上。
     */
    const no = TasksModel.of().taskNoOfDispatchId(String(input.target ?? "")) || "S0";
    const identity =
      String(input.msgId ?? "").trim() ||
      MsgIdModel.of().msgId(
        no,
        ChatDirectionService.of().chatDirectionOf({
          ...(input.thread !== undefined ? {thread: input.thread} : {}),
          ...(input.via !== undefined ? {via: input.via} : {}),
        }),
      );
    const rec = DirectivesService.of().appendDirective(root, {
      text: input.text,
      shard: input.shard ? input.shard : null,
      ...(input.thread ? (DirectiveRefRules.of().isWorkerRef(input.thread) ? {thread: input.thread} : {lane: input.thread}) : {}),
      ...(input.lineage ? {lineage: input.lineage} : {}),
      ...(input.target ? {target: input.target} : {}),
      msgId: identity,
      quote: input.quote,
      quoteText: input.quoteText,
      via: "user",
      ...(input.skills?.length ? {skills: input.skills} : {}),
    });
    return Boolean(rec);
  }

  reopenDispatch(root: string, thread: string, shard = ""): { ok: boolean; reason: string; id?: string } {
    const rows = DispatchReadsModel.of().readDispatches(root);
    let last: Dispatch | undefined;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const d = rows[i];
      if (d && String(d.worker ?? "") === thread) {
        last = d;
        break;
      }
    }
    if (!last && shard) {
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const d = rows[i];
        if (d && String(d.shard ?? "") === shard) {
          last = d;
          break;
        }
      }
    }
    if (!last) return {ok: false, reason: "未找到对应的派单记录"};
    if (last.status === DISPATCH_STATUS.open || last.status === DISPATCH_STATUS.claimed) return {ok: true, reason: ""};
    if (!REDISPATCH_FROM.has(String(last.status))) {
      return {ok: false, reason: "当前派单状态不允许重派"};
    }
    /*
     * 一次写清状态与唤醒时刻：分两次写会留下“已是 `open` 而 `wake_at` 为空”的中间态，
     * 监工每轮补暂停标记会在这段中间态上将派单重新标回暂停。
     * 唤醒须写入时间戳，全局暂停期间据此跳过用户已单独唤醒的派单。
     */
    const woken = DispatchWriteModel.of().requeueDispatch(root, String(last.id), REOPEN_GRANT.user, "用户重新派发");
    if (!woken.ok) {
      return {
        ok: false,
        reason: woken.reason === "lock_busy" ? "记录被占用，稍后重试" : `该派单不可重派（${woken.reason}）`,
      };
    }
    LedgerModel.of().recordEvent(root, "dispatch_wake", {
      dispatch: last.id,
      shard: last.shard ?? "",
      worker: last.worker ?? "",
      from: last.status,
    });
    return {ok: true, reason: "", id: String(last.id)};
  }

  // 调用 dist/api/cli/CliEntry.js，参数以数组传递，不经过 shell、不拼接字符串。
  runCli(args: string[]): { code: number; stdout: string; stderr: string } {
    // 本文件编译后在 dist/service/board/，CLI 在 dist/api/cli/，上两级到 dist 后再进 api。
    const cli = join(__dirname, "..", "..", "..", "api", "cli", "CliEntry.js");
    const r = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    return {
      code: typeof r.status === "number" ? r.status : 1,
      stdout: String(r.stdout ?? "").trim(),
      stderr: String(r.stderr ?? "").trim() || String(r.error ?? ""),
    };
  }

  /**
   * 暂停与恢复走 `PauseModel` 的同一对函数：看板不再自行写文件，
   * 否则派单标记与全局暂停会各写一半。
   */
  setPause(root: string, reason: string): PauseOutcome {
    return PauseService.of().pauseAll(root, "board", reason || "看板暂停调度");
  }

  // 解除暂停并清除派单标记；失败时抛错，由调用方返回给用户。
  clearPause(root: string): ResumeOutcome {
    const r = PauseService.of().resumeAll(root, "board");
    if (!r.ok) throw new Error(`暂停状态删除失败：${r.error || "未知原因"}`);
    return r;
  }

  workerOfThread(root: string, threadId: string, shard: string): string {
    const id = String(threadId ?? "").trim();
    /*
     * 入参可能是会话 id（t/xxxx），也可能是工作进程 id（"4"）：
     * 看板的中断与换模型按钮下发的是 `t.worker || t.id`，直接以进程 id 查找。
     * 先按进程 id 查一次，再按会话解析；均未命中时才改按分片查找。
     */
    if (id) {
      const direct = WorkersModel.of().listWorkers(root).find(
        (w) => String(w.id) === id && (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
      if (direct) return direct.id;
    }
    const t = id ? ThreadsService.of().buildThreads(root).find((x) => x.id === id) : undefined;
    // 会话上的 worker 可能已经退出（历史会话），只有仍在运行/启动中的才可作为中断目标。
    if (t && t.worker) {
      const live = WorkersModel.of().listWorkers(root).find(
        (w) => String(w.id) === String(t.worker) && (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
      if (live) return live.id;
    }
    if (shard) {
      const w = WorkersModel.of().listWorkers(root)
        .filter((x) => (x.shard ?? "") === shard && (x.status === WORKER_STATUS.running || x.status === WORKER_STATUS.starting))
        .pop();
      if (w) return w.id;
    }
    return "";
  }

  // 接管与交还的粒度是分片；只给 id 时必须反查分片。
  shardOfThread(root: string, id: string): string {
    if (!id) return "";
    const t = ThreadsService.of().buildThreads(root).find((x) => x.id === id);
    if (t) return t.shard || "";
    return id.startsWith("shard:") ? id.slice(6) : "";
  }

  resolveQuoteText(root: string, thread: string, ref: string, fallback: string): string {
    const cut = (s: string): string =>
      AttachmentsRules.of().stripAttachments(String(s || "")).replace(/\s*\n\s*/g, " ").trim().slice(0, 200);
    try {
      const {messages} = MessageStreamService.of().messages(root, thread, "", {limit: 500, logTailBytes: 512 * 1024});
      // 旧引用存的是派单号（`19-1`）：派单卡改为消息编号后，按 `no` 字段再认一次。
      const hit = messages.find((m) => m.id === ref || (m.no && String(m.no) === ref));
      if (hit) {
        const t = cut(hit.text);
        if (t) return t;
      }
    } catch {
      // 投影失败时退回前端摘要。
    }
    return cut(fallback);
  }
}

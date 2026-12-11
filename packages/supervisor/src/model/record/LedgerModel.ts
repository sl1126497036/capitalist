/**
 * 记录：违规、事件、待复核、会话的文件读写。
 * 与归档的 Python 实现共用同一份 `.capitalist/`，同一任务可由任一套实现接手，因此字段名按 Python 侧对齐。
 */


import {ViolationLedgerModel} from "./ViolationLedgerModel";
import {SessionLedgerModel} from "./SessionLedgerModel";
import {statSync} from "node:fs";

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "./PathLayoutModel";


// 本文件的阈值。调参只改本处。
const LIMITS = Object.freeze({

  dedupeWindowSec: 60,

  reviewKeep: 60,
  // 心跳文件的行数上限与整理间隔：每 240 轮（默认 5 秒一轮，约 20 分钟）整理一次，保留最近 1200 行。
  tickKeepRows: 1_200,
  tickCompactEvery: 240,
});

// 心跳文件的滚动参数，供 recordTick 直接引用。
const TICK_KEEP_ROWS = LIMITS.tickKeepRows;
const TICK_COMPACT_EVERY = LIMITS.tickCompactEvery;


// 本模块的可变状态。模块外不可见。
const state = {
  // 节流状态：进程内，不写入磁盘。监工重启后重新计数，代价只是多一条记录。
  throttleState: new Map<string, { at: number; n: number }>(),
};


// 一个会话的记录。
export interface SessionEntry {
  role: string;
  first_seen: string;
  last_seen: string;
  retired: boolean;
  tokens?: number;
  compacts?: number;
  note?: string;
}


type Sessions = Record<string, SessionEntry>;


// 一条违规记录。写入 `.capitalist/violations.jsonl`。
export interface ViolationRecord {
  at?: string;
  at_ts?: number;
  session?: string;
  role?: string;
  kind?: string;
  rule?: string;
  label?: string;
  fix?: string;
  evidence?: string;
  decision?: string;
  // 同一规则在本会话的第几次
  nth?: number;
  // 1 / 2 / 3，与归档的 Python 实现一致
  level?: number | string;
  resolved?: boolean;
  resolved_at?: string;
}


// 记一条违规所需的入参。
export interface ViolationInput {
  rule: string;
  label: string;
  fix?: string | undefined;
  evidence: string;
  // 规则强度或流程判定：BLOCK / NEED_USER / REJECT / FORCED
  decision?: string | undefined;
  kind?: string;
  session?: string;
  /**
   * 每轮都会重新扫描回复类内容，同一句话因此会反复命中；若按句子去重，计数会立刻
   * 升到第 3 次。需要按内容去重时传 true：同一内容只记录一次，直到被 resolve。
   */
  forever?: boolean;
}


// 一条待复核记录。
export interface ReviewRecord {
  at?: string;
  at_ts?: number;
  session?: string;
  role?: string;
  rule?: string;
  label?: string;
  why?: string;
  evidence?: string;
  decision?: string;
  resolved?: boolean;
}

export class LedgerModel {
  private static instance: LedgerModel | null = null;

  static of(): LedgerModel {
    return (LedgerModel.instance ??= new LedgerModel());
  }

  // 事件记录的绝对路径：`<root>/.capitalist/ledger/events.jsonl`。
  eventsPath(root: string): string {
    return ledgerLoc.events(root);
  }

  /**
   * 事件文件的指纹（大小 + 修改时间）：读一次即可判断有没有新事件。
   * 文件尚未创建时给空串，调用方按没有变化处理。
   */
  eventsStamp(root: string): string {
    try {
      const st = statSync(LedgerModel.of().eventsPath(root));
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return "";
    }
  }

  // 心跳节拍的绝对路径：`<root>/.capitalist/ledger/ticks.jsonl`。
  ticksPath(root: string): string {
    return ledgerLoc.ticks(root);
  }

  // 记一轮心跳：每轮一条、空转也记录，单独成文件并按行数滚动。
  // 放进事件记录时，空转几小时就会将较早的派单事件挤出读取窗口，
  // 会话里的申报、回报与裁决随之丢失。
  recordTick(root: string, n: number): void {
    const file = LedgerModel.of().ticksPath(root);
    JsonFileUtils.of().appendJsonl(file, {
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      event: "supervisor_tick",
      kind: "supervisor_tick",
      n,
    });
    if (n % TICK_COMPACT_EVERY !== 0) return;
    const rows = JsonFileUtils.of().readJsonl(file);
    if (rows.length > TICK_KEEP_ROWS) JsonFileUtils.of().writeJsonl(file, rows.slice(-TICK_KEEP_ROWS));
  }

  // 违规记录的绝对路径：`<root>/.capitalist/ledger/violations.jsonl`。
  violationsPath(root: string): string {
    return ledgerLoc.violations(root);
  }

  // 待复核队列的绝对路径：`<root>/.capitalist/ledger/review.jsonl`。
  reviewPath(root: string): string {
    return ledgerLoc.review(root);
  }

  // 会话记录的绝对路径：`<root>/.capitalist/ledger/sessions.json`。
  sessionsPath(root: string): string {
    return ledgerLoc.sessions(root);
  }

  /**
   * 将命令或说明压缩为单行文本，用于同一动作去重。与归档的 Python 实现 `_norm_evidence` 一致。
   *
   * @param limit 截断长度，默认 120 字符。
   */
  normEvidence(ev: unknown, limit = 120): string {
    return String(ev ?? "").split(/\s+/).filter(Boolean).join(" ").slice(0, limit);
  }

  /**
   * 记一条事件。
   *
   * `event` 与 `kind` 双写：前者是归档的 Python 引擎读取的键，后者是本仓库 TS 侧早期使用的键。
   * 同一份记录需让两套实现都能读取，只写一个键时另一套实现读不到这段历史记录。
   *
   * `extra` 的键会覆盖同名的固定字段（`at` / `at_ts` / `event` / `kind`），调用方不应传这四个键。
   * 写入失败时不抛异常：事件是旁路记录，不阻断主流程，但也不会留下错误事件。
   */
  recordEvent(root: string, event: string, extra: Record<string, unknown> = {}): void {
    JsonFileUtils.of().appendJsonl(LedgerModel.of().eventsPath(root), {
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      event,
      kind: event,
      ...extra,
    });
  }

  /**
   * 记一条工具动作事件。
   *
   * 工作进程身份从环境读取：hook 由工作进程内的宿主派生，继承了 `CAPITALIST_WORKER_ID`
   * 与 `CAPITALIST_DISPATCH_ID`。用户自己的会话里两个变量为空，记录里不出现。宿主给出的描述
   * 文字一并写入记录，截断到 200 字。
   */
  recordToolEvent(
    root: string,
    fields: { point: string; tool: string; session: string; desc?: string | undefined },
    extra: Record<string, unknown> = {},
    kind = "tool",
  ): void {
    const worker = process.env.CAPITALIST_WORKER_ID ?? "";
    const dispatch = process.env.CAPITALIST_DISPATCH_ID ?? "";
    const desc = String(fields.desc ?? "").trim();
    LedgerModel.of().recordEvent(root, kind, {
      point: fields.point,
      tool: fields.tool,
      session: fields.session,
      ...(worker ? {worker} : {}),
      ...(dispatch ? {dispatch} : {}),
      ...(desc ? {desc: desc.slice(0, 200)} : {}),
      ...extra,
    });
  }

  // 进程内节流记录：同一 `event|key` 在窗口内只记录一条，重复的次数累计在 `repeat` 里。
  recordEventThrottled(
    root: string,
    event: string,
    extra: Record<string, unknown>,
    opts: { key: string; windowMs: number },
  ): boolean {
    const k = `${event}|${opts.key}`;
    const now = Date.now();
    const cur = state.throttleState.get(k);
    if (cur && now - cur.at < opts.windowMs) {
      cur.n += 1;
      return false;
    }
    /*
     * 窗口到期后的第一条将累计次数一并写入：`repeat: 12` 表示同一事件又发生了 12 次，
     * 而不是“第 12 条记录”。从未累计时不写入该字段，旧记录读取不受影响。
     */
    const merged = cur && cur.n > 0 ? {...extra, repeat: cur.n + 1} : extra;
    state.throttleState.set(k, {at: now, n: 0});
    LedgerModel.of().recordEvent(root, event, merged);
    return true;
  }
}

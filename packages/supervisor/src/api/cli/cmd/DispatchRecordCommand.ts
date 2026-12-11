import {RecordsCommand} from "./RecordsCommand";
import {CommandContext} from "./CommandContext";
import {ReviewLedgerModel} from "../../../model/record/ReviewLedgerModel";
import {ViolationLedgerModel} from "../../../model/record/ViolationLedgerModel";
import {SessionLedgerModel} from "../../../model/record/SessionLedgerModel";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {basename, join} from "node:path";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {PolicyGateRules} from "../../../model/rules/PolicyGateRules";
import {PolicyModel, type Policy} from "../../../model/policy/PolicyModel";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {LedgerModel, type ReviewRecord} from "../../../model/record/LedgerModel";
import {FoldService} from "../../../service/context/FoldService";
import {MQ_NEEDS, MQ_SEVERITY, MqModel} from "../../../model/dispatch/MqModel";
import {BoardClientGateway} from "../../../adapter/board/BoardClientGateway";
import {AnswerService} from "../../../service/loop/AnswerService";
import {PathsModel} from "../../../model/record/PathsModel";
import {
  inbox as inboxLoc,
  config as configLoc,
  ledger as ledgerLoc,
  meta as metaLoc
} from "../../../model/record/PathLayoutModel";
import {SleepUtils} from "../../../kernel/util/SleepUtils";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {WorkerLogService} from "../../../service/worker/WorkerLogService";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import type {RedlineHit, TaskState} from "../../../kernel/Types";
import {CommandArgs, type Parsed} from "../CommandArgs";

interface CmdCtx {
  root: string;
  state: TaskState;
  policy: Policy;
}

const EVIDENCE_FIELDS = ["baseline", "probe", "diff", "repro"] as const;

export class DispatchRecordCommand {
  private static instance: DispatchRecordCommand | null = null;

  static of(): DispatchRecordCommand {
    return (DispatchRecordCommand.instance ??= new DispatchRecordCommand());
  }

  /**
   * 就地改 jsonl 中某条记录的字段。
   *
   * 例如将 status 从 pending 改成 done。匹配字段由 `--key` 指定，默认按 id 匹配。
   */
  cmdUpdate(p: Parsed): number {
    const [file, id, field, ...rest] = p.positional;
    const value = rest.join(" ");
    // `--clear` 删字段，而不是写空串。
    const clear = CommandArgs.of().flagBool(p, "clear");
    if (!file || !id || !field || (value === "" && !clear)) {
      throw new Error('用法：capitalist update <名> <id> <字段> <值> [--key id] | 删除字段请加 --clear');
    }

    const {root} = CommandContext.of().ctxOrDie(p);
    const name = file.endsWith(".jsonl") ? file : `${file}.jsonl`;
    const target = join(PathsModel.of().supervisorDir(root), name);
    const key = CommandArgs.of().flagString(p, "key") ?? "id";

    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(target);
    let n = 0;
    for (const r of rows) {
      if (String(r[key]) !== id) continue;
      if (clear) delete r[field];
      else r[field] = value === "true" ? true : value === "false" ? false : value;
      n += 1;
    }
    if (n === 0) throw new Error(`${name} 里没有 ${key}=${id}`);
    JsonFileUtils.of().writeJsonl(target, rows);
    process.stdout.write(`已更新 ${n} 条：${id}.${field} ${clear ? "（已删除）" : `= ${value}`}\n`);
    return 0;
  }

  /**
   * 证据记录。
   *
   * `confirmed` 有硬门槛：四项证据缺一项就自动降级为 `unconfirmed` 并记违规。
   * 硬门槛不能阻止口头声称“已验证”，但能让缺证据的结论留下降级痕迹。
   */
  cmdLedger(p: Parsed): number {
    const {root} = CommandContext.of().ctxOrDie(p);
    const file = ledgerLoc.ledger(root);
    const action = p.positional[0] ?? "list";

    if (action === "add") {
      const claim = CommandArgs.of().flagString(p, "claim");
      if (!claim) throw new Error('用法：capitalist ledger add --claim "<结论>" [--type X] [--verdict confirmed|unconfirmed] [--baseline f --probe f --diff f --repro f]');

      const evidence: Record<string, string> = {};
      for (const f of EVIDENCE_FIELDS) {
        const v = CommandArgs.of().flagString(p, f);
        if (!v) continue;
        evidence[f] = DispatchRecordCommand.of().readEvidence(v);
      }

      const entry: Record<string, unknown> = {
        id: CommandArgs.of().flagString(p, "id") ?? `L${Math.floor(Date.now() / 1000) % 100000}`,
        claim,
        type: CommandArgs.of().flagString(p, "type") ?? "UNKNOWN",
        verdict: CommandArgs.of().flagString(p, "verdict") ?? "unconfirmed",
        evidence,
        owner: CommandArgs.of().flagString(p, "owner") ?? "worker",
        at: new Date().toISOString(),
        at_ts: Date.now() / 1000,
      };

      if (entry.verdict === "confirmed") {
        const lack = EVIDENCE_FIELDS.filter((f) => !evidence[f]);
        if (lack.length > 0) {
          entry.verdict = "unconfirmed";
          entry.downgraded_reason = `缺：${lack.join("、")}`;
          process.stdout.write(`证据不全，自动降级为 unconfirmed（缺 ${lack.join("、")}）\n`);
          ViolationLedgerModel.of().recordViolation(root, {
            rule: "EVIDENCE_FAKE",
            label: "证据不全即标记为 confirmed",
            fix: "补齐 baseline / probe / diff / repro 四项后再标记为 confirmed；证据不全时标记 unconfirmed，不将推测写成已验证。",
            evidence: `${String(entry.id)} ${claim.slice(0, 80)}`,
            decision: "DOWNGRADED",
            kind: "flow",
            session: CommandContext.of().sessionId(),
          });
        }
      }

      JsonFileUtils.of().appendJsonl(file, entry);
      process.stdout.write(`已登记 ${String(entry.id)} [${String(entry.verdict)}] ${claim.slice(0, 60)}\n`);
      return 0;
    }

    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);

    if (action === "list") {
      if (rows.length === 0) {
        process.stdout.write("记录为空\n");
        return 0;
      }
      for (const r of rows) {
        process.stdout.write(
          `${String(r.id ?? "").padEnd(10)} ${String(r.verdict ?? "").padEnd(12)} ${String(r.type ?? "").padEnd(16)} ${String(r.claim ?? "").slice(0, 66)}\n`,
        );
      }
      return 0;
    }

    if (action === "assert") {
      const id = CommandArgs.of().flagString(p, "id") ?? p.positional[1];
      if (!id) throw new Error("用法：capitalist ledger assert --id <记录id>");
      const hit = rows.find((r) => r.id === id);
      if (!hit) throw new Error(`未找到记录 ${id}。`);
      const ev = (hit.evidence ?? {}) as Record<string, unknown>;
      const lack = EVIDENCE_FIELDS.filter((f) => !ev[f]);
      process.stdout.write(
        lack.length === 0 ? `${id}：证据完整\n` : `${id}：证据不全，缺 ${lack.join("、")}\n`,
      );
      return lack.length === 0 ? 0 : 2;
    }

    throw new Error(`未知动作“${action}”：未执行任何操作，正确写法见帮助。`);
  }

  /**
   * 记录一条实际阻塞：正在等待外部条件（验证码、账号、授权、外部回复）。
   *
   * 与 `ask` 的区别：ask 表示无法确定处理方式、等待对方裁决；block 表示已知处理方式但当前受外部条件限制，
   * 受制于他人。两者均让收工闸放行，但后者不需要裁决。
   */
  // 向监工申报一件事（`.capitalist/mq/reports.jsonl`）。
  async cmdNotify(p: Parsed): Promise<number> {
    const kind = String(p.positional[0] ?? "").trim();
    const text = (p.positional.slice(1).join(" ") || CommandArgs.of().flagString(p, "text") || "").trim();
    if (!kind || !text) {
      throw new Error('用法：capitalist notify <类型> "<内容>" [--evidence "..."] [--needs none|decision|intervention]');
    }
    const {root} = CommandContext.of().ctxOrDie(p);
    const wid = String(process.env.CAPITALIST_WORKER_ID ?? "");
    const w = wid ? DispatchRecordCommand.of().loadWorkerSafe(root, wid) : null;
    const needsRaw = String(CommandArgs.of().flagString(p, "needs") ?? "").trim().toLowerCase();
    const needs = needsRaw === MQ_NEEDS.decision || needsRaw === MQ_NEEDS.intervention ? needsRaw : MQ_NEEDS.none;
    const sevRaw = String(CommandArgs.of().flagString(p, "severity") ?? "").trim().toLowerCase();
    const severity =
      sevRaw === MQ_SEVERITY.info || sevRaw === MQ_SEVERITY.warn || sevRaw === MQ_SEVERITY.critical
        ? sevRaw
        : kind === "progress"
          ? MQ_SEVERITY.info
          : kind === "blocked" || kind === "risk"
            ? MQ_SEVERITY.critical
            : MQ_SEVERITY.warn;

    const msg = MqModel.of().appendMq(root, {
      from: wid,
      dispatch: String(process.env.CAPITALIST_DISPATCH_ID ?? w?.dispatch ?? ""),
      shard: String(w?.shard ?? ""),
      kind,
      severity,
      text,
      needs,
      ...(CommandArgs.of().flagString(p, "evidence") ? {evidence: String(CommandArgs.of().flagString(p, "evidence")).slice(0, 4000)} : {}),
    });

    process.stdout.write(
      `已登记申报 ${msg.id}（${kind} | ${severity}${needs === MQ_NEEDS.none ? "" : `，需要${needs === MQ_NEEDS.decision ? "裁决" : "干预"}`}）\n`,
    );
    if (needs === MQ_NEEDS.none) process.stdout.write("继续执行，不必等待回复。\n");
    else process.stdout.write("申报已登记，监工正在裁决；可先行处理不相关的部分。\n");

    // 推送唤醒：需等待发送完成后再退出。
    await BoardClientGateway.of().wakeSupervisor(root).catch(() => false);
    return 0;
  }

  cmdBlock(p: Parsed): number {
    const type = p.positional[0];
    const reason = p.positional.slice(1).join(" ") || CommandArgs.of().flagString(p, "reason");
    if (!type || !reason) throw new Error('用法：capitalist block <类型> "<受阻原因>"');

    const {root} = CommandContext.of().ctxOrDie(p);
    const ok = TaskStateModel.of().update(root, (s) => {
      const list = Array.isArray(s.blockers) ? [...(s.blockers as unknown[])] : [];
      list.push({type, reason, since: new Date().toISOString()});
      s.blockers = list;
    });
    if (ok === null) throw new Error(CommandContext.of().stateConflictText());

    process.stdout.write(`已登记阻塞[${type}]：${reason}\n条件满足后执行：capitalist unblock --type ${type}\n`);
    return 0;
  }

  /**
   * 清除阻塞。
   *
   * `--all` 清除全部，否则按 type 清除。
   */
  cmdUnblock(p: Parsed): number {
    const type = CommandArgs.of().flagString(p, "type") ?? p.positional[0];
    const all = CommandArgs.of().flagBool(p, "all");
    if (!all && !type) throw new Error("用法：capitalist unblock --type <类型> 或 capitalist unblock --all");

    const {root} = CommandContext.of().ctxOrDie(p);
    let before = 0;
    let after = 0;
    const ok = TaskStateModel.of().update(root, (s) => {
      const list = Array.isArray(s.blockers) ? (s.blockers as Array<Record<string, unknown>>) : [];
      before = list.length;
      const kept = all ? [] : list.filter((b) => b.type !== type);
      s.blockers = kept;
      after = kept.length;
    });
    if (ok === null) throw new Error(CommandContext.of().stateConflictText());

    process.stdout.write(`阻塞项：${before} 条改为 ${after} 条\n`);
    return 0;
  }

  // 发送请求前的最后一道闸。
  cmdFire(p: Parsed): number {
    const reqFile = CommandArgs.of().flagString(p, "req");
    if (!reqFile) {
      throw new Error('用法：capitalist fire --req <请求文件> [--authorized "<用户授权原话>"] [--gap 秒]');
    }
    if (!existsSync(reqFile)) throw new Error(`未找到请求文件：${reqFile}。`);

    const text = readFileSync(reqFile, "utf8");
    const {root, policy} = CommandContext.of().ctxOrDie(p);
    const res = PolicyGateRules.of().evaluate(policy, text);
    const hits = res.hits.filter((h) => !h.defer);

    if (res.decision === "BLOCK") {
      for (const h of hits) {
        ViolationLedgerModel.of().recordViolation(root, {
          rule: h.id,
          label: h.label,
          fix: policy.redlines.find((r) => r.id === h.id)?.fix ?? "",
          evidence: text,
          decision: "BLOCK",
          session: CommandContext.of().sessionId(),
        });
      }
      DispatchRecordCommand.of().reportHits(hits);
      process.stdout.write("不予发送。\n");
      return 3;
    }

    if (res.decision === "NEED_USER") {
      const authorized = CommandArgs.of().flagString(p, "authorized");
      if (!authorized) {
        for (const h of hits) {
          ViolationLedgerModel.of().recordViolation(root, {
            rule: h.id,
            label: h.label,
            fix: policy.redlines.find((r) => r.id === h.id)?.fix ?? "",
            evidence: text,
            decision: "NEED_USER",
            session: CommandContext.of().sessionId(),
          });
        }
        DispatchRecordCommand.of().reportHits(hits);
        process.stdout.write('\n未提供用户授权原话，不予发送。授权后请使用 --authorized "<原话>"\n');
        return 2;
      }

      JsonFileUtils.of().appendJsonl(ledgerLoc.authz(root), {
        at: new Date().toISOString(),
        at_ts: Date.now() / 1000,
        req: basename(reqFile),
        user_words: authorized,
        hit_ids: hits.map((h) => h.id),
      });
      for (const h of hits) {
        ReviewLedgerModel.of().recordReview(root, {
          rule: h.id,
          label: `越界放行：${h.label}`,
          why: "操作原本需要报备，现已获得用户授权。请核对授权范围与实际动作是否一致，避免“批准 A、执行 B”。",
          evidence: `${text} ｜ 授权原话：${authorized}`,
          decision: "AUTHORIZED",
          session: CommandContext.of().sessionId(),
        });
      }
      process.stdout.write(`已记录用户授权：${authorized}\n`);
    }

    if (res.decision !== "PASS") DispatchRecordCommand.of().reportHits(hits);

    // 限速：连续请求之间保留间隔，避免目标服务过载。未到间隔时等待，不发送请求。
    const gap = ParseUtils.asNumber(CommandArgs.of().flagString(p, "gap")) ?? 0;
    const lastFile = metaLoc.lastFire(root);
    if (gap > 0 && existsSync(lastFile)) {
      const last = Number(readFileSync(lastFile, "utf8").trim());
      if (Number.isFinite(last) && last > 0) {
        const delta = Date.now() / 1000 - last;
        if (delta < gap) {
          const wait = Math.ceil((gap - delta) * 10) / 10;
          process.stdout.write(`限速：等待 ${wait}s\n`);
          SleepUtils.of().sleepSync(wait * 1000);
        }
      }
    }
    writeFileSync(lastFile, String(Date.now() / 1000), "utf8");

    process.stdout.write(`已发送：${basename(reqFile)}\n`);
    return 0;
  }

  // 读取 worker 记录，读取失败时返回 null（`notify` 不应因记录缺失而失败）。
  private loadWorkerSafe(root: string, id: string): { shard?: string; dispatch?: string } | null {
    try {
      return WorkersModel.of().loadWorker(root, id) ?? null;
    } catch {
      return null;
    }
  }

  private reportHits(hits: readonly RedlineHit[]): void {
    for (const h of hits) {
      process.stdout.write(`[${h.level}] ${h.id} ${h.label}\n   命中：…${h.snippet}…\n`);
    }
  }

  /**
   * 证据参数可以是文件路径（读取文件内容），也可以是原文文本。
   */
  private readEvidence(v: string): string {
    try {
      return existsSync(v) ? readFileSync(v, "utf8").slice(0, 4000) : v;
    } catch {
      return v;
    }
  }
}

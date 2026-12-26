/** 插话队列的四条写操作：追加、领取、丢弃、写落实结论。每条均是「加锁 → 读记录 → 改若干行 → 整份写回 → 记事件」，
 *  跨锁、记录与事件三处，故不放在 Model。匹配规则（`directiveMatches`）与拼装（`spliceDirectives`）保留在 `DirectivesModel`。 */

import {DirectiveRefRules} from "../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {AttachmentsRules} from "../../model/rules/AttachmentsRules";
import {MsgIdentityModel} from "../../model/message/MsgIdentityModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../model/record/LedgerModel";
import {DirLockModel} from "../../model/record/DirLockModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {
  DIRECTIVE_OUTCOME,
  DIRECTIVE_OUTCOMES,
  DirectivesModel,
  type Directive,
  type DirectiveOutcome,
  type DirectiveScope
} from "../../model/dispatch/DirectivesModel";


/**
 * 本文件的阈值；调整参数仅在此处修改。
 *
 * 领取上限只约束一次派单能带多少条插话：条目数与字数各有上限，否则一处批量追加后派单正文可能超出模型上下文。
 */
const LIMITS = Object.freeze({
  // 一次派单最多领取几条插话。
  claimMaxItems: 5,

  claimMaxChars: 4000,
});

export class DirectivesService {
  private static instance: DirectivesService | null = null;

  static of(): DirectivesService {
    return (DirectivesService.instance ??= new DirectivesService());
  }

  /**
   * 追加一条用户指令。
   *
   * 只写不读：能不能生效由调度层决定。写成功后返回落盘记录，调用方据此回显。
   * `text` 已在调用方按字段校验过（非空、限长），此处再校验一次空串。
   *
   * @returns 落盘后的记录；`text` 为空或写入失败时返回 null。
   */
  appendDirective(
    root: string,
    input: {
      text: string;
      shard?: string | null;
      thread?: string | undefined;
      /** 会话键（{@link laneKeyOf} 的取值）。看板按会话发话时写入此字段，不写入 thread。 */
      lane?: string | undefined;
      atts?: string[];
      // 随该插话下发的技能名；正文只存用户原文，界面按所选名单出标签。
      skills?: string[];
      // 这条插话对应的用户消息标识（看板发送时生成）。
      msgId?: string;
      // 被引用的消息编号与原文摘要；引用随记录一并落盘。
      quote?: string;
      quoteText?: string;
      // 目标派生链：无分片的派单据此认领，避免消息混入其他派生链。
      lineage?: string;
      // 目标派单：这条指令指向哪个派单（派单 id 或 worker id）。
      target?: string;
      // 说话人来源：`capitalist` = 对话层（监工）下达的指令，默认按用户处理。
      via?: "user" | "capitalist";
      // 收件人：`worker` 表示监工发给工作进程的调度指令，界面按转告口吻显示。
      audience?: "user" | "worker";
      // 监工通知标记（如 `guard` 权限裁决）；此类记录不属于待落实要求。
      notice?: string;
      // 执行动作：界面据此在气泡上标出当前插话的动作类型，不从正文反推。
      action?: string;
      // 批量追加的批次与序号（同一处追加展开成的多条记录共享批次）。
      batchId?: string;
      batchSeq?: number;
    },
  ): Directive | null {
    const text = input.text.trim();
    if (!text) return null;
    const rec: Directive = {
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      type: "direct",
      text,
      shard: input.shard ? input.shard : null,
      consumed: false,
    };
    // 附件按记录自身归属落盘：调用方提供则采用，否则从正文解析一次。
    const atts = input.atts?.length ? input.atts.map(String) : AttachmentsRules.of().attachmentsIn(text);
    if (atts.length) rec.atts = [...new Set(atts)];
    const skills = (input.skills ?? []).map((x) => String(x ?? "").trim()).filter(Boolean);
    if (skills.length) rec.skills = [...new Set(skills)];
    if (input.thread) rec.thread = input.thread;
    if (input.lane) rec.lane = input.lane;
    if (input.lineage) rec.lineage = input.lineage;
    if (input.target) rec.target = input.target;
    if (input.via === "capitalist" || input.via === "user") rec.via = input.via;
    // 仅当收件人为工作进程时写入该字段。用户发言与旧记录均不含此字段，读取时按 `user` 处理。
    if (input.audience === "worker") rec.audience = "worker";
    const notice = String(input.notice ?? "").trim();
    if (notice) rec.notice = notice;
    if (input.action) rec.action = String(input.action);
    // 批量追加的批次与序号：既有自动派单（`amend`）也带，便于按批回滚与查顺序。
    const batchId = String(input.batchId ?? "").trim();
    if (batchId) rec.batch_id = batchId;
    const batchSeq = Number(input.batchSeq ?? 0);
    if (batchId && Number.isFinite(batchSeq) && batchSeq > 0) rec.batch_seq = Math.trunc(batchSeq);
    // 身份、引用与时间戳顺延统一由 msgIdentity.stampDirective 处理，写盘前一次落定。
    const file = DirectivesModel.of().directPath(root);
    const prev = JsonFileUtils.of().readJsonl<Directive>(file);
    MsgIdentityModel.of().stampDirective(rec, input, String(prev[prev.length - 1]?.at ?? ""));
    if (!JsonFileUtils.of().appendJsonl(file, rec)) return null;
    LedgerModel.of().recordEvent(root, "direct_inject", {
      thread: input.thread ?? "",
      shard: input.shard ?? "",
      target: input.target ?? "",
      text: text.slice(0, 120),
    });
    return rec;
  }

  // 领取指定分片的未消费指令，并标记为已消费。
  claimDirectives(
    root: string,
    input: {
      shard: string;
      dispatchId: string;
      lineage?: string;
      workerId?: string;
      /** 派单所属的会话键（{@link laneKeyOf}）。不传时会话键形状的插话无法领取。 */
      lane?: string;
      via?: string;
      limit?: number;
      maxChars?: number;
    },
  ): Directive[] {
    const file = DirectivesModel.of().directPath(root);
    let chainOf: Map<string, string> | null = null;
    const scope: DirectiveScope = {
      shard: String(input.shard ?? ""),
      ...(input.dispatchId ? {dispatchId: String(input.dispatchId)} : {}),
      ...(input.lineage ? {lineage: String(input.lineage)} : {}),
      ...(input.workerId ? {workerId: String(input.workerId)} : {}),
      ...(input.lane ? {lane: String(input.lane)} : {}),
      lineageOf: (id: string): string => {
        if (!chainOf) {
          chainOf = new Map();
          for (const d of DispatchReadsModel.of().readDispatches(root)) {
            chainOf.set(String(d.id), PrerequisitesRules.of().lineageOf(d));
          }
        }
        return chainOf.get(String(id)) ?? "";
      },
    };
    // 领取途径随记录落盘：launch（随派单启动带入）与 hook（执行中送达）相互区分，见 Directive.consumed_via。
    const via = String(input.via ?? "launch");
    const limit = Math.max(1, Number(input.limit ?? LIMITS.claimMaxItems) || LIMITS.claimMaxItems);
    const maxChars = input.maxChars === 0 ? 0 : Math.max(0, Number(input.maxChars ?? LIMITS.claimMaxChars) || LIMITS.claimMaxChars);
    const probe = DirectivesModel.of().listDirectives(root).filter((r) => !r.consumed && DirectiveRefRules.of().directiveMatches(r, scope));
    /*
     * 损坏的批量记录（带 `batch_id` 却无 `target`）既不投递也不静默：逐条记事件，
     * 供复核发现“已有内容写入却无任何进程可领取”。
     */
    for (const r of DirectivesModel.of().listDirectives(root)) {
      if (r.consumed) continue;
      if (!String(r.batch_id ?? "").trim()) continue;
      if (String(r.target ?? "").trim()) continue;
      LedgerModel.of().recordEvent(root, "directive_corrupt", {
        batch_id: String(r.batch_id),
        batch_seq: r.batch_seq ?? 0,
        text: String(r.text ?? "").slice(0, 120),
        reason: "批量追加记录缺少 target，按损坏处理，不投递",
      });
    }
    if (probe.length === 0) return [];

    const got = DirLockModel.of().withFileLock(file, () => {
      const fresh = JsonFileUtils.of().readJsonl<Directive>(file);
      const taken: Directive[] = [];
      let chars = 0;
      const candidates = fresh
        .map((r, i) => ({r, i}))
        .filter(({r}) => !r.consumed && typeof r.text === "string" && DirectiveRefRules.of().directiveMatches(r, scope));
      candidates.sort((a, b) => DirectivesModel.of().claimRank(a.r, scope) - DirectivesModel.of().claimRank(b.r, scope) || a.i - b.i);
      for (const {r, i} of candidates) {
        if (taken.length >= limit) break;
        // 字数上限只约束“第二条起”：单条自身超长也必须投递，否则批量追加会一直停留在队首。
        if (taken.length > 0 && maxChars > 0 && chars + r.text.length > maxChars) continue;
        // 行号随记录一并保存：注入正文与回报均据此定位，见 `Directive.no`。
        r.no = i + 1;
        r.consumed = true;
        r.consumed_at = new Date().toISOString();
        r.consumed_by = input.dispatchId;
        r.consumed_via = via;
        r.delivered = true;
        r.delivered_at = String(r.consumed_at);
        r.delivered_by = input.dispatchId;
        taken.push(r);
        chars += r.text.length;
      }
      JsonFileUtils.of().writeJsonl(file, fresh);
      return taken;
    });
    return got.ok ? got.value : [];
  }

  /**
   * 将指向同一个派单的未消费追加标记为不再投递，用于目标派单已终结的情形：这类追加无法随任何派单带入执行，
   * 保持未消费会让每轮调度重复尝试投递。记录保留在队列文件内，只置消费位并写明原因，供看板与会话流回溯。
   * 与 {@link claimDirectives} 的差别：本操作不设 delivered、不写 consumed_by，因为内容未送达任何进程。
   * `opts.batchId` 给出时按批次丢弃整批未消费记录、不看 `target`：批量回滚按「那一处追加」整体执行，逐条按目标查找会漏掉后来重开的新派单。
   */
  dropDirectivesFor(
    root: string,
    target: string,
    reason: string,
    opts: { batchId?: string } = {},
  ): Directive[] {
    const id = String(target ?? "").trim();
    const batchId = String(opts.batchId ?? "").trim();
    if (!id && !batchId) return [];
    const file = DirectivesModel.of().directPath(root);
    const got = DirLockModel.of().withFileLock(file, () => {
      const fresh = JsonFileUtils.of().readJsonl<Directive>(file);
      const dropped: Directive[] = [];
      for (const r of fresh) {
        if (r.consumed === true) continue;
        const hit = batchId ? String(r.batch_id ?? "") === batchId : String(r.target ?? "").trim() === id;
        if (!hit) continue;
        r.consumed = true;
        r.consumed_at = new Date().toISOString();
        r.consumed_via = "dropped";
        r.dropped_reason = reason;
        dropped.push(r);
      }
      if (dropped.length > 0) JsonFileUtils.of().writeJsonl(file, fresh);
      return dropped;
    });
    return got.ok ? got.value : [];
  }

  /**
   * 给一条插话写落实结论：`claimDirectives` 只记录送达了哪条派单，实际执行情况由动作处理回报；缺少这一步，
   * 队列里只剩一个 consumed 布尔值，执行情况永远无从查证。每次只处理一个编号，不做批量解析（调用方按
   * `capitalist report --outcome` 的格式拆开后逐条调用）；写入前校验送达方——只有接收该插话的派单能给出结论，
   * 其他派单不得修改。
   * @returns 命中并写入则返回记录；编号查不到 / 并非该派单送出的 / 拿不到锁则返回原因。
   */
  markDirectiveOutcome(
    root: string,
    ref: string,
    outcome: DirectiveOutcome,
    opts?: { note?: string; by?: string },
  ): { ok: true; rec: Directive } | { ok: false; reason: string } {
    const key = String(ref ?? "").trim();
    if (!key) return {ok: false, reason: "缺少插话编号：回报时写 --outcome \"<编号>=结论\""};
    if (!DIRECTIVE_OUTCOMES.includes(outcome)) {
      return {ok: false, reason: `结论只能是 ${DIRECTIVE_OUTCOMES.join(" / ")}`};
    }
    const file = DirectivesModel.of().directPath(root);
    const by = String(opts?.by ?? "");
    const note = String(opts?.note ?? "").trim();
    // not_mine / blocked 必须带说明。
    if ((outcome === DIRECTIVE_OUTCOME.not_mine || outcome === DIRECTIVE_OUTCOME.blocked) && !note) {
      return {
        ok: false,
        reason:
          outcome === DIRECTIVE_OUTCOME.not_mine
            ? "not_mine 必须说明应归哪条派单：--outcome \"<编号>=not_mine:该归 #30-2\""
            : "blocked 必须说明受阻原因：--outcome \"<编号>=blocked:等接口权限\"",
      };
    }
    const got = DirLockModel.of().withFileLock(file, () => {
      const rows = JsonFileUtils.of().readJsonl<Directive>(file);
      let hit = -1;
      const byNo = /^@(\d+)$/.exec(key);
      if (byNo) {
        // 短号：行号（从 1 开始）直接定位，与注入正文里的 [@N] 同一规则。
        const idx = Number(byNo[1]) - 1;
        const row = rows[idx];
        if (row && typeof row.text === "string") hit = idx;
      } else {
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i];
          if (!r || typeof r.text !== "string") continue;
          if (DirectiveRefRules.of().directiveRef(r) !== key) continue;
          hit = i;
          break;
        }
      }
      if (hit < 0) return {
        ok: false as const,
        reason: `找不到编号 ${key} 的插话（编号写在派单正文的 [编号] 或 [@行号] 行首方括号里）`
      };
      const rec = rows[hit] as Directive;
      const owner = DirectiveRefRules.of().ownerOf(rec);
      if (by && owner && owner !== by) {
        return {ok: false as const, reason: `该插话已送达派单 ${owner}，不属于本派单，不得修改该插话的结论`};
      }
      rec.outcome = outcome;
      rec.outcome_at = new Date().toISOString();
      if (note) rec.outcome_note = note.slice(0, 400);
      JsonFileUtils.of().writeJsonl(file, rows);
      return {ok: true as const, rec};
    });
    if (!got.ok) return {ok: false, reason: "插话记录被占用，稍后重试"};
    if (got.value.ok) {
      LedgerModel.of().recordEvent(root, "directive_outcome", {
        ref: key,
        outcome,
        note: String(opts?.note ?? "").slice(0, 200),
        by,
      });
    }
    return got.value;
  }
}

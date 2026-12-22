/** 越界、删除与脚本审核的拦截编排：判定层只给出“是否超范围、目标能否解析”的结论，本网关负责查询批准、
 *  判断监工是否在线、入队与答复。批准按“动作 + 路径集合”绑定，使用一次即失效；
 *  脚本审核按“文件 + 行 + 形状 + 内容哈希”绑定，监工不在线时不批准也不入队。 */

import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {ReviewLedgerModel} from "../../model/record/ReviewLedgerModel";
import type {Policy} from "../../model/policy/PolicyModel";
import {LocalGuardRules} from "../../model/rules/LocalGuardRules";
import {
  GUARD_KIND,
  GUARD_SCOPE,
  GUARD_STATUS,
  GUARD_VERDICT,
  GuardRequestsModel,
  type GuardKind,
  type GuardRequest,
  type ScriptPayload,
} from "../../model/guard/GuardRequestsModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import type {ActionKind, ScriptHit, ScriptVerdict} from "../../kernel/Types";
import {SearchScopeRules, type SearchScopeHit} from "../../model/rules/SearchScopeRules";
import type {HookDecision, HookFacet, UnifiedEvent} from "./ContractGateway";


// 一条审核请求最多列出的命中数；同文件的其余命中只计数，不写入载荷。
const MAX_PAYLOAD_HITS = 3;

// 审核协议的生效值：策略未配置时按设计默认。
interface ReviewCfg {
  enabled: boolean;
  maxPerTask: number;
  timeoutSec: number;
  mergeWindowSec: number;
  allowFileScope: boolean;
}

// 同文件的一组送审命中。
interface ReviewGroup {
  // 展示用的文件路径。
  file: string;
  hits: ScriptHit[];
}


// 记违规时的入参；由判定层写入违规记录，本模块只转交。
export interface ViolationArgs {
  rule: string;
  label: string;
  evidence: string;
  decision: string;
}


// 拦截所需的环境。
export interface GuardBase {
  hook: HookFacet;
  event: UnifiedEvent;
  root: string;
  policy: Policy;
  // 监工不在线：只拦不放，且不给申请通道。
  offline: boolean;
  // 记一条违规并返回同类第几次，用于重复提醒。
  violate: (args: ViolationArgs) => { nth: number };
}

export class GuardGateGateway {
  private static instance: GuardGateGateway | null = null;

  static of(): GuardGateGateway {
    return (GuardGateGateway.instance ??= new GuardGateGateway());
  }

  // 写入一条动作事件。事件记录是旁路：拦截判定不依赖该记录，写失败时保持原判定继续，不因事件写入失败阻断工作。
  private note(root: string, event: UnifiedEvent, extra: Record<string, unknown>, kind = "tool"): void {
    try {
      LedgerModel.of().recordToolEvent(
        root,
        {
          point: event.point,
          tool: event.tool,
          session: event.sessionId,
          desc: String(event.toolInput?.description ?? event.toolInput?.intent ?? ""),
        },
        extra,
        kind,
      );
    } catch {
      // 写失败只丢弃该事件记录，不改变本次拦截判定
    }
  }

  /**
   * 提交一次申请，同指纹已存在时复用。
   * 复用是“合并提交”的实现：同一批路径重复触发不会产生多条申请，监工也不会被重复询问
   * 同一操作。工作进程补理由后可扩充路径集合，覆盖本次的整批操作。
   */
  private enqueue(
    base: GuardBase,
    args: {
      kind: GuardKind;
      action: ActionKind;
      tool: string;
      command: string;
      paths: string[];
      directUser?: boolean;
    },
  ): { id: string; paths: string[] } {
    const fp = GuardLedgerModel.of().fingerprintOf(args.kind, args.action, args.paths);
    const open = GuardRequestsModel.of().findOpenByFingerprint(base.root, fp);
    if (open) return {id: open.id, paths: open.paths.length > 0 ? open.paths : args.paths};
    const id = GuardLedgerModel.of().newGuardId(process.env.CAPITALIST_DISPATCH_ID ?? "");
    GuardLedgerModel.of().appendRequest(base.root, {
      id,
      at: new Date().toISOString(),
      atTs: Date.now() / 1000,
      kind: args.kind,
      action: args.action,
      tool: args.tool,
      command: args.command.slice(0, 400),
      paths: args.paths,
      worker: process.env.CAPITALIST_WORKER_ID ?? "",
      dispatch: process.env.CAPITALIST_DISPATCH_ID ?? "",
      ...(args.directUser ? {directUser: true} : {}),
    });
    this.note(base.root, base.event, {request: id, kind: args.kind, paths: args.paths.join(" ")}, "guard_request");
    return {id, paths: args.paths};
  }

  // 申请答复：编号、补理由的写法、合并提交与一次一批准。
  private receipt(kind: GuardKind, id: string, paths: string[]): string {
    const head =
      kind === "delete"
        ? "删除需要先说明理由，交由监工裁决。"
        : "任务根与允许范围之外的操作需要先说明理由，交由监工裁决。";
    const sample = paths[0] ?? "<路径>";
    return [
      `【待监工裁决】${head}`,
      `已登记申请 ${id}，目标：${paths.join("、")}`,
      `补充理由：capitalist justify "${sample}" "<为什么必须做该操作>"`,
      "多处访问合并成一次申请：多个路径用逗号分隔，写入同一条命令。",
      "批准只对本次动作有效，按原命令重试一次即可；未批准的命令不要反复重试。",
      "理由只写用途与影响，不要将凭据内容粘贴进来。",
    ].join("\n");
  }

  // 监工不在线时的统一答复。
  private offlineNotice(action: string, paths: string[]): string {
    return (
      `【监工不在线】${action}一律拒绝：${paths.join("、")}\n` +
      "监工未运行。告知用户在终端执行 capitalist supervise 启动监工，再重试。"
    );
  }

  // 越界申请的统一出口：先核对批准记录，再判断监工是否在线，最后入队并拒绝本次调用。
  outsideGate(base: GuardBase, paths: string[], act: ActionKind, tool: string): HookDecision {
    const {hook, event} = base;
    const approved = GuardRequestsModel.of().approvedFor(base.root, GUARD_KIND.outside, act, paths);
    if (approved) {
      GuardLedgerModel.of().markGuardUsed(base.root, approved.id);
      ReviewLedgerModel.of().recordReview(base.root, {
        rule: "LOCAL-OUTSIDE",
        label: `越界批准（${tool}）`,
        why: approved.why || "监工已批准",
        evidence: paths.join(" "),
        session: event.sessionId,
      });
      return hook.passthrough();
    }

    if (base.offline) {
      this.note(base.root, event, {decision: "BLOCK", reason: "supervisor_offline", paths: paths.join(" ")});
      return hook.deny(this.offlineNotice("越界操作", paths), event.point, event.sessionId);
    }

    const cmd = String(event.toolInput.command ?? event.toolInput.file_path ?? event.toolInput.path ?? "");
    const req = this.enqueue(base, {kind: GUARD_KIND.outside, action: act, tool, command: cmd, paths});
    return hook.deny(this.receipt(GUARD_KIND.outside, req.id, req.paths), event.point, event.sessionId);
  }

  /**
   * 宿主内置 Glob/Grep 的搜索闸入口：识别结构化入参，命中即交由 {@link searchGate} 终裁；
   * 未命中返回 null，由调用方继续单路径归属判定。
   */
  fileSearchGate(base: GuardBase): HookDecision | null {
    const hit = SearchScopeRules.of().inspectFileTool(
      base.event.tool,
      (base.event.toolInput ?? {}) as Record<string, unknown>,
      SearchScopeRules.of().contextOf(base.policy, base.root),
    );
    return hit ? this.searchGate(base, hit) : null;
  }

  /**
   * shell 搜索兜底闸入口：识别命令文本中的超范围搜索，未命中返回 null。命中时返回搜索闸决策，
   * 调用方仅在决策为拒绝时短路；批准后继续写锁等后续闸，避免复合命令绕过文件锁。
   */
  shellSearchGate(base: GuardBase, cmd: string): HookDecision | null {
    const hit = SearchScopeRules.of().inspectShell(cmd, SearchScopeRules.of().contextOf(base.policy, base.root));
    return hit ? this.searchGate(base, hit) : null;
  }

  /**
   * 大范围搜索的申请出口。
   *
   * 搜索动作固定按只读绑定指纹：命令中的 `2>/dev/null` 等重定向可能被动作识别误判为写入，
   * 若沿用识别结果，同一搜索命令的批准会因动作不同而无法复用。宿主内置 Glob/Grep 命中时
   * 入队即带 `direct_user`，由监工跳过模型裁决直接升级到看板；shell 搜索沿用常规的理由补充与监工裁决流程。
   */
  searchGate(base: GuardBase, hit: SearchScopeHit): HookDecision {
    const {hook, event} = base;
    const paths = hit.roots;
    const act: ActionKind = "read";

    // 敏感路径不提供申请通道，与越界、删除闸同一口径。
    const sens = LocalGuardRules.of().localCheck(base.policy, base.root, paths, act);
    if (sens.decision === "deny") {
      const why = sens.hits.map((h) => `${h.path}（${h.why}）`).join("；");
      const v = base.violate({rule: "SEARCH-SCOPE", label: "搜索命中敏感区", evidence: why, decision: "BLOCK"});
      return hook.deny(
        `【搜索范围拦截】下列位置不允许搜索：${why}\n凭据与系统目录不提供申请通道。` +
          GuardRequestsModel.of().escalation(v.nth),
        event.point,
        event.sessionId,
      );
    }

    const approved = GuardRequestsModel.of().approvedFor(base.root, GUARD_KIND.search, act, paths);
    if (approved) {
      GuardLedgerModel.of().markGuardUsed(base.root, approved.id);
      ReviewLedgerModel.of().recordReview(base.root, {
        rule: "SEARCH-SCOPE",
        label: hit.hostTool ? `宿主搜索批准（${hit.tool}）` : `全盘搜索批准（${hit.tool}）`,
        why: approved.why || "已批准",
        evidence: paths.join(" "),
        session: event.sessionId,
      });
      return hook.passthrough();
    }

    if (base.offline) {
      this.note(base.root, event, {
        decision: "BLOCK",
        reason: "supervisor_offline",
        kind: "search",
        paths: paths.join(" "),
      });
      return hook.deny(this.offlineNotice("大范围搜索", paths), event.point, event.sessionId);
    }

    const fp = GuardLedgerModel.of().fingerprintOf(GUARD_KIND.search, act, paths);
    const activeDecision = this.activeSearchDecision(base, fp, hit);
    if (activeDecision) return activeDecision;

    // shell 命令保留原文；宿主结构化工具没有 command，用 evidence 保留真实入参，避免看板只剩合成的工具名与根。
    const synthesized = hit.hostTool ? hit.evidence : [hit.tool, ...paths].join(" ");
    const cmd = String(event.toolInput.command ?? synthesized);
    const req = this.enqueue(base, {
      kind: GUARD_KIND.search,
      action: act,
      tool: hit.tool || event.tool,
      command: cmd,
      paths,
      directUser: hit.hostTool,
    });
    return hook.deny(this.searchReceipt(req.id, req.paths, hit), event.point, event.sessionId);
  }

  // 同指纹申请仍在途时复用裁决回执，避免重复入队：已升级用户的提示等待看板裁决，其余提示补理由或等待监工。
  private activeSearchDecision(base: GuardBase, fp: string, hit: SearchScopeHit): HookDecision | null {
    const active = GuardRequestsModel.of().findActiveByFingerprint(base.root, fp);
    if (!active) return null;
    if (active.status === GUARD_STATUS.escalated) {
      return base.hook.deny(this.searchPendingUserNotice(active), base.event.point, base.event.sessionId);
    }
    return base.hook.deny(this.searchWaitingReceipt(active, hit), base.event.point, base.event.sessionId);
  }

  // 搜索申请的首次回执：区分宿主工具直裁与 shell 申请，并给出不依赖批准的替代写法。
  private searchReceipt(id: string, paths: string[], hit: SearchScopeHit): string {
    const target = paths.join("、");
    const scopeNote = hit.unresolved
      ? "起点含变量或位置参数，无法静态确认实际搜索范围。"
      : hit.kind === "index"
        ? "该工具检索全盘文件索引，本身没有目录范围。"
        : `搜索起点：${target}。`;
    if (hit.hostTool) {
      return [
        "【搜索范围受限】宿主内置工具从文件系统根、盘符根、用户主目录或无法静态确认的变量起点发起检索，本次调用不执行。",
        `工具：${hit.tool}；${scopeNote}`,
        `已直接发起用户裁决，申请 ${id}，请等待用户在看板授权。`,
        "请将 path 参数限定在任务根目录或其子目录后重试；未获批准前不要重复发起同一调用。",
      ].join("\n");
    }
    const advice =
      hit.kind === "index"
        ? "先改用任务根内的 find、rg 等定向搜索；确需使用全盘索引时再补充理由申请。"
        : "先改用任务根内的定向写法：起点使用 .、./子目录或任务根的绝对路径；定位可执行文件或全局安装位置时，优先使用 where.exe <命令>、npm root -g 等定向查询，不要从根目录递归。";
    return [
      "【搜索范围受限】该命令从文件系统根、盘符根、用户主目录或无法静态确认的变量起点递归搜索，会遍历整盘或整个主目录，可能长时间阻塞工作进程，本次不予执行。",
      `工具：${hit.tool}；${scopeNote}`,
      `已登记申请 ${id}。${advice}`,
      `确需搜索该范围时补充理由：capitalist justify "${paths[0] ?? "<起点>"}" "<为什么必须搜索该范围>" --id ${id}，由监工裁决；批准只对本次有效，未批准前不要重复执行。`,
    ].join("\n");
  }

  // 同指纹申请仍在 open 状态时的回执：避免重复入队，并提示下一步动作。
  private searchWaitingReceipt(rec: GuardRequest, hit: SearchScopeHit): string {
    const direct = rec.directUser || hit.hostTool;
    const lines = [
      `【搜索申请待裁决】申请 ${rec.id} 已登记，目标：${rec.paths.join("、")}，本次调用仍不执行。`,
    ];
    if (direct) {
      lines.push("该申请将直接转用户裁决，请等待看板授权，不要重复发起同一调用。");
    } else if (!rec.reason.trim()) {
      lines.push(
        `尚未补充理由：capitalist justify "${rec.paths[0] ?? "<起点>"}" "<为什么必须搜索该范围>" --id ${rec.id}。`,
      );
    } else {
      lines.push("理由已提交，等待监工裁决；裁决前不要重复执行同一命令。");
    }
    lines.push("也可改为任务根目录内的定向搜索，再重新发起。");
    return lines.join("\n");
  }

  // 已升级用户裁决后的回执。
  private searchPendingUserNotice(rec: GuardRequest): string {
    return [
      `【搜索申请已转用户裁决】申请 ${rec.id} 的目标：${rec.paths.join("、")}。`,
      "等待用户在看板裁决，期间不要重复执行同一调用；也可改为任务根目录内的定向搜索后重新发起。",
    ].join("\n");
  }

  /**
   * 删除的申请出口。
   * 与越界共用一套申请记录，差别在目标提取：删除必须能指明具体路径。通配符、变量、
   * 未给出目标时一律拒绝，因为无法核对影响面。敏感区（`~/.ssh` 等）不在可申请范围。
   */
  deleteGate(base: GuardBase, cmd: string): HookDecision {
    const {hook, event} = base;
    const {targets, unsafe} = LocalGuardRules.of().extractDeleteArgs(cmd);
    if (unsafe || targets.length === 0) {
      this.note(base.root, event, {cmd: cmd.slice(0, 400), decision: "BLOCK", reason: "delete_unclear"});
      return hook.deny(
        "【删除未执行】删除目标不是具体路径，无法核对影响。\n" +
        "将要删除的路径逐个写出来，不要用通配符或变量；否则改用其他做法。",
        event.point,
        event.sessionId,
      );
    }

    // 敏感路径与根外凭据不进入申请：影响面无法判断的位置不提供申请通道。
    const sens = LocalGuardRules.of().localCheck(base.policy, base.root, targets, GUARD_KIND.delete);
    if (sens.decision === "deny") {
      const why = sens.hits.map((h) => `${h.path}（${h.why}）`).join("；");
      const v = base.violate({rule: "LOCAL-DELETE", label: "删除敏感区", evidence: why, decision: "BLOCK"});
      return hook.deny(
        `【删除拦截】下列位置不允许删除：${why}\n凭据与系统目录不提供申请通道。` + GuardRequestsModel.of().escalation(v.nth),
        event.point,
        event.sessionId,
      );
    }

    const approved = GuardRequestsModel.of().approvedFor(base.root, GUARD_KIND.delete, "delete", targets);
    if (approved) {
      GuardLedgerModel.of().markGuardUsed(base.root, approved.id);
      ReviewLedgerModel.of().recordReview(base.root, {
        rule: "LOCAL-DELETE",
        label: "删除批准",
        why: approved.why || "监工已批准",
        evidence: targets.join(" "),
        decision: "ALLOW",
        session: event.sessionId,
      });
      return hook.passthrough();
    }

    if (base.offline) {
      this.note(base.root, event, {decision: "BLOCK", reason: "supervisor_offline", paths: targets.join(" ")});
      return hook.deny(this.offlineNotice("删除", targets), event.point, event.sessionId);
    }

    const req = this.enqueue(base, {
      kind: GUARD_KIND.delete,
      action: "delete",
      tool: event.tool,
      command: cmd,
      paths: targets,
    });
    return hook.deny(this.receipt(GUARD_KIND.delete, req.id, req.paths), event.point, event.sessionId);
  }

  /**
   * 脚本审核的出口。
   * 送审的范围由判定层限定：目标可解析的越界已在判定层直接拒绝，本网关只处理目标不可解析的命中。
   * 顺序固定：已批复 → 审核通道关闭 → 监工离线 → 已问过（合并或超时）→ 预算 → 入队。
   * 任何一步未通过，本次调用都不执行：审核先按拒绝处理，批复只决定重试能否通过。
   * @param verdict {@link ScriptMaterialGateway} 的判定结果，只处理其中 `review` 的命中。
   */
  scriptGate(base: GuardBase, verdict: ScriptVerdict): HookDecision {
    const {hook, event} = base;
    const reviews = verdict.hits.filter((h) => h.decision === "review");
    if (reviews.length === 0) return hook.passthrough();

    const cfg = this.reviewCfg(base.policy);
    if (!cfg.enabled) {
      this.note(base.root, event, {decision: "SCRIPT_DENY_REVIEW_OFF", files: this.filesOf(reviews)});
      return hook.deny(this.noChannelNotice(reviews), event.point, event.sessionId);
    }

    for (const group of this.reviewGroups(base.root, reviews)) {
      const refused = this.reviewGroup(base, group, cfg);
      if (refused) return refused;
    }
    return hook.passthrough();
  }

  // 审核协议的生效值。
  private reviewCfg(policy: Policy): ReviewCfg {
    const review = policy.scriptGuard?.review ?? {};
    const num = (v: unknown, d: number): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
    return {
      enabled: review.enabled !== false,
      maxPerTask: num(review.max_per_task, 3),
      timeoutSec: num(review.timeout_sec, 120),
      mergeWindowSec: num(review.merge_window_sec, 60),
      allowFileScope: review.allow_file_scope !== false,
    };
  }

  // 按文件分组，保持命中顺序。同文件的多个命中合并为一条请求。
  private reviewGroups(root: string, hits: readonly ScriptHit[]): ReviewGroup[] {
    const groups = new Map<string, ReviewGroup>();
    for (const hit of hits) {
      const key = LocalGuardRules.of().normLocal(hit.file, root) || hit.file;
      const cur = groups.get(key);
      if (cur) cur.hits.push(hit);
      else groups.set(key, {file: hit.file, hits: [hit]});
    }
    return [...groups.values()];
  }

  /**
   * 处理一组送审命中。
   *
   * @returns 需要拒绝本次调用时的决策；批复已覆盖时返回 null，由调用方继续下一组。
   */
  private reviewGroup(base: GuardBase, group: ReviewGroup, cfg: ReviewCfg): HookDecision | null {
    const {hook, event, root} = base;

    const approvals = new Map<string, GuardRequest>();
    const fresh: ScriptHit[] = [];
    for (const hit of group.hits) {
      const rec = GuardRequestsModel.of().approvedScriptFor(root, hit);
      if (rec) approvals.set(rec.id, rec);
      else fresh.push(hit);
    }
    if (fresh.length === 0) {
      // 批复已覆盖：本次放行。一次批复使用一次即失效，本文件本形状的批复只按内容失效。
      for (const rec of approvals.values()) {
        if (rec.scope === GUARD_SCOPE.file) continue;
        GuardLedgerModel.of().markGuardUsed(root, rec.id);
      }
      ReviewLedgerModel.of().recordReview(root, {
        rule: "SCRIPT-BODY",
        label: "脚本审核批准",
        why: [...approvals.values()].map((r) => r.why || "监工已批准").join("；"),
        evidence: group.hits.map((h) => `${h.file}:${h.line} ${h.expr}`).join(" ").slice(0, 300),
        decision: "ALLOW",
        session: event.sessionId,
      });
      return null;
    }

    // 监工不在线：只拦不放，不建请求也不记违规次数。计入次数会让收工闸在无人裁决时阻断任务。
    if (base.offline) {
      this.note(root, event, {decision: "SCRIPT_DENY_OFFLINE", files: this.filesOf(fresh)}, "tool");
      return hook.deny(this.scriptOfflineNotice(group, fresh.length), event.point, event.sessionId);
    }

    const payload = this.payloadOf(group, fresh, cfg);
    const fp = this.scriptFingerprint(root, payload);
    const seen = GuardRequestsModel.of().scriptRequests(root).filter(
      (r) => r.script !== null && this.scriptFingerprint(root, r.script) === fp,
    );

    const open = seen.find((r) => r.status === GUARD_STATUS.open);
    if (open) {
      const age = Date.now() / 1000 - open.atTs;
      if (age > cfg.timeoutSec) {
        GuardLedgerModel.of().appendDecision(root, open.id, GUARD_VERDICT.deny, "supervisor", "审核超时未答复，按拒绝处理");
        this.note(root, event, {decision: "SCRIPT_DENY_TIMEOUT", request: open.id, age: Math.round(age)}, "tool");
        return hook.deny(this.timeoutNotice(group, cfg.timeoutSec), event.point, event.sessionId);
      }
      return hook.deny(this.reviewReceipt(open.id, payload), event.point, event.sessionId);
    }

    const judged = seen.find((r) => Date.now() / 1000 - r.decidedTs <= cfg.mergeWindowSec);
    if (judged?.status === GUARD_STATUS.denied) {
      // 合并窗口内的重复命中不再询问，直接沿用拒绝与理由。
      return hook.deny(this.deniedNotice(group, judged), event.point, event.sessionId);
    }
    if (judged?.status === GUARD_STATUS.escalated) {
      return hook.deny(this.pendingUserNotice(group, judged), event.point, event.sessionId);
    }

    const used = GuardRequestsModel.of().scriptRequests(root).filter((r) => this.sameTask(r)).length;
    if (used >= cfg.maxPerTask) {
      this.note(root, event, {decision: "SCRIPT_DENY_BUDGET", used, max: cfg.maxPerTask}, "tool");
      return hook.deny(this.budgetNotice(group, used, cfg.maxPerTask), event.point, event.sessionId);
    }

    const id = this.enqueueScript(base, payload, group, fp);
    return hook.deny(this.reviewReceipt(id, payload), event.point, event.sessionId);
  }

  // 同一任务：以派单为界，没有派单时以工作进程为界。
  private sameTask(rec: GuardRequest): boolean {
    const dispatch = process.env.CAPITALIST_DISPATCH_ID ?? "";
    const worker = process.env.CAPITALIST_WORKER_ID ?? "";
    return dispatch ? rec.dispatch === dispatch : rec.worker === worker;
  }

  // 提交一条脚本审核请求。同指纹的打开请求已在前面复用，其余只写入新记录。
  private enqueueScript(base: GuardBase, payload: ScriptPayload, group: ReviewGroup, fp: string): string {
    const id = GuardLedgerModel.of().newScriptId(process.env.CAPITALIST_DISPATCH_ID ?? "");
    GuardLedgerModel.of().appendRequest(base.root, {
      id,
      at: new Date().toISOString(),
      atTs: Date.now() / 1000,
      kind: GUARD_KIND.script,
      action: "command",
      tool: base.event.tool,
      command: String(base.event.toolInput?.command ?? "").slice(0, 400),
      paths: [payload.file],
      worker: process.env.CAPITALIST_WORKER_ID ?? "",
      dispatch: process.env.CAPITALIST_DISPATCH_ID ?? "",
      script: payload,
    });
    this.note(base.root, base.event, {request: id, kind: GUARD_KIND.script, fingerprint: fp, files: this.filesOf(group.hits)}, "guard_request");
    return id;
  }

  // 审核载荷：定位、形状与判定对象，同文件最多 3 处。整份脚本不写入载荷，体积有上界。
  private payloadOf(group: ReviewGroup, hits: readonly ScriptHit[], cfg: ReviewCfg): ScriptPayload {
    const picked = hits.slice(0, MAX_PAYLOAD_HITS);
    return {
      file: group.file,
      hash: picked[0]?.hash ?? "",
      hits: picked.map((h) => ({
        line: h.line,
        shape: h.shape,
        expr: h.expr.slice(0, 160),
        target: (h.target || "（未给出目标）").slice(0, 160),
        why: (h.why || "目标不可静态解析").slice(0, 100),
      })),
      allow_file: cfg.allowFileScope,
    };
  }

  // 审核指纹：文件 + 内容哈希 + 命中的行与形状。同一处命中重复执行时指纹不变。
  private scriptFingerprint(root: string, payload: ScriptPayload): string {
    const file = LocalGuardRules.of().normLocal(payload.file, root);
    const hits = payload.hits.map((h) => `${h.line}:${h.shape}`).sort().join(",");
    return `script|${file}|${payload.hash}|${hits}`;
  }

  // 分组涉及的文件，用于写事件。
  private filesOf(hits: readonly ScriptHit[]): string {
    return [...new Set(hits.map((h) => h.file))].join(" ");
  }

  // 待裁决回执：编号、本次不执行的说明，以及不依赖批复的出路。
  private reviewReceipt(id: string, payload: ScriptPayload): string {
    return [
      "【脚本审核】即将执行的脚本里有一处动作的目标无法确认：",
      this.hitLines(payload.file, payload.hits),
      `已登记审核 ${id}，交监工裁决；裁决前本次调用不执行。`,
      "也可以不等待批复：把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径，即可自行通过。",
    ].join("\n");
  }

  // 拒绝回执：沿用原结论与固定理由枚举。
  private deniedNotice(group: ReviewGroup, rec: GuardRequest): string {
    return [
      `【脚本审核已拒绝】${group.file} 有 ${group.hits.length} 处动作的目标无法确认。`,
      rec.why ? `监工意见：${rec.why}` : "",
      rec.alternative ? `理由：${rec.alternative}` : "",
      "把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径即可自行通过。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // 已转用户裁决：等待用户答复，不再产生新请求。
  private pendingUserNotice(group: ReviewGroup, rec: GuardRequest): string {
    return [
      `【脚本审核已转用户裁决】${group.file} 中该动作是否允许，由用户决定。`,
      rec.why ? `监工判断：${rec.why}` : "",
      "等待用户答复，期间请勿重复执行同一条命令。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // 超时拒绝：说明时限与出路。
  private timeoutNotice(group: ReviewGroup, timeoutSec: number): string {
    return [
      `【脚本审核超时】${group.file} 的请求超过 ${Math.round(timeoutSec)} 秒未裁决，按拒绝处理。`,
      "把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径即可自行通过。",
    ].join("\n");
  }

  // 预算用尽：不再询问，给出不改写法也能推进的出路。
  private budgetNotice(group: ReviewGroup, used: number, max: number): string {
    return [
      `【脚本审核已达上限】本任务已提交 ${used} 条（上限 ${max}），不再提交新的审核请求。`,
      `${group.file} 的该动作按拒绝处理。`,
      "把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径即可自行通过；确有必要的操作，通过 capitalist ask 说明后由监工处理。",
    ].join("\n");
  }

  // 审核通道关闭：送审项一律拒绝。
  private noChannelNotice(hits: readonly ScriptHit[]): string {
    return [
      "【脚本审核已关闭】守卫未开启审核通道，目标无法确认的动作一律拒绝：",
      ...hits.slice(0, MAX_PAYLOAD_HITS).map((h) => `  ${h.file}:${h.line} ${h.expr}`),
      "把目标改成任务根内的字面量路径即可自行通过。",
    ].join("\n");
  }

  // 监工不在线：只拦不放，说明出路，避免工作进程停留在该处。
  private scriptOfflineNotice(group: ReviewGroup, more: number): string {
    return [
      `【监工不在线】脚本审核一律拒绝：${group.file} 有 ${more} 处动作的目标无法确认。`,
      this.hitLines(group.file, group.hits),
      "监工未运行，无人裁决，按设计一律拒绝，不是排队等待。",
      "把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径，即可在无监工状态下自行通过；否则先在终端执行 capitalist supervise。",
    ].join("\n");
  }

  // 载荷里的命中逐行展示。
  private hitLines(file: string, hits: readonly {line: number; expr: string; target: string; why: string}[]): string {
    return hits.slice(0, MAX_PAYLOAD_HITS).map((h) => `  ${file}:${h.line} ${h.expr} → ${h.target}（${h.why}）`).join("\n");
  }
}

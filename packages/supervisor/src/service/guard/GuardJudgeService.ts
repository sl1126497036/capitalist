/** 越界、删除与脚本审核的裁决：由监工判定通道完成，不使用规则表——同一请求在不同派单里影响不同，取决于当前目标、影响面与是否存在替代做法。
 *  模型不可用或输出无法解析时转用户裁决，不默认批准。 */

import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {existsSync} from "node:fs";
import {TextUtils} from "../../kernel/util/TextUtils";


import {DirectivesService} from "../loop/DirectivesService";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {
  GUARD_KIND,
  GUARD_SCOPE,
  GUARD_STATUS,
  GUARD_VERDICT,
  GuardRequestsModel,
  type GuardRequest,
  type ScriptPayload
} from "../../model/guard/GuardRequestsModel";
import {LocalGuardRules} from "../../model/rules/LocalGuardRules";
import {PathsModel} from "../../model/record/PathsModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {ChatAskService} from "../channel/ChatAskService";
import {BrainService} from "../judge/BrainService";
import {BrainLaneService} from "../judge/BrainLaneService";
import {SupervisorModelService} from "../judge/SupervisorModelService";


// 本文件的阈值；调整参数仅在此处修改。
const LIMITS = Object.freeze({
  // 每轮最多裁决几条：模型调用是分钟级，积压时按先后顺序逐轮处理。
  maxPerTick: 2,
});


// 动作名。
const ACTIONS = Object.values(GUARD_VERDICT);

// 脚本审核的动作名。`allow-file` 是“本文件本形状”放行。
const SCRIPT_ACTIONS: readonly string[] = ["allow", "allow-file", "deny", "escalate"];

// 拒绝脚本审核时必须填写的理由，从固定枚举里选。理由写进台账，供事后审计与看板汇总。
const SCRIPT_REASONS: readonly string[] = ["目标越界", "意图不明", "证据不足", "请改成字面量路径"];

export class GuardJudgeService {
  private static instance: GuardJudgeService | null = null;

  static of(): GuardJudgeService {
    return (GuardJudgeService.instance ??= new GuardJudgeService());
  }

  // 申请种类在裁决事实、用户问题与看板文案中的统一名称。
  private kindLabel(rec: GuardRequest): string {
    if (rec.kind === GUARD_KIND.delete) return "删除";
    if (rec.kind === GUARD_KIND.script) return "脚本审核";
    if (rec.kind === GUARD_KIND.search) return "大范围搜索";
    return "任务根外访问";
  }

  // 裁决所需的事实。路径仅写位置与存在性，不含文件内容。
  private factsOf(root: string, rec: GuardRequest): string[] {
    const rootNorm = LocalGuardRules.of().normLocal(root);
    const dispatch = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === rec.dispatch);
    const paths = rec.paths.map((p) => {
      const np = LocalGuardRules.of().normLocal(p, root);
      const where = PathsModel.of().isInside(np, rootNorm) ? "任务根内" : "任务根外";
      return `${p}（${where}，${existsSync(np) ? "存在" : "不存在"}）`;
    });
    const sameKind = GuardRequestsModel.of().readGuardRequests(root)
      .filter((r) => r.id !== rec.id && r.kind === rec.kind && r.status !== GUARD_STATUS.open && r.decidedTs > 0)
      .slice(-3)
      .map((r) => `${r.paths.join("、")}：${r.status === GUARD_STATUS.allowed ? "批准" : "拒绝"}（${r.why || "未填写理由"}）`);

    return [
      `操作类型：${GuardJudgeService.of().kindLabel(rec)}，动作 ${rec.action}，工具 ${rec.tool}`,
      `目标：${paths.join("；") || "（未记录）"}`,
      `命令：${rec.command || "（文件工具，无命令）"}`,
      `申请理由：${rec.reason || "（未补充）"}`,
      `工作进程：${rec.worker || "未知"}；派单：${rec.dispatch || "无"}`,
      dispatch ? `派单目标：${String(dispatch.action ?? "").slice(0, 300)}` : "派单目标：无记录",
      dispatch ? `所属分片：${String(dispatch.shard ?? "").trim() || "（未分片）"}` : "",
      `同类申请最近结论：${sameKind.length > 0 ? sameKind.join("；") : "无"}`,
      // 搜索类申请给出裁决倾向：整盘与主目录递归代价高，优先要求限定范围，避免监工模型随意放行。
      ...(rec.kind === GUARD_KIND.search
        ? ["裁决倾向：整盘、盘符根与用户主目录的递归搜索通常与具体派单目标无关，应优先要求把起点限定到任务根或已知安装目录；确有跨目录定位需要时，可批准一次只读搜索。"]
        : []),
    ];
  }

  // 提示词。判断规则写在前面，输出格式与调度层其他模型调用一致。
  private buildPrompt(facts: string[]): string {
    return [
      "你是 capitalist 的权限裁决者。一个工作进程请求在任务根外操作、删除文件或发起大范围搜索，需要你判断是否批准。",
      "",
      "【事实】",
      ...facts.map((f) => `- ${f}`),
      "",
      "【判断依据】",
      "1. 该操作是否服务于当前派单的目标。与目标无关的访问不批准。",
      "2. 影响是否可逆。删除、覆盖、写入系统目录等不可逆操作从严。",
      "3. 是否存在不越界即可完成的替代做法。存在替代做法即拒绝并写出做法。",
      "4. 凭据仅核对用途是否成立，不要求对方提供内容；用途不成立时拒绝。",
      "5. 整盘、盘符根与用户主目录的递归搜索代价高且可能长时间阻塞进程；存在限定任务根或已知目录的替代写法时拒绝并写明。",
      "6. 无法判定时转给用户，不得默认批准。",
      "",
      "【输出。三选一写一条 DO 动作，最后一行写 WHY 理由】",
      "  DO allow",
      "  DO deny <替代做法，无则留空>",
      "  DO escalate <待询问用户的一句话>",
      "  WHY <一句话>",
    ].join("\n");
  }

  /**
   * 通知工作进程。
   * 批准与拒绝均须写明下一步，否则工作进程将重复触发同一条命令。裁决来自监工或用户时
   * 使用同一份实现，避免两处产生不同的措辞。
   */
  notifyWorker(
    root: string,
    target: { worker: string; dispatch: string; paths: string[] },
    text: string,
  ): void {
    const dispatch = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === target.dispatch);
    DirectivesService.of().appendDirective(root, {
      text,
      shard: dispatch?.shard ?? null,
      ...(target.dispatch ? {lineage: target.dispatch} : {}),
      ...(target.dispatch || target.worker ? {target: target.dispatch || target.worker} : {}),
      via: "capitalist",
      // 权限通知发给工作进程，界面按转告口吻显示。
      audience: "worker",
    });
  }

  // 转用户裁决：写入待裁决队列，工作进程停止并等待答复。
  private escalateToUser(root: string, rec: GuardRequest, question: string, why: string): string {
    const dispatch = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === rec.dispatch);
    return InboxModel.of().appendAsk(root, {
      question: question || `是否允许该操作：${rec.paths.join("、")}`,
      detail: [
        `申请：${rec.id}`,
        `动作：${GuardJudgeService.of().kindLabel(rec)}（${rec.action}）`,
        `目标：${rec.paths.join("、")}`,
        rec.reason
          ? `理由：${rec.reason}`
          : rec.kind === GUARD_KIND.search && rec.directUser
            ? "理由：宿主内置搜索工具触发，按守卫配置直接转用户裁决，无需工作进程补充"
            : "理由：",
        `命令：${rec.command}`,
        why ? `监工判断：${why}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      kind: "confirm",
      options: ["允许本次", "拒绝"],
      allowNote: true,
      shard: dispatch?.shard ?? "",
      ...(rec.dispatch ? {dispatch: String(rec.dispatch)} : {}),
      ...(rec.worker ? {worker: String(rec.worker)} : {}),
      by: "supervisor",
    });
  }

  /**
   * 宿主内置搜索工具的直裁通道：不调用监工模型，直接登记用户裁决问题。
   * 幂等由候选查询保证：裁决后状态变为 escalated，不再进入待裁决候选。
   */
  private escalateSearchDirect(root: string, rec: GuardRequest, out: (line: string) => void): boolean {
    const why = "宿主内置搜索工具触发，按守卫配置直接转用户裁决";
    const question = `是否允许工作进程发起大范围搜索，起点：${rec.paths.join("、")}`;
    const ask = GuardJudgeService.of().escalateToUser(root, rec, question, why);
    GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.escalate, "supervisor", why, "", ask);
    out(`[监工] 搜索申请 ${rec.id} 直接转用户裁决：${rec.paths.join("、")}`);
    return true;
  }

  /**
   * 裁决一条申请。
   *
   * @returns 是否写入了裁决。
   */
  private async judgeOne(
    root: string,
    rec: GuardRequest,
    out: (line: string) => void,
  ): Promise<boolean> {
    // 脚本审核的载荷与判断口径不同，使用单独一条通道。
    if (rec.kind === GUARD_KIND.script) return GuardJudgeService.of().judgeScript(root, rec, out);

    // 宿主内置 Glob/Grep 触发的搜索申请按既定口径不经过监工模型，直接升级用户裁决。
    if (rec.kind === GUARD_KIND.search && rec.directUser) {
      return GuardJudgeService.of().escalateSearchDirect(root, rec, out);
    }

    const facts = GuardJudgeService.of().factsOf(root, rec).filter(Boolean);
    const lane = BrainLaneService.of().brainSessionOf(root, "guard");
    const r = await ChatAskService.of().askModel({
      prompt: GuardJudgeService.of().buildPrompt(facts),
      sessionId: lane.id,
      cwd: root,
      effort: "high",
      model: SupervisorModelService.of().supervisorModelOf(root),
    });

    const parsed = r.ok ? BrainService.of().parseActions(r.text ?? "", ACTIONS) : null;
    const picked = parsed?.actions[0];

    if (!picked) {
      // 通道不可用或输出格式不合格：不作猜测，交由用户裁决。
      const why = r.ok ? "监工判定输出无法解析" : String(r.text ?? "判定通道不可用").slice(0, 200);
      const ask = GuardJudgeService.of().escalateToUser(root, rec, "", why);
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.escalate, "supervisor", why, "", ask);
      out(`[监工] 权限申请 ${rec.id} 转用户裁决：${why}`);
      return true;
    }

    const why = parsed?.why || "";
    if (picked.name === GUARD_VERDICT.allow) {
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.allow, "supervisor", why);
      GuardJudgeService.of().notifyWorker(
        root,
        {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
        `【权限已批准】${rec.paths.join("、")}\n按原命令重试。${why ? `\n理由：${why}` : ""}`,
      );
      out(`[监工] 权限申请 ${rec.id} 批准：${rec.paths.join("、")}`);
      return true;
    }

    if (picked.name === GUARD_VERDICT.deny) {
      const alternative = picked.arg.trim();
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.deny, "supervisor", why, alternative);
      GuardJudgeService.of().notifyWorker(
        root,
        {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
        [
          `【权限被拒】${rec.paths.join("、")}`,
          why ? `理由：${why}` : "",
          alternative ? `改用该做法：${alternative}` : "无可替代做法时，停止操作并等待用户裁决。",
        ]
          .filter(Boolean)
          .join("\n"),
      );
      out(`[监工] 权限申请 ${rec.id} 拒绝${alternative ? `，建议：${alternative}` : ""}`);
      return true;
    }

    const question = picked.arg.trim();
    const ask = GuardJudgeService.of().escalateToUser(root, rec, question, why);
    GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.escalate, "supervisor", why, "", ask);
    out(`[监工] 权限申请 ${rec.id} 转用户裁决${question ? `：${question}` : ""}`);
    return true;
  }

  // 脚本审核的事实。只写定位与判定对象，不附整份脚本。
  private scriptFactsOf(root: string, rec: GuardRequest): string[] {
    const payload = rec.script;
    if (!payload) return [];
    const np = LocalGuardRules.of().normLocal(payload.file, root);
    const inRoot = PathsModel.of().isInside(np, LocalGuardRules.of().normLocal(root));
    const dispatch = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === rec.dispatch);
    return [
      `脚本：${payload.file}（${inRoot ? "任务根内" : "任务根外"}，${existsSync(np) ? "存在" : "不存在"}）`,
      ...payload.hits.map(
        (h, i) => `命中 ${i + 1}：第 ${h.line} 行 ${h.expr}；判定对象 ${h.target}；无法确认的原因：${h.why}`,
      ),
      `脚本内容哈希：${payload.hash}`,
      `工作进程：${rec.worker || "未知"}；派单：${rec.dispatch || "无"}`,
      dispatch ? `派单目标：${String(dispatch.action ?? "").slice(0, 300)}` : "派单目标：无记录",
    ];
  }

  // 脚本审核的提示词。可选动作随策略而定：关闭“本文件本形状”时不提供该项。
  private buildScriptPrompt(facts: string[], allowFile: boolean): string {
    const lines = [
      "你是 capitalist 的脚本审核者。工作进程即将执行一个脚本，其中一处破坏性动作的目标无法静态确认，需要你判断是否放行。",
      "",
      "【事实】",
      ...facts.map((f) => `- ${f}`),
      "",
      "【判断依据】",
      "1. 目标可能落在任务根之外或敏感区时不批准。",
      "2. 该动作是否服务于当前派单的目标；与目标无关的删除不批准。",
      "3. 目标可确认、或存在等价且不改脚本的做法时，选拒绝并写“请改成字面量路径”。",
      "4. 无法判定时转给用户，不得默认批准。",
      allowFile
        ? "5. “本文件本形状”只在该动作可重建（临时、缓存、构建产物）且写法稳定时使用；不确定时只放行本次。"
        : "5. 本策略只允许放行本次，不提供长期批复。",
      "",
      "【输出。写一条 DO 动作，最后一行写 WHY 理由】",
      "  DO allow        本次放行",
    ];
    if (allowFile) lines.push("  DO allow-file   本文件本形状放行，文件内容改动后即失效");
    lines.push(
      `  DO deny <${SCRIPT_REASONS.join("|")}>`,
      "  DO escalate <待询问用户的一句话>",
      "  WHY <一句话>",
    );
    return lines.join("\n");
  }

  // 转用户裁决：脚本审核的问题只带定位与判定对象。
  private escalateScriptToUser(root: string, payload: ScriptPayload, ask: {
    dispatchId: string;
    question: string;
    why: string;
  }): string {
    const dispatch = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === ask.dispatchId);
    return InboxModel.of().appendAsk(root, {
      question: ask.question || `是否允许脚本 ${payload.file} 里的该删除或改写？`,
      detail: [
        `脚本：${payload.file}`,
        ...payload.hits.map((h) => `第 ${h.line} 行 ${h.expr}（判定对象 ${h.target}：${h.why}）`),
        ask.why ? `监工判断：${ask.why}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      kind: "confirm",
      options: ["允许本次", "拒绝"],
      allowNote: true,
      shard: dispatch?.shard ?? "",
      ...(ask.dispatchId ? {dispatch: ask.dispatchId} : {}),
      by: "supervisor",
    });
  }

  // 脚本审核的通知文案。批准与拒绝均须写明下一步，否则工作进程会重复触发同一条命令。
  private notifyScript(root: string, payload: ScriptPayload, rec: GuardRequest, note: {
    verdict: "allow" | "deny";
    why: string;
    alternative: string;
  }): void {
    const at = payload.hits.map((h) => `${payload.file}:${h.line}`).join("、");
    if (note.verdict === "allow") {
      GuardJudgeService.of().notifyWorker(
        root,
        {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
        `【脚本审核已批准】${at}\n按原命令重试。${note.why ? `\n理由：${note.why}` : ""}`,
      );
      return;
    }
    GuardJudgeService.of().notifyWorker(
      root,
      {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
      [
        `【脚本审核被拒】${at}`,
        note.why ? `监工意见：${note.why}` : "",
        `理由：${note.alternative}`,
        "把目标改成任务根内的字面量路径，或改用 scripts/ 下的相对路径即可自行通过。",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  /**
   * 裁决一条脚本审核请求。
   * 批复的三种结论与作用域：本次放行（使用一次即失效）、本文件本形状（文件内容改动后即失效）、拒绝并要求修改。
   * 不出现“以后所有删除都放行”等批复：载荷只覆盖列出的命中，且绑定内容哈希。
   */
  private async judgeScript(root: string, rec: GuardRequest, out: (line: string) => void): Promise<boolean> {
    const payload = rec.script;
    if (!payload) return false;

    const facts = GuardJudgeService.of().scriptFactsOf(root, rec);
    const lane = BrainLaneService.of().brainSessionOf(root, "guard");
    const r = await ChatAskService.of().askModel({
      prompt: GuardJudgeService.of().buildScriptPrompt(facts, payload.allow_file),
      sessionId: lane.id,
      cwd: root,
      effort: "high",
      model: SupervisorModelService.of().supervisorModelOf(root),
    });

    const parsed = r.ok ? BrainService.of().parseActions(r.text ?? "", SCRIPT_ACTIONS) : null;
    const picked = parsed?.actions[0];
    if (!picked) {
      // 通道不可用或输出格式不合格：不作猜测，交由用户裁决。
      const why = r.ok ? "监工判定输出无法解析" : String(r.text ?? "判定通道不可用").slice(0, 200);
      const ask = GuardJudgeService.of().escalateScriptToUser(root, payload, {dispatchId: rec.dispatch, question: "", why});
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.escalate, "supervisor", why, "", ask);
      out(`[监工] 脚本审核 ${rec.id} 转用户裁决：${why}`);
      return true;
    }

    const why = parsed?.why || "";
    if (picked.name === "allow" || picked.name === "allow-file") {
      // 策略关闭长期批复时，“本文件本形状”按本次放行处理，不静默失效。
      const scope = picked.name === "allow-file" && payload.allow_file ? GUARD_SCOPE.file : GUARD_SCOPE.once;
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.allow, "supervisor", why, "", "", scope);
      GuardJudgeService.of().notifyScript(root, payload, rec, {verdict: "allow", why, alternative: ""});
      const note = scope === GUARD_SCOPE.file ? "（本文件本形状，内容改动后失效）" : "";
      out(`[监工] 脚本审核 ${rec.id} 批准${note}：${payload.file}`);
      return true;
    }

    if (picked.name === GUARD_VERDICT.deny) {
      const raw = picked.arg.trim();
      const alternative = SCRIPT_REASONS.includes(raw) ? raw : "意图不明";
      GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.deny, "supervisor", why, alternative);
      GuardJudgeService.of().notifyScript(root, payload, rec, {verdict: "deny", why, alternative});
      out(`[监工] 脚本审核 ${rec.id} 拒绝（${alternative}）：${payload.file}`);
      return true;
    }

    const question = picked.arg.trim();
    const ask = GuardJudgeService.of().escalateScriptToUser(root, payload, {dispatchId: rec.dispatch, question, why});
    GuardLedgerModel.of().appendDecision(root, rec.id, GUARD_VERDICT.escalate, "supervisor", why, "", ask);
    out(`[监工] 脚本审核 ${rec.id} 转用户裁决${question ? `：${question}` : ""}`);
    return true;
  }

  /**
   * 处理本轮可裁决的申请。
   * 仅处理已补充理由的：无理由时无从判断用途，等待补充。脚本审核的载荷在入队时已生成，不受此限。
   * 宿主直转用户的搜索申请无需理由与模型调用，排在候选最前，避免被分钟级模型裁决阻塞。
   * @returns 本轮裁决条数。
   */
  async judgeGuardRequests(args: {
    root: string;
    out: (line: string) => void;
    max?: number;
  }): Promise<number> {
    const modelPending = GuardRequestsModel.of().reasonedGuardRequests(args.root);
    const directPending = GuardRequestsModel.of().directUserGuardRequests(args.root);
    const merged = [...directPending, ...modelPending].filter(
      (rec, i, all) => all.findIndex((x) => x.id === rec.id) === i,
    );
    const pending = merged.slice(0, args.max ?? LIMITS.maxPerTick);
    let done = 0;
    for (const rec of pending) {
      try {
        if (await GuardJudgeService.of().judgeOne(args.root, rec, args.out)) done += 1;
      } catch (err) {
        // 单条失败不阻断其他条；下一轮重试，不写裁决。
        args.out(`[监工] 权限申请 ${rec.id} 裁决失败：${TextUtils.errText(err)}`);
      }
    }
    return done;
  }
}

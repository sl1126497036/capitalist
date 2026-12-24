/**
 * 失败判定与级联：工作进程退出或申报失败后判定结局，并沿树向下传递影响。
 */

import {DispatchTreeRules} from "../../../model/rules/DispatchTreeRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {NewDispatchModel} from "../../../model/dispatch/NewDispatchModel";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {ChannelGateService} from "../ChannelGateService";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {workers as workersLoc} from "../../../model/record/PathLayoutModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {WorkersModel, WORKER_STATUS} from "../../../model/record/WorkersModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {AUTH_REQUIRED_TEXT, QUOTA_EXHAUSTED_TEXT, FaultService} from "../../channel/FaultService";
import {MODEL_SCHEDULE_FAILED_TEXT} from "../../../model/rules/ModelIdentityRules";
import {MemoryService} from "../../context/MemoryService";
import {MemoryModel} from "../../../model/record/MemoryModel";
import {BrainService, type BrainAsk} from "../../judge/BrainService";
import {TriageService} from "../../judge/TriageService";
import {StuckService} from "../../worker/StuckService";
import {WorkerLogService} from "../../worker/WorkerLogService";
import {LoopIdsService} from "../actions/shared/LoopIdsService";
import {ActionLogService} from "../actions/shared/ActionLogService";
import type {DispatchEx} from "../actions/Types";
import {ReapService} from "../worker/ReapService";
import {WorkerFilesModel} from "../../../model/record/WorkerFilesModel";


// 诊断出的失败原因；`unknown` 表示规则无法识别，转人工。
export type FailureCause =
  | "context_overflow"
  | "denied"
  | "model_down"
  | "proxy"
  | "env"
  | "unknown";

export interface Diagnosis {
  cause: FailureCause;
  // 表示原因可由监工自行消除（更换会话、等待或调整环境假设），消除后可重新运行。
  fixable: boolean;
  // 命中的日志原文片段，或“无可读日志”。
  evidence: string;
  // 供展示的结论。
  summary: string;
}

/**
 * 判定失败原因的规则表。规则匹配位于 `failDispatchAndJudge` 的同步路径上，调用模型会阻塞整个调度轮次，
 * 故先按关键词匹配；无法识别时交由模型或人工判定。
 */

export class FailureCascadeService {
  private static instance: FailureCascadeService | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): FailureCascadeService {
    return (FailureCascadeService.instance ??= new FailureCascadeService());
  }

  static readonly LIMITS = Object.freeze({
    // 子树按“可修原因”自动重置的上限；超过后转人工，避免无限重试。
    cascadeAutoResetMax: 1,
    retryPoolMax: 2,
    /**
     * 同一分片连续失败上限：初始派单后最多自动重派 2 次，第 3 次失败登记 ask 转交裁决并附失败历史；
     * 成功一次（done）清零。
     */
    redispatchLimit: 3,
    /**
     * 硬停阈值：连续失败达到该次数即停止自动重派并登记 ask。
     * 达到 {@link LIMITS.redispatchLimit} 后仍继续派单并升级诊断，以区分偶发失败与守卫本身无法完成。
     */
    hardStopFailures: 8,
    // 同一派单链换做法重派的上限。换做法改的是方案，不是重复执行，一次足够。
    respawnLimit: 1,
  });

  // 重试判定的运行状态。随单例保存，进程内一份；模块外不可见。
  private readonly state = {
    retryRunning: 0,
    // 重试判定的异步池；与 triage 分开，两个池各自限流。
    retryQueue: [] as Array<() => Promise<void>>,
  };

  private static readonly FAILURE_RULES: Array<{
    cause: FailureCause;
    re: RegExp;
    fixable: boolean;
    summary: string
  }> = [
    {
      cause: "context_overflow",
      /*
       * 只认错误措辞，不认同义词根。工作进程日志尾部常有用量元数据
       * （`"contextWindow":960000`、`"contextUsed":248692`），按 `context` + `window` 命中
       * 会将一次正常收工误判为超限，进而给出“换会话重新执行”的错误处置。
       * 超限一定伴随“超过/上限/太长”这类说法，因此每个分支均要求该特征。
       */
      re: /(?:maximum|max)[\s_-]*context[\s_-]*(?:length|window|tokens)|context[\s_-]*(?:length|window|limit)[\s_-]*(?:exceeded|overflow|too[\s_-]*(?:large|long|big))|exceed\w*[^\n]{0,24}context[\s_-]*(?:window|length|limit)|too many tokens|prompt is too long|上下文[^\n]{0,8}(?:超|上限|溢出)/i,
      fixable: true,
      summary: "上下文超限：更换会话重新执行，工作内容与判定不变",
    },
    {
      cause: "denied",
      re: /\b40[13]\b|unauthorized|forbidden|permission denied|not permitted|invalid api key|被拒|无权限|拒绝访问|认证失败/i,
      fixable: false,
      summary: "被拒（权限或凭证）：监工无法自行处理，需人工确认账号、凭证或授权范围",
    },
    {
      /*
       * 429、过载、额度类错误重试后原样失败，`fixable=false` 不自动重置；配合
       * `enqueueRetryJudgement` 的短路，第一次失败即 hold 并通知。
       * 429 须带协议上下文：日志整段是 JSON，裸数字会命中 token 数与耗时。
       */
      cause: "model_down",
      re: /rate[ _-]?limit|too many requests|overloaded|\b529\b|服务过载|请求过于频繁|insufficient|余额不足|额度(?:已)?(?:用尽|用完|耗尽|不足)|quota|(?:http|status|code|error|response)[^\n]{0,24}\b429\b/i,
      fixable: false,
      summary: "模型额度不可用（耗尽、限流或过载）：额度恢复后重新打开派单再重派",
    },
    {
      cause: "proxy",
      re: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|EPIPE|\b50[234]\b|proxy|网络中断|连接被重置/i,
      fixable: true,
      summary: "代理或网络中断：等网络恢复后重新执行",
    },
    {
      cause: "env",
      re: /ENOENT|EACCES|EADDRINUSE|EBUSY|EPERM|ENOSPC|cannot find module|端口.{0,4}占用|磁盘空间/i,
      fixable: true,
      summary: "缺少运行条件（文件、端口或权限）：补齐本地条件后重新执行",
    },
  ];

  /**
   * 读取工作进程日志尾部若干行，读取不到时返回空串（进程被强杀时日志可能不存在）。
   * 取 200 行 / 24KB 而非更小的窗口，避免前部的 429 额度说明被截断而误判为可重试。
   */

  workerExitReason(root: string, wid: string, code: number | null): string {
    if (code !== 0) return `工作进程退出（code ${code ?? "?"}）`;
    let body = "";
    try {
      body = StuckService.of().readLogTail(WorkersModel.of().workerLogPath(root, wid), 200)
        .filter((l) => l.trim() && !WorkerLogService.of().isLogNoise(l))
        .join("\n")
        .trim();
    } catch {
      // 日志被强杀截断时按无输出处理。
    }
    if (!body) return "工作进程无输出即退出";
    const kind = FaultService.of().judgeFault("log", body);
    if (kind === "quota") return QUOTA_EXHAUSTED_TEXT;
    // 登录态不可用：进程以 code 0 退出，仅模型调用被拒，与静默退出区分。
    if (kind === "auth") return AUTH_REQUIRED_TEXT;
    return `工作进程退出（code 0）`;
  }

  // 判定失败结束，并将是否重试交由模型裁决：先写 `retry_verdict: "pending"`（调度层见 pending 不派），
  // 附重试历史与卡点，模型给出结论后写入 retry / give_up。失败原因无法由存活时长或次数机械区分；登录态不可用属例外，直接 give_up。
  failDispatchAndJudge(
    root: string,
    d: Dispatch,
    note: string,
    out: (s: string) => void,
  ): boolean {
    if (note === AUTH_REQUIRED_TEXT) return FailureCascadeService.of().failOnAuthBlocked(root, d, note, out);

    // 非登录态的失败说明进程已启动，通道可用：清理上一条不可用记录。
    ChannelGateService.of().markChannelUp(root);
    const chainKey = PrerequisitesRules.of().lineageOf(d);
    const chain = DispatchReadsModel.of().readDispatches(root).filter((x) => PrerequisitesRules.of().lineageOf(x) === chainKey);
    const attempts = chain.filter((x) => x.status === DISPATCH_STATUS.failed).length + 1;
    const ok = DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {note});
    if (!ok) return false;
    DispatchPatchModel.of().patchDispatch(root, d.id, {
      retry_verdict: "pending",
      retry_count: attempts
    } as Partial<Dispatch>);
    /*
     * 失败原因按规则表诊断一次，并写入事件：异常退出、额度中断、无产出收尾均走这里。
     * 仅在级联到上限时诊断，普通失败只有一句现象（如“无输出即退出”），
     * 看板与对话提示无法说明根因。只增加诊断事件，不改既有 note 与事件文案。
     */
    const dg = this.diagnoseFailure(root, d);
    LedgerModel.of().recordEvent(root, "dispatch_failure_diagnosed", {
      dispatch: d.id,
      shard: d.shard ?? "",
      cause: dg.cause,
      fixable: dg.fixable,
      summary: dg.summary,
      evidence: dg.evidence,
      attempts,
    });
    /*
     * 同一类卡点第二次出现时写入持久记忆，落在 `.capitalist/config/memory.json`，重启仍生效，
     * 后续派单与判定时作为硬约束注入。
     */
    if (attempts >= 2) MemoryModel.of().rememberLesson(root, note, d.id);
    this.enqueueRetryJudgement(root, {...d, note}, chain, attempts, ActionLogService.of().detail);
    // `failDispatchAndJudge` 是所有判定失败路径的唯一出口，失败沿树传导只在此触发。
    if (attempts >= FailureCascadeService.LIMITS.redispatchLimit) this.cascadeFailure(root, {
      ...d,
      note
    }, attempts, ActionLogService.of().detail);
    return true;
  }

  /*
   * 登录态不可用不进重试裁决：裁决要调用模型，同一登录态下同样失败，走裁决只会被视为可重试通道，导致反复重派。
   * 直接判定失败并写 give_up。
   */
  private failOnAuthBlocked(root: string, d: Dispatch, note: string, out: (s: string) => void): boolean {
    ChannelGateService.of().markChannelDown(root, AUTH_REQUIRED_TEXT);
    const ok = DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {note});
    if (!ok) return false;
    DispatchPatchModel.of().patchDispatch(root, d.id, {
      retry_verdict: "give_up",
      retry_why: note,
    } as Partial<Dispatch>);
    LedgerModel.of().recordEvent(root, "dispatch_auth_blocked", {
      dispatch: d.id,
      shard: d.shard ?? "",
      // 原因随事件落盘：看板将该原因作为一条消息显示给用户，正文不能只有“登录失败”四个字。
      reason: note,
    });
    // 输出通过调用方提供的通道：监工日志与测试收集器只在这一处接入。
    out(`[监工] 派单 ${d.id} 判定失败：${AUTH_REQUIRED_TEXT}，不重派`);
    return true;
  }

  /**
   * 宿主将请求模型解析为另一身份（典型场景：免费别名被静默解析为付费旗舰）时的确定性失败处理。
   *
   * 与登录态阻断同理：重试同一请求模型仍会得到相同的解析结果，进入重试裁决只会重复消耗，
   * 因此直接写入 `give_up`，等待用户更换模型。与登录态阻断的区别在于不将通道标记为不可用：
   * 问题仅来自当前所选模型，更换模型后同一通道仍可继续派单。请求值与实际值随事件落盘，
   * 供看板消息与排障使用。
   */
  failDispatchModelBlocked(
    root: string,
    d: Dispatch,
    info: {worker?: string; requested: string; actual: string; detail?: string},
    out: (s: string) => void,
  ): boolean {
    const note = MODEL_SCHEDULE_FAILED_TEXT;
    const ok = DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {note});
    if (!ok) return false;
    DispatchPatchModel.of().patchDispatch(root, d.id, {
      retry_verdict: "give_up",
      retry_why: note,
    } as Partial<Dispatch>);
    LedgerModel.of().recordEvent(root, "dispatch_model_blocked", {
      dispatch: d.id,
      shard: d.shard ?? "",
      worker: info.worker ?? "",
      reason: note,
      requested: info.requested,
      actual: info.actual,
      ...(info.detail ? {detail: String(info.detail).slice(0, 300)} : {}),
    });
    out(
      `[监工] 派单 ${d.id} 判定失败：${note}（请求模型 ${info.requested || "未知"}，实际模型 ${info.actual || "未知"}），不重派`,
    );
    return true;
  }

  /**
   * 父节点重派到上限后，整棵子树一并判为失败。监工随后诊断父节点的失败原因；无法处理时转人工检查。
   * 顺序固定：先停进程（让工作进程退出回调看到终态 `failed`，不二次结束），再写 `failed` 与
   * `retry_verdict: "give_up"`（否则 `requeueAdhoc` 会重新启动整棵子树），最后记事件标明断裂的祖先。
   * `done` / `canceled` 的子孙不动。
   * @returns 被级联判定失败的节点 id（无子树、或子树已全部收工时为空）。
   */
  cascadeFailure(
    root: string,
    failed: Dispatch,
    attempts: number,
    out: (s: string) => void,
  ): string[] {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const descendants = DispatchTreeRules.of().descendantsOf(rows, failed.id);
    if (descendants.length === 0) return [];

    const byId = new Map(rows.map((r) => [String(r.id), r] as const));
    const victims = descendants.filter((id) => {
      const r = byId.get(id);
      return r && r.status !== DISPATCH_STATUS.done && r.status !== DISPATCH_STATUS.canceled;
    });
    if (victims.length === 0) return [];

    const note = `上游 ${failed.id} 连续失败 ${attempts} 次（上限 ${FailureCascadeService.LIMITS.redispatchLimit}）：级联判为失败，不再重试`;
    const at = new Date().toISOString();

    // 终止运行中的子孙；可见窗口不受监工管理，由 killJudgedWorker 内部排除。
    const stopped: string[] = [];
    for (const id of victims) {
      const wid = String(byId.get(id)?.worker ?? "");
      if (!wid) continue;
      const w = WorkersModel.of().loadWorker(root, wid);
      if (!w) continue;
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      ReapService.of().killJudgedWorker(root, w, true, ActionLogService.of().detail);
      WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.failed});
      stopped.push(w.id);
    }

    // 判定失败并禁止重试。
    for (const id of victims) {
      const r = byId.get(id);
      if (!r) continue;
      if (r.status !== DISPATCH_STATUS.failed) DispatchWriteModel.of().settle(root, id, DISPATCH_STATUS.failed, {note});
      DispatchPatchModel.of().patchDispatch(root, id, {
        retry_verdict: "give_up",
        retry_why: `级联失败：${note}`,
        cascade_from: failed.id,
        cascade_at: at,
      } as Partial<Dispatch>);
    }

    // 记录事件，标明导致级联的祖先节点。
    LedgerModel.of().recordEvent(root, "dispatch_cascade_failed", {
      ancestor: failed.id,
      ancestor_lineage: PrerequisitesRules.of().lineageOf(failed),
      shard: failed.shard ?? "",
      attempts,
      limit: FailureCascadeService.LIMITS.redispatchLimit,
      nodes: victims,
      stopped_workers: stopped,
    });
    ActionLogService.of().detail(
      `[监工] ${failed.id} 连续失败 ${attempts} 次（上限 ${FailureCascadeService.LIMITS.redispatchLimit}）：` +
      `子树 ${victims.length} 个节点级联判为失败、不再重试` +
      `${stopped.length > 0 ? `；已停止运行中的进程 ${stopped.join("、")}` : ""}`,
    );

    // 诊断父节点失败原因，见 handleBrokenParent。
    this.handleBrokenParent(root, failed, attempts, victims, ActionLogService.of().detail);
    return victims;
  }

  workerLogTail(root: string, worker: string, lines = 200): string {
    if (!worker) return "";
    try {
      const raw = WorkerFilesModel.of().read(workersLoc.output(root, worker));
      // 先剥纯思考行再截窗口：思考 JSON 单行很长，不过滤会占满窗口，将 429 说明切掉。
      const clean = WorkerLogService.of().withoutThinking(raw.split(/\r?\n/).filter((l) => l.trim()));
      return clean.lines.slice(-lines).join("\n").slice(-24000);
    } catch {
      return "";
    }
  }

  /**
   * 诊断失败到上限的父节点：读日志尾部按规则认原因，只判原因能否由监工处理。
   * 是否重置由 {@link handleBrokenParent} 结合子树已重置次数决定。
   */
  diagnoseFailure(root: string, d: Dispatch): Diagnosis {
    const tail = this.workerLogTail(root, String(d.worker ?? ""));
    const hay = `${tail}\n${String(d.note ?? "")}`;
    if (!tail.trim()) {
      return {
        cause: "unknown",
        fixable: false,
        evidence: "无可读的工作进程日志（进程被强杀或启动即失败）",
        summary: "无日志可查，无法判断失败原因",
      };
    }
    for (const rule of FailureCascadeService.FAILURE_RULES) {
      const m = hay.match(rule.re);
      if (!m) continue;
      // 命中位置前后各取一段原文，作为判断依据留在事件里。
      const at = Math.max(0, (m.index ?? 0) - 60);
      return {
        cause: rule.cause,
        fixable: rule.fixable,
        evidence: hay.slice(at, at + 220).replace(/\s+/g, " "),
        summary: rule.summary,
      };
    }
    return {
      cause: "unknown",
      fixable: false,
      evidence: tail.slice(-400).replace(/\s+/g, " "),
      summary: "日志里无可归类的失败特征，无法判断原因",
    };
  }

  /**
   * 父节点失败达到上限后由监工接手。原因可处理时重新执行子树：父节点新开一条继承派生链的后续派单，
 * 子节点原地重开，相当于换会话或换时机。原因无法处理（被拒、无法识别或已自动重置过）时登记待裁决问题并标记阻塞。
 * 级联失败无人接手会变成静默失败。
   */
  handleBrokenParent(
    root: string,
    failed: Dispatch,
    attempts: number,
    victims: string[],
    out: (s: string) => void,
  ): void {
    const dg = this.diagnoseFailure(root, failed);
    LedgerModel.of().recordEvent(root, "dispatch_cascade_diagnosed", {
      ancestor: failed.id,
      cause: dg.cause,
      fixable: dg.fixable,
      evidence: dg.evidence,
      summary: dg.summary,
      attempts,
    });

    if (!dg.fixable) {
      this.escalateCascade(root, failed, dg, dg.summary, ActionLogService.of().detail);
      return;
    }

    const resets = Number((failed as DispatchEx).cascade_resets ?? 0);
    if (resets >= FailureCascadeService.LIMITS.cascadeAutoResetMax) {
      this.escalateCascade(
        root,
        failed,
        dg,
        `${dg.summary}；但这棵子树已自动重置过 ${resets} 次仍然失败，说明对原因的判断不成立`,
        ActionLogService.of().detail,
      );
      return;
    }

    this.resetSubtree(root, failed, victims, dg, resets + 1, ActionLogService.of().detail);
  }

  /**
   * 重置子树重新运行：父节点开一个后续派单，子孙原地重开。
   * 父节点的失败历史须留在记录（`attempt` / `retry_count` 为判断依据），故另起新记录、派生链不变；
   * 子节点属级联失败、无失败历史，原地改回 open，并将 `parent` 指向新父派单，否则树边仍挂在
   * 已 failed 的记录上导致门禁不放行。
   */
  resetSubtree(
    root: string,
    failed: Dispatch,
    victims: string[],
    dg: Diagnosis,
    resets: number,
    out: (s: string) => void,
  ): void {
    const de = failed as DispatchEx;
    const issued = LoopIdsService.of().issueDispatchId(root, failed.id);
    if (!issued.id) {
      ActionLogService.of().detail(`[监工] 子树重置未执行：${issued.error?.message ?? "取号锁被占用"}`);
      return;
    }
    const nextId = issued.id;
    const next = NewDispatchModel.of().deriveDispatch(failed, {
      id: nextId,
      shard: failed.shard ?? "",
      action: AttachmentsRules.of().stripAttachments(String(failed.action ?? "")),
      source: "requeue",
      attempt: Number(failed.attempt ?? 1) + 1,
      lineage: PrerequisitesRules.of().lineageOf(failed),
      atts: [],
      cascadeResets: resets,
      // 继承树边、标题、标签、模型与多前置，不继承 role。
      keys: ["tree", "title", "tags", "model", "after"],
    });
    NewDispatchModel.of().commitDispatch(root, next);

    for (const id of victims) {
      const r = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
      if (!r || r.status !== DISPATCH_STATUS.failed) continue;
      const linked = String(r.parent ?? "") === "" || String(r.parent ?? "") === failed.id;
      DispatchPatchModel.of().patchDispatch(root, id, {
        status: DISPATCH_STATUS.open,
        retry_verdict: "retry",
        retry_why: `子树重置后重新运行（源 ${failed.id} -> ${nextId}）：${dg.summary}`,
        ...(linked ? {parent: nextId} : {}),
        ...(linked ? {parent_reason: String(r.parent_reason ?? "父节点重置后重新运行")} : {}),
        ...(r.worker ? {worker: ""} : {}),
        ...(r.session ? {session: ""} : {}),
      } as Partial<Dispatch>);
    }

    LedgerModel.of().recordEvent(root, "dispatch_subtree_reset", {
      ancestor: failed.id,
      replacement: nextId,
      cause: dg.cause,
      evidence: dg.evidence,
      resets,
      nodes: victims,
    });
    ActionLogService.of().detail(
      `[监工] ${failed.id} 的失败原因可修（${dg.cause}：${dg.summary}）：` +
      `重置子树重新运行 -> ${nextId}（第 ${resets} 次自动重置），子树 ${victims.length} 个节点重开`,
    );
  }

  /**
   * 转人工须同时登记待裁决问题与阻塞：`capitalist ask` 让问题可见，`capitalist block` 让调度停下。只用 ask，问题超时后会被宽限放过；只用 block，看不到停机原因。
   */
  escalateCascade(
    root: string,
    failed: Dispatch,
    dg: Diagnosis,
    why: string,
    out: (s: string) => void,
  ): void {
    DispatchPatchModel.of().patchDispatch(root, failed.id, {
      retry_verdict: "give_up",
      retry_why: `子树已级联判定失败，转人工：${why}`,
    } as Partial<Dispatch>);

    const marker = `级联失败 ${failed.id}`;
    /*
     * 问句与选项交由调度层拟定：重新运行还是放弃，取决于诊断出的原因，代码无法预设。
     * 触发点在失败处理链里、无法等待模型，只登记事由；`key` 带失败次数，同一节点再次级联失败是新的事件。
     */
    TriageService.of().recordAskPending(root, {
      key: `cascade:${failed.id}:${Number(failed.retry_count ?? 0)}`,
      cause: "cascade",
      summary: `${marker}：${why}`.slice(0, 200),
      facts: [
        `失败的节点：${failed.id}（${String((failed as DispatchEx).title ?? "").slice(0, 40)}）`,
        `连续失败 ${Number(failed.retry_count ?? 0) || "?"} 次后级联判定失败，子树已全部停止`,
        `诊断原因：${dg.cause}｜${dg.summary}；依据：${dg.evidence.slice(0, 400)}`,
      ],
      dispatch: String(failed.id),
      // 整根级：父节点失败后，树上的派单不再自动推进，因此不分配分片。
      shard: "",
    });

    TaskStateModel.of().update(root, (s) => {
      const list = Array.isArray(s.blockers) ? [...(s.blockers as unknown[])] : [];
      const dup = list.some((b) => String((b as Record<string, unknown>)?.reason ?? "").includes(marker));
      if (!dup) list.push({type: "cascade", reason: `${marker}：${why}`, since: new Date().toISOString()});
      s.blockers = list;
    });

    LedgerModel.of().recordEvent(root, "dispatch_cascade_escalated", {
      ancestor: failed.id,
      cause: dg.cause,
      evidence: dg.evidence,
      why,
    });
    ActionLogService.of().detail(`[监工] ${failed.id} 的失败原因无法处理（${dg.cause}：${why}）：已登记待裁决并标阻塞，等人工检查`);
  }

  /** 按池上限逐个启动重试判定；同一时刻最多 {@link FailureCascadeService.LIMITS.retryPoolMax} 个。 */
  pumpRetry(): void {
    while (this.state.retryRunning < FailureCascadeService.LIMITS.retryPoolMax) {
      const job = this.state.retryQueue.shift();
      if (!job) return;
      this.state.retryRunning += 1;
      void job()
        .catch(() => {
        })
        .finally(() => {
          this.state.retryRunning -= 1;
          this.pumpRetry();
        });
    }
  }

  enqueueRetryJudgement(
    root: string,
    d: Dispatch,
    chain: Dispatch[],
    attempts: number,
    out: (s: string) => void,
  ): void {
    this.state.retryQueue.push(async () => {
      /*
       * 模型服务不可用或被拒属不可自愈失败，首次即置 hold、不进模型裁决，避免重试持续原样失败。
       * 置 hold 而非 give_up：服务或凭证恢复后将 verdict 改回 retry 触发重派。
       */
      const dg = this.diagnoseFailure(root, d);
      if (dg.cause === "model_down" || dg.cause === "denied") {
        DispatchPatchModel.of().patchDispatch(root, d.id, {
          retry_verdict: "hold",
          retry_why: `${dg.summary}（依据：${dg.evidence}）`,
        } as Partial<Dispatch>);
        LedgerModel.of().recordEvent(root, "retry_held", {
          dispatch: d.id,
          shard: d.shard ?? "",
          attempts,
          why: `${dg.summary}｜${dg.evidence}`,
        });
        ActionLogService.of().detail(`[监工] 第 ${attempts} 次失败命中不可自愈原因（${dg.cause}）：${dg.summary}`);
        ActionLogService.of().detail(`[监工] 暂不重派。原因消除后执行 capitalist retry ${d.id} 重新打开`);
        return;
      }
      const verdict = await this.judgeRetry(root, d, chain, attempts);
      if (verdict.decision === "respawn" && this.respawnDispatch(root, d, chain, verdict.why, String(verdict.arg ?? ""))) {
        return;
      }
      if (verdict.decision === "hold") {
        // 卡点未消除时记 hold，调度层见 hold 不派，理由写入 `retry_why`；卡点解除后可改回 retry。
        DispatchPatchModel.of().patchDispatch(root, d.id, {
          retry_verdict: "hold",
          retry_why: verdict.why
        } as Partial<Dispatch>);
        LedgerModel.of().recordEvent(root, "retry_held", {
          dispatch: d.id,
          shard: d.shard ?? "",
          attempts,
          why: verdict.why,
          fallback: verdict.fallback === true,
        });
        ActionLogService.of().detail(`[监工] 核对卡点未消除，暂不重派（第 ${attempts} 次失败后）：${verdict.why}`);
        return;
      }
      if (verdict.decision === "give_up") {
        DispatchPatchModel.of().patchDispatch(root, d.id, {
          retry_verdict: "give_up",
          retry_why: verdict.why
        } as Partial<Dispatch>);
        LedgerModel.of().recordEvent(root, "retry_refused", {
          dispatch: d.id,
          shard: d.shard ?? "",
          attempts,
          why: verdict.why,
          fallback: verdict.fallback === true,
        });
        // 放弃是终态，但用户可能还想再试：答复交调度层解析，说放弃就结掉派单，说要再试就重开。
        const giveAsk = verdict.ask;
        const giveQuestion = String(giveAsk?.question ?? "").trim();
        const giveOptions = (giveAsk?.options ?? []).map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
        if (giveQuestion) {
          InboxModel.of().appendAsk(root, {
            question: giveQuestion,
            detail: `${d.shard ? `任务「${d.shard}」` : "任务"}第 ${attempts} 次失败后判定不再重试。判定理由：${verdict.why}`,
            ...(giveOptions.length >= 2 ? {kind: "choice" as const, options: giveOptions} : {}),
            allowNote: true,
            dispatch: d.id,
            shard: d.shard ?? "",
            by: "supervisor",
          });
        } else {
          // 判定未产出问句：先登记事由，下一轮由调度层补出问句与选项。
          TriageService.of().recordAskPending(root, {
            key: `retry:${d.id}`,
            cause: "give-up",
            summary: `${d.shard ? `任务「${d.shard}」` : "任务"}第 ${attempts} 次失败后判定不再重试`,
            facts: [`派单 ${d.id} 已连续失败 ${attempts} 次`, `判定理由：${verdict.why}`],
            dispatch: d.id,
            shard: d.shard ?? "",
          });
        }
        ActionLogService.of().detail(`[监工] 判定不再重试（第 ${attempts} 次失败后）：${verdict.why}`);
        return;
      }
      DispatchPatchModel.of().patchDispatch(root, d.id, {
        retry_verdict: "retry",
        retry_why: verdict.why
      } as Partial<Dispatch>);
      LedgerModel.of().recordEvent(root, "retry_allowed", {
        dispatch: d.id,
        shard: d.shard ?? "",
        attempts,
        why: verdict.why,
        fallback: verdict.fallback === true,
      });
      ActionLogService.of().detail(`[监工] 判定可重试（第 ${attempts} 次失败）：${verdict.why}`);
    });
    this.pumpRetry();
  }

  /**
   * 换做法重派：原方案方向不成立时，按模型给的新说明新开一条派单，原派单置 `respawned` 不再启动。
   * 新派单沿用原派单的树边、分片与派生链，编号重新取。返回新派单 id，未重派时返回空串。
   */
  private respawnDispatch(
    root: string,
    failed: Dispatch,
    chain: Dispatch[],
    why: string,
    action: string,
  ): string {
    const used = chain.filter((x) => String((x as { respawn_of?: string }).respawn_of ?? "")).length;
    if (used >= FailureCascadeService.LIMITS.respawnLimit) {
      ActionLogService.of().detail(`[监工] 本条链已换过一次做法，不再新开：${why}`);
      return "";
    }
    const issued = LoopIdsService.of().issueDispatchId(root, failed.id);
    if (!issued.id) {
      ActionLogService.of().detail(`[监工] 换做法未执行：${issued.error?.message ?? "取号锁被占用"}`);
      return "";
    }
    const de = failed as DispatchEx;
    const next = NewDispatchModel.of().deriveDispatch(failed, {
      id: issued.id,
      shard: failed.shard ?? "",
      action: AttachmentsRules.of().stripAttachments(action),
      source: "requeue",
      attempt: Number(failed.attempt ?? 1) + 1,
      lineage: PrerequisitesRules.of().lineageOf(failed),
      atts: [],
      // 继承树边、标题、标签、模型与多前置，不继承 role。
      keys: ["tree", "title", "tags", "model", "after"],
    });
    // 标记来源，用于限制同一条链的换做法次数。
    const row = next as unknown as Record<string, unknown>;
    row.respawn_of = String(failed.id);
    row.note = `换做法重派（源 ${failed.id}）`;
    NewDispatchModel.of().commitDispatch(root, next);
    DispatchPatchModel.of().patchDispatch(root, failed.id, {
      retry_verdict: "respawned",
      retry_why: why,
    } as Partial<Dispatch>);
    LedgerModel.of().recordEvent(root, "retry_respawned", {
      dispatch: next.id,
      from: failed.id,
      shard: failed.shard ?? "",
      why,
    });
    ActionLogService.of().detail(`[监工] 判定换做法：新开 ${next.id}，原派单 ${failed.id} 不再重派。理由：${why}`);
    return String(next.id);
  }

  /**
   * 判定用的事实：派单任务、失败次数、历次失败原因与时长、进程日志末尾、历史卡点。
   * 只给事实，不给结论；放弃与重试的阈值由模型裁决。
   */
  private retryFacts(root: string, d: Dispatch, chain: Dispatch[], attempts: number): string[] {
    const facts: string[] = [
      `本派单任务：${String(d.action ?? "").replace(/\s+/g, " ").slice(0, 700)}`,
      `这条链累计失败 ${attempts} 次`,
    ];
    const hist = chain
      .filter((x) => x.status === DISPATCH_STATUS.failed || x.status === DISPATCH_STATUS.open || x.status === DISPATCH_STATUS.claimed)
      .slice(-6);
    hist.forEach((x, i) => {
      const note = String(x.note ?? "无说明").replace(/\s+/g, " ").slice(0, 140);
      const dur =
        x.claimed_at && x.done_at
          ? Math.round((Date.parse(String(x.done_at)) - Date.parse(String(x.claimed_at))) / 1000)
          : null;
      // 补充本机时区的结束时刻；仅提供运行时长时，模型可能直接引用日志中的 UTC 时间戳并产生时区偏差。
      const ended = x.done_at ? ClockUtils.dateTimeOf(x.done_at) : "";
      facts.push(`第 ${i + 1} 次：${note}${dur !== null ? `（进程运行了 ${dur} 秒）` : ""}${ended ? `，结束于 ${ended}` : ""}`);
    });
    const wid = String(d.worker ?? "");
    if (wid) {
      const raw = WorkerFilesModel.of().read(workersLoc.output(root, wid));
      if (raw) {
        // 须先过滤全量思考 JSON 再取尾部：思考行单行很长，先取尾部会使真正的报错超出字符预算。
        const clean = WorkerLogService.of().withoutThinking(raw.split(/\r?\n/).filter((l: string) => l.trim()));
        const tail = WorkerLogService.of().tailWithinChars(clean.lines, 1800);
        facts.push(
          `进程退出前日志的末尾部分${clean.dropped ? `（另有 ${clean.dropped} 行思考过程，已略去）` : ""}（日志时间戳均为 UTC，引用前需换算为本地时间）：\n${tail}`,
        );
      } else {
        facts.push("进程退出前未留下可读日志（进程被强制终止或启动即失败）");
      }
    }
    // 历史卡点记忆作为“卡点是否消除”的核对输入。
    const lessons = MemoryModel.of().memoriesFor(root, String(d.action ?? "")).slice(0, 5);
    if (lessons.length) facts.push(MemoryService.of().renderMemoryConstraints(lessons));
    return facts;
  }

  // 重派判定可选的动作。参数直接作为任务说明，要求写全对象、改法与验收标准。
  private static readonly RETRY_ACTIONS = [
    {
      name: "retry",
      desc: "重试：卡点已消除，或失败由临时条件导致（环境瞬时波动、端口/文件被临时占用、并发冲突、外部服务超时）",
    },
    {
      name: "give_up",
      desc:
        "不再重试：重试结果相同（缺权限或依赖、要求无法实现、方案方向有误）。" +
        "同时用 QUESTION 写一句问用户当前卡点接下来怎么办，用 OPTION 提供 2–4 条用户可执行的做法",
      askable: true,
    },
    {
      name: "hold",
      desc: "暂不重派：上一轮的卡点核对后仍未消除（依赖仍缺失、前置派单未完成或同一处报错未修），重派仍会在同一处失败",
    },
    {
      name: "respawn",
      desc:
        "换一种做法：原方案的方向不成立（实现路径、依赖选择或拆分方式有误），按原说明重试只会再次失败。" +
        "参数写新的任务说明，须自包含；只写改了什么、怎么改、验收标准是什么",
    },
  ];

  async judgeRetry(
    root: string,
    d: Dispatch,
    chain: Dispatch[],
    attempts: number,
  ): Promise<{
    decision: "retry" | "give_up" | "hold" | "respawn";
    why: string;
    // respawn 时模型给出的新任务说明。
    arg?: string;
    // give_up 时模型拟定的问句与选项。
    ask?: BrainAsk;
    fallback?: boolean;
  }> {
    const facts = this.retryFacts(root, d, chain, attempts);
    const r = await BrainService.of().decide({
      root,
      question: "是否重试本派单？先核对上一轮卡点（失败原因、阻塞项）是否已消除，再作判定。",
      facts,
      actions: FailureCascadeService.RETRY_ACTIONS,
      session: "capitalist-brain-retry",
      dispatchId: d.id,
      noopAction: "hold",
      // respawn 的参数是新派单的任务说明，需要任务说明规范。
      taskBrief: true,
    });

    if (r.fallback) {
      /*
       * 判定通道自身登录态不可用时按判定失败处理：同一登录态下裁决不可恢复，重派结果相同。
       * 其余通道故障（超时、解析失败）仍按可重试处理。
       */
      if (FaultService.of().judgeFault("diag", String(r.error ?? "")) === "auth") {
        return {decision: "give_up", why: AUTH_REQUIRED_TEXT, fallback: true};
      }
      // 通道不可用时按可重试处理。
      return {decision: "retry", why: "判定通道不可用，按可重试处理", fallback: true};
    }
    const give = r.actions.find((a) => a.name === "give_up");
    const hold = r.actions.find((a) => a.name === "hold");
    const respawn = r.actions.find((a) => a.name === "respawn");
    const why = String(r.actions[0]?.why ?? "").slice(0, 200) || "（模型未给出理由）";
    // hold 优先于 give_up：卡点解除后仍可重派，give_up 为终态。
    if (hold) return {decision: "hold", why};
    // 换做法要求给出可执行的新说明；空说明按放弃处理，避免新派单照抄原文再失败一次。
    const arg = String(respawn?.arg ?? "").trim();
    if (respawn && arg) return {decision: "respawn", why, arg};
    if (!give) return {decision: "retry", why};
    return {...(give.ask ? {ask: give.ask} : {}), decision: "give_up", why};
  }
}

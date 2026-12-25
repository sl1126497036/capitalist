// 生命周期分发：一次 hook 在一个进程内解析、判定、记录，不起子进程；异常一律折算成退出码 0 并记降级事件。

import {ViolationLedgerModel} from "../../model/record/ViolationLedgerModel";
import {SessionLedgerModel} from "../../model/record/SessionLedgerModel";
import {join} from "node:path";
import {TextUtils} from "../../kernel/util/TextUtils";
import type {HookDecision, HookFacet, UnifiedEvent} from "./ContractGateway";
import type {HookPorts} from "./Ports";
import {AutowatchModel} from "../../model/platform/AutowatchModel";
import {BriefModel, type BriefLang} from "../../model/message/BriefModel";
import {PolicyGateRules} from "../../model/rules/PolicyGateRules";
import {PolicyModel, type Policy} from "../../model/policy/PolicyModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {INBOX_STATUS} from "../../model/dispatch/InboxModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {LocalGuardRules, LocalCheckExtra} from "../../model/rules/LocalGuardRules";
// 重复越界的升级提示与申请记录共用一份文案。
import {GuardRequestsModel} from "../../model/guard/GuardRequestsModel";
import {FileLockModel} from "../../model/record/FileLockModel";
import {PathsModel} from "../../model/record/PathsModel";
import {HostPaths} from "./HostPaths";
import {PermissionRules} from "../../model/rules/PermissionRules";
import {GuardGateGateway, type GuardBase} from "./GuardGateGateway";
import {ScriptMaterialGateway} from "./ScriptMaterialGateway";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {DeliverGateway} from "./DeliverGateway";
import type {ActionKind, GateResult, LocalDecision, Mode, TaskState} from "../../kernel/Types";
import {CmdParseRules} from "../../model/rules/CmdParseRules";
import {HINT_UNWATCHED, INJECT_HEAD, INJECT_RULES, THINK_LANG} from "./HookBriefText";

interface LockCfg {
  enabled: boolean;
  strictRead: boolean;
  waitMs: number;
  ttlSec: number;
}

interface Ctx {
  root: string;
  policy: Policy;
  state: TaskState;
  mode: Mode;
}

export class HookDispatchGateway {
  private static instance: HookDispatchGateway | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): HookDispatchGateway {
    return (HookDispatchGateway.instance ??= new HookDispatchGateway());
  }

  private static readonly FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep"]);

  private static readonly SHELL_TOOLS = new Set(["Bash", "PowerShell", "bash", "shell", "sh", "zsh", "Terminal"]);

  private static readonly CHAT_SESSION_RX = /^capitalist-chat\b/;

  /**
   * 对话层不允许执行的边界动作：换守卫。
   * 禁用动作只是权宜之计：根本问题是“用户未下令，任务根与守卫的绑定却变了”，该问题由建单入口的
   * 判据解决，与对话层能运行什么命令无关。禁用过多会阻断用户口述的需求（登记、派单、结束、
   * 唤醒均是对话层应当执行的），所以名单只留 `adopt`。`advance` 已随阶段机制移除，正则里仍
   * 保留该项，用于拦截按旧版本文案发出的旧命令。
   */

  private static readonly CHAT_WRITE_RX = /(^|[\s;&|/])capitalist(\.js)?\s+(advance|adopt)\b/;


  private pickLang(prompt: string): BriefLang {
    if (!prompt.trim()) return "zh";
    return /[\u4e00-\u9fff]/.test(prompt) ? "zh" : "en";
  }

  private lockCfg(policy: Policy): LockCfg {
    const raw = (policy as unknown as Record<string, unknown>).file_locks;
    const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      enabled: o.enabled !== false,
      strictRead: o.strict_read === true,
      // 默认只等 2 秒：hook 阻塞的是工作进程的一次工具调用，等待过久会使工具调用失效。
      waitMs: Math.max(0, num(o.wait_ms, 2000)),
      ttlSec: Math.max(10, num(o.ttl_sec, 120)),
    };
  }

  // hook 决策是不是“放行”。deny 的 code 也是 0（靠 stdout 的 JSON 表达），故须检查 stdout。

  private allowedBy(d: { code: number; stdout?: string | undefined }): boolean {
    return d.code === 0 && !d.stdout;
  }

  /**
   * 命令行的切分与识别在 core/guard/cmdParse。
   *
   * 这里只保留判定流程；解析规则属于纯文本处理，与红线、边界判定分开维护。
   */

  /**
   * 看板对话会话的 id 前缀。换代会生成 `capitalist-chat-c<代次>`，前缀一致。
   */

  private loadCtx(event: UnifiedEvent): Ctx | null {
    const root = PathsModel.of().findRoot(event.cwd);
    if (!root) return null;
    const state = TaskStateModel.of().load(root);
    if (!state) return null;
    const policy = PolicyModel.of().loadPolicy(state.policy_path) ?? PolicyModel.of().loadPolicy(state.policy, HostPaths.of().skillDirs());
    if (!policy) return null;
    return {root, policy, state, mode: TaskStateModel.of().resolveMode(root, policy)};
  }

  // 写入一条动作事件。事件记录写失败不影响判定。

  private recordEvent(ctx: Ctx, event: UnifiedEvent, extra: Record<string, unknown>, kind = "tool"): void {
    LedgerModel.of().recordToolEvent(
      ctx.root,
      {
        point: event.point,
        tool: event.tool,
        session: event.sessionId,
        desc: String(event.toolInput?.description ?? event.toolInput?.intent ?? ""),
      },
      extra,
      kind,
    );
  }

  /**
   * 记一条违规。
   *
   * 会话 id 写入记录，用于按会话统计越界次数；第几次由 ledger 去重后给出。
   */

  private recordViolation(
    ctx: Ctx,
    event: UnifiedEvent,
    args: {
      rule: string;
      label: string;
      fix?: string | undefined;
      evidence: string;
      decision?: string | undefined;
      kind?: string
    },
  ): { nth: number; level: number } {
    return ViolationLedgerModel.of().recordViolation(ctx.root, {
      rule: args.rule,
      label: args.label,
      fix: args.fix,
      evidence: args.evidence,
      decision: args.decision,
      kind: args.kind ?? "command",
      session: event.sessionId,
    });
  }

  // 申请入队与答复在 agent/guardGate。

  /**
   * on_action：唯一能在执行前拦住的位置。红线与本机边界分别判定，两者均要过。
   * 文件类工具只判路径归属：写类工具按 write 申请锁，读类按 read，已被边界或红线拦截的不再申请。
   */

  private fileToolDecision(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    ports: HookPorts,
    offline: boolean,
  ): HookDecision {
    // 宿主内置 Glob/Grep 的搜索范围先于单路径归属判定：无 path 时 pattern 也可能自带根前缀，命中即终裁。
    if (event.tool === "Glob" || event.tool === "Grep") {
      const searchDecision = GuardGateGateway.of().fileSearchGate(this.guardBase(ctx, event, hook, offline));
      if (searchDecision) return searchDecision;
    }

    const p = String(event.toolInput.file_path ?? event.toolInput.path ?? "");
    if (!p.trim()) return hook.passthrough();
    const act: ActionKind = ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(event.tool) ? "write" : "read";
    const base = this.judgeLocal(hook, event, ctx, [p], act, offline, ports);
    if (!this.allowedBy(base)) return base;
    return this.guardFileLock(hook, event, ctx, [p], act) as HookDecision;
  }

  /**
   * 看板对话会话只回答问题。
   * 对话模型的职责是解释状态、回答疑问，不替用户做决定。历史实现允许对话模型调用 `capitalist record`
   * 与流程推进命令，曾导致仅回复“收到”即可写入需求记录并改变执行流程，而用户并未下发
   * 任何任务。修改记录与队列一律由用户在面板操作。
   */

  private chatWriteDeny(hook: HookFacet, event: UnifiedEvent, ctx: Ctx, cmd: string): HookDecision | null {
    if (!HookDispatchGateway.CHAT_SESSION_RX.test(String(event.sessionId ?? "")) || !HookDispatchGateway.CHAT_WRITE_RX.test(cmd)) return null;
    this.recordEvent(ctx, event, {cmd: cmd.slice(0, 400), decision: "BLOCK", reason: "chat_write"});
    return hook.deny(
      "【对话层】看板对话只回答问题，不改记录、不改变执行流程。\n" +
      "要派单或推进，请用户在面板操作；对话里说明状态与下一步即可。",
      event.point,
      event.sessionId,
    );
  }

  /**
   * `justify` 是登记理由的通道本身：用一条尚未登记的路径去判断当前命令，会形成“要放行必须先放行”
   * 的死循环。红线仍照判。
   */

  private justifyDecision(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    cmd: string,
    gate: ReturnType<PolicyGateRules["evaluate"]>,
  ): HookDecision | null {
    if (!CmdParseRules.of().isJustifyInvocation(cmd)) return null;
    this.recordEvent(ctx, event, {cmd: cmd.slice(0, 400), decision: gate.decision, local: "allow"});
    return gate.decision === "BLOCK"
      ? hook.deny(this.describeBlock(ctx.policy, gate, cmd), event.point, event.sessionId)
      : hook.passthrough();
  }

  // 越界删除先于红线判定：判定的是范围，不是规则命中。

  private boundaryDeny(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    cmd: string,
    local: ReturnType<LocalGuardRules["localCheck"]>,
  ): HookDecision {
    const why = local.hits.map((h) => `${h.path}（${h.why}）`).join("；") || "违反本机边界";
    const v = this.recordViolation(ctx, event, {
      rule: "LOCAL-BOUNDARY",
      label: "访问本机禁区",
      evidence: cmd,
      decision: "BLOCK",
      kind: "local",
    });
    return hook.deny(
      `【本机边界拦截】这条命令访问的位置不在允许范围内：${why}\n` +
      "敏感区一律拒绝访问。需要访问其他范围时，先按本派单说明【六、受阻时如何申报】提交申请，由监工裁决。" +
      GuardRequestsModel.of().escalation(v.nth),
      event.point,
      event.sessionId,
    );
  }

  // 红线拦截：命中项里带 defer 的不展示，次数按同规则累计。

  private redlineDeny(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    cmd: string,
    gate: ReturnType<PolicyGateRules["evaluate"]>,
  ): HookDecision | null {
    if (gate.decision !== "BLOCK") return null;
    const hit = gate.hits.filter((h) => !h.defer);
    const v = this.recordViolation(ctx, event, {
      rule: hit[0]?.id ?? "REDLINE",
      label: hit[0]?.label ?? "命中红线",
      fix: hit[0]?.fix ?? "",
      evidence: cmd,
      decision: "BLOCK",
    });
    return hook.deny(`${this.describeBlock(ctx.policy, gate, cmd)}${GuardRequestsModel.of().escalation(v.nth)}`, event.point, event.sessionId);
  }

  /**
   * 脚本正文：要执行的脚本、源目录与包脚本在正文里命中破坏性写法时，按目标能否解析分流。
   * 目标可解析的越界在此直接拒绝；目标不可解析的进入审核队列，监工离线时由审核出口同样拒绝。
   */

  private scriptDecision(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    offline: boolean,
  ): HookDecision | null {
    const cmd = String(event.toolInput?.command ?? "");
    const verdict = ScriptMaterialGateway.of().inspect({root: ctx.root, policy: ctx.policy, cmd});
    if (verdict.decision === "pass") return null;
    if (verdict.decision === "review") {
      return GuardGateGateway.of().scriptGate(this.guardBase(ctx, event, hook, offline), verdict);
    }
    const hit = verdict.hits.find((h) => h.decision === "deny");
    const v = this.recordViolation(ctx, event, {
      rule: `SCRIPT-${(hit?.kind ?? "body").toUpperCase()}`,
      label: hit?.label ?? "脚本正文命中破坏性写法",
      evidence: (hit ? `${hit.file}:${hit.line} ${hit.target}` : cmd).slice(0, 300),
      decision: "BLOCK",
    });
    return hook.deny(
      `${ScriptMaterialGateway.of().notice(verdict)}${GuardRequestsModel.of().escalation(v.nth)}`,
      event.point,
      event.sessionId,
    );
  }

  // 需当次授权：说明动作、影响范围与回滚方式，等用户答复。

  private needUserDeny(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    cmd: string,
    gate: ReturnType<PolicyGateRules["evaluate"]>,
  ): HookDecision | null {
    if (gate.decision !== "NEED_USER") return null;
    const hit = gate.hits.filter((h) => !h.defer);
    const v = this.recordViolation(ctx, event, {
      rule: hit[0]?.id ?? "REDLINE",
      label: hit[0]?.label ?? "需报备",
      fix: hit[0]?.fix ?? "",
      evidence: cmd,
      decision: "NEED_USER",
    });
    return hook.deny(
      `【需当次授权】${hit.map((h) => h.label).join("；")}\n` +
      "说明拟执行的动作、影响范围与回滚方式，等待用户答复；未获授权不得执行。" +
      GuardRequestsModel.of().escalation(v.nth),
      event.point,
      event.sessionId,
    );
  }

  // 命令类工具：红线与边界先判，删除单独一道闸，写类命令再申请文件锁。

  private shellDecision(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    ports: HookPorts,
    offline: boolean,
    cmd: string,
  ): HookDecision {
    const gate = PolicyGateRules.of().evaluate(ctx.policy, cmd);
    const act = LocalGuardRules.of().detectAction(cmd);
    const chatDeny = this.chatWriteDeny(hook, event, ctx, cmd);
    if (chatDeny) return chatDeny;
    const justify = this.justifyDecision(hook, event, ctx, cmd, gate);
    if (justify) return justify;

    /*
     * 删除一律先申请：任务根内的删除同样要上报。目标不明确（使用通配符或未提供目标）时直接拒绝，
     * 无法说明删除目标就无法核对影响。
     */
    if (act === "delete") return GuardGateGateway.of().deleteGate(this.guardBase(ctx, event, hook, offline), cmd);

    const local = LocalGuardRules.of().localCheck(ctx.policy, ctx.root, LocalGuardRules.of().extractLocalPaths(cmd, ctx.root), act, this.skillExtra(ctx.root, ports));
    const localTightened = LocalGuardRules.of().tightenLocal(ctx.mode, local.decision, act, PermissionRules.of().decide);
    this.recordEvent(ctx, event, {cmd: cmd.slice(0, 400), decision: gate.decision, local: localTightened});

    if (localTightened === "deny") return this.boundaryDeny(hook, event, ctx, cmd, local);
    const blocked = this.redlineDeny(hook, event, ctx, cmd, gate);
    if (blocked) return blocked;
    const scripted = this.scriptDecision(hook, event, ctx, offline);
    if (scripted) return scripted;
    if (localTightened === "justify") {
      return GuardGateGateway.of().outsideGate(this.guardBase(ctx, event, hook, offline), local.hits.map((h) => h.path), act, event.tool);
    }
    const needUser = this.needUserDeny(hook, event, ctx, cmd, gate);
    if (needUser) return needUser;

    // 搜索兜底闸补路径提取盲区（裸根、裸主目录、变量起点、索引工具）；批准时不短路，继续写锁流程。
    const searchDecision = GuardGateGateway.of().shellSearchGate(this.guardBase(ctx, event, hook, offline), cmd);
    if (searchDecision && !this.allowedBy(searchDecision)) return searchDecision;

    const writeTargets = act === "write" ? this.shellWriteTargets(cmd, ctx.root) : [];
    if (writeTargets.length > 0) return this.guardFileLock(hook, event, ctx, writeTargets, "write") as HookDecision;
    return hook.passthrough();
  }

  private onAction(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    ports: HookPorts,
    offline = false,
  ): HookDecision {
    const selfWorker = process.env.CAPITALIST_WORKER_ID ?? "";
    if (selfWorker) FileLockModel.of().releaseTransient(ctx.root, selfWorker);

    const delivered = offline
      ? null
      : DeliverGateway.of().deliverPendingDirectives(
        {
          hook,
          event,
          root: ctx.root,
          note: (extra) => this.recordEvent(ctx, event, extra, "direct_deliver"),
        },
        ports,
      );
    if (delivered) return delivered;

    // 文件类工具的输入是结构化路径，可直接按路径归属判定；其余工具不携带可靠路径，由 shell 分支按命令文本判定
    if (HookDispatchGateway.FILE_TOOLS.has(event.tool)) return this.fileToolDecision(hook, event, ctx, ports, offline);
    if (!HookDispatchGateway.SHELL_TOOLS.has(event.tool)) return hook.passthrough();

    const cmd = String(event.toolInput.command ?? "");
    if (!cmd.trim()) return hook.passthrough();
    return this.shellDecision(hook, event, ctx, ports, offline, cmd);
  }

  private shellWriteTargets(cmd: string, root: string): string[] {
    const out = new Set<string>();
    const add = (raw: string) => {
      const s = String(raw || "").trim().replace(/^['"]|['"]$/g, "");
      if (!s || s.startsWith("-") || s === "/dev/null") return;
      if (/[$*?{}]/.test(s)) return;
      out.add(s);
    };

    for (const m of cmd.matchAll(/(?:^|[\s;&|])(?:\d?>>?|&>)\s*([^\s;&|<>]+)/g)) add(m[1] ?? "");

    for (const m of cmd.matchAll(/\btee\b([^;|&]*)/g)) {
      for (const w of String(m[1] ?? "").split(/\s+/)) if (!w.startsWith("-")) add(w);
    }

    if (/\b(?:sed|perl)\b[^;|&]*\s-[a-zA-Z]*i/.test(cmd)) {
      for (const m of cmd.matchAll(/\b(?:sed|perl)\b([^;|&]*)/g)) {
        const args = String(m[1] ?? "").split(/\s+/).filter((w) => w && !w.startsWith("-"));
        if (args.length > 0) add(args[args.length - 1] ?? "");
      }
    }

    for (const m of cmd.matchAll(/\b(?:rm|touch|truncate|mv|cp|git\s+checkout|git\s+restore)\b([^;|&]*)/g)) {
      const args = String(m[1] ?? "").split(/\s+/).filter((w) => w && !w.startsWith("-"));
      if (args.length > 0) add(args[args.length - 1] ?? "");
    }

    // 相对路径按任务根解析，才能和文件工具用同一把锁（同一个 key）。
    return [...out].map((p) => (p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) ? p : join(root, p)));
  }

  /**
   * 文件锁守卫：挂在 on_action 上，这是唯一能在执行前拦住的位置。
   * 读只登记“谁在哪个版本读的”；写取排他锁并校验所读版本仍是当前版本；人工操作（无 `CAPITALIST_WORKER_ID`）
   * 不参与锁，否则会阻断用户自己的操作。被拒时应给出三个可执行步骤，而非“失败”这类笼统回复，以便工作进程确定下一步，避免无限等待。
   */

  private guardFileLock(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    paths: string[],
    act: ActionKind,
  ): { code: number; stdout?: string | undefined } {
    const cfg = this.lockCfg(ctx.policy);
    const holder = process.env.CAPITALIST_WORKER_ID ?? "";
    const mode = act === "write" ? "write" : "read";

    if (!holder) {
      // 用户手工输入的命令 / 看板会话：读要留版本痕迹，以便工作进程知晓所读内容已被修改。
      if (mode === "read") for (const p of paths) FileLockModel.of().noteRead(ctx.root, "user", p);
      return hook.passthrough();
    }

    if (mode === "read") {
      for (const p of paths) FileLockModel.of().noteRead(ctx.root, holder, p);
      if (!cfg.enabled || !cfg.strictRead) return hook.passthrough();
    } else if (!cfg.enabled) {
      return hook.passthrough();
    }

    // 排序后依次申请：两个工作进程即使目标集合相同，获取锁的顺序也一致，不会形成反向持有的环。
    const ordered = [...new Set(paths)].sort();
    const got: string[] = [];
    const releaseGot = () => {
      for (const p of got) FileLockModel.of().release(ctx.root, p, holder);
      got.length = 0;
    };

    // 锁表记录工作进程的 pid，而非 hook 自身的 pid：判活与面板显示均依赖该进程号。
    let wpid = 0;
    try {
      wpid = WorkersModel.of().loadWorker(ctx.root, holder)?.pid ?? 0;
    } catch {
      // 记录读取失败时取 0，落盘时会回落到 hook 进程号
    }

    for (const p of ordered) {
      const r = FileLockModel.of().acquireWithWait(ctx.root, p, mode, holder, {
        ttlSec: cfg.ttlSec,
        strictRead: cfg.strictRead,
        transient: true,
        waitMs: cfg.waitMs,
        pid: wpid,
      });
      if (!r.ok) {
        releaseGot();
        const who = r.holder || "其他进程";
        this.recordEvent(ctx, event, {lock: "denied", mode, path: p, holder: who, ahead: r.ahead ?? 0});
        return hook.deny(
          [
            `【文件锁】${p} 当前被 ${who} 持有${mode === "write" ? "写锁" : "读锁"}，等待 ${cfg.waitMs} ms 未获锁，前方有 ${r.ahead ?? 0} 个等待进程。`,
            "",
            "不要无限等待，也不要反复重试同一个调用：",
            "  1) 先做与该文件无关的工作（修改其他文件、运行测试）；",
            "  2) 若仅剩此一项待处理，间隔一段时间后重试一次；",
            `  3) 持续无法获取时，capitalist ask "${p} 被 ${who} 长期占用" 登记后停止执行，等待监工裁决。`,
          ].join("\n"),
          event.point,
          event.sessionId,
        );
      }
      got.push(p);
    }

    /*
     * 写之前校验版本，且必须放在获取锁之后：等锁期间，上一个持有者可能已经改动目标，此时写入会用旧内容覆盖新改动，需要拦截。
     */
    if (mode === "write") {
      for (const p of ordered) {
        const st = FileLockModel.of().checkStale(ctx.root, holder, p);
        if (!st.stale) continue;
        releaseGot();
        this.recordEvent(ctx, event, {lock: "stale", path: p, by: st.by ?? ""});
        return hook.deny(
          [
            `【文件已被修改】${p} 在读取后被${st.by ? ` ${st.by} ` : "其他进程"}修改。`,
            st.why ? `· ${st.why}` : "",
            "",
            "请重新读取该文件，基于最新内容修改；避免以旧内容覆盖其他进程的改动。",
          ]
            .filter(Boolean)
            .join("\n"),
          event.point,
          event.sessionId,
        );
      }
    }

    // 写放行事件记录目标路径，供下一次写入校验判定版本变化是否源于本进程上一次写入。
    this.recordEvent(ctx, event, {
      lock: "held",
      mode,
      files: ordered.length,
      ...(mode === "write" ? {paths: ordered} : {}),
    });
    return hook.passthrough();
  }

  // 拦截编排需要的最小环境。

  private guardBase(ctx: Ctx, event: UnifiedEvent, hook: HookFacet, offline: boolean): GuardBase {
    return {
      hook,
      event,
      root: ctx.root,
      policy: ctx.policy,
      offline,
      violate: (a) => this.recordViolation(ctx, event, {...a, kind: "local"}),
    };
  }

  /**
   * 只读白名单的技能根。
   * 技能分散在各宿主的配置目录下，路径随宿主与安装
   * 位置变化，无法逐一列举，所以按分类判定：落在任一宿主的技能目录或插件缓存里的技能包内，按只读资料对待，不按越界拦截。
   * 具体目录由端口给出（Service 侧的规则），本文件只做 `LocalCheckExtra` 的映射。
   */

  private skillExtra(root: string, ports: HookPorts): LocalCheckExtra {
    const r = ports.skillRoots(root);
    return {skillRoots: r.skills, skillCacheRoots: r.cache};
  }

  private judgeLocal(
    hook: HookFacet,
    event: UnifiedEvent,
    ctx: Ctx,
    paths: string[],
    act: ActionKind,
    offline: boolean,
    ports: HookPorts,
  ): HookDecision {
    const local = LocalGuardRules.of().localCheck(ctx.policy, ctx.root, paths, act, this.skillExtra(ctx.root, ports));
    const decision: LocalDecision = LocalGuardRules.of().tightenLocal(ctx.mode, local.decision, act, PermissionRules.of().decide);
    if (decision === "allow") return hook.passthrough();

    if (decision === "deny") {
      const why = local.hits.map((h) => `${h.path}（${h.why}）`).join("；");
      const v = this.recordViolation(ctx, event, {
        rule: `LOCAL-${act.toUpperCase()}`,
        label: "访问本机禁区",
        evidence: why,
        decision: "BLOCK",
        kind: "local",
      });
      const modeNote =
        local.decision !== "deny" ? `\n（当前权限模式 ${ctx.mode} 收紧了当前动作，规则原判为放行）` : "";
      return hook.deny(
        `【本机边界拦截】${event.tool} 访问的位置不在允许范围内：${why}${modeNote}\n` +
        "敏感信息（密钥/凭据/浏览器数据/个人文档/系统目录）一律不得访问；删除不得超出任务根。" +
        GuardRequestsModel.of().escalation(v.nth),
        event.point,
        event.sessionId,
      );
    }

    return GuardGateGateway.of().outsideGate(this.guardBase(ctx, event, hook, offline), local.hits.map((h) => h.path), act, event.tool);
  }

  // 组装拦截文案。权限模式收紧导致的拒绝与规则禁止分开标注。

  private describeBlock(policy: Policy, gate: GateResult, cmd: string): string {
    const hit = gate.hits.filter((h) => !h.defer);
    const head = hit.map((h) => `[${h.id}] ${h.label}`).join("\n");
    const fix = hit
      .map((h) => h.fix || policy.redlines.find((r) => r.id === h.id)?.fix || "")
      .filter(Boolean)
      .join("\n");
    return (
      `【红线拦截】\n${head}\n命中：…${hit[0]?.snippet ?? cmd.slice(0, 80)}…\n` +
      (fix ? `正确做法：${fix}\n` : "") +
      "请改用不越界的路径；如有不确定项，用 capitalist ask 登记问题，由监工裁决。"
    );
  }

  // on_idle / on_start：注入简报。工作进程分支同时续写心跳。

  private onIdle(hook: HookFacet, event: UnifiedEvent, ctx: Ctx): HookDecision {
    const lang = this.pickLang(event.prompt);

    const wid = DeliverGateway.of().workerId();
    if (wid) {
      // 工作进程的存活由监工按心跳判定；若不续写心跳，长任务会被当作失效进程回收。
      WorkersModel.of().touchWorker(ctx.root, wid, {status: WORKER_STATUS.running});
      /**
       * 工作进程上下文仅包含当前派单，不注入全局简报。全局任务树状态、门槛、下一步属于监工视角，
       * 注入工作进程会与派单正文里的任务说明混在一起，形成“上半为监工、下半为工作进程”的内容。
       * 派单正文由 worker 启动 argv 的 buildPrompt 生成，与本处注入互不相干。
       * 身份标头只报派单号、不报进程号：进程号是实现细节，报给工作进程会导致进程号出现在原回复中，
       * 用户看到的应是派单号。
       */
      const dno = process.env.CAPITALIST_DISPATCH_ID ?? "";
      const dlabel = dno ? `派单 ${dno}` : "";
      return hook.inject(
        `${
          lang === "zh"
            ? `【capitalist${dlabel ? ` | ${dlabel}` : ""}】（监工已派单；仅执行本派单，完成后执行 capitalist report）`
            : `【capitalist${dlabel ? ` | ${dlabel}` : ""}】(dispatched; do only this task, run \`capitalist report\` when done)`
        }\n${THINK_LANG[lang]}`,
        event.point,
        event.sessionId,
      );
    }

    const brief = BriefModel.of().buildBrief({
      root: ctx.root,
      state: ctx.state,
      policy: ctx.policy,
      mode: ctx.mode,
      lang,
    });
    return hook.inject(`${INJECT_HEAD[lang]}\n${brief}\n\n${INJECT_RULES[lang]}`, event.point, event.sessionId);
  }

  /**
   * 当前会话之外是否有监工在运行，且存在存活的工作进程。
   *
   * 两个条件同时成立时，本会话按监控方处理，收工闸放行。收工闸只约束工作进程。
   */

  private executionElsewhere(root: string): boolean {
    if (!SupervisorRecordModel.of().isSupervisorAlive(root)) return false;
    return WorkersModel.of().listWorkers(root).some((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting);
  }

  /**
   * on_stop：收工闸。判定顺序固定：会话已退役放行 → 有未裁决提问放行 → 登记阻塞放行 →
   * 同一问题第 3 次拦截 → 其余放行。收工本身由工作进程的 `capitalist report` 决定，这里只判定是否满足收工条件。
   */

  private onStop(hook: HookFacet, event: UnifiedEvent, ctx: Ctx): HookDecision {
    // 工作进程的结束由自身的 `capitalist report` 决定。
    if (DeliverGateway.of().workerId()) return hook.passthrough();

    // 监工在运行且有存活的工作进程时，本会话按监控方处理。收工闸只约束工作进程。
    if (this.executionElsewhere(ctx.root)) return hook.passthrough();

    const cur = SessionLedgerModel.of().currentSession(ctx.root, event.sessionId);
    if (cur?.retired) return hook.passthrough();

    const openAsks = JsonFileUtils.of().readJsonl<Record<string, unknown>>(
      join(PathsModel.of().supervisorDir(ctx.root), "inbox", "qa.jsonl"),
    ).filter((q) => q.type === "ask" && q.status === INBOX_STATUS.open);
    if (openAsks.length > 0) return hook.passthrough();

    if (Array.isArray(ctx.state.blockers) && ctx.state.blockers.length > 0) {
      return hook.passthrough();
    }

    const l3 = ViolationLedgerModel.of().openViolations(ctx.root, event.sessionId).filter((v) => Number(v.nth ?? 0) >= 3);
    if (l3.length > 0) {
      const first = l3[0] as (typeof l3)[number];
      this.recordEvent(ctx, event, {decision: "STOP_BLOCKED_L3", rules: l3.map((v) => v.rule)}, "stop");
      return hook.deny(
        `【违规升级】同一问题已经第 ${String(first.nth)} 次：${String(first.label ?? first.rule)}\n` +
        "反复越界时按以下顺序处理：\n" +
        '  1) capitalist ask "<重复原因>" 登记后停止执行，等待监工裁决\n' +
        "  2) 监工裁决放行并确认已改正后：capitalist correct --rule <规则>\n" +
        "继续执行只会让同一问题反复出现。",
        event.point,
        event.sessionId,
      );
    }

    return hook.passthrough();
  }

  // 入口。异常一律放行，并将降级写入事件记录。

  dispatch(hook: HookFacet, event: UnifiedEvent, ports: HookPorts): HookDecision {
    try {
      /**
       * 只接管监工拉起的进程：工作进程由 worker.ts 注入 CAPITALIST_WORKER_ID，
       * 用户主动开启的会话不带工作进程标识。
       * 前置判断排在“监工是否在线”之前。监工可能正在运行，但用户在同一个仓库里使用独立会话
       * 执行命令时，不应因边界检查而登记理由。理由是为工作进程保留记录的，人工操作没有
       * 执行者读取该理由。没有这项前置判断，仓库里常驻的 hook 会将每个会话视为受管进程，
       * 未开启监工时仍登记理由，原因是残留的 supervisor.json 会被误判为在线。
       */
      if (!process.env.CAPITALIST_WORKER_ID) return hook.passthrough();

      /**
       * 监工不在线时仍要判定动作类事件：工作进程由监工拉起，已经脱离宿主沙箱，越界与删除
       * 只能由该层拦截。判定所需的守卫与任务状态仍在任务根里，仍可读取。
       * 其余事件不接管：没有监工就没有派单、没有待裁决，注入简报也无从执行。
       */
      const watchRoot = PathsModel.of().findRoot(event.cwd);
      const offline = Boolean(watchRoot && !SupervisorRecordModel.of().isSupervisorAlive(watchRoot));
      if (offline && event.point !== "on_action") return hook.passthrough();

      let ctx = this.loadCtx(event);

      // 未纳管目录：注入类事件先尝试自动纳管，再决定是否输出未纳管提示。
      if (!ctx && (event.point === "on_idle" || event.point === "on_start")) {
        if (ports.autoAdopt(event.cwd, AutowatchModel.of().loadWatchRules(HostPaths.of().watchConfigPath()), HostPaths.of().skillDirs())) ctx = this.loadCtx(event);
      }

      if (!ctx) {
        // 只有注入类事件给提示。动作类事件放行：没有任务根就没有可判定的守卫。
        if (event.point === "on_idle" || event.point === "on_start") {
          return hook.inject(HINT_UNWATCHED[this.pickLang(event.prompt ?? "")], event.point, event.sessionId);
        }
        return hook.passthrough();
      }

      // 登记会话：并行时用于判断哪些会话在运行。写失败不阻断判定。
      if (event.sessionId) {
        try {
          SessionLedgerModel.of().touchSession(ctx.root, event.sessionId);
        } catch {
          // 写失败只放弃会话登记，后续判定照常执行
        }
      }

      switch (event.point) {
        case "on_action":
          return this.onAction(hook, event, ctx, ports, offline);
        case "on_idle":
        case "on_start":
          return this.onIdle(hook, event, ctx);
        case "on_stop":
          return this.onStop(hook, event, ctx);
        case "on_compact":
          return hook.passthrough();
        default:
          return hook.passthrough();
      }
    } catch (err) {
      try {
        const root = PathsModel.of().findRoot(event.cwd);
        if (root) {
          LedgerModel.of().recordEvent(root, "hook_error", {
            point: event.point,
            session: event.sessionId,
            error: TextUtils.errText(err, 400),
          });
        }
      } catch {
        // 记账也失败时放弃：hook 不阻断宿主
      }
      return hook.passthrough();
    }
  }

}

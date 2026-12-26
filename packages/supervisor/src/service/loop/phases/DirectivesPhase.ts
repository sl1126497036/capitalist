/**
 * 指令处理：将待执行指令逐条交给动作表执行，并写回结果。
 */

import {TextUtils} from "../../../kernel/util/TextUtils";
import {MsgIdModel} from "../../../model/message/MsgIdModel";
import type {Policy} from "../../../model/policy/PolicyModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {TasksModel} from "../../../model/record/TasksModel";
import type {TaskState} from "../../../kernel/Types";
import {DirectService, SupervisorDirective, SupervisorResult} from "../../channel/DirectService";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {RECEIPTS} from "../actions/ReceiptsService";
import {DirectiveRecoveryService} from "../DirectiveRecoveryService";
import {ACTION_REGISTRY, UNKNOWN_ACTION} from "../actions/ActionTable";
import {ActionLogService} from "../actions/shared/ActionLogService";
import {ActionResultService} from "../actions/shared/ActionResultService";
import type {ActionContext, WorkerSpawnOpts} from "../actions/Types";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class DirectivesPhase {
  private static instance: DirectivesPhase | null = null;

  static of(): DirectivesPhase {
    return (DirectivesPhase.instance ??= new DirectivesPhase());
  }

  static readonly entry: TickPhase = {name: "directives", run: (ctx) => DirectivesPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    const direct = await DirectivesPhase.of().applySupervisorDirectives({
      root: rt.root,
      policy: ctx.policy,
      // T5 已保证 state 非空；指令执行时按现状再读一次，读到旧值也沿用。
      state: TaskStateModel.of().load(rt.root) ?? ctx.state!,
      wopts: rt.wopts,
      concurrency: rt.concurrencyOverride,
      out: rt.detail,
    });
    rt.concurrencyOverride = direct.concurrency;

    // 并行度上限只取用户设定值（--workers 或 concurrency 运行时指令）。
    const capWanted = rt.concurrencyOverride ?? rt.maxWorkers;
    const capacity = rt.spawnWorkers ? capWanted : 0;
    rt.rec = {...rt.rec, max_workers: capacity};
    ctx.capacity = capacity;
    return {kind: "next"};
  }

  // 本模块的可变状态。模块外不可见。
  private static readonly moduleState = {
    executedDirectiveIds: new Set<string>(),
  };

  async applyOneDirective(
    args: {
      root: string;
      policy: Policy;
      wopts: WorkerSpawnOpts;
      out: (s: string) => void;
    },
    d: SupervisorDirective,
  ): Promise<SupervisorResult> {
    const state = TaskStateModel.of().load(args.root);
    if (!state) return ActionResultService.of().reject(RECEIPTS.guard.stateUnreadable);
    const action = String(d.action ?? "");
    const arg = String(d.arg ?? "").trim();
    const ctx: ActionContext = {
      root: args.root,
      policy: args.policy,
      out: args.out,
      state,
      action,
      arg,
      d,
      detail: ActionLogService.of().detail.bind(ActionLogService.of()),
    };
    const entry = ACTION_REGISTRY.get(action) ?? ACTION_REGISTRY.get(UNKNOWN_ACTION)!;
    return entry.run(ctx);
  }

  /**
   * 逐条执行通道指令并记录 supervisor_cmd 事件；被拒绝的指令同样标记为已消费。
   * 标记失败时，由 executedDirectiveIds 保证下一轮调度仅补标记、不重复执行。
   */
  async applySupervisorDirectives(args: {
    root: string;
    policy: Policy;
    state: TaskState;
    wopts: WorkerSpawnOpts;
    concurrency: number | null;
    out: (s: string) => void;
  }): Promise<{ concurrency: number | null }> {
    const pending = DirectService.of().pendingSupervisorDirectives(args.root);
    if (pending.length === 0) return {concurrency: args.concurrency};

    let next = args.concurrency;
    for (const d of pending) {
      // 已被用户撤回：不执行，只写回撤回结论，与撤回命令写入的内容一致。
      if (d.revoked_at) {
        DirectService.of().markSupervisorDirective(args.root, d.id, {
          ok: false,
          reason: "用户撤回",
          detail: "指令已撤回，未派单"
        });
        continue;
      }
      if (DirectivesPhase.moduleState.executedDirectiveIds.has(d.id)) {
        DirectService.of().markSupervisorDirective(args.root, d.id, d.result ?? {
          ok: true,
          reason: "",
          detail: "已执行"
        });
        continue;
      }

      const before = args.policy;
      let res: SupervisorResult;
      try {
        res = await DirectivesPhase.of().applyOneDirective({
          root: args.root,
          policy: before,
          wopts: args.wopts,
          out: args.out
        }, d);
      } catch (err) {
        res = ActionResultService.of().reject(`执行异常：${TextUtils.errText(err)}`);
      }

      /*
       * 撤回与建单可能发生在同一瞬间：执行前读到的是未撤回，执行后磁盘上已撤回。
       * 此时发现撤回，则将刚建立的派单作废，答复也改为撤回，避免留下“已撤回但仍会执行”的派单。
       */
      if (res.ok && res.dispatch && DirectService.of().isDirectiveRevoked(args.root, d.id)) {
        DispatchWriteModel.of().cancelDispatch(args.root, String(res.dispatch), "用户撤回", "user");
        res = {ok: false, reason: "用户撤回", detail: "指令已撤回，已建的派单作废"};
      }

      if (res.ok && d.action === "concurrency") {
        const n = Number(String(d.arg).trim());
        if (Number.isFinite(n) && n > 0) next = n;
      }

      DirectivesPhase.moduleState.executedDirectiveIds.add(d.id);
      if (DirectivesPhase.moduleState.executedDirectiveIds.size > 5000) DirectivesPhase.moduleState.executedDirectiveIds.clear();

      if (!DirectService.of().markSupervisorDirective(args.root, d.id, res)) {
        args.out(`[监工] 指令 ${d.id} 结果未能落盘（锁被占用），下一轮仅补标记，不重复执行`);
      }
      /*
       * 答复使用独立编号。
       *
       * `d.id` 是触发该答复的插话记录标识：用户来源的记录中，`d.id` 即用户消息编号。
       * 若直接用作答复编号，界面上用户原话与监工答复会共用一个编号，
       * 引用答复时，引用条目显示的仍是用户方向号。答复由监工产生，发送方记为 `S`；
       * 触发该答复的用户消息号记在 `msg_id`，与 `direct.jsonl` 的字段语义一致。
       */
      const triggerNo =
        [String(d.msg_id ?? ""), String(d.id ?? "")].find((x) => MsgIdModel.of().isUserMsgDirection(MsgIdModel.of().msgDirection(x))) || "";
      LedgerModel.of().recordEvent(args.root, "supervisor_cmd", {
        id: MsgIdModel.of().msgId(
          // `dispatch` 新建或合并后，回复消息的任务号段由实际派单 `res.dispatch` 反解；指令被拒绝时回退至 `target` 或 `S0`。
          TasksModel.of().taskNoOfDispatchId(String(res.dispatch ?? d.target ?? "")) || "S0",
          MsgIdModel.of().replyDirectionOf("supervisor"),
        ),
        ...(triggerNo ? {msg_id: triggerNo} : {}),
        action: d.action || "",
        arg: d.arg,
        ok: res.ok,
        reason: res.reason,
        detail: res.detail,
        text: String(d.text ?? "").slice(0, 120),
        tick: SupervisorRecordModel.of().loadSupervisor(args.root)?.ticks ?? 0,
      });
      // 被拒的指令由监工调整做法后重试；补救达到上限时才写入一条消息告知用户。
      DirectiveRecoveryService.of().recover(args.root, d, res);
      // 指令正文与结论仅写入事件记录，不打印到控制台：控制台只保留状态行。
    }
    return {concurrency: next};
  }

  /**
   * T9：面板指令消费与并行度。
   *
   * 每轮调度开始时读取一次，须排在并行度与 pause 读取之前，使 concurrency 与 pause/resume 本轮生效。
   */
}

/** 越界与删除的拦截编排：判定层只说“是否超范围”，这里负责查询批准、判断监工是否在线、入队与答复。
 *  批准按“动作 + 路径集合”绑定、用一次作废；监工不在线时不批准。 */

import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {ReviewLedgerModel} from "../../model/record/ReviewLedgerModel";
import type {Policy} from "../../model/policy/PolicyModel";
import {LocalGuardRules} from "../../model/rules/LocalGuardRules";
import {GUARD_KIND, GuardRequestsModel, type GuardKind} from "../../model/guard/GuardRequestsModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import type {ActionKind} from "../../kernel/Types";
import type {HookDecision, HookFacet, UnifiedEvent} from "./ContractGateway";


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
   *
   * 复用是“合并提交”的实现：同一批路径重复触发不会产生多条申请，监工也不会被重复询问
   * 同一件事。工作进程补理由后可扩充路径集合，覆盖本次的整批操作。
   */
  private enqueue(
    base: GuardBase,
    args: { kind: GuardKind; action: ActionKind; tool: string; command: string; paths: string[] },
  ): { id: string; paths: string[] } {
    const fp = GuardLedgerModel.of().fingerprintOf(args.kind, args.action, args.paths);
    const open = GuardRequestsModel.of().findOpenByFingerprint(base.root, fp);
    if (open) return {id: open.id, paths: open.paths.length > 0 ? open.paths : args.paths};
    const id = GuardLedgerModel.of().newGuardId();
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
      `补充理由：capitalist justify "${sample}" "<为什么必须做这次操作>"`,
      "多处访问合并成一次申请：多个路径用逗号分隔，写入同一条命令。",
      "批准只对这一次动作有效，按原命令重试一次即可；未批准的命令不要反复重试。",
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

  // 越界申请的统一出口：先看批准记录，再判断监工是否在线，最后入队并拒绝本次调用。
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
   * 删除的申请出口。
   *
   * 与越界共用一套申请记录，差别在目标提取：删除必须能点出具体路径。通配符、变量、
   * 未给目标均拒绝，因为无法核对影响面。敏感区（`~/.ssh` 一类）不在可申请范围。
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
        `【删除拦截】这些位置不允许删除：${why}\n凭据与系统目录不提供申请通道。` + GuardRequestsModel.of().escalation(v.nth),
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
}

import {
  GUARD_SCOPE,
  GuardKind,
  GuardScope,
  GuardVerdict,
  GuardRequest,
  GuardRequestsModel,
  ScriptPayload,
} from "./GuardRequestsModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {MsgIdModel, SUPERVISOR_NO} from "../message/MsgIdModel";
import {TasksModel} from "../record/TasksModel";
import {guard as guardLoc} from "../record/PathLayoutModel";
import type {ActionKind} from "../../kernel/Types";
import {LocalGuardRules} from "../rules/LocalGuardRules";

type Row =
  | {
  type: "request";
  id: string;
  at: string;
  at_ts: number;
  kind: GuardKind;
  action: ActionKind;
  tool: string;
  command: string;
  paths: string[];
  worker: string;
  dispatch: string;
  script?: ScriptPayload;
}
  | { type: "reason"; id: string; at_ts: number; reason: string; paths?: string[] }
  | {
  type: "decision";
  id: string;
  at_ts: number;
  verdict: GuardVerdict;
  by: "supervisor" | "user";
  why: string;
  alternative: string;
  scope?: GuardScope;
}
  | { type: "used"; id: string; at_ts: number }
  | { type: "void"; id: string; at_ts: number; reason: string };

export class GuardLedgerModel {
  private static instance: GuardLedgerModel | null = null;

  static of(): GuardLedgerModel {
    return (GuardLedgerModel.instance ??= new GuardLedgerModel());
  }

  /**
   * 生成守卫申请编号：`归属任务号-G-毫秒`，编号规则与消息一致。
   *
   * @param dispatch 申请所属派单；为空表示面板或监工直接发起，归属 `S0`。
   */
  newGuardId(dispatch: string): string {
    return MsgIdModel.of().guardId(GuardLedgerModel.of().taskNoOf(dispatch));
  }

  // 脚本审核使用独立段位 `S`，便于在队列与记录里与越界、删除申请区分。
  newScriptId(dispatch: string): string {
    return MsgIdModel.of().reviewId(GuardLedgerModel.of().taskNoOf(dispatch));
  }

  // 归属任务号取自派单号；无派单的申请由监工或面板提出，归 `S0`。
  private taskNoOf(dispatch: string): string {
    const no = TasksModel.of().taskNoOfDispatchId(String(dispatch ?? ""));
    return no > 0 ? String(no) : SUPERVISOR_NO;
  }

  /**
   * 申请指纹：动作 + 路径集合。
   *
   * 不含命令原文：同一路径用不同工具或写法访问视为同一申请。恢复命令行时只要路径与动作一致即命中，无需与原命令逐字相同。
   */
  fingerprintOf(kind: GuardKind, action: ActionKind, paths: readonly string[]): string {
    const norm = [...new Set(paths.map((p) => LocalGuardRules.of().normLocal(p)).filter(Boolean))].sort();
    return `${kind}|${action}|${norm.join("|")}`;
  }

  // 追加一条申请。脚本审核带载荷。
  appendRequest(
    root: string,
    req: Pick<
      GuardRequest,
      "id" | "at" | "atTs" | "kind" | "action" | "tool" | "command" | "paths" | "worker" | "dispatch"
    > & { script?: ScriptPayload },
  ): void {
    JsonFileUtils.of().appendJsonl(GuardRequestsModel.of().guardLedgerPath(root), {
      type: "request",
      id: req.id,
      at: req.at,
      at_ts: req.atTs,
      kind: req.kind,
      action: req.action,
      tool: req.tool,
      command: req.command,
      paths: req.paths,
      worker: req.worker,
      dispatch: req.dispatch,
      ...(req.script ? {script: req.script} : {}),
    });
  }

  // 追加理由。可同时扩充路径，用于合并提交。
  appendReason(root: string, id: string, reason: string, paths?: readonly string[]): void {
    JsonFileUtils.of().appendJsonl(GuardRequestsModel.of().guardLedgerPath(root), {
      type: "reason",
      id,
      at_ts: Date.now() / 1000,
      reason: reason.trim(),
      ...(paths && paths.length > 0 ? {paths: [...paths]} : {}),
    });
  }

  // 追加裁决。`scope` 用于脚本审核（file/once）与越界只读复用（dispatch）；转用户裁决不登记提问，等待与唤醒由权限通道自行承担。
  appendDecision(
    root: string,
    id: string,
    verdict: GuardVerdict,
    by: "supervisor" | "user",
    why: string,
    alternative = "",
    scope: GuardScope | "" = "",
  ): void {
    JsonFileUtils.of().appendJsonl(GuardRequestsModel.of().guardLedgerPath(root), {
      type: "decision",
      id,
      at_ts: Date.now() / 1000,
      verdict,
      by,
      why: why.trim(),
      alternative: alternative.trim(),
      ...(scope
        ? {
          scope:
            scope === GUARD_SCOPE.file
              ? GUARD_SCOPE.file
              : scope === GUARD_SCOPE.dispatch
                ? GUARD_SCOPE.dispatch
                : GUARD_SCOPE.once,
        }
        : {}),
    });
  }

  // 标记批准已使用。
  markGuardUsed(root: string, id: string): void {
    JsonFileUtils.of().appendJsonl(GuardRequestsModel.of().guardLedgerPath(root), {
      type: "used",
      id,
      at_ts: Date.now() / 1000
    });
  }

  // 作废一条不再有对象的申请：所属派单已取消、结束或已不在记录中，状态不再是等待裁决。
  appendVoid(root: string, id: string, reason: string): void {
    JsonFileUtils.of().appendJsonl(GuardRequestsModel.of().guardLedgerPath(root), {
      type: "void",
      id,
      at_ts: Date.now() / 1000,
      reason: String(reason ?? "").trim(),
    });
  }
}

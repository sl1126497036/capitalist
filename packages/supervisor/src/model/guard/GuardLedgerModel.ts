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
  ask?: string;
  scope?: GuardScope;
}
  | { type: "used"; id: string; at_ts: number };

export class GuardLedgerModel {
  private static instance: GuardLedgerModel | null = null;

  static of(): GuardLedgerModel {
    return (GuardLedgerModel.instance ??= new GuardLedgerModel());
  }

  newGuardId(): string {
    return `G-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  }

  // 脚本审核使用独立编号前缀，便于在队列与台账里与越界、删除申请区分。
  newScriptId(): string {
    return `S-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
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

  // 追加一条申请。脚本审核带载荷，其余类型不带。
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

  // 追加裁决。`ask` 用于记录转用户裁决时的问题 id；`scope` 只对脚本审核有意义。
  appendDecision(
    root: string,
    id: string,
    verdict: GuardVerdict,
    by: "supervisor" | "user",
    why: string,
    alternative = "",
    ask = "",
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
      ...(ask ? {ask} : {}),
      ...(scope ? {scope: scope === GUARD_SCOPE.file ? GUARD_SCOPE.file : GUARD_SCOPE.once} : {}),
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
}

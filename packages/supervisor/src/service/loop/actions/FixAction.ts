/**
 * `fix`：查完即修，与 `diagnose` 共用建单流程，仅角色、标题词与会话名不同。
 * 使用带派单 id 后缀的全新会话，不复用既有上下文。
 */

import type {SupervisorResult} from "../../channel/DirectService";
import {AdhocRoleService} from "./shared/AdhocRoleService";
import type {ActionContext, ActionEntry} from "./Types";

export class FixAction {
  private static instance: FixAction | null = null;

  static of(): FixAction {
    return (FixAction.instance ??= new FixAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    return AdhocRoleService.of().createAdhocRoleDispatch(ctx, "fix");
  }

  static readonly entry: ActionEntry = {action: "fix", run: (ctx) => FixAction.of().run(ctx)};
}

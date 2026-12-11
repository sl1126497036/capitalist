// `diagnose`：仅查询不修改；不受暂停与阻塞限制，且不占用业务槽位。

import type {SupervisorResult} from "../../channel/DirectService";
import type {ActionContext, ActionEntry} from "./Types";
import {AdhocRoleService} from "./shared/AdhocRoleService";

export class DiagnoseAction {
  private static instance: DiagnoseAction | null = null;

  static of(): DiagnoseAction {
    return (DiagnoseAction.instance ??= new DiagnoseAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    return AdhocRoleService.of().createAdhocRoleDispatch(ctx, "diagnose");
  }

  static readonly entry: ActionEntry = {action: "diagnose", run: (ctx) => DiagnoseAction.of().run(ctx)};
}

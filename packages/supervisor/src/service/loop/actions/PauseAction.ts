// `pause`：写入暂停文件，运行中的进程在下一轮停止。

import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {PauseFileService} from "./shared/PauseFileService";
import type {ActionContext, ActionEntry} from "./Types";

export class PauseAction {
  private static instance: PauseAction | null = null;

  static of(): PauseAction {
    return (PauseAction.instance ??= new PauseAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, d} = ctx;
    const r = PauseFileService.of().writePauseFile(root, RECEIPTS.pause.reason(d.id), "supervisor-direct");
    const done = RECEIPTS.pause.done;
    const detail = r.phase === "marked" ? done.marked(r.marked) : r.phase === "idle" ? done.idle : done.again;
    return {ok: true, reason: "", detail};
  }

  static readonly entry: ActionEntry = {action: "pause", run: (ctx) => PauseAction.of().run(ctx)};
}

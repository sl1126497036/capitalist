/**
 * T3：看板随构建产物重启。
 *
 * 产物版本变化后，待产物稳定并留足间隔再重启服务；判定与重启均由 BoardRuntime 处理，失败时仅作降级处理。
 */

import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class BoardReloadPhase {
  private static instance: BoardReloadPhase | null = null;

  static of(): BoardReloadPhase {
    return (BoardReloadPhase.instance ??= new BoardReloadPhase());
  }

  static readonly entry: TickPhase = {name: "board-reload", run: (ctx) => BoardReloadPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    const url = await rt.board.reloadIfStale();
    if (url) {
      rt.rec = {...rt.rec, board_url: url};
      SupervisorRecordModel.of().saveSupervisor(rt.root, rt.rec);
    }
    return {kind: "next"};
  }
}

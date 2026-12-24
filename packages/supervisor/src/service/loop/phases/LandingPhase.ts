/**
 * 答复落地：先关闭失效问题，再处理用户答复。本阶段排在待命之前：待命阶段无待办时会直接结束
 * 本轮，其后的阶段不再执行；如果落地排在待命之后，队列清空后便没有判定机会，答复会积压到
 * 下一次派单时统一处理。
 */

import type {TickContext, TickOutcome, TickPhase} from "./Types";
import {AnswerService} from "../AnswerService";
import {AskLifecycleService} from "../AskLifecycleService";
import {GuardLifecycleService} from "../../guard/GuardLifecycleService";
import {InboxService} from "../InboxService";


export class LandingPhase {
  private static instance: LandingPhase | null = null;

  static of(): LandingPhase {
    return (LandingPhase.instance ??= new LandingPhase());
  }

  static readonly entry: TickPhase = {name: "landing", run: (ctx) => LandingPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    // 先关闭所属对象已消失或派单已结案的问题：后续落地流程会按“问题已关闭”作废对应答复，不再进入判定。
    AskLifecycleService.of().sweep(rt.root, rt.detail);
    AskLifecycleService.of().sweepSettled(rt.root, rt.detail);
    // 权限申请随所属派单结束：作废残留的等待用户裁决记录，避免阻塞任务号与只读授权窗。
    GuardLifecycleService.of().sweep(rt.root, rt.detail);
    // 提问前复核与答复落地互不依赖，各自在后台执行，任一任务耗时较长都不会阻塞本轮。
    void InboxService.of().reviewPending(rt.root, rt.detail);
    void AnswerService.of().applyPending(rt.root, rt.detail);
    return {kind: "next"};
  }
}
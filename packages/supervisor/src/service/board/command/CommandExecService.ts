/** 看板命令执行：停止、重启、换模型与写指令。返回命令结果，不组装视图。 */

import {HostDetectGateway} from "../../../adapter/agent/HostDetectGateway";
import {resolve} from "node:path";
import {API_CODE, ApiError} from "../../../kernel/Errors";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {model as modelLoc} from "../../../model/record/PathLayoutModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {PathsModel} from "../../../model/record/PathsModel";
import {AutoGapModel, type AutoGapSetting} from "../../../model/record/AutoGapModel";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {DirectService} from "../../channel/DirectService";
import {SourcesService} from "../message/SourcesService";
import {MessageRenderService} from "../message/MessageRenderService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {WorkerProcessService} from "../../worker/WorkerProcessService";


// 本模块的阈值。调整参数时只需修改此处。
const LIMITS = Object.freeze({
  // 看板重启限流：同一任务根在冷却期内只重启一次，避免连续点击反复启动进程。
  restartCooldownMs: 15_000,
});


// 本模块的可变状态。模块外不可见。
const state = {
  restartAt: new Map<string, number>(),
};


// 命令入参：全部来自请求体，默认为空串 / false。
interface CommandInput {
  text: string;
  action: string;
  arg: string;
  confirm: boolean;
}

export class CommandExecService {
  private static instance: CommandExecService | null = null;

  static of(): CommandExecService {
    return (CommandExecService.instance ??= new CommandExecService());
  }

  private parseInput(body: unknown): CommandInput {
    const parsed = (body ?? {}) as Record<string, unknown>;
    return {
      text: typeof parsed.text === "string" ? parsed.text : "",
      action: typeof parsed.action === "string" ? parsed.action : "",
      arg: typeof parsed.arg === "string" ? parsed.arg : "",
      confirm: parsed.confirm === true,
    };
  }

  /**
   * 解析命令目标：只接受已知任务根，其余回退到看板自身的根。
   *
   * 目标必须与已纳管列表逐字一致（`resolve` 归一），否则用户传错路径会写入其他位置。
   */
  commandTargetOf(baseRoot: string, requested: unknown): string {
    if (typeof requested !== "string" || !requested.trim()) return baseRoot;
    const want = resolve(requested.trim());
    return SourcesService.of().listTaskRoots(baseRoot).includes(want) ? want : baseRoot;
  }

  private runStop(target: string): Record<string, unknown> {
    const killedPid = WorkerProcessService.of().stopSupervisor(target, "看板指标条：用户关停");
    LedgerModel.of().recordEvent(target, "supervisor_stop", {by: "user", via: "board", pid: killedPid});
    return {
      ok: true,
      action: "stop",
      root: target,
      killed: killedPid,
      effective: killedPid
        ? `已关停（结束进程 ${killedPid}）；进度已保存，重新执行 capitalist supervise 后按恢复计划继续`
        : "停止请求已写入，监工在下一轮调度退出",
    };
  }

  private runStopAll(target: string): Record<string, unknown> {
    const roots = SourcesService.of().listTaskRoots(target);
    const stopped: string[] = [];
    const killed: number[] = [];
    const skipped: string[] = [];
    for (const r of roots) {
      if (!SupervisorRecordModel.of().loadSupervisor(r)) {
        skipped.push(r);
        continue;
      }
      stopped.push(r);
      const pid = WorkerProcessService.of().stopSupervisor(r, "看板：用户关停所有");
      if (pid > 0) killed.push(pid);
    }
    LedgerModel.of().recordEvent(target, "supervisor_stop_all", {
      by: "user",
      via: "board",
      roots: stopped.length,
      killed,
    });
    return {
      ok: true,
      action: "stop-all",
      roots: stopped.length,
      killed: killed.length,
      skipped: skipped.length,
      effective: stopped.length
        ? `已关停 ${stopped.length} 个监工${killed.length ? `（结束 ${killed.length} 个进程）` : ""}；进度已保存，重新执行 capitalist supervise 后按恢复计划继续`
        : "没有可关停的监工：上述任务根上没有运行中的监工记录",
    };
  }

  private runRestart(target: string): Record<string, unknown> {
    const capitalist = SupervisorRecordModel.of().loadSupervisor(target) as Record<string, unknown> | null;
    if (!capitalist || !Number(capitalist.pid)) {
      throw new ApiError(
        API_CODE.bad_request,
        "当前任务根没有运行中的监工记录（从未启动或已归档），没有可重启的进程；请先 capitalist supervise",
      );
    }
    const last = state.restartAt.get(target) ?? 0;
    if (Date.now() - last < LIMITS.restartCooldownMs) {
      throw new ApiError(API_CODE.bad_request, "已发起重启，请等待新进程启动（15 秒内不重复发起）");
    }
    state.restartAt.set(target, Date.now());

    const want = String(capitalist.target ?? "").trim() || "监工";
    const policy = String(capitalist.policy ?? "").trim();
    const workers = Number(capitalist.max_workers);
    const oldPid = Number(capitalist.pid);
    // 先启动拉起器，再请求停止；宿主端口不能被继承。
    let launcherPid = 0;
    try {
      launcherPid = WorkerProcessService.of().spawnSupervisor({
        cwd: target,
        cli: process.argv[1] ?? "",
        target: want,
        policy,
        workers,
        declaredHost: HostDetectGateway.of().hostOverrideOf() ?? "",
        oldPid,
      });
      LedgerModel.of().recordEvent(target, "supervisor_restarted", {
        pid: launcherPid,
        via: "relauncher",
        target: want,
        policy
      });
    } catch (e) {
      LedgerModel.of().recordEvent(target, "supervisor_restart_failed", {error: TextUtils.errText(e)});
      throw new ApiError(API_CODE.internal, `重启失败：${TextUtils.errText(e)}。旧监工仍在运行。`);
    }

    SupervisorRecordModel.of().requestSupervisorStop(target, "看板：用户重启（新进程由启动器接管）");
    LedgerModel.of().recordEvent(target, "supervisor_restart_requested", {
      by: "user",
      via: "board",
      target: want,
      policy
    });
    return {ok: true, action: "restart", root: target, effective: "已请求关闭；期间，进行中的工作进程按正常收尾"};
  }

  private runNextModel(target: string, arg: string): Record<string, unknown> {
    const model = arg.trim();
    const p = modelLoc.next(target);
    try {
      if (!model && !PathsModel.of().removeFile(p)) throw new Error(`删除派单模型文件失败：${p}`);
      else JsonFileUtils.of().writeJson(p, {model, at: new Date().toISOString(), by: "user"});
      LedgerModel.of().recordEvent(target, "next_model_set", {model, by: "user"});
    } catch (e) {
      throw new ApiError(API_CODE.internal, TextUtils.errText(e));
    }
    return {
      ok: true,
      action: "next-model",
      model,
      effective: model ? `后续派单将使用 ${model}` : "已清除派单模型，后续派单回退到守卫/默认模型",
    };
  }

  /**
   * 自动补派模式：只写配置文件，收尾复核每轮读取。
   * 参数可接受 `off`（或 `false` / 0）、`unlimited`，以及不超过 `AutoGapModel.MAX_ROUNDS` 的正整数；
   * `on` / `true` 按补派 1 轮处理，兼容旧命令。
   */
  private runAutoGap(target: string, arg: string): Record<string, unknown> {
    const setting = CommandExecService.of().autoGapSettingOf(arg.trim().toLowerCase());
    try {
      AutoGapModel.of().write(target, setting);
    } catch (e) {
      throw new ApiError(API_CODE.internal, TextUtils.errText(e));
    }
    LedgerModel.of().recordEvent(target, "auto_gap_set", {
      mode: setting.mode,
      rounds: setting.rounds,
      by: "user",
    });
    return {
      ok: true,
      action: "auto-gap",
      auto_gap: setting,
      effective: CommandExecService.of().autoGapEchoOf(setting),
    };
  }

  // 模式参数按名称或数字解析；无法识别的值按参数错误拒绝，不写入配置。
  private autoGapSettingOf(want: string): AutoGapSetting {
    const n = /^\d+$/.test(want) ? Number(want) : NaN;
    if (want === "off" || want === "false" || n === 0) return {mode: "off", rounds: 0};
    if (want === "unlimited") return {mode: "unlimited", rounds: 0};
    if (want === "on" || want === "true" || n === 1) return {mode: "limited", rounds: 1};
    if (Number.isSafeInteger(n) && n >= 1 && n <= AutoGapModel.MAX_ROUNDS) {
      return {mode: "limited", rounds: n};
    }
    throw new ApiError(
      API_CODE.bad_request,
      `自动补派只接受 off / unlimited / 1–${AutoGapModel.MAX_ROUNDS} 的整数`,
    );
  }

  // 模式回执：说明该模式下复核如何处理缺口。
  private autoGapEchoOf(setting: AutoGapSetting): string {
    if (setting.mode === "unlimited") return "自动补派已设为无限制：发现缺口即补派，直至复核判定完成";
    if (setting.mode === "limited") {
      return `自动补派已设为 ${setting.rounds} 轮：同一批内补派不超过 ${setting.rounds} 轮，达到上限后登记问题，等待裁决`;
    }
    return "自动补派已关闭：发现缺口时登记问题，等待裁决";
  }

  private runCapitalistModel(target: string, arg: string): Record<string, unknown> {
    const model = arg.trim();
    const rec = SupervisorRecordModel.of().loadSupervisor(target);
    if (!rec) throw new ApiError(API_CODE.bad_request, "当前任务根无监工记录，无法设置监工模型");
    SupervisorRecordModel.of().saveSupervisor(target, {...rec, supervisor_model: model});
    LedgerModel.of().recordEvent(target, "supervisor_model_set", {model, by: "user"});
    return {
      ok: true,
      action: "capitalist-model",
      model,
      effective: model ? `监工对话层改用 ${model}，下一轮调用生效` : "监工对话层回到宿主默认模型",
    };
  }

  // 指令追加：真正的写盘在 `service/channel/direct`，这里只将结果转为答复。
  private runDirective(target: string, input: CommandInput): Record<string, unknown> {
    const r = DirectService.of().appendSupervisorDirective(target, {...input, via: "user"});
    if (!r.ok) throw new ApiError(API_CODE.bad_request, r.error);
    const rejected = r.rec.result && r.rec.result.ok === false ? r.rec.result.reason : "";
    /*
     * 答复展示给用户：指令正文、参数与说明均经同一出口改写。
     * `effective` 为固定文案，不含编号，不参与改写。
     */
    const nos = ThreadNoService.of().dispatchNoTable(target);
    const show = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    return {
      ok: !rejected,
      id: r.rec.id,
      action: r.rec.action,
      arg: show(r.rec.arg),
      text: show(r.rec.text),
      ...(rejected ? {rejected: true, reason: show(rejected)} : {effective: "下一轮调度生效"}),
      detail: show(r.rec.result?.detail ?? ""),
    };
  }

  /**
   * 执行一条看板命令，返回可直接下发的响应体。
   *
   * @param target 已解析好的任务根。
   * @param body 请求体；只认 `action` / `arg` / `text` / `confirm`。
   */
  runBoardCommand(target: string, body: unknown): Record<string, unknown> {
    const input = CommandExecService.of().parseInput(body);
    if (input.action === "stop") return CommandExecService.of().runStop(target);
    if (input.action === "stop-all") return CommandExecService.of().runStopAll(target);
    if (input.action === "restart") return CommandExecService.of().runRestart(target);
    if (input.action === "next-model") return CommandExecService.of().runNextModel(target, input.arg);
    if (input.action === "auto-gap") return CommandExecService.of().runAutoGap(target, input.arg);
    if (input.action === "capitalist-model") return CommandExecService.of().runCapitalistModel(target, input.arg);
    return CommandExecService.of().runDirective(target, input);
  }
}

/**
 * 看板设置：模型清单与上下文窗口。
 *
 * 模型清单与派单轮换共用 `adapter/agent/modelCatalog`，这里只增加缓存与取值说明，避免两处
 * 规则不一致。上下文窗口按作用域读写，`supervisor` 与各工作进程互不影响。
 */

import {HostDetectGateway} from "../../../adapter/agent/HostDetectGateway";
import {readFileSync} from "node:fs";
import os from "node:os";
import {join} from "node:path";


import {ModelCatalogGateway} from "../../../adapter/agent/ModelCatalogGateway";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {laneBaseOfDispatch} from "../../../domain/lane/laneBase";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {CTX_WINDOW_PRESETS, Limits} from "../../../model/guard/Limits";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";
import {UsageService} from "../../usage/UsageService";
import {WindowConfigService} from "../../context/WindowConfigService";
import {SupervisorContextService} from "../../context/SupervisorContextService";


export const LIMITS = Object.freeze({
  modelsTtlMs: 5 * 60_000,
});


const state = {
  modelsCache: null as { host: string; at: number; view: ModelsView } | null,
};


export interface ModelsView {
  host: string;
  source: string;
  models: string[];
  // 宿主配置里的默认模型（`<configDir>/settings.json` 的 model 字段）；空值表示未配置。
  default_model: string;
  at: string;
  reason: string;
}


export interface CtxWindowView {
  scope: string;
  // 未设置过时为 null，前端显示“跟随默认”。
  window: number | null;
  chosen: number | null;
  default: number | null;
  presets: readonly number[];
  model: string;
  real: number | null;
}


export interface CtxWindowSetInput {
  // 目标预设，只接受三种预设。
  window: unknown;
  scope: string;
  // 模型窗口数值对不上时是否强制写入。
  force?: boolean;
}

export class SettingsService {
  private static instance: SettingsService | null = null;

  static of(): SettingsService {
    return (SettingsService.instance ??= new SettingsService());
  }

  knownModelsOf(host: string): readonly string[] {
    return AgentRegistry.of().byId(host)?.knownModels ?? [];
  }

  cliBinsOf(host: string): readonly string[] {
    return AgentRegistry.of().byId(host)?.cliBins ?? [];
  }

  configDirOf(host: string): string {
    return AgentRegistry.of().byId(host)?.configDir ?? "";
  }

  /**
   * 通道失败时的处置提示。
   *
   * 授权只在启动监工时发生一次，成功即全树可用。因此这里提示重启监工并重新授权，
   * 而不是让用户在发消息时再次授权。
   */
  chatAuthHint(root: string): string {
    try {
      const host = String(SupervisorRecordModel.of().loadSupervisor(root)?.host ?? "").trim();
      return AgentRegistry.of().byId(host)?.chatAuthHint?.() ?? "";
    } catch {
      return "";
    }
  }

  hostConfigModel(host: string): string {
    const dir = SettingsService.of().configDirOf(host);
    if (!dir) return "";
    try {
      const raw = readFileSync(join(os.homedir(), dir, "settings.json"), "utf8");
      const parsed: unknown = JSON.parse(raw);
      const m = (parsed as { model?: unknown } | null)?.model;
      const s = typeof m === "string" ? m.trim() : "";
      return /^[\w.:-]+$/.test(s) ? s : "";
    } catch {
      return "";
    }
  }

  // 宿主模型清单。清单变化后清除看板缓存，下一次读取重新解析。
  helpModels(host: string): string[] {
    const models = ModelCatalogGateway.of().helpModels(host);
    if (models.length > 0) state.modelsCache = null;
    return models;
  }

  readModels(host: string): ModelsView {
    const at = new Date().toISOString();
    const configured = SettingsService.of().hostConfigModel(host);
    const parsed = SettingsService.of().helpModels(host);
    const known = SettingsService.of().knownModelsOf(host);
    const rest = parsed.length > 0 ? parsed : known;
    const models = [...new Set([configured, ...rest].filter(Boolean))];
    if (models.length > 0) {
      const from = [
        configured ? "宿主配置 model 字段" : "",
        parsed.length ? "宿主 CLI --model 全量清单" : known.length ? "已知模型清单（CLI 解析失败回退）" : "",
      ].filter(Boolean).join(" + ");
      return {
        host,
        source: from,
        models,
        default_model: configured,
        at,
        reason: parsed.length ? "" : "未解析出宿主模型清单，以下为回退清单，可手动填写",
      };
    }
    return {
      host,
      source: SettingsService.of().configDirOf(host) ? `~/${SettingsService.of().configDirOf(host)}/settings.json` : "",
      models: [],
      default_model: configured,
      at,
      reason: "当前宿主无已知模型清单，可在输入框直接填写模型名",
    };
  }

  modelsView(root: string, fresh: boolean): ModelsView {
    const host = SettingsService.of().currentHostOf(root);
    if (!fresh && state.modelsCache && state.modelsCache.host === host && Date.now() - state.modelsCache.at < LIMITS.modelsTtlMs) {
      return state.modelsCache.view;
    }
    const view = SettingsService.of().readModels(host);
    state.modelsCache = {host, at: Date.now(), view};
    return view;
  }

  currentHostOf(root: string): string {
    try {
      const h = String(SupervisorRecordModel.of().loadSupervisor(root)?.worker_host ?? "").trim();
      if (h && h !== "none") return h;
    } catch {
      // 无监工记录时按本机检测结果取宿主。
    }
    return HostDetectGateway.of().detect() ?? "generic";
  }

  /**
   * 上下文窗口校验需要的模型与宿主上报窗口。
   *
   * `supervisor` 只取监工对话模型；任务作用域（`capitalist-<任务号>`）取该任务最近一个
   * 工作进程的用量模型，兼容直接传工作进程 id 的旧调用。`default` 是监工和未单独配置的
   * 任务共用的回退窗口，不绑定单一模型，因此返回空模型并跳过单模型窗口上限校验。
   */
  private scopeModelContext(
    root: string,
    scope: string,
  ): { model: string; reportedWindow: number | null } {
    if (scope === "supervisor") {
      const contextService = SupervisorContextService.of();
      const record = contextService.readSupervisorContext(root);
      const model = contextService.supervisorContextModel(root, record);
      return {
        model,
        reportedWindow: contextService.supervisorContextModelWindow(root, record, model),
      };
    }
    if (scope === "default") return {model: "", reportedWindow: null};

    const workers = WorkersModel.of().listWorkers(root);
    // 工作进程记录按派发时间追加：任务作用域倒序取最近一个进程，旧进程的模型不覆盖新进程。
    let worker = workers.find((x) => String(x.id) === scope);
    if (!worker && scope.startsWith("capitalist-")) {
      for (let i = workers.length - 1; i >= 0; i--) {
        const w = workers[i];
        if (w?.dispatch && laneBaseOfDispatch(w.dispatch) === scope) {
          worker = w;
          break;
        }
      }
    }
    if (!worker) return {model: "", reportedWindow: null};
    const usage = UsageService.of().workerUsageRow(worker);
    return {
      model: String(usage.model ?? ""),
      reportedWindow: usage.context_window ?? null,
    };
  }

  /**
   * 某作用域当前使用的模型。取不到时返回空串，由调用方区分“无数值”与“参数错误”。
   */
  modelOfScope(root: string, scope: string): string {
    return SettingsService.of().scopeModelContext(root, scope).model;
  }

  // 各预设的显示文案：300k / 600k / 1M。
  private windowText(k: number): string {
    return `${Math.round(k / 1000)}k`;
  }

  // 某作用域的当前窗口、用户选定值、默认值与模型实际窗口。
  ctxWindowView(root: string, rawScope: string): CtxWindowView {
    const scope = WindowConfigService.of().scopeNormalizer(root)(rawScope);
    const target = SettingsService.of().scopeModelContext(root, scope);
    return {
      scope,
      window: Limits.of().readCtxWindow(root, scope),
      chosen: Limits.of().readCtxWindowChosen(root, scope),
      default: Limits.of().readCtxWindowChosen(root, "default"),
      presets: CTX_WINDOW_PRESETS,
      model: target.model,
      real: Limits.of().modelRealWindow(target.model, target.reportedWindow),
    };
  }

  /**
   * 写入某作用域的窗口。
   *
   * 模型窗口小于目标预设时拒绝：写入后请求会在上游被截断，报错点离操作现场太远。
   * `force` 只用于“宿主无窗口数值、用户确认要设置”的情况。
   */
  setCtxWindow(root: string, input: CtxWindowSetInput): {
    ok: boolean;
    scope: string;
    window: number;
    supported: boolean
  } {
    const want = Math.round(Number(input.window));
    if (Number.isNaN(want) || !Limits.of().isCtxWindowPreset(want)) throw new ApiError(API_CODE.bad_request, "只能是 300k / 600k / 1M 三种预设");

    // 前端按当前工作进程 id 提交，落库前归并到任务会话基名，换代与重派后设置延续。
    const scope = WindowConfigService.of().scopeNormalizer(root)(input.scope);
    const target = SettingsService.of().scopeModelContext(root, scope);
    let supported = true;
    if (scope !== "default") {
      const check = Limits.of().ctxWindowSupported(target.model, target.reportedWindow, want);
      supported = check.supported;
      if (!check.supported && !input.force) {
        throw new DomainError(
          FUNCTION_CODE.rule_rejected,
          check.real
            ? `${target.model} 的窗口是 ${SettingsService.of().windowText(check.real)}，无法设置为 ${SettingsService.of().windowText(want)}。`
            : `${target.model} 无窗口数值，无法确认是否支持 ${SettingsService.of().windowText(want)}。`,
          {extra: {scope, window: want, real: check.real, model: target.model}},
        );
      }
    }

    const ok = WindowConfigService.of().writeCtxWindow(root, want, scope);
    if (!ok) throw new ApiError(API_CODE.internal, "窗口设置未能写入");
    return {ok, scope, window: want, supported};
  }
}

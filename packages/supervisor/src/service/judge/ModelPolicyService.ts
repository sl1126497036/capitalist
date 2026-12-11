/**
 * 模型决策：将调用方指定的模型规范化为传给宿主的 `--model`。
 *
 * 默认模型与禁用名单声明在各平台 impl，可由 `.capitalist/runtime/supervisor.json` 的 `default_model` / `model_denylist` 覆盖；禁用名单取平台与配置的并集，配置只能追加。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";


export interface ModelDecision {
  // 实际传给 `--model` 的值；`undefined` 表示宿主无模型策略，按原样传递。
  model: string | undefined;
  // 命中禁用名单被替换的原值，调用方据此记事件。
  denied?: string;
  // 结果来源说明，写入日志与事件。
  why: string;
}

export class ModelPolicyService {
  private static instance: ModelPolicyService | null = null;

  static of(): ModelPolicyService {
    return (ModelPolicyService.instance ??= new ModelPolicyService());
  }

  // 模型名在不同来源写法不一致，比较前统一大小写、空格与连字符。
  normalizeModelName(name: string): string {
    return String(name ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-");
  }

  modelRulesOf(
    root: string | undefined,
    host: string | undefined,
  ): { def: string; deny: string[]; source: string } | null {
    const impl = host ? AgentRegistry.of().byId(host) : undefined;
    const policy = impl?.modelPolicy;
    if (!policy) return null;
    // 不经过 `loadSupervisor`：该函数要求 `heartbeat_ts` 为数字，配置缺少该运行字段时会整体失效。
    const cfg = root
      ? JsonFileUtils.of().readJson<{
        default_model?: unknown;
        model_denylist?: unknown
      } | null>(SupervisorRecordModel.of().supervisorPath(root), null)
      : null;
    const def = String(cfg?.default_model ?? "").trim() || policy.default;
    const extra = Array.isArray(cfg?.model_denylist)
      ? cfg.model_denylist.map((x) => String(x ?? "")).filter(Boolean)
      : [];
    const deny = [...new Set([...policy.deny, ...extra].map(ModelPolicyService.of().normalizeModelName))];
    return {
      def,
      deny,
      source: cfg?.default_model || cfg?.model_denylist ? "配置覆盖平台默认" : "平台默认",
    };
  }

  /**
   * @param opts.host 宿主 id；无模型策略的宿主原样返回。
   * @param opts.wanted 调用方指定的模型，来自命令行、面板切换模型或启动参数。
   * @param opts.root 任务根，用于读取 `.capitalist/runtime/supervisor.json` 覆盖配置；默认时不读取。
   */
  resolveModel(opts: {
    root?: string | undefined;
    host?: string | undefined;
    wanted?: string | undefined;
  }): ModelDecision {
    const rules = ModelPolicyService.of().modelRulesOf(opts.root, opts.host);
    const wanted = String(opts.wanted ?? "").trim();
    if (!rules) {
      return {model: wanted || undefined, why: "宿主无模型策略，按调用方提供的值"};
    }
    if (!wanted) {
      return {model: rules.def, why: `未指定模型，使用默认模型 ${rules.def}（${rules.source}）`};
    }
    if (rules.deny.includes(ModelPolicyService.of().normalizeModelName(wanted))) {
      return {
        model: rules.def,
        denied: wanted,
        why: `${wanted} 在禁用名单中，改用默认模型 ${rules.def}`,
      };
    }
    return {model: wanted, why: `按指定使用 ${wanted}`};
  }

  // 宿主可能在模型不可用时改用其他模型，日志中的模型名才是实际使用值；本模块不做判定，由调用方比对后记事件。
  modelsInLog(text: string): string[] {
    const out: string[] = [];
    const re = /"model"\s*:\s*"([^"\\]{2,64})"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(text ?? ""))) !== null) {
      const name = m[1] ?? "";
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  }

  deniedModelsUsed(root: string | undefined, host: string | undefined, logText: string): string[] {
    const rules = ModelPolicyService.of().modelRulesOf(root, host);
    if (!rules) return [];
    return ModelPolicyService.of().modelsInLog(logText).filter((m) => rules.deny.includes(ModelPolicyService.of().normalizeModelName(m)));
  }
}

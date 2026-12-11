/** 监工模型的唯一取值入口：对话层（看板与会话回复）与派单执行层（派单判定、守卫判定、摘要与自检）必须同一模型，
 *  即看板顶部显示的模型。顺序：`supervisor.json` 的 `supervisor_model` → 平台默认模型；空串（跟随宿主默认）在此解析为具体模型名。 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {ModelPolicyService} from "./ModelPolicyService";

export class SupervisorModelService {
  private static instance: SupervisorModelService | null = null;

  static of(): SupervisorModelService {
    return (SupervisorModelService.instance ??= new SupervisorModelService());
  }

  // 监工实际调用的模型；无模型策略的宿主返回 undefined，由宿主决定。
  supervisorModelOf(root: string): string | undefined {
    /*
     * 不经过 `loadSupervisor`：该函数要求心跳等运行字段齐全，监工未运行时整体无法读取，
     * 配置里的模型会被误判成“未配置”。本模块仅读取配置文件本身。
     */
    const cfg = JsonFileUtils.of().readJson<{ supervisor_model?: unknown; host?: unknown } | null>(
      SupervisorRecordModel.of().supervisorPath(root),
      null,
    );
    const explicit = String(cfg?.supervisor_model ?? "").trim();
    if (explicit) return explicit;
    return ModelPolicyService.of().resolveModel({root, host: String(cfg?.host ?? "").trim(), wanted: ""}).model;
  }

  // 监工模型的显示值：解析结果，无法获取时为空串（表示该宿主无模型策略）。
  supervisorModelEffective(root: string): string {
    return String(SupervisorModelService.of().supervisorModelOf(root) ?? "").trim();
  }
}

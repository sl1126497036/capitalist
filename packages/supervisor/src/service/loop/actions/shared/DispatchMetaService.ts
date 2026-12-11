/** 派单模型与已落盘标题的回读：模型推导供 `dispatch` 动作使用；标题推导见 `domain/dispatch/DispatchTitleRules`。 */

import {existsSync} from "node:fs";


import {ModelCatalogGateway} from "../../../../adapter/agent/ModelCatalogGateway";
import {AgentRegistry} from "../../../../adapter/agent/AgentRegistry";
import {model as modelLoc} from "../../../../model/record/PathLayoutModel";
import {JsonFileUtils} from "../../../../kernel/util/JsonFileUtils";
import {DEFAULT_MODEL_ROTATION, WorkerModelSwapModel} from "../../../../model/record/WorkerModelSwapModel";
import {SupervisorRecordModel} from "../../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../../../model/record/DispatchReadsModel";
import {ModelPolicyService} from "../../../judge/ModelPolicyService";
import {DispatchTitleRules} from "../../../../domain/dispatch/DispatchTitleRules";
import type {DispatchEx} from "../Types";

export class DispatchMetaService {
  private static instance: DispatchMetaService | null = null;

  static of(): DispatchMetaService {
    return (DispatchMetaService.instance ??= new DispatchMetaService());
  }

  /**
   * 取这条派单第一次登记时的标题：标题只在建派单时定一次，重派按同分片、同来源找回。
   * @param like 判定是否为同一个派单的前身。
   */
  firstTitle(root: string, like: (d: Dispatch) => boolean): string {
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (!like(d)) continue;
      const t = String((d as DispatchEx).title ?? "").trim();
      if (t) return t;
    }
    return "";
  }

  // 缺 title 的老记录在改正文前补写标题，避免标题随正文变化。
  settlingTitle(d: Dispatch): { title?: string } {
    if (String((d as DispatchEx).title ?? "").trim()) return {};
    const t = DispatchTitleRules.of().titleOf({shard: d.shard, action: d.action});
    return t ? {title: t} : {};
  }

  /**
   * 读派单指定模型：只读不删，设定持续生效；清除由面板写空串删文件完成。
   * 空文件、坏文件或空 model 返回空串，调用方回落守卫与默认模型。
   */
  readNextModel(root: string): string {
    const p = modelLoc.next(root);
    try {
      if (!existsSync(p)) return "";
      const j = JsonFileUtils.of().readJson<{ model?: string }>(p, {});
      return String(j?.model ?? "").trim();
    } catch {
      return "";
    }
  }

  /**
   * 派单模型：分片 model → 契约 default_model → --worker-model，任一指定即固定使用；
   * 全未指定时在宿主声明的快速模型间轮换。候选取自宿主 CLI 输出的 `--model` 取值，
   * 宿主升级模型后无需改代码；清单不可用时按静态常量作默认值，取不到交集则交给宿主默认。
   */
  defaultDispatchModel(root: string, resolved: string | undefined): string | undefined {
    // 面板选过的派单模型常驻且优先于启动参数。
    const pinned = DispatchMetaService.of().readNextModel(root);
    if (pinned) return pinned;
    if (resolved) return resolved;
    let host = "";
    try {
      host = String(SupervisorRecordModel.of().loadSupervisor(root)?.worker_host ?? "").trim();
    } catch {
      host = "";
    }
    if (!host) return WorkerModelSwapModel.of().nextRotatingDefaultModel(root, DEFAULT_MODEL_ROTATION);
    /*
     * 宿主清单里的快速模型包含路由别名（`fast-model`），其中多项在禁用名单内。
     * 这类值选出后仍会替换为默认模型，并每次写一条回退记录，因此在筛选时先剔除。
     */
    const allowed = (list: string[]): string[] =>
      list.filter((m) => !ModelPolicyService.of().resolveModel({root, host, wanted: m}).denied);
    const live = allowed(ModelCatalogGateway.of().rotationCandidates(host));
    if (live.length > 0) return WorkerModelSwapModel.of().nextRotatingDefaultModel(root, live);
    // 默认只取宿主自述支持的模型，避免派发其他宿主的模型名。
    const known = AgentRegistry.of().byId(host)?.knownModels ?? [];
    const fallback = allowed(DEFAULT_MODEL_ROTATION.filter((m) => known.includes(m)));
    return fallback.length > 0 ? WorkerModelSwapModel.of().nextRotatingDefaultModel(root, fallback) : undefined;
  }
}

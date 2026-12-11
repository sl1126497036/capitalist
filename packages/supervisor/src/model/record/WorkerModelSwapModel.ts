/**
 * 工作进程的换模型请求与轮换默认模型，读写 `model/worker-model.json` 与 `model/rotate.json`。
 * 与派单队列、工作进程记录均不是同一份文件，因此不合并到派单队列或工作进程记录中。
 */

import {existsSync, unlinkSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {model} from "./PathLayoutModel";


export interface WorkerModelRequest {
  shard: string;
  model: string;
  at: string;
}


export const DEFAULT_MODEL_ROTATION: readonly string[] = ["deepseek-v4.1-flash", "glm-5.3-flash"];

export class WorkerModelSwapModel {
  private static instance: WorkerModelSwapModel | null = null;

  static of(): WorkerModelSwapModel {
    return (WorkerModelSwapModel.instance ??= new WorkerModelSwapModel());
  }

  workerModelPath(root: string): string {
    return model.workerModel(root);
  }

  // 登记一次换模型请求（覆盖已有请求：只保留最近一次）。
  setWorkerModel(root: string, shard: string, model: string): void {
    JsonFileUtils.of().writeJson(WorkerModelSwapModel.of().workerModelPath(root), {
      shard: String(shard || ""),
      model: String(model || ""),
      at: new Date().toISOString(),
    });
  }

  // 派单时取一次：分片匹配（或请求未限定分片）才消费并删除，不匹配则保留，留待下一派单。
  takeWorkerModel(root: string, shard: string): string {
    const p = WorkerModelSwapModel.of().workerModelPath(root);
    try {
      if (!existsSync(p)) return "";
      const rec = JsonFileUtils.of().readJson<WorkerModelRequest>(p, {shard: "", model: "", at: ""});
      const want = String(rec?.shard ?? "");
      const model = String(rec?.model ?? "");
      if (!model) return "";
      if (want && want !== String(shard || "")) return "";
      unlinkSync(p);
      return model;
    } catch {
      return "";
    }
  }

  /**
   * 清理待生效的换模型请求，只清理当前分片的。
   *
   * 启动进程时请求优先于派单上的模型，旧版本留下的残留会覆盖用户刚切换的值；
   * 其他分片的设定属于其他会话，不改动。
   *
   * 删除失败时退回“写空 model”：启动只认非空值，空值同样让请求失效。
   * 某些受限环境不允许删除文件，不能因此让旧值继续生效。
   */
  clearWorkerModel(root: string, shard: string): boolean {
    const p = WorkerModelSwapModel.of().workerModelPath(root);
    let want = "";
    try {
      if (!existsSync(p)) return false;
      want = String(JsonFileUtils.of().readJson<WorkerModelRequest>(p, {shard: "", model: "", at: ""})?.shard ?? "");
    } catch {
      return false;
    }
    if (want && want !== String(shard || "")) return false;
    try {
      unlinkSync(p);
      return true;
    } catch {
      try {
        JsonFileUtils.of().writeJson(p, {shard: String(shard || ""), model: "", at: new Date().toISOString()});
        return true;
      } catch {
        return false;
      }
    }
  }

  private rotatePath(root: string): string {
    return model.rotate(root);
  }

  // 取下一个轮换默认模型，并将计数推进一位。
  nextRotatingDefaultModel(
    root: string,
    candidates: readonly string[] = DEFAULT_MODEL_ROTATION,
  ): string {
    if (candidates.length === 0) return "";
    if (candidates.length === 1) return String(candidates[0]);
    let index = 0;
    try {
      const prev = JsonFileUtils.of().readJson<{ index?: number }>(WorkerModelSwapModel.of().rotatePath(root), {});
      const n = Number(prev?.index);
      if (Number.isFinite(n) && n >= 0) index = Math.floor(n);
    } catch {
      index = 0;
    }
    const model = String(candidates[index % candidates.length] ?? candidates[0]);
    try {
      JsonFileUtils.of().writeJson(WorkerModelSwapModel.of().rotatePath(root), {
        index: index + 1,
        at: new Date().toISOString()
      });
    } catch {
      // 计数写入失败则不推进：下一派单仍会取得同一个模型，可接受。
    }
    return model;
  }
}

import {AttachmentsRules} from "../rules/AttachmentsRules";
import {DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {TasksModel} from "../record/TasksModel";
import {type WriteResult, DispatchModel} from "../record/DispatchModel";
import {DispatchReadsModel, type Dispatch} from "../record/DispatchReadsModel";

export class DispatchPatchModel {
  private static instance: DispatchPatchModel | null = null;

  static of(): DispatchPatchModel {
    return (DispatchPatchModel.instance ??= new DispatchPatchModel());
  }

  /**
   * 就地修改派单字段：锁内读-改-写，是派单字段改写的唯一入口。调度轮的 `DispatchPhase` 与 `ProcCommand`
   * 不再各自保留一份实现，新增字段时只改一处。
   * 只用于非状态字段：状态迁移走命名意图（`settle` / `closeDispatch` / `requeueDispatch` / `wakeDispatch`），
   * 否则三套「回 open」的语义会重新混在一起。
   * @param patch 要改的字段；值为 `undefined` 的键在落盘时被丢弃，用于清除字段（如切回默认模型）。
   * @returns 该派单是否存在并已写入。
   */
  patchDispatch(root: string, id: string, patch: Record<string, unknown>): boolean {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => ({...cur, ...patch}) as Dispatch);
    return got.ok && got.value.changed;
  }

  /**
   * 换模型：写在派单上，原派单重派、重开与追问均使用同一个派单，模型随之沿用。
   *
   * 旧的回退配置一并清除，否则启动失败时会退回上一轮的模型。
   * `model = null` 表示切回默认模型。
   */
  setModel(root: string, id: string, model: string | null, by = "user"): WriteResult<Dispatch> {
    const patch = {
      model: model ?? undefined,
      model_by: by,
      model_fallback: undefined,
      model_fallback_used: undefined,
    };
    const got = DispatchModel.of().mutateRow(root, id, (cur) => ({...cur, ...patch}) as Dispatch);
    if (!got.ok) return got;
    return {ok: true, value: got.value.row};
  }
}

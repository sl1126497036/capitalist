// 进行中工作进程：仅统计运行中与启动中的，供派单答复判断槽位占用。

import {WORKER_STATUS, WorkersModel} from "../../../../model/record/WorkersModel";

export class LoopWorkersService {
  private static instance: LoopWorkersService | null = null;

  static of(): LoopWorkersService {
    return (LoopWorkersService.instance ??= new LoopWorkersService());
  }

  liveWorkers(root: string): string[] {
    return WorkersModel.of().listWorkers(root)
      .filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting)
      .map((w) => w.id);
  }
}

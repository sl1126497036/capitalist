/**
 * 编号关系表：任务号 / 派单号 / 进程号的关联，保存于 `.capitalist/config/id-map.json`。
 * 表里只有两条关联——进程号 → 启动进程的派单号，进程号 → 系统 pid；读取方缺字段按空表兼容旧记录。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config as configLoc} from "./PathLayoutModel";

export interface IdMapTask {
  no: number;
  title: string;
  // 累计派出的派单号。
  dispatches: string[];
  // 累计启动的进程号。
  workers: string[];
}

export interface IdMapDispatch {
  no: string;
  taskNo: number;
  workers: string[];
}

export interface IdMapWorker {
  no: string;
  taskNo: number;
  dispatchNo: string;
  // 0 表示启动时未取到系统 pid。
  osPid: number;
}

export interface IdMapFile {
  tasks: Record<string, IdMapTask>;
  dispatches: Record<string, IdMapDispatch>;
  workers: Record<string, IdMapWorker>;
}

export class IdMapModel {
  private static instance: IdMapModel | null = null;

  static of(): IdMapModel {
    return (IdMapModel.instance ??= new IdMapModel());
  }

  /*
   * 三套编号，同一工作空间内互不冲突：
   *   任务号   `#01` `#02`        自增，建任务时发行，永不回收
   *   派单号   `#02-2` `#02-3`    任务号 + 该任务的派发序（第几次派单）
   *   进程号   `#02-P1` `#02-P2`  任务号 + 该任务的进程序（P 大写）
   * 保存的键不带 `#`（`"2"` / `"2-2"` / `"2-P1"`），文件名校验与路径拼接因此不接触 `#`；
   * `#` 只在显示层由三个 `*NoLabel` 补回。
   */

  idMapPath(root: string): string {
    return configLoc.idMap(root);
  }


  empty(): IdMapFile {
    return {tasks: {}, dispatches: {}, workers: {}};
  }

  // 读关系表；文件缺失或损坏返回空表，不抛异常。
  readIdMap(root: string): IdMapFile {
    const raw = JsonFileUtils.of().readJson<Partial<IdMapFile> | null>(this.idMapPath(root), null);
    if (!raw || typeof raw !== "object") return this.empty();
    return {
      tasks: raw.tasks && typeof raw.tasks === "object" ? (raw.tasks as Record<string, IdMapTask>) : {},
      dispatches:
        raw.dispatches && typeof raw.dispatches === "object"
          ? (raw.dispatches as Record<string, IdMapDispatch>)
          : {},
      workers:
        raw.workers && typeof raw.workers === "object" ? (raw.workers as Record<string, IdMapWorker>) : {},
    };
  }

  // 写关系表。整份覆盖、原子写入；写失败不抛异常（关系表是增强，不是主流程前置）。
  writeIdMap(root: string, map: IdMapFile): void {
    try {
      JsonFileUtils.of().writeJson(this.idMapPath(root), map);
    } catch {
      // 写入失败只影响编号关联展示，不影响派单与执行。
    }
  }

  /** 已登记的任务号原样返回，不重复发行。 */
  registerTask(root: string, no: number, title: string): number {
    const map = this.readIdMap(root);
    const key = String(no);
    if (!map.tasks[key]) {
      map.tasks[key] = {no, title, dispatches: [], workers: []};
      this.writeIdMap(root, map);
    }
    return no;
  }

  /** 关联到所属任务；`attempt` 为派发序，从 1 起。 */
  registerDispatch(root: string, taskNo: number, attempt: number): string {
    const map = this.readIdMap(root);
    const no = `${taskNo}-${Math.max(1, attempt)}`;
    if (!map.dispatches[no]) {
      map.dispatches[no] = {no, taskNo, workers: []};
      const task = map.tasks[String(taskNo)];
      if (task && !task.dispatches.includes(no)) task.dispatches.push(no);
      this.writeIdMap(root, map);
    }
    return no;
  }

  /** 关联到所属派单与任务；`seq` 为任务内进程序，从 1 起。 */
  registerWorker(
    root: string,
    taskNo: number,
    dispatchNo: string,
    seq: number,
    osPid: number,
  ): string {
    const map = this.readIdMap(root);
    const no = `${taskNo}-P${Math.max(1, seq)}`;
    if (!map.workers[no]) {
      map.workers[no] = {no, taskNo, dispatchNo, osPid};
      const dispatch = map.dispatches[dispatchNo];
      if (dispatch && !dispatch.workers.includes(no)) dispatch.workers.push(no);
      const task = map.tasks[String(taskNo)];
      if (task && !task.workers.includes(no)) task.workers.push(no);
      this.writeIdMap(root, map);
    } else if (osPid > 0 && map.workers[no].osPid !== osPid) {
      map.workers[no].osPid = osPid;
      this.writeIdMap(root, map);
    }
    return no;
  }

  setWorkerOsPid(root: string, workerNo: string, osPid: number): void {
    const map = this.readIdMap(root);
    const w = map.workers[workerNo];
    if (!w || w.osPid === osPid) return;
    w.osPid = osPid;
    this.writeIdMap(root, map);
  }

  taskMapOf(root: string, no: number): IdMapTask | undefined {
    return this.readIdMap(root).tasks[String(no)];
  }

  dispatchMapOf(root: string, no: string): IdMapDispatch | undefined {
    return this.readIdMap(root).dispatches[no];
  }

  workerMapOf(root: string, no: string): IdMapWorker | undefined {
    return this.readIdMap(root).workers[no];
  }

  // 整表只读导出，供看板 API 一次取全。
  idMapTable(root: string): IdMapFile {
    return this.readIdMap(root);
  }
}

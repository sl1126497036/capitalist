/**
 * 编号关系表：任务号 / 派单号 / 进程号的关联，保存于 `.capitalist/config/id-map.json`。
 * 表里只有两条关联——进程号 → 启动进程的派单号，进程号 → 系统 pid；读取方缺字段按空表兼容旧记录。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config as configLoc} from "./PathLayoutModel";

// 一个任务。任务号即任务唯一标识。
export interface IdMapTask {
  // 任务号（`#` 后的数字）。
  no: number;
  title: string;
  // 任务累计派出的派单号（保存形式 `2-2`）。
  dispatches: string[];
  // 任务累计启动的进程号（保存形式 `2-P1`）。
  workers: string[];
}

// 一个派单。
export interface IdMapDispatch {
  // 派单号（保存形式 `2-2`）。
  no: string;
  // 所属任务号。
  taskNo: number;
  // 派单启动的进程号（保存形式 `2-P1`）。
  workers: string[];
}

// 一个进程。
export interface IdMapWorker {
  // 进程号（保存形式 `2-P1`）。
  no: string;
  // 所属任务号。
  taskNo: number;
  // 启动进程的派单号（保存形式 `2-2`）。
  dispatchNo: string;
  // 系统进程号（pid）。0 表示启动时未取到。
  osPid: number;
}

// 关系表结构。
export interface IdMapFile {
  // 任务号（保存形式 `"2"`）-> 任务。
  tasks: Record<string, IdMapTask>;
  // 派单号（保存形式 `"2-2"`）-> 派单。
  dispatches: Record<string, IdMapDispatch>;
  // 进程号（保存形式 `"2-P1"`）-> 进程。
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

  // 关系表文件路径：`<root>/.capitalist/config/id-map.json`。
  idMapPath(root: string): string {
    return configLoc.idMap(root);
  }


  // 空表。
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

  /**
   * 登记任务，发行任务号。
   *
   * @returns 任务号。已登记按任务号复用，不重发。
   */
  registerTask(root: string, no: number, title: string): number {
    const map = this.readIdMap(root);
    const key = String(no);
    if (!map.tasks[key]) {
      map.tasks[key] = {no, title, dispatches: [], workers: []};
      this.writeIdMap(root, map);
    }
    return no;
  }

  /**
   * 登记派单，并将派单关联到所属任务。
   *
   * @param attempt 派发序（第几次派单，从 1 起）。
   * @returns 派单号（保存形式 `2-2`）。
   */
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

  /**
   * 登记进程，并将进程关联到所属派单与任务，记录系统 pid。
   *
   * @param seq 任务内进程序（第几个进程，从 1 起）。
   * @returns 进程号（保存形式 `2-P1`）。
   */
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

  // 更新进程的系统 pid（工作进程启动获取 pid 后回填）。
  setWorkerOsPid(root: string, workerNo: string, osPid: number): void {
    const map = this.readIdMap(root);
    const w = map.workers[workerNo];
    if (!w || w.osPid === osPid) return;
    w.osPid = osPid;
    this.writeIdMap(root, map);
  }

  // 按任务号取任务；未登记返回 undefined。
  taskMapOf(root: string, no: number): IdMapTask | undefined {
    return this.readIdMap(root).tasks[String(no)];
  }

  // 按派单号取派单；未登记返回 undefined。
  dispatchMapOf(root: string, no: string): IdMapDispatch | undefined {
    return this.readIdMap(root).dispatches[no];
  }

  // 按进程号取进程；未登记返回 undefined。
  workerMapOf(root: string, no: string): IdMapWorker | undefined {
    return this.readIdMap(root).workers[no];
  }

  // 整表只读导出，供看板 API 一次取全。
  idMapTable(root: string): IdMapFile {
    return this.readIdMap(root);
  }
}

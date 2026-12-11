/**
 * 派单记录的存储原语：文件锁内的读-改-写，只改行不做状态判定——能改成什么状态由
 * `DispatchStatusModel` 的命名意图决定。`src` 内唯一整表写入派单记录的位置（守卫规则 15）。
 * 四个原语均在锁内重新读取（不使用调用方传入的旧数组）、改完一次写入，看板与监工循环同时写不会互相覆盖。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DispatchReadsModel, Dispatch} from "./DispatchReadsModel";
import {DirLockModel} from "./DirLockModel";
// 写失败的三种原因。`code` 只有这三个取值，不再新增；类型由常量派生，字面量只此一处。
const WRITE_CODE = Object.freeze({
  target_missing: "target_missing",
  conflict: "conflict",
  rule_rejected: "rule_rejected",
} as const);
export type WriteCode = (typeof WRITE_CODE)[keyof typeof WRITE_CODE];
export type WriteResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: WriteCode; message: string; detail?: string };

// 一次单行改动的结果：`changed=false` 表示前置条件不成立、未写入记录。
export interface RowChange {
  row: Dispatch;
  changed: boolean;
}

const LOCKED_MESSAGE = "派单记录被占用，稍后重试";
const LOCKED_DETAIL = "withFileLock 在 1500 ms 内未获取锁";

export class DispatchModel {
  private static instance: DispatchModel | null = null;

  static of(): DispatchModel {
    return (DispatchModel.instance ??= new DispatchModel());
  }

  /**
   * 读全部派单行。
   *
   * 走 `SupervisorRecordModel` 的 size+mtime 缓存；需要在锁内取最新快照时不要使用本函数，
   * 用 {@link mutateRow} / {@link mutateRows} 的 `fn` 参数（二者已在锁内重读）。
   */
  readRows(root: string): Dispatch[] {
    return DispatchReadsModel.of().readDispatches(root);
  }

  /**
   * 改一行：锁内重读 → 按 id 定位 → `fn` 返回新行或 `null`（不改）。
   *
   * @returns `target_missing` = 找不到指定 id；`conflict` = 锁被占用。
   */
  mutateRow(
    root: string,
    id: string,
    fn: (cur: Dispatch) => Dispatch | null,
  ): WriteResult<RowChange> {
    const file = DispatchReadsModel.of().dispatchPath(root);
    const got = DirLockModel.of().withFileLock(file, (): WriteResult<RowChange> => {
      const rows = JsonFileUtils.of().readJsonl<Dispatch>(file);
      const idx = rows.findIndex((d) => String(d.id) === String(id));
      if (idx < 0) return {ok: false, code: WRITE_CODE.target_missing, message: `派单不存在：${id}`};
      const cur = rows[idx] as Dispatch;
      const next = fn(cur);
      if (next === null) return {ok: true, value: {row: cur, changed: false}};
      rows[idx] = next;
      JsonFileUtils.of().writeJsonl(file, rows);
      return {ok: true, value: {row: next, changed: true}};
    });
    if (!got.ok) return {ok: false, code: WRITE_CODE.conflict, message: LOCKED_MESSAGE, detail: LOCKED_DETAIL};
    return got.value;
  }

  /**
   * 批量改：锁内重读 → `fn` 返回整份新行或 `null`（不改）。
   *
   * `fn` 内不得再调用 `readDispatches` / {@link readRows}：否则会读到第二份快照。
   */
  mutateRows(
    root: string,
    fn: (rows: Dispatch[]) => Dispatch[] | null,
  ): WriteResult<Dispatch[]> {
    const file = DispatchReadsModel.of().dispatchPath(root);
    const got = DirLockModel.of().withFileLock(file, (): WriteResult<Dispatch[]> => {
      const rows = JsonFileUtils.of().readJsonl<Dispatch>(file);
      const next = fn(rows);
      if (next === null) return {ok: true, value: rows};
      JsonFileUtils.of().writeJsonl(file, next);
      return {ok: true, value: next};
    });
    if (!got.ok) return {ok: false, code: WRITE_CODE.conflict, message: LOCKED_MESSAGE, detail: LOCKED_DETAIL};
    return got.value;
  }

  // 追加一行：锁内读取、整表写入。`carryAttachments` 等语义留在调用方。
  appendRow(root: string, row: Dispatch): WriteResult<Dispatch> {
    const file = DispatchReadsModel.of().dispatchPath(root);
    const got = DirLockModel.of().withFileLock(file, (): WriteResult<Dispatch> => {
      JsonFileUtils.of().appendJsonl(file, row);
      return {ok: true, value: row};
    });
    if (!got.ok) return {ok: false, code: WRITE_CODE.conflict, message: LOCKED_MESSAGE, detail: LOCKED_DETAIL};
    return got.value;
  }
}

export {WRITE_CODE};

/** 编号显示形式：任务号 / 派单号 / 进程号 / 组号的补零、加 `#`、归一。落盘形式不带 `#` 也不补零。 */

export class IdFormatUtils {
  private static instance: IdFormatUtils | null = null;

  static of(): IdFormatUtils {
    return (IdFormatUtils.instance ??= new IdFormatUtils());
  }

  // 任务号段补零到两位；超过 99 原样（不截断）。只用于显示，落盘不变。
  padTaskNo(n: string): string {
    return /^\d+$/.test(n) ? n.padStart(2, "0") : n;
  }

  /**
   * 裸编号里第一段任务号补零到两位：`2-2` -> `02-2`、`2-P1` -> `02-P1`、`2` -> `02`；
   * 非数字开头原样（如 `S0-S-<毫秒>`、旧 `D-` 号）。
   *
   * 编号显示的唯一补零入口：任务号、派单号、进程号、消息编号均经这里，避免各自实现。
   */
  padBareNo(s: string): string {
    const bare = String(s ?? "").replace(/^#/, "").trim();
    const m = /^(\d+)(.*)$/.exec(bare);
    return m ? `${this.padTaskNo(m[1] ?? "")}${m[2] ?? ""}` : bare;
  }

  // 任务号显示形式：`#01`。入参为任务号数字，显示补零到两位；无效号返回空串。
  taskNoLabel(no: number): string {
    const n = Math.trunc(Number(no));
    if (!Number.isFinite(n) || n <= 0) return "";
    return `#${this.padTaskNo(String(n))}`;
  }

  // 派单号显示形式：`#02-2`。入参为落盘形式 `2-2`。
  dispatchNoLabel(no: string): string {
    return `#${this.padBareNo(no)}`;
  }

  // 进程号显示形式：`#02-P1`。入参为落盘形式 `2-P1`。
  workerNoLabel(no: string): string {
    return `#${this.padBareNo(no)}`;
  }

  /**
   * 组号归一：`#G01` / `g1` / `G001` 一律归一为落盘形式 `G1`；非组号返回空串。组号有两种形态同时存在：
   * 显示形态带 `#` 且补零，落盘形态不带 `#` 且不补零；LLM 与用户均会直接沿用显示形态，若各处只做 `toUpperCase()`，
   * `G01` 与 `G1` 会成为两个键——成员查不到组、组查不到成员，组始终显示缺员，甚至因“未全部完成”而错误放行下游。
   * 因此任何比较、建索引、查找记录之前均先过这个函数，不允许另写正则。
   */
  normalizeGroupId(ref: unknown): string {
    const m = /^G(\d+)$/i.exec(this.stripHash(String(ref ?? "")));
    if (!m) return "";
    return `G${Number(m[1])}`;
  }

  /**
   * 组号显示形式：`#G01`。入参为落盘形式 `G1`。
   *
   * 组号不属于任务号 / 派单号 / 进程号三套编号：组是树上的结构节点，不发行任务号、
   * 不占派单序、不拉起进程。补零仍在这里统一做，避免各处自行拼 `#G`。
   */
  groupNoLabel(no: string): string {
    const id = this.normalizeGroupId(no);
    if (!id) return String(no ?? "").trim() ? `#${this.stripHash(String(no))}` : "";
    return `#G${id.slice(1).padStart(2, "0")}`;
  }

  /**
   * 剥掉编号开头的 `#`，得落盘形式。
   *
   * 解析输入的唯一入口：容忍用户带 `#`（`#02-2`）或不带（`02-2`），统一回落到盘形式。
   * 任何地方解析编号均走这里，不得各自拼 `#` 或自行去 `#`。
   */
  stripHash(no: string): string {
    return String(no ?? "").replace(/^#/, "").trim();
  }

  /**
   * 派单 id 的序号段：`12-3` 取 3。
   *
   * 派单排序与追加目标选择均按该序号比大小；两处各写一份正则，改一处就会对不齐。
   */
  dispatchSeq(id: string): number {
    const m = /^(\d+)-(\d+)$/.exec(String(id ?? ""));
    return m ? Number(m[2]) : 0;
  }
}

/**
 * 节点引用：树上节点的书写形式与显示形式。节点只有派单与组两类，派单可用编号、派单 id、
 * 进程号三种写法标识，组只能用组号。只做解析与显示，不做查记录——编号到记录 id 的换算要读
 * 编号表，属带 IO 的解析，由调用方拿到 `kind` 后处理，Model 因此无需知道编号表的位置。
 */

import {IdMapModel} from "../record/IdMapModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
// 引用指向哪一类节点。
export type RefKind =
// 组号：`#G1` / `G1`。
  | "group"
  // 任务号：`#01` / `01`。一个任务可能对应多张派单，需查编号表。
  | "task-no"
  // 派单 id：`2-3` / `02-3`。
  | "dispatch-id"
  // 进程号：`2-P1`。指认该进程持有的派单。
  | "worker-no"
  // 其他形态：历史 `D-` 号、分片名、会话 id。由调用方按记录精确匹配。
  | "other";

// 一次解析的结果。`id` 已规范化（去 `#`、去前导零、组号大写），`raw` 保留原样供报错引用。
export interface NodeRef {
  kind: RefKind;
  id: string;
  raw: string;
}

export class NodeRefRules {
  private static instance: NodeRefRules | null = null;

  static of(): NodeRefRules {
    return (NodeRefRules.instance ??= new NodeRefRules());
  }

  /**
   * 去掉编号里的前导零：`02-3` -> `2-3`、`02` -> `2`、`002-P1` -> `2-P1`。
   *
   * 非编号形态原样返回：历史 `D-` 号与分片名里的数字不参与编号规则。
   */
  normalizeNo(s: string): string {
    const t = IdFormatUtils.of().stripHash(String(s ?? "")).trim();
    const m = /^(\d+)((?:-\d+|-P\d+)?)$/i.exec(t);
    if (!m) return t;
    return `${Number(m[1])}${m[2] ?? ""}`;
  }

  /**
   * 是否是组号形式。不校验组是否存在。
   *
   * 判据交给 `normalizeGroupId`：`#G01`、`G1`、`g001` 均视为组号，且均归一到同一形态。
   * 本模块不另写正则，否则“认得出 `#G01`”与“查得到 `G1`”会产生两套规则。
   */
  isGroupRef(ref: string): boolean {
    return IdFormatUtils.of().normalizeGroupId(ref) !== "";
  }

  /**
   * 解析一段引用文本。
   *
   * 顺序不可换：先识别组号（`G` 开头不会与派单号冲突），再识别进程号，再识别派单号，
   * 最后才是纯数字（任务号）。纯数字不可能是派单 id，派单 id 恒为 `任务号-派单序`。
   */
  parseRef(ref: string): NodeRef {
    const raw = String(ref ?? "").trim();
    const bare = IdFormatUtils.of().stripHash(raw);
    if (!bare) return {kind: "other", id: "", raw};

    const gid = IdFormatUtils.of().normalizeGroupId(bare);
    if (gid) return {kind: "group", id: gid, raw};
    if (/^\d+-P\d+$/i.test(bare)) {
      return {kind: "worker-no", id: this.normalizeNo(bare), raw};
    }
    if (/^\d+-\d+$/.test(bare)) {
      return {kind: "dispatch-id", id: this.normalizeNo(bare), raw};
    }
    if (/^\d+$/.test(bare)) {
      return {kind: "task-no", id: this.normalizeNo(bare), raw};
    }
    return {kind: "other", id: bare, raw};
  }

  /**
   * 将一个保存的 id 显示为带 `#` 的形式。
   *
   * 这是显示层的唯一分派点：补零仍由 `idMap` 的四个 label 完成，本函数只负责判断
   * “这是哪一类号”。无法识别的形态原样返回，不作推测。
   */
  label(id: unknown): string {
    const s = String(id ?? "").trim();
    if (!s) return "";
    if (IdFormatUtils.of().normalizeGroupId(s)) return IdFormatUtils.of().groupNoLabel(s);
    if (/^\d+-P\d+$/i.test(s)) return IdFormatUtils.of().workerNoLabel(s);
    if (/^\d+(-\d+)?$/.test(s)) return IdFormatUtils.of().dispatchNoLabel(s);
    return s;
  }

  // 不带 `#` 的显示形式，供已经在 `#` 语义里的文案使用（如“等待 #02”的编号部分）。
  bareLabel(id: unknown): string {
    return this.label(id).replace(/^#/, "");
  }

  // 补零但保留原前缀，供需要自行拼 `#` 的旧调用点过渡使用。
  paddedNo(id: unknown): string {
    return IdFormatUtils.of().padBareNo(String(id ?? ""));
  }
}

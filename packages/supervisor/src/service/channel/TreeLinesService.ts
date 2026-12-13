/** 派单标记行：`TITLE:` / `ACCEPTANCE:` / `PARENT:` / `PARENT_REASON:` / `AFTER:` / `GROUP:` / `SUPERSEDE:` / `INSERT:` / `INSERT_MODE:`。
 *  正则与提示词语法一一对应，放同一处才能改语法时对照；只认行首（允许前导空白），行中字样属正文。 */

/**
 * 标题行：`TITLE: 校验 cli 文案`。
 *
 * 标题由派单方给出，不从正文摘要推测。摘要只能看到词面，判断不出哪一段是任务本体，
 * 首段常是“加载某技能”这类执行交代，十几个派单会得到同一个标题。
 * 缺少标题行时建单仍按正文摘要生成默认值，不阻塞派单。
 */
export const TITLE_LINE = /^\s*(?:TITLE|标题)[:：]\s*(.*)$/i;


/**
 * 验收判据行：`ACCEPTANCE: <怎样算完成>`。
 *
 * 随派单下发，是判定层判断报告能否结束的依据，也是工作进程自检的规则。不写时判定退回通用规则，
 * 因此这一行不强制；但结构复杂、产出物不直观的派单应当写。
 */
export const ACCEPTANCE_LINE = /^\s*(?:ACCEPTANCE|验收判据|验收标准)[:：]\s*(.*)$/i;


/**
 * 后续动作行：`NEXT: review`。派单通过后先核对整批目标是否有缺口，再决定补派、提问还是收尾。
 * 目前只认 `review`，不写按常规收尾处理。
 */
export const NEXT_LINE = /^\s*(?:NEXT|后续动作)[:：]\s*(.*)$/i;


// 树边行：`PARENT: #03` / `PARENT: none`。
export const PARENT_LINE = /^\s*(?:PARENT|父节点)[:：]\s*(.*)$/i;


// 挂边理由行。先于父节点行判定，避免前缀规则误匹配。
export const PARENT_REASON_LINE = /^\s*(?:PARENT_REASON|父节点理由)[:：]\s*(.*)$/i;


// 依赖行：`AFTER: #02` / `AFTER: #01, #03` / `AFTER: *`。
export const AFTER_LINE = /^\s*AFTER[:：]\s*(.*)$/i;


// 分组行：`GROUP: new <标题>` / `GROUP: #G1` / `GROUP: none`。
export const GROUP_LINE = /^\s*(?:GROUP|分组)[:：]\s*(.*)$/i;


/**
 * 接替行：`SUPERSEDE: #65`。
 *
 * 语义是用本派单顶替某一件事，不是新增一项。组内计数与放行以合并后的事项为准，补派因此能在不改变组成员数的前提下接替失败成员。
 */
export const SUPERSEDE_LINE = /^\s*(?:SUPERSEDE|接替)[:：]\s*(.*)$/i;


// 插入行：`INSERT: before #03` / `INSERT: after #G1 now`。
export const INSERT_LINE = /^\s*INSERT[:：]\s*(.*)$/i;


// 进行中处置行：`INSERT_MODE: halt | keep | drop`。
export const INSERT_MODE_LINE = /^\s*INSERT_MODE[:：]\s*(.*)$/i;


// 推翻说明行：`REVOKE: <被作废的规则>`。
export const REVOKE_LINE = /^\s*REVOKE[:：]\s*(.*)$/i;


/**
 * 批量追加的目标清单行：`TARGETS: #01, #02`。
 *
 * 只接受编号清单，不接受 `all` / 全部 / 通配：一条记录覆盖所有单的入口正是“广播”的成因。
 * 取值拆分与校验在 `AmendTargetRules`，这里只认行首标记。
 */
export const TARGETS_LINE = /^\s*(?:TARGETS|目标单|目标清单)[:：]\s*(.*)$/i;


// 批量追加的状态条件行：`STATUS: 未结束` / `已结束` / `全部`。
export const STATUS_LINE = /^\s*(?:STATUS|状态条件)[:：]\s*(.*)$/i;


// 批量追加的范围原话：`SCOPE: 后面所有设计单`。只留档与复核，不参与取数。
export const SCOPE_LINE = /^\s*(?:SCOPE|范围)[:：]\s*(.*)$/i;


// 每个目标的命中依据：`WHY: #01 标题“设计稿：顶栏布局”`。服务端做子串核对。
export const WHY_LINE = /^\s*(?:WHY|命中依据)[:：]\s*(.*)$/i;


// 重新运行意图：`RERUN: yes` / `no`。由模型读用户原话后作答，是“已结束的派单是否需要重新执行”
// 的唯一判据。服务端不按措辞推断：换一种说法同样能表达该意图，关键词表只会漏判。
export const RERUN_LINE = /^\s*(?:RERUN|重新运行)[:：]\s*(.*)$/i;


// 插入位置与锚点。`now` 表示建单后立即执行。
export interface InsertRef {
  where: "before" | "after";
  anchor: string;
  now: boolean;
}

export class TreeLinesService {
  private static instance: TreeLinesService | null = null;

  static of(): TreeLinesService {
    return (TreeLinesService.instance ??= new TreeLinesService());
  }

  /**
   * 解析 `INSERT:` 行内容。
   *
   * 只认 `before` / `after`（兼容中文“之前 / 之后”）。锚点写一个引用，由调用方换算成记录 id。
   * 无法识别的写法返回 `null`，由调用方拒绝。推测会导致新派单插到错误层级。
   */
  parseInsert(raw: string): InsertRef | null {
    const t = String(raw ?? "").trim();
    const m = /^(before|after|之前|之后)\s+(\S+)(?:\s+(now|立即))?$/i.exec(t);
    if (!m) return null;
    const word = String(m[1] ?? "").toLowerCase();
    return {
      where: word === "after" || word === "之后" ? "after" : "before",
      anchor: String(m[2] ?? "").trim(),
      now: Boolean(m[3]),
    };
  }

  // 解析 `INSERT_MODE:` 行内容；认不出时返回空串，由调用方按默认设置处理。
  parseInsertMode(raw: string): "halt" | "keep" | "drop" | "" {
    const t = String(raw ?? "").trim().toLowerCase();
    return t === "halt" || t === "keep" || t === "drop" ? t : "";
  }
}

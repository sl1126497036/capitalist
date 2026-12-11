/** 指令结构行：行首写派单字段（标题、验收、分组、追加目标）的行，不是给用户看的正文。
 *  展示层整行滤掉，判定层据此识别“模型仍在执行”；标记与监工动作语法一一对应，改语法时同步改这里。
 *  只认行首、全大写、紧跟冒号：正文里以这些词开头的英文句子更像正常内容，放宽大小写会误删整行。 */

// 长标记排在前面：`PARENT_REASON` 先于 `PARENT`、`INSERT_MODE` 先于 `INSERT`。
const HEADS = [
  "PARENT_REASON",
  "INSERT_MODE",
  "ACCEPTANCE",
  "SUPERSEDE",
  "TARGETS",
  "REVOKE",
  "INSERT",
  "ACTION",
  "PARENT",
  "STATUS",
  "SCOPE",
  "TITLE",
  "GROUP",
  "AFTER",
  "NEXT",
  "WHY",
  "ATT",
  "DO",
] as const;

// 标记后必须是冒号；`DOM:` 这类以标记开头的普通单词不会命中。
const LINE = new RegExp(`^[ \\t]*(?:${HEADS.join("|")})[ \\t]*[:：]`);

export class DirectiveLineRules {
  private static instance: DirectiveLineRules | null = null;

  static of(): DirectiveLineRules {
    return (DirectiveLineRules.instance ??= new DirectiveLineRules());
  }

  // 行首标记：逐字推送时用来判断行首是否还没定型。
  get heads(): readonly string[] {
    return HEADS;
  }

  // 整行是否为结构行；只看行首，不看行内。
  isStructuralLine(line: string): boolean {
    return LINE.test(String(line ?? ""));
  }

  // 文本里是否含结构行：任意一行命中即可。
  hasStructuralLine(text: string): boolean {
    return String(text ?? "").split(/\r?\n/).some((line) => this.isStructuralLine(line));
  }
}

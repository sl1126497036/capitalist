// 三种“要求重启”的句式。

// 本文件的阈值。调参只改本处。
const LIMITS = Object.freeze({
  // 首段的判定范围。之后的内容作为背景说明处理，不参与判断。
  headChars: 160,
});
const RESTART_FORMS: RegExp[] = [
  // 动宾：重启监工 / 重启 supervisor / 重启一下监工
  /重启\s*(?:一下\s*)?(?:监工|supervisor)/gi,
  // 主谓：监工需要重启（必须带情态词，否则是定语）
  /(?:监工|supervisor)\s*(?:进程)?\s*(?:需要|必须|务必|应该|应|要|得|需)\s*重启/gi,
  // 英文
  /restart(?:ing)?\s+(?:the\s+)?supervisor/gi,
];
// 否定词：命中位置之前紧邻这些词时，表示“不要重启”。长词在前，保持原匹配顺序。
const NEGATION_WORDS = ["无需", "不需要", "不用", "不必", "不要", "不该", "不能", "禁止", "勿", "别", "没有", "没", "不"];
const NEGATION_BEFORE = new RegExp(`(?:${NEGATION_WORDS.join("|")})\\s*$`);
/**
 * 指令环境的左界：句首、句读标点、空白或左括号；情态词与祈使副词也计入。
 * 末尾的 `$` 表示仅检查紧邻命中位置的一段：`before` 为空串，或以上述字符/词结尾。
 */
const IMPERATIVE_LEAD = ["，", ",", "。", "；", ";", "！", "!", "？", "?", "、", "：", ":", "（", "("];
const MODAL_WORDS = ["请", "需要", "必须", "务必", "应该", "应", "要", "得", "需", "立即", "马上", "立刻", "然后", "接着", "再"];
const IMPERATIVE_BEFORE = new RegExp(`(?:^|[\\s${IMPERATIVE_LEAD.join("")}]|${MODAL_WORDS.join("|")})$`);
// 定语后续：命中位置紧跟这些名词时，表示“重启监工的按钮”，而非要求重启。
const NOUN_AFTER_WORDS = ["的", "按钮", "文案", "蒙版", "提示", "图标", "遮罩", "流程", "逻辑", "机制", "事件", "记录", "状态", "入口"];
const NOUN_AFTER = new RegExp(`^\\s*(?:${NOUN_AFTER_WORDS.join("|")})`);

export class RestartIntentRules {
  private static instance: RestartIntentRules | null = null;

  static of(): RestartIntentRules {
    return (RestartIntentRules.instance ??= new RestartIntentRules());
  }

  // 是否是指令句里的重启要求：不在否定语境、处于指令环境、后面不接定语名词。
  isRestartInstruction(before: string, after: string): boolean {
    if (NEGATION_BEFORE.test(before)) return false;
    if (!IMPERATIVE_BEFORE.test(before)) return false;
    return !NOUN_AFTER.test(after);
  }

  // 派单是否属于“要求重启监工”的动作单。
  isRestartSupervisorDispatch(action: string): boolean {
    const head = String(action ?? "").split(/\r?\n/)[0] ?? "";
    const text = head.slice(0, LIMITS.headChars).trim();
    if (!text) return false;
    for (const re of RESTART_FORMS) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null = re.exec(text);
      while (m !== null) {
        const before = text.slice(0, m.index);
        const after = text.slice(m.index + m[0].length);
        if (this.isRestartInstruction(before, after)) return true;
        m = re.exec(text);
      }
    }
    return false;
  }
}

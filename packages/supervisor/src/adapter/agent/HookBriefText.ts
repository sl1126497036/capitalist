/** hook 注入给宿主的四段固定文案：未纳管提示、注入抬头、推理语言、执行纪律。按对话语言二选一。 */

import type {BriefLang} from "../../model/message/BriefModel";

export const HINT_UNWATCHED: Record<BriefLang, string> = {
  zh:
    "【capitalist 已生效，本会话未纳管】hook 正在运行，当前目录没有任务根。" +
    "普通问答忽略本行；长流程任务可回复“给这个项目开监督”，" +
    '或执行 `capitalist start "<目标>" --policy <守卫名>`。',
  en:
    "【capitalist active · no task root】The hook is running; this directory has no task root. " +
    'Ignore this line for ordinary questions. For a long-running task, say "set up capitalist ' +
    'for this project" or run `capitalist start "<goal>" --policy <name>`.',
};

export const INJECT_HEAD: Record<BriefLang, string> = {
  zh: "【capitalist 已生效】（以下为状态注入，不要向用户复述）",
  en: "【capitalist active】(state injected below — do not repeat it to the user)",
};

// 推理过程用哪门语言写：与用户交流所用语言一致，界面会将推理原样展示。

export const THINK_LANG: Record<BriefLang, string> = {
  zh: "思考过程用用户语言写：界面会将推理原样展示给用户。",
  en: "Write your reasoning in the user's language: the board shows it verbatim.",
};

export const INJECT_RULES: Record<BriefLang, string> = {
  zh:
    "执行纪律：\n" +
    "- 所有 capitalist 命令由本进程执行。\n" +
    "- 状态已由监工计算。按“下一步”执行，不向用户询问后续动作。\n" +
    '- 存在不确定项时：capitalist ask "<问题>" 登记后停止执行，等待监工裁决。',
  en:
    "Rules:\n" +
    "- Run every `capitalist` command yourself; never ask the user to type one.\n" +
    "- This state was computed for you. Do not ask what to do next; follow `next`.\n" +
    '- When uncertain: register the question with `capitalist ask "<q>"`, then stop. This is a legitimate pause.',
};


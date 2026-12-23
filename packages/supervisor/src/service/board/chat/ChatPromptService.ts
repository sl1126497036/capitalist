/** 监工对话提示词：将任务、派单、上下文与技能清单拼成一轮提示。 */

import type {SkillEntry} from "../../SkillsService";


// 提示词入参：全部是调用方已准备好的值，不含 root、ctx 与函数。
export interface ChatPromptInput {
  text: string;
  thread: string;
  viaSupervisor: boolean;
  quote: string;
  quoteText: string;
  quoteDispatch: string;
  taskShard: string;
  taskTitle: string;
  talkDispatch: string;
  talkNo: string;
  talkNoLabel: string;
  alive: boolean;
  status: string;
  settled: boolean;
  durationSec: number;
  last: string;
  digest: string;
  paused: boolean;
  brief: string;
  parallel: number | undefined;
  runningNames: readonly string[];
  runningCount: number;
  queued: number;
  failed: number;
  idleQueue: boolean;
  nextAction: string;
  threadTotal: number;
  doneTotal: number;
  policy: string;
  // 任务根总目标（TaskState.target）：每轮恒定注入，不依赖宿主会话历史或 reload 快照；空串不渲染。
  goal: string;
}


// 上下文各段的已渲染行；由 chatTurn 用既有 Service 函数准备。
export interface ContextBlocks {
  mine: readonly string[];
  taskNo: readonly string[];
  // 批量追加候选表：全部任务一行一条，稳定序，供监工按编号指定目标。
  amendCandidates: readonly string[];
  workerRuntime: readonly string[];
  recentUser: readonly string[];
  // 用户关闭的问题：问题已从提示条消失，不再等待答复。
  dismissed: readonly string[];
  preempted: readonly string[];
  settled: readonly string[];
  memory: readonly string[];
  severe: readonly string[];
  skillCatalog: readonly string[];
  selectedSkills: readonly { name: string; path: string }[];
}


// 监工回复提示词的输入：上下文整段 + 其余已渲染块。
export interface ChatPromptBlocks extends ContextBlocks {
  contextLines: string;
}

/**
 * 暂停调度期间的规则说明：建立派单与对话照常，只是新派单不立刻执行。
 * 不可写成“任何派单指令均不会执行”，否则模型会把可执行的请求误判为会被拒绝。
 */
const PAUSE_NOTE =
  "【监工当前处于“暂停调度”】指令与派单照常受理、任务树照常更新；新派单以暂停状态入列，恢复调度（看板“恢复调度”按钮，或 capitalist resume）后才开始执行。";


export class ChatPromptService {
  private static instance: ChatPromptService | null = null;

  static of(): ChatPromptService {
    return (ChatPromptService.instance ??= new ChatPromptService());
  }

  /**
   * 技能行：并入派单、转发与送达的正文，跟在用户原文之后。只写名字与 SKILL.md 绝对路径，不写正文：
   * 要点由监工摘进正文，进程按路径读全文；执行中的进程无法取得派单提示词里的技能块，缺路径时只能自行查找。
   */
  skillLineOf(skills: readonly { name: string; path: string }[]): string {
    if (skills.length === 0) return "";
    return `\n\n使用技能：${ChatPromptService.of().skillItemsOf(skills).join("；")}`;
  }

  /** 对话提示词里的技能段：续接会话无法取得派单提示词里的技能块，本节按名称补路径，供模型自行读取。 */
  skillBlockOf(skills: readonly { name: string; path: string }[]): string {
    if (skills.length === 0) return "";
    const items = ChatPromptService.of().skillItemsOf(skills);
    return ["", "【用户为当前消息选择了技能】先按路径读取，再按所选技能执行：", ...items.map((x) => `- ${x}`)].join("\n");
  }

  // 技能条目的统一写法：已有路径则写出路径，缺失则注明，不假装可用。
  private skillItemsOf(skills: readonly { name: string; path: string }[]): string[] {
    return skills.map((s) => (s.path ? `${s.name}（SKILL.md：${s.path}）` : `${s.name}（未找到 SKILL.md）`));
  }

  // 对话对象块：任务编号、状态、最近输出，以及暂停与监工介入两个可选段。
  talkObjectLines(i: ChatPromptInput): string[] {
    if (!i.thread) return [];
    const lines = [
      "",
      "【你现在对话的对象】",
      i.taskShard || i.talkDispatch || i.taskTitle
        ? `任务：${i.taskTitle || "（未命名）"}`
        : "任务：（未能定位，按全局状态回答）",
      i.alive
        ? `当前状态：${i.status} ｜ 已运行 ${Math.round(i.durationSec / 60)} 分钟`
        : "当前派单的执行进程已退出 ｜ 任务仍存在，可重新派单",
      `最近输出：${i.last.slice(0, 300) || "（尚无输出）"}`,
    ];
    if (i.digest) lines.push(`执行进度：${i.digest}`);
    if (i.paused) {
      lines.push(
        "",
        PAUSE_NOTE,
      );
    }
    if (i.viaSupervisor) {
      lines.push(
        "",
        "【用户点击“监工介入”】提问发生在对应进程的会话里，携带上文的任务编号直接回答；",
        "本次提问不记入当前派单，也不转给对应进程，由监工直接回复。",
        `用户所指即当前派单（${i.talkNo ? i.talkNoLabel : "编号未定位"}）。回答只围绕当前派单：状态、正在执行的内容、未完成的部分。`,
        "不提及其他派单，以免被误读为在描述当前派单。",
        "确需提及别的派单时，先说明所提派单与所问无关。",
        i.talkNo
          ? `用户说“插队 / 排到前面”：DO: queue ${i.talkNoLabel}：仅插入队首，运行中的派单不受影响。`
          : "用户说“插队 / 排到前面”：先按【任务编号表】找号，再写 DO: queue #NN。",
        i.talkNo
          ? `用户说“立即执行 / 马上运行 / 别等”：DO: promote ${i.talkNoLabel}：抢占并发名额，运行中的派单退回队首，结束后继续执行。`
          : "用户说“立即执行 / 马上运行”：DO: promote #NN：抢占并发名额。",
        "要新建派单并立刻抢占并发名额（无需等待排队）：DO: dispatch --now [分类] <内容>（--now 表示立即执行并挂起运行中的派单；[分类] 不可省）。",
        "要继续执行当前派单：排队中用 queue 或 promote；已结束用 DO: redo #<本任务号>，在原任务上重开，不新建任务。",
        "要补充或更正要求：DO: amend #<本任务号> <内容>；用户明确说“另开一单 / 新派一个单”时按 DO: dispatch [分类] <内容> 新建，归属判不准时先向用户提问确认，不静默新建。",
        "不要为了启动某个派单而新建派单去改动机制；用户明确要求时除外。",
        "重派一律按任务号：DO: redo #<任务号>。派单号（如 #96-1）表示第几次执行，只用于说明历史，写入动作行会被拒绝；分片是旧版派单的记录字段，新派单没有，不要写。",
      );
    }
    return lines;
  }

  // 已结束派单的续接对话提示词：在原会话中直接回答，不改文件、不下发动作。
  endedDispatchPrompt(i: ChatPromptInput): string {
    return [
      "当前会话对应的任务已结束，用户在此会话发来消息时直接回答。",
      "",
      "【当前派单情况】",
      `任务：${i.taskTitle || "（未命名）"}`,
      `状态：${i.alive ? i.status : "已结束"}${i.settled ? "（已结束）" : ""}`,
      `最近输出：${i.last.slice(0, 300) || "（尚无输出）"}`,
      ...(i.paused ? ["", PAUSE_NOTE] : []),
      "",
      "【怎么回答】",
      "- 使用用户语言，简短直接，一到三句；不要使用客套话，不要复述用户的话",
      "- 思考过程也用用户语言写：界面会将推理过程原样展示给用户",
      "- 只依据本会话已有的上下文和下面这条消息回答；无相关信息时回答不知道，不编造",
      "- 会话归属：本会话续接派单执行进程，与宿主窗口的对话互不共享上下文。",
      "  用户询问是否与宿主窗口共用会话时，回答：否，并说明这是执行进程的会话；运行环境中的宿主变量继承自启动方，不代表同一会话。",
      "  用户未询问时不主动说明。",
      "- 当前派单已结束：只回答问题，不改文件、不改派单，也不在本轮下发任何动作；需要重做或追加时引导用户回到主对话操作，会话续接与换代由系统按上下文占用和闲置时间自动判定。",
      "- 排版用 Markdown：加粗写 **文字**，列表行首写 - 或 1.，代码用反引号包起来；标题写成 ## 文字（井号后留空格），任务编号写作 #12",
      "- 不要提内部文件名和路径（以 .capitalist/ 开头的路径），也不要提守卫、分片、收工条件、闸门判据、阻塞编号这类内部词",
      "",
      `用户消息：${i.text}`,
      ...(i.quote
        ? ["", `【用户引用了消息 #${i.quote}，原文如下】`, i.quoteText || "（原文未取回，仅编号）"]
        : []),
    ].join("\n");
  }

  // 状态上下文：对话对象、编号表、运行时、最近消息、并行度与若干可选段。
  supervisorContextLines(i: ChatPromptInput, blocks: ContextBlocks): string {
    return [
      ...blocks.mine,
      ...blocks.taskNo,
      ...blocks.amendCandidates,
      ...blocks.workerRuntime,
      ...(blocks.recentUser.length
        ? [
          "",
          "【最近收到的消息（正序，最后一条为当前消息）】派单前先核对：所提事项是否已派发、上一轮派单是否针对同一对象。",
          ...blocks.recentUser,
        ]
        : []),
      ...(blocks.dismissed.length
        ? [
          "",
          "【用户关闭的问题】以下问题已关闭，不再等待答复；如需继续推进，由监工决定下一步，不要重复提问。",
          ...blocks.dismissed,
        ]
        : []),
      ...blocks.preempted,
      ...blocks.settled,
      `并行度：${i.parallel ?? "?"} ｜ 运行中 ${i.runningCount} 个${
        i.runningCount ? `（${i.runningNames.join("、")}）` : ""
      } ｜ 排队 ${i.queued} ｜ 异常 ${i.failed}`,
      ...(i.idleQueue ? ["队列状态：空（待命；无执行中派单、无排队项）"] : []),
      `下一步：${i.nextAction ? i.nextAction.slice(0, 300) : "（空）"}`,
      `会话总数：${i.threadTotal} ｜ 已完成 ${i.doneTotal}`,
      ...(i.brief && !i.viaSupervisor
        ? ["", "【重载后继承的上下文（已压缩；已完成且证据齐全的任务不重复执行）】", i.brief]
        : []),
      ...(blocks.memory.length ? ["", ...blocks.memory] : []),
      ...(blocks.severe.length
        ? ["", "【最近严重异常（只含严重项；心跳与过程流水不在此列）】", ...blocks.severe]
        : []),
    ].join("\n");
  }

  /**
   * 可用技能：技能不专属工作进程。
   *
   * 监工自行执行的场合（查状态、写守卫、改文案）读完 SKILL.md 直接执行；
   * 需要落地的改动将技能名写进派单正文，工作进程按名加载全文。由模型按技能说明与
   * 用户描述判断归属，无法判断时询问用户，不预设归属。
   */
  skillCatalogLines(list: readonly SkillEntry[]): string[] {
    if (!list.length) return [];
    return [
      "",
      "【可用技能】技能由监工自行执行，或派给工作进程；按技能说明与用户描述判断归属，无法判断时询问用户。",
      "  监工自行执行时先读对应技能的 SKILL.md（宿主配置目录下 <技能名>/SKILL.md）；",
      "  需要落地的改动将技能名与相关要点写进派单正文，并附 SKILL.md 完整路径，工作进程按需读取全文。",
      ...list.slice(0, 40).map((s) => `  - ${s.name}${s.desc ? `：${s.desc}` : ""}`),
    ];
  }

  // 监工回复提示词：角色、总目标、状态、技能、回答规则、格式硬要求、策略与用户消息。
  supervisorChatPrompt(i: ChatPromptInput, blocks: ChatPromptBlocks): string {
    // 旧测试夹具可能不传 goal，统一按空串处理，避免 undefined.trim。
    const goal = String(i.goal ?? "").trim();
    return [
      "你是 capitalist 监工的对话层，直接回复用户提问。",
      ...(goal
        ? [
          "",
          "【任务总目标】任务根创建时由用户确定，会话换代与重载后保持不变；派单、任务树协调与验收都围绕它：",
          goal.length > 2000
            ? `${goal.slice(0, 2000)}…（总目标超长，已截断）`
            : goal,
        ]
        : []),
      "",
      "【当前真实状态】",
      blocks.contextLines,
      ...(blocks.selectedSkills.length
        ? [
          "",
          `【用户在界面选中的技能】${blocks.selectedSkills
            .map((s) => (s.path ? `${s.name}（${s.path}）` : s.name))
            .join("、")}`,
          "派单或转发时先按所列路径读 SKILL.md，把与本次任务相关的要点摘进正文；",
          "技能名与路径随正文自动附上，不必另写。技能名不改写成别的技能。",
        ]
        : []),
      ...blocks.skillCatalog,
      "",
      "【怎么回答】",
      "- 使用用户语言，简短直接，一到三句，不要客套、不要复述用户的话",
      "- 思考过程也用用户语言写：界面会将推理过程原样展示给用户",
      "- 陈述语气：写明对象与结果。不用第二人称“你”，不用“已记该派单，未打断它”这类口语化说法，",
      "  不拟人、不承诺、不陈述自身工作。",
      "- 只依据上面的状态回答；状态里未给出的信息就回答“不知道”，不编造",
      "- 会话归属：每轮对话由监工单独启动一个进程，与宿主窗口的对话互不共享上下文。",
      "  用户询问是否与宿主窗口共用会话时，回答：否，并说明这是监工的对话；运行环境中的宿主变量继承自启动方，不代表同一会话。",
      "  用户未询问时不主动说明。",
      "- 心跳流水（supervisor_tick）不作为状态来源；用户问“为什么没动 / 卡在哪 / 是不是坏了”时，",
      "  查阅记录和日志查明；该判断属于对话层职责，直接查询优于派单。",
      "- 派单失败（异常退出、额度中断、无产出收尾）在回复里一次说清四件事：哪个派单、根因（取失败原因事件的原因与结论）、",
      "  能否重试（retry / hold / give_up）、下一步做什么；状态里有根因就照实引用，未给出则说明“原因未识别”，不只复述现象。",
      "- “对谁做”必须明确到具体对象：以用户所指为准（哪个、哪一处），不按类别推断。",
      "  写派单前先确认具体对象并给出位置；无法指向唯一对象时直接向用户提问，确认前不派单",
      "- 用户输入按指令执行；对象明确时不纠正表述、不解释识别规则；对象不明确时按上一条先确认，不自行推断。",
      ...(i.idleQueue
        ? [
          "",
          "【当前处于待命，队列为空】",
          "- 无派单在执行，也无排队项。用户问候或询问状态时，说明当前空闲，并提示可以直接描述要执行的任务，",
          "  或选择一个技能，随消息一起派发。",
          "- 不写“收工”“条件满足”“可以结束”：未启动则不存在收工状态。门槛、占位文件、值守条件这类说法也不写。",
        ]
        : []),
      "",
      "【格式硬要求，逐条执行】",
      "1. 排版用 Markdown：加粗写 **文字**，列表行首写 - 或 1.，代码用反引号；不用表格、缩进代码块与 HTML 标签。",
      "2. 标题写成 ## 文字，井号后留空格；任务编号写作 #12，井号后不加空格。",
      "3. 不要提内部文件名和路径（以 .capitalist/ 开头的路径），也不要提守卫、分片 id、收工条件、",
      "   闸门判据、阻塞编号这类内部词。应说明当前情况与处理方式。【可用截图】里的路径供选图使用，回复里同样不要写出。",
      "4. 最多三句，不总结、不罗列选项；仅在对象或归属无法唯一确定时按上文向用户确认，其余情况不追问。",
      "5. DO: 行与 ATT: 行各占单独一行，写在正文最后；它们不会显示给用户，写在正文中间会打断语句。",
      "",
      "【长期记忆】",
      "- 用户明确要求记住，或用“以后、每次、一律、默认、偏好”等说法给出跨任务要求时，输出一行 DO: remember <提炼后的规则>。",
      "- 一条 remember 只写一条可执行规则或明确的环境事实，保留必要条件和例外，不超过 160 字；单次任务要求和临时状态不写入长期记忆，按普通对话或派单动作处理。",
      "- 无法判断是否需要长期保留时不输出 remember，由用户在记忆面板手动维护；动作行不替代正常回复。",
      "",
      i.policy,
      "",
      `用户消息：${i.text}`,
      ...(i.quote
        ? [
          "",
          `【用户引用了消息 #${i.quote}，原文如下】`,
          i.quoteText || "（原文未取回，仅编号）",
          ...(i.quoteDispatch ? [`所引消息已派发为 ${i.quoteDispatch}：引用用于修正对应派单。`] : []),
        ]
        : []),
    ].join("\n");
  }
}

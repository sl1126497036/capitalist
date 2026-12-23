/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 聊天提示词函数的单测：入参全是普通对象，不启看板、不建临时任务根、不 mock 模型。
 *
 * 断言分三层：边界与段序（字面量直测）、逐字一致（对改造前生成的 golden）、
 * 拆分约束（行数上限与纯函数源码断言）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ChatPromptService} = require("../dist/service/board/chat/ChatPromptService.js");
const GOLDEN = JSON.parse(readFileSync(join(__dirname, "fixtures", "chat-prompt.golden.json"), "utf8"));

/** 可选段全开的入参；与生成 golden 时的固定值一一对应。 */
function inputOn() {
  return {
    text: "TEXT",
    thread: "12-1",
    viaSupervisor: true,
    quote: "s3",
    quoteText: "QUOTED",
    quoteDispatch: "#42",
    taskShard: "12",
    taskTitle: "TITLE",
    talkDispatch: "d1",
    talkNo: "12",
    talkNoLabel: "#12",
    alive: true,
    status: "running",
    settled: false,
    durationSec: 120,
    last: "LAST",
    digest: "DIGEST",
    paused: true,
    brief: "BRIEF",
    parallel: 3,
    runningNames: ["#12 T1 - w1"],
    runningCount: 1,
    queued: 1,
    failed: 0,
    idleQueue: false,
    nextAction: "NEXT",
    threadTotal: 2,
    doneTotal: 1,
    policy: "POLICY",
  };
}

/** 可选段全关、无线程的入参。 */
function inputOff() {
  return {
    text: "TEXT2",
    thread: "",
    viaSupervisor: false,
    quote: "",
    quoteText: "",
    quoteDispatch: "",
    taskShard: "",
    taskTitle: "",
    talkDispatch: "",
    talkNo: "",
    talkNoLabel: "",
    alive: false,
    status: "",
    settled: false,
    durationSec: 0,
    last: "",
    digest: "",
    paused: false,
    brief: "",
    parallel: 0,
    runningNames: [],
    runningCount: 0,
    queued: 0,
    failed: 0,
    idleQueue: true,
    nextAction: "",
    threadTotal: 0,
    doneTotal: 0,
    policy: "POLICY",
  };
}

/** 监工介入但任务编号未定位：覆盖 mine 的两个回退文案。 */
function inputVia() {
  return {
    text: "TEXT3",
    thread: "t9",
    viaSupervisor: true,
    quote: "",
    quoteText: "",
    quoteDispatch: "",
    taskShard: "",
    taskTitle: "",
    talkDispatch: "",
    talkNo: "",
    talkNoLabel: "",
    alive: false,
    status: "",
    settled: false,
    durationSec: 0,
    last: "",
    digest: "",
    paused: false,
    brief: "",
    parallel: 2,
    runningNames: [],
    runningCount: 0,
    queued: 0,
    failed: 0,
    idleQueue: true,
    nextAction: "",
    threadTotal: 0,
    doneTotal: 0,
    policy: "POLICY",
  };
}

const SKILL_LIST_ON = [
  {name: "alpha", desc: "第一"},
  {name: "beta", desc: ""},
];

function blocksOn(i) {
  return {
    mine: ChatPromptService.of().talkObjectLines(i),
    taskNo: ["TASKNO"],
    amendCandidates: ["AMENDCAND"],
    workerRuntime: ["WORKERRUNTIME"],
    recentUser: ["RECENTUSER"],
    dismissed: [],
    preempted: ["PREEMPTED"],
    settled: ["SETTLED"],
    memory: ["MEMORY"],
    severe: ["SEVERE"],
    skillCatalog: ChatPromptService.of().skillCatalogLines(SKILL_LIST_ON),
    selectedSkills: [
      {name: "alpha", path: "SKILLPATH"},
      {name: "beta", path: "SKILLPATH"},
    ],
  };
}

function blocksOff(i) {
  return {
    mine: ChatPromptService.of().talkObjectLines(i),
    taskNo: ["TASKNO"],
    amendCandidates: ["AMENDCAND"],
    workerRuntime: ["WORKERRUNTIME"],
    recentUser: [],
    dismissed: [],
    preempted: ["PREEMPTED"],
    settled: ["SETTLED"],
    memory: ["MEMORY"],
    severe: ["SEVERE"],
    skillCatalog: [],
    selectedSkills: [],
  };
}

function blocksVia(i) {
  return {
    mine: ChatPromptService.of().talkObjectLines(i),
    taskNo: ["TASKNO"],
    amendCandidates: ["AMENDCAND"],
    workerRuntime: ["WORKERRUNTIME"],
    recentUser: [],
    dismissed: [],
    preempted: ["PREEMPTED"],
    settled: ["SETTLED"],
    memory: ["MEMORY"],
    severe: ["SEVERE"],
    skillCatalog: ChatPromptService.of().skillCatalogLines([{name: "solo", desc: ""}]),
    selectedSkills: [{name: "solo", path: "SKILLPATH"}],
  };
}

test("skillLineOf：无技能为空串，带名字与 SKILL.md 绝对路径", () => {
  assert.equal(ChatPromptService.of().skillLineOf([]), "");
  assert.equal(
    ChatPromptService.of().skillLineOf([{name: "review", path: "/s/review/SKILL.md"}]),
    "\n\n使用技能：review（SKILL.md：/s/review/SKILL.md）",
  );
  assert.equal(
    ChatPromptService.of().skillLineOf([
      {name: "review", path: "/s/review/SKILL.md"},
      {name: "gone", path: ""},
    ]),
    "\n\n使用技能：review（SKILL.md：/s/review/SKILL.md）；gone（未找到 SKILL.md）",
  );
});

test("talkObjectLines：无会话直接返回空数组", () => {
  assert.deepEqual(ChatPromptService.of().talkObjectLines(inputOff()), []);
});

test("talkObjectLines：未定位、已退出与运行中三种状态", () => {
  const i = {
    ...inputOn(),
    thread: "t",
    viaSupervisor: false,
    paused: false,
    taskShard: "",
    talkDispatch: "",
    taskTitle: ""
  };
  assert.ok(ChatPromptService.of().talkObjectLines(i).includes("任务：（未能定位，按全局状态回答）"));

  const dead = {...i, alive: false, taskTitle: "T"};
  assert.ok(ChatPromptService.of().talkObjectLines(dead).includes("当前派单的执行进程已退出 ｜ 任务仍存在，可重新派单"));

  const live = {...i, taskTitle: "T", durationSec: 120};
  assert.ok(ChatPromptService.of().talkObjectLines(live).includes("当前状态：running ｜ 已运行 2 分钟"));
});

test("talkObjectLines：执行进度、暂停段与监工介入段都按开关出现", () => {
  const bare = {...inputOn(), viaSupervisor: false, paused: false, digest: ""};
  const lines = ChatPromptService.of().talkObjectLines(bare);
  assert.ok(!lines.some((l) => l.startsWith("执行进度：")));
  assert.ok(!lines.some((l) => l.includes("【监工当前处于“暂停调度”】")));
  assert.ok(!lines.some((l) => l.includes("【用户点击“监工介入”】")));
  assert.ok(!lines.includes("DO: queue #12：仅插入队首，运行中的派单不受影响。"));

  const full = ChatPromptService.of().talkObjectLines(inputOn());
  assert.ok(full.includes("执行进度：DIGEST"));
  assert.ok(full.includes("【监工当前处于“暂停调度”】指令与派单照常受理、任务树照常更新；新派单以暂停状态入列，恢复调度（看板“恢复调度”按钮，或 capitalist resume）后才开始执行。"));
  assert.ok(full.includes("【用户点击“监工介入”】提问发生在对应进程的会话里，携带上文的任务编号直接回答；"));
  assert.ok(full.includes("用户说“插队 / 排到前面”：DO: queue #12：仅插入队首，运行中的派单不受影响。"));
  assert.ok(full.includes("用户说“立即执行 / 马上运行 / 别等”：DO: promote #12：抢占并发名额，运行中的派单退回队首，结束后继续执行。"));
});

test("supervisorChatPrompt：总目标非空时恒定注入且位于当前状态之前，缺失时不渲染", () => {
  const i = {...inputOff(), goal: "交付监工多会话上下文设计与改造"};
  const text = ChatPromptService.of().supervisorChatPrompt(i, blocksOff(i));
  assert.ok(text.includes("【任务总目标】"), "有总目标时应渲染目标块");
  assert.ok(text.includes("交付监工多会话上下文设计与改造"), "目标原文应进入提示词");
  assert.ok(
    text.indexOf("【任务总目标】") < text.indexOf("【当前真实状态】"),
    "总目标应排在当前状态块之前，先交代 why",
  );

  const blank = ChatPromptService.of().supervisorChatPrompt({...inputOff(), goal: "   "}, blocksOff(inputOff()));
  assert.ok(!blank.includes("【任务总目标】"), "纯空白目标不渲染标题");

  // 旧夹具不带 goal 字段时按空串处理、不抛错；chat-prompt.golden 逐字快照也依赖这一点。
  const legacy = ChatPromptService.of().supervisorChatPrompt(inputOff(), blocksOff(inputOff()));
  assert.ok(!legacy.includes("【任务总目标】"));
});

test("endedDispatchPrompt：结束态不带暂停段与引用段，settled 时状态行带标记", () => {
  const i = {...inputOn(), paused: false, quote: "", quoteText: "", settled: false, viaSupervisor: false};
  const text = ChatPromptService.of().endedDispatchPrompt(i);
  assert.ok(text.startsWith("当前会话对应的任务已结束"));
  assert.ok(!text.includes("【监工当前处于“暂停调度”】"));
  assert.ok(!text.includes("【用户引用了消息"));
  assert.ok(text.includes("状态：running\n"));

  const settled = ChatPromptService.of().endedDispatchPrompt({...i, settled: true});
  assert.ok(settled.includes("状态：running（已结束）"));

  const paused = ChatPromptService.of().endedDispatchPrompt({...inputOn(), quote: ""});
  assert.ok(paused.includes("【监工当前处于“暂停调度”】"));
});

test("supervisorContextLines：各段顺序按既有约定", () => {
  const i = inputOn();
  const text = ChatPromptService.of().supervisorContextLines(i, blocksOn(i));
  const order = [
    "【你现在对话的对象】",
    "TASKNO",
    "WORKERRUNTIME",
    "【最近收到的消息（正序，最后一条为当前消息）】",
    "RECENTUSER",
    "PREEMPTED",
    "SETTLED",
    "并行度：",
    "下一步：",
    "会话总数：",
    "MEMORY",
    "【最近严重异常",
    "SEVERE",
  ];
  let at = -1;
  for (const marker of order) {
    const next = text.indexOf(marker);
    assert.ok(next > at, `${marker} 的顺序不对`);
    at = next;
  }
});

test("supervisorContextLines：关闭的问题单独成段，排在最近消息之后", () => {
  const i = inputOn();
  const blocks = {...blocksOn(i), dismissed: ["- 问S0-Q-1 已由用户关闭，不再提醒"]};
  const text = ChatPromptService.of().supervisorContextLines(i, blocks);
  assert.ok(text.includes("【用户关闭的问题】以下问题已关闭，不再等待答复"));
  assert.ok(text.includes("- 问S0-Q-1 已由用户关闭，不再提醒"));
  assert.ok(text.indexOf("RECENTUSER") < text.indexOf("【用户关闭的问题】"));
  assert.ok(text.indexOf("【用户关闭的问题】") < text.indexOf("PREEMPTED"));
});

test("supervisorContextLines：brief 在监工介入时不出现，空下一步写作（空）", () => {
  const i = inputOn();
  assert.ok(!ChatPromptService.of().supervisorContextLines(i, blocksOn(i)).includes("【重载后继承的上下文"));
  const plain = {...i, viaSupervisor: false, nextAction: ""};
  const text = ChatPromptService.of().supervisorContextLines(plain, blocksOn(plain));
  assert.ok(text.includes("【重载后继承的上下文"));
  assert.ok(text.includes("下一步：（空）"));
});

test("skillCatalogLines：空列表返回空数组，无 desc 不加冒号，最多 40 条", () => {
  assert.deepEqual(ChatPromptService.of().skillCatalogLines([]), []);
  const one = ChatPromptService.of().skillCatalogLines([{name: "solo", desc: ""}]);
  assert.ok(one.includes("  - solo"));
  assert.ok(!one.some((l) => l.includes("solo：")));
  const many = ChatPromptService.of().skillCatalogLines(Array.from({length: 45}, (_, k) => ({
    name: `s${k}`,
    desc: ""
  })));
  assert.equal(many.filter((l) => l.startsWith("  - ")).length, 40);
});

test("supervisorChatPrompt：段序与引用段", () => {
  const i = inputOn();
  const blocks = blocksOn(i);
  const text = ChatPromptService.of().supervisorChatPrompt(i, {
    ...blocks,
    contextLines: ChatPromptService.of().supervisorContextLines(i, blocks)
  });
  const order = [
    "你是 capitalist 监工的对话层",
    "【当前真实状态】",
    "【用户在界面选中的技能】alpha（SKILLPATH）、beta（SKILLPATH）",
    "【可用技能】",
    "【怎么回答】",
    "【格式硬要求，逐条执行】",
    "POLICY",
    "用户消息：TEXT",
    "【用户引用了消息 #s3，原文如下】",
  ];
  let at = -1;
  for (const marker of order) {
    const next = text.indexOf(marker);
    assert.ok(next > at, `${marker} 的顺序不对`);
    at = next;
  }
  assert.ok(text.includes("QUOTED\n所引消息已派发为 #42：引用用于修正对应派单。"));

  const noQuote = ChatPromptService.of().supervisorChatPrompt({...i, quote: "", quoteText: "", quoteDispatch: ""}, {
    ...blocks,
    contextLines: ChatPromptService.of().supervisorContextLines(i, blocks)
  });
  assert.ok(!noQuote.includes("【用户引用了消息"));
});

test("逐字一致：三套入参下六段输出与改造前的 golden 完全相同", () => {
  for (const [name, makeInput, makeBlocks, skillEntries] of [
    ["on", inputOn, blocksOn, [
      {name: "alpha", path: "/p/alpha/SKILL.md"},
      {name: "beta", path: "/p/beta/SKILL.md"},
    ]],
    ["off", inputOff, blocksOff, []],
    ["via", inputVia, blocksVia, [{name: "solo", path: "/p/solo/SKILL.md"}]],
  ]) {
    const golden = GOLDEN[name];
    const i = makeInput();
    const blocks = makeBlocks(i);
    assert.equal(ChatPromptService.of().skillLineOf(skillEntries), golden.skillLine, `${name} skillLine`);
    assert.deepEqual(ChatPromptService.of().talkObjectLines(i), golden.mine, `${name} mine`);
    assert.equal(ChatPromptService.of().endedDispatchPrompt(i), golden.ended, `${name} ended`);
    assert.equal(ChatPromptService.of().supervisorContextLines(i, blocks), golden.context, `${name} context`);
    assert.deepEqual(blocks.skillCatalog, golden.catalog, `${name} catalog`);
    assert.equal(
      ChatPromptService.of().supervisorChatPrompt(i, {
        ...blocks,
        contextLines: ChatPromptService.of().supervisorContextLines(i, blocks)
      }),
      golden.prompt,
      `${name} prompt`,
    );
  }
});

test("行数：ChatApi.ts 不超过 660，ChatPromptService.ts 不超过 800", () => {
  const chat = readFileSync(join(PKG, "src/api/board/routes/ChatApi.ts"), "utf8").split("\n").length;
  const prompt = readFileSync(join(PKG, "src/service/board/chat/ChatPromptService.ts"), "utf8").split("\n").length;
  assert.ok(chat <= 660, `ChatApi.ts ${chat} 行，超过 660`);
  assert.ok(prompt <= 800, `ChatPromptService.ts ${prompt} 行，超过 800`);
});

test("纯度：ChatPromptService.ts 只有 import type，且不含运行期符号", () => {
  const file = join(PKG, "src/service/board/chat/ChatPromptService.ts");
  const src = readFileSync(file, "utf8");
  for (const line of src.split("\n")) {
    if (!line.startsWith("import ")) continue;
    assert.ok(line.startsWith("import type "), `出现值导入：${line}`);
  }
  for (const word of ["readFileSync", "statSync", "existsSync", "execSync", "process.", "Date.now", "Math.random", "setInterval", "fetch("]) {
    assert.ok(!src.includes(word), `ChatPromptService.ts 出现运行期符号：${word}`);
  }
});

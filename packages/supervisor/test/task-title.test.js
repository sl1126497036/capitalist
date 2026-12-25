/**
 * 任务标题中文化：派单的每个分片都必须能拿到中文名，两张映射表必须同键。
 *
 * 本测试固定以下两项容易退化的约束：
 *
 * 1. 不应出现英文代号。分片 id（`ux-chat`）是内部编号，左栏、会话头部、消息署名只显示
 *    中文名。新增分片却忘记写入映射表时，此处会报错，派单中的 `title` 为中文，
 *    若遇旧派单（无 title 字段），便只剩映射表一条路径。
 * 2. 映射表只允许一份。前端 `web/src/lib/taskTitle.js` 直接从服务端
 *    `src/domain/dispatch/DispatchTitleRules.ts` 导入（与 `lib/fmt.js` 引 `context/TermsService.ts` 同一条路径），
 *    一旦有人在 web 侧重新复制一份映射表，键便会在下次改表时漂移，前端在某个分片上退回“未命名任务”。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync, mkdtempSync, rmSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve, dirname} = require("node:path");

const PKG = resolve(__dirname, "..");
const {LIMITS, SHARD_TITLES, DispatchTitleRules} = require("../dist/domain/dispatch/DispatchTitleRules.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const CJK = /[\u4e00-\u9fa5]/;
const WEB_TABLE = join(PKG, "web/src/lib/taskTitle.js");

test("分片中文短名表：每一项都有汉字，且不超过 10 个字", () => {
  for (const [id, title] of Object.entries(SHARD_TITLES)) {
    assert.ok(CJK.test(title), `${id} 的中文名里没有汉字：${title}`);
    assert.ok(title.length <= 10, `${id} 的中文名超过 10 个字：${title}`);
  }
});

test("前端只有一份分片映射表，且取自服务端", () => {
  const src = readFileSync(WEB_TABLE, "utf8");
  /*
   * 原先此处比对两张表是否同键同名。前端改为直接引用服务端模块后，第二份表已不存在，
   * 比对失去对象；判据随之升级为“不得再有第二份”：只要有人在 web 侧重新复制一份映射表，
   * 即使内容当时正确，也会在下次改表时静默漂移，该断言会立即拦截。
   */
  const copied = /export\s+const\s+SHARD_TITLES\s*=\s*Object\.freeze\(\{/.test(src);
  assert.strictEqual(copied, false, "web/src/lib/taskTitle.js 里又出现了独立的 SHARD_TITLES，请改为从服务端导入");

  /*
   * 前端只导入规则类一个符号：分片映射、摘要、取值顺序都经它取得。
   * 一旦有人在 web 侧重新导入映射表或另写一份表，该断言会立即拦截。
   */
  const imported = src.match(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/);
  assert.ok(imported, "web/src/lib/taskTitle.js 未从服务端导入标题规则");
  assert.match(imported[1], /\bDispatchTitleRules\b/, `导入的符号不是标题规则类：${imported[1]}`);
  assert.match(imported[2], /domain\/dispatch\/DispatchTitleRules(\.ts)?$/, `导入来源不是服务端的标题规则模块：${imported[2]}`);

  /* 路径写错不会在 node 侧报错，只会在前端打包时才暴露；此处直接在文件系统上验证。 */
  const abs = resolve(dirname(WEB_TABLE), imported[2]);
  assert.ok(existsSync(abs), `导入路径不存在：${abs}`);

  /* 目标文件必须导出该类，否则前端取得 undefined，标题整体失效。 */
  const target = readFileSync(abs, "utf8");
  assert.match(target, /export\s+class\s+DispatchTitleRules\b/, `${abs} 未导出 DispatchTitleRules`);
  assert.match(target, /export\s+const\s+SHARD_TITLES\b/, `${abs} 未导出 SHARD_TITLES`);
});

test("前端摘要算法取自服务端，不在 web 侧另写一份", () => {
  const src = readFileSync(WEB_TABLE, "utf8");
  /*
   * 前端曾复制过一整份 `summarizeTitle` / `cjkCount` / `shardTitle`。服务端后来修复
   * “删数字”的缺陷（`校验第 1 张单` → `校验第张单`），前端副本未同步更新，同一个任务
   * 在左栏与看板显示成两个标题。判据因此是双向的：必须导入服务端实现，且不得自带
   * 摘要所需的汉字正则。本地复写无论怎么写都绕不开最后一项。
   */
  const imported = src.match(/import\s*\{[^}]*\bDispatchTitleRules\b[^}]*\}\s*from\s*"([^"]+)"/);
  assert.ok(imported, "web/src/lib/taskTitle.js 未从服务端导入摘要规则类");
  assert.match(imported[1], /domain\/dispatch\/DispatchTitleRules(\.ts)?$/, `摘要来源不是服务端模块：${imported[1]}`);
  assert.match(src, /DispatchTitleRules\.of\(\)\.titleOf\(/, "前端应直接调用服务端的取值入口");

  /*
   * 前端不再加显示字数上限：标题由派单方按 `TITLE:` 行给出，服务端已定过长度。
   * 前端若再次截断，会把英文标识切成半个（`校验 componen`），同一批单又出现同名。
   */
  assert.doesNotMatch(src, /MAX_TITLE_CHARS/, "前端不应再按字数截断，显示宽度交给 CSS");
  assert.doesNotMatch(src, /\.slice\(\s*0\s*,/, "前端不应再对标题做 slice 截断");
  assert.doesNotMatch(src, /const\s+CJK\s*=/, "web/src/lib/taskTitle.js 自带汉字正则，说明又在本地实现了一遍摘要");
});

test("标题取值顺序：分片映射 -> 正文摘要，不回退到 id", () => {
  assert.strictEqual(DispatchTitleRules.of().titleOf({shard: "ux-chat"}), "对话修复");
  assert.strictEqual(DispatchTitleRules.of().titleOf({
    shard: "no-such-shard",
    action: "把左栏的行名改成中文，别显示代号"
  }), "把左栏的行名改成中文");
  assert.strictEqual(DispatchTitleRules.of().titleOf({}), "");
  // 分片 id 永远不是标题：未查到且正文无中文时返回空串，而不原样返回 id。
  assert.strictEqual(DispatchTitleRules.of().titleOf({
    shard: "no-such-shard",
    action: "Only modify the left column"
  }), "");
});

test("正文摘要取首个含中文的句读段，不按字数截断短标题", () => {
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("改 packages/supervisor/web/src/components/ChatPane.vue，做这几条："), "做这几条");
  const long = DispatchTitleRules.of().summarizeTitle("这一句话特别长需要被截断到十个汉字以内才行");
  assert.strictEqual(long, "这一句话特别长需要被截断到十个汉字以内才行");
  assert.ok(CJK.test(long), long);
  // 线上实例：任务卡标题被截成“撤掉看板聊天区的未建”，此处要求整句保存。
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("撤掉看板聊天区的未建单标记按钮，含模板与样式"), "撤掉看板聊天区的未建单标记按钮");
  assert.strictEqual(DispatchTitleRules.of().titleOf({
    shard: "",
    action: "撤掉看板聊天区的未建单标记按钮"
  }), "撤掉看板聊天区的未建单标记按钮");
});

test("正文摘要保留原文，只剥行首列表序号", () => {
  /*
   * 派单写“2. 校验第 1 张单产出的文案问题与改法清单”时，任务卡标题会变成“校验第张单产出的文案问题与改法清单”：数字被当作非中文删除，“第几张单”的指代随之消失，且从标题上无法看出被删过。
   * 现在只去除格式，不改动内容：数字、小数点、百分比、英文标识都留在标题里。
   */
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("2. 校验第 1 张单产出的文案问题与改法清单：逐条核对"),
    "校验第 1 张单产出的文案问题与改法清单",
  );
  /* 行首序号是书写格式，不应进入标题；紧随其后的数字是内容，应保留。 */
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("1. 按 wording-guard 技能规范逐文件盘点项目代码中的中文文案，找出口水话"),
    "按 wording-guard 技能规范逐文件盘点项目代码中的中文文案",
  );
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("把 3 个模块拆开，其余不动"), "把 3 个模块拆开");
  /* 按逗号切段后取第一段：`%` 保留，后半句不并入标题。 */
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("阈值从 4 调到 5%，观察一周"), "阈值从 4 调到 5%");
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("v57.22 的阈值校准"), "v57.22 的阈值校准");
});

test("顿号不是句读边界，路径与并列项原样保留", () => {
  /*
   * 线上实例：并发派单里覆盖多个目录的那一单，正文写成
   * “盘点 packages/…/test、packages/…/scripts、.github 下所有含中文的文件”，
   * 顿号连接的是并列项，不是句子边界；路径也不能删，它是该派单唯一的处理对象。
   */
  const listed = DispatchTitleRules.of().summarizeTitle(
    "3. 盘点 packages/supervisor/test、packages/supervisor/scripts、.github 下所有含中文的文件（测试用例名等），按技能规范核对",
  );
  /* 路径与顿号均在标题中，仅当整体超过落盘上限时截断，仍能看出处理对象。 */
  assert.ok(listed.startsWith("盘点 packages/supervisor/test、packages/supervisor/scripts"), listed);
  assert.ok(listed.endsWith("…"), "超长标题截断并留省略号，不静默变短");

  const withSkill = DispatchTitleRules.of().summarizeTitle(
    "用 code-craft 技能盘点 packages/supervisor/test、packages/scripts 下所有含中文的文件",
  );
  assert.ok(withSkill.startsWith("用 code-craft 技能盘点 packages/supervisor/test"), withSkill);

  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("盘点 .github 下的中文文件"), "盘点 .github 下的中文文件");
});

test("引导词“新任务：/任务对象：”从标题中剥离，避免标题仅剩引导词", () => {
  // 补救链路曾将正文写为“新任务：重做……”，兜底标题仅剩“新任务”，无法体现任务内容。
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("新任务：重做长毛金渐层猫 3D 形象静帧"),
    "重做长毛金渐层猫 3D 形象静帧",
  );
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("任务对象：把左栏行名改成中文"),
    "把左栏行名改成中文",
  );
});

test("不判断从句是前提还是本体，首段即标题", () => {
  /*
   * 判断依据只有词面：“按…”“依据…”既可能是条件从句，也可能是任务本体。
   * 猜错的代价高于标题多带几个字，这类判断交给派单方在 `TITLE:` 行给出。
   */
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("按第 3 单的审查结论，逐处修改项目代码中的中文文案。只替换文字"),
    "按第 3 单的审查结论",
  );
  assert.strictEqual(
    DispatchTitleRules.of().summarizeTitle("按前面各轮已验收的盘点清单以及第 14 单的校验报告里列出的文案问题，逐处修改"),
    "按前面各轮已验收的盘点清单以及第 14 单的校验报告里列出的文案问题",
  );
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("按第 3 单的结论，改文案"), "按第 3 单的结论");
});

test("派单编号与 # 原样保留", () => {
  assert.strictEqual(DispatchTitleRules.of().summarizeTitle("对照 #14 的清单逐处替换中文文案"), "对照 #14 的清单逐处替换中文文案");
});

/**
 * 清理临时任务根。
 *
 * 本机安全策略会拦截 `rmSync` 的删除动作并抛 EPERM。清理发生在断言之后，
 * 失败不影响结论，因此不冒泡成测试失败；残留目录交给系统临时目录回收。
 */
function cleanup(root) {
  try {
    rmSync(root, {recursive: true, force: true});
  } catch {
    /* 删除被安全策略拦截，忽略。 */
  }
}

/** 标题只在派单第一次登记时生成：之后的追加、合并、重派一律沿用。 */
function titleSandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-title-"));
  RootInitModel.of().createTaskRoot({target: "标题固定", policySpec: "minimal", root});
  return root;
}

async function runDirectives(root) {
  await __testing.applySupervisorDirectives({
    root,
    policy: {data: {}},
    state: TaskStateModel.of().load(root),
    wopts: {},
    concurrency: null,
    out: () => {
    },
  });
}

test("TITLE 行：标题按派单取值，不从正文摘要推测", async () => {
  /*
   * 13 张单的正文都以“加载 code-craft 技能”开头时，摘要取首从句并删除英文与路径，会把它们全部命名为“加载技能”。标题是派单方最清楚的信息，
   * 由它在 `TITLE:` 行给出，摘要只作兜底。
   */
  const root = titleSandbox();
  try {
    DirectService.of().appendSupervisorDirective(root, {
      action: "dispatch",
      arg: "加载 code-craft 技能，按其文案规范校验 packages/supervisor/src/api/cli 下的中文文案",
      title: "校验 cli 目录的中文文案",
    });
    await runDirectives(root);

    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.source === "adhoc");
    assert.ok(d, "派单已建");
    assert.strictEqual(d.title, "校验 cli 目录的中文文案", "标题取 TITLE 行，不取正文摘要");
    assert.ok(String(d.action).startsWith("加载 code-craft 技能"), "正文原样下发，标题不改正文");
  } finally {
    cleanup(root);
  }
});

test("TITLE 行按 DO 归属，一条消息多个派单各取各的标题", () => {
  const r = ParseReplyService.of().parseReply(
    ["DO: dispatch [a] 甲", "TITLE: 甲的对象", "DO: dispatch [b] 乙", "TITLE: 乙的对象"].join("\n"),
  );
  assert.deepStrictEqual(
    r.acts.map((a) => a.title),
    ["甲的对象", "乙的对象"],
  );
  /* 多动作时顶层不给标题：整条消息共用一个标题会把两单混同。 */
  assert.strictEqual(r.title, undefined);
  /* 未写 TITLE 时不落字段，建单侧据 undefined 使用摘要兜底。 */
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 甲").title, undefined);
});

test("TITLE 行写的是空值或纯符号时按未写处理", () => {
  const r = ParseReplyService.of().parseReply(["DO: dispatch 甲", "TITLE: none"].join("\n"));
  assert.strictEqual(r.title, undefined);
});

test("标题落盘：略超建议字数原样保留，异常长文按上限截断", async () => {
  /* 31 字、35 字都是正常标题，不按字数截断；上限只拦把整段正文写入标题的写法。 */
  const root = titleSandbox();
  try {
    const long = "校验".padEnd(LIMITS.titleMaxChars + 10, "文");
    DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "正文", title: long});
    await runDirectives(root);
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.source === "adhoc");
    assert.ok(d, "派单已建");
    assert.strictEqual(Array.from(String(d.title)).length, LIMITS.titleMaxChars + 1, "截断到上限并加省略号");
    assert.ok(String(d.title).endsWith("…"), "被截断时留标记，读者能看出不是原文结尾");
  } finally {
    cleanup(root);
  }
});

test("新建派单：标题保存时保留完整语句，不按字数截断", async () => {
  /* 守卫取版本库里已有的那份：指向未入库的文件时，干净检出跑不通。 */
  const root = mkdtempSync(join(tmpdir(), "capitalist-title-full-"));
  RootInitModel.of().createTaskRoot({target: "标题完整", policySpec: join(PKG, "policies/minimal.policy.json"), root});
  try {
    const body = "撤掉看板聊天区的未建单标记按钮";
    DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: body});
    await runDirectives(root);

    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.source === "adhoc");
    assert.ok(d, "派单已建");
    assert.strictEqual(d.title, body, "派单记录里的标题是完整语句");
    assert.ok(String(d.action).includes(body), "正文未被改动");
  } finally {
    cleanup(root);
  }
});

test("同类合并追加内容：沿用原派单标题，不改成“批次”", async () => {
  const root = titleSandbox();
  try {
    DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[core] 第一条要求"});
    await runDirectives(root);
    const first = DispatchReadsModel.of().readDispatches(root).find((d) => d.source === "adhoc");
    assert.ok(first, "第一张派单已建");
    const before = first.title;
    assert.ok(before, "建单时写了标题");

    DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[core] 补一条要求"});
    await runDirectives(root);

    const rows = DispatchReadsModel.of().readDispatches(root).filter((d) => d.source === "adhoc");
    assert.strictEqual(rows.length, 1, "同类合并成一张派单");
    assert.strictEqual(rows[0].title, before, "合并只加内容，不改标题");
    assert.ok(String(rows[0].action).includes("补一条要求"), "追加内容进了正文");
  } finally {
    cleanup(root);
  }
});

test("重派新建派单：沿用原派单标题，不重新起名", () => {
  const {NewDispatchModel} = require("../dist/model/dispatch/NewDispatchModel.js");
  const first = NewDispatchModel.of().composeDispatch({
    id: "1-1",
    title: "核心层整改",
    action: "做核心层的事",
    shard: "core"
  });

  /* 重派仅换做法，标题沿用原单：一次重派便更换名称，左栏同一事项会显示为两件。 */
  const second = NewDispatchModel.of().deriveDispatch(first, {id: "1-2", action: "再做一次核心层的事"});
  assert.strictEqual(second.title, "核心层整改");
  assert.strictEqual(second.lineage, first.lineage, "重派落在同一条派生链上");

  /* 显式给标题时以显式为准：重派换的是做法，调用方明确改名即采用新名称。 */
  const third = NewDispatchModel.of().deriveDispatch(first, {id: "1-3", action: "换做法", title: "改过的名字"});
  assert.strictEqual(third.title, "改过的名字");
});

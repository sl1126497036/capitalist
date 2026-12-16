/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 对话层意图判定的落地核对：判定表行（判定规则）与解析结果（修正后判定）两层。
 *
 * 判定本身由模型按提示词完成，本文件不模拟模型、不调通道；只钉两件可观察的事：
 * 1) 判定行已进入提示词，顺序固定，且“不派单的默认”仍在；
 * 2) 三类误判的输入经 parseReply 得到修正后的判定：查询无动作、明确修改有 dispatch、
 *    有产出依赖的一单带 PARENT，不漏不误。判定行与解析结果一一对应，任一侧缺失都会失败。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SupervisorPolicyService} = require("../dist/service/board/chat/SupervisorPolicyService.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");

/** 全局对话（非线程内介入）的策略文本：判定表与派单条件均位于该路径。 */
function globalPolicy() {
  return SupervisorPolicyService.of().supervisorPolicy({shots: [], viaSupervisor: false});
}

/** 断言 `needles` 在 `text` 中按给定顺序出现，且各自只认首次出现的位置。 */
function assertOrdered(text, needles) {
  let cursor = -1;
  for (const n of needles) {
    const at = text.indexOf(n, cursor + 1);
    assert.ok(at > cursor, `应按顺序出现：${n}（上一次位置 ${cursor}，本次 ${at}）`);
    cursor = at;
  }
}

test("判定表进入提示词：四条事实、判定公式、对照行与派单四条件按序存在", () => {
  const p = globalPolicy();

  assertOrdered(p, [
    "【查询与执行分流】",
    "【查询与执行的判定表】",
    "O1 是否要求对象状态改变",
    "O2 是否有可交付产出",
    "O3 是否需要独立上下文或长时运行",
    "O4 是否已有进行中的派单覆盖同一对象与目标",
    "只命中 O1 的查询一列 -> 查询，直接答复，不生成动作",
    "O1 的执行一列成立且 O2、O3 至少一项成立 -> 执行要求，按【派单条件】判",
    "【派单条件】",
    "N1 对象唯一可定位",
    "N2 目标状态可验收",
    "N3 无同对象同目标的进行中派单",
    "N4 不与已验收规则冲突，或已写 REVOKE",
    "调度暂停不是建单限制",
    "【树位置选定】",
  ]);

  /* 不派单是默认：原禁止项原样保留，未被判定表替换。 */
  assert.ok(p.includes("不得将查询问题转为待办或派单"), "禁止把查询转待办仍在");
});

test("三类误判：每条输入与修正后判定一一对应，判定行与解析结果都成立", () => {
  const p = globalPolicy();
  const cases = [
    {
      kind: "信息交流被误判为执行要求（误派单）",
      policyLine: "· “为什么没动 / 卡在哪 / 是不是坏了” -> 查询（O1 查询、O3 单轮），读记录与日志后直接答，不派单",
      input: "后台为什么一直没动？卡在哪一步了",
      expectActs: 0,
    },
    {
      kind: "明确修改被漏判为不派单（漏派单）",
      policyLine: "· “检查 #07，过期就更新” -> 执行（O1 要求状态改变、O2 有产出），按【派单条件】派单",
      input: "把顶栏背景改成深色。\nDO: dispatch 将顶栏背景由浅色改为深色，保留现有高度与圆角",
      expectActs: 1,
    },
    {
      kind: "派单挂错树位置（漏写 PARENT）",
      policyLine: "两类误判都算错：确需依赖却漏写 PARENT（只在正文写“接着上一步”）",
      input: "接口按页面定稿的栅格实现。\nDO: dispatch 实现接口层字段\nPARENT: #03\nPARENT_REASON: 需要 #03 定稿的字段清单",
      expectActs: 1,
      expectParent: "#03",
    },
  ];

  for (const c of cases) {
    assert.ok(p.includes(c.policyLine), `提示词缺判定行：${c.kind}`);
  }

  const query = ParseReplyService.of().parseReply(cases[0].input);
  assert.equal(query.acts.length, cases[0].expectActs, "查询不应生成任何动作");
  assert.equal(query.want, "", "查询不应生成待办");

  const modify = ParseReplyService.of().parseReply(cases[1].input);
  assert.equal(modify.acts.length, cases[1].expectActs, "明确修改必须生成 1 条动作");
  assert.equal(modify.acts[0].action, "dispatch", "明确修改写入 dispatch，不被误判为仅答复");
  assert.ok(String(modify.acts[0].arg).includes("深色"), "动作正文带目标状态");

  const tree = ParseReplyService.of().parseReply(cases[2].input);
  assert.equal(tree.acts.length, cases[2].expectActs);
  assert.equal(tree.acts[0].parent, cases[2].expectParent, "有产出依赖时带 PARENT，不漏边");
});

test("对象不明时先查再问：策略给出不派分支，不写作仅答复", () => {
  const p = globalPolicy();
  assert.ok(
    p.includes("已经判出是修改或执行要求、但对象不唯一（对象缺失、多个候选）-> 必须先确认具体对象，不派单，也不得只回一段说明就结束"),
    "明确的执行要求遇对象不明时，必须确认对象而不是只答",
  );
  assert.ok(
    p.includes("判不出用户要改还是不要改 -> 先问是否需要修改"),
    "判不出意图时先问，不派单",
  );

  /* 解析侧只认行首标记：没有 DO: 行就没有动作，回复正文保留给用户。 */
  const r = ParseReplyService.of().parseReply("继续推进一下");
  assert.equal(r.acts.length, 0, "对象不明的推进要求不自行派单");
  assert.ok(r.reply.length > 0, "这段话作为正文回给用户，由模型追问用户指的是哪张派单");
});

test("解析侧不读语义：parseReply 源码不出现意图关键词判断", () => {
  const src = readFileSync(join(PKG, "src/service/channel/ParseReplyService.ts"), "utf8");
  for (const word of ["为什么", "改成", "修好", "检查一下", "过就更新"]) {
    assert.ok(!src.includes(word), `解析层不应按语义判定（出现：${word}）`);
  }
});

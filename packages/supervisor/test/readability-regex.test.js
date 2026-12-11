/**
 * 可读性整改（正则与词表部分）的等价性回归。
 *
 * 覆盖文案正则判据 K-08、K-10 ~ K-15。每处都取“看起来该命中但不该命中”的反例：
 * 缺 `run` 的构建命令、年份与小数、单独的方向码、正文里的“[附件] 已收到”、
 * 以及两个“无值”词表里 `no` 的相反结果。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ActivityService} = require("../dist/service/worker/ActivityService.js");
const {TextUtils} = require("../dist/kernel/util/TextUtils.js");
const {RestartIntentRules} = require("../dist/model/rules/RestartIntentRules.js");
const {MsgIdModel} = require("../dist/model/message/MsgIdModel.js");
const {AttachmentsRules} = require("../dist/model/rules/AttachmentsRules.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
/* ---------- K-08 两个“无值”词表 ---------- */

test("K-08 识别 no 的字段：no / none / 无 / - / — 均视为未填写", () => {
  for (const word of ["no", "none", "无", "-", "—", "NO", "None"]) {
    const r = ParseReplyService.of().parseReply(`DO: dispatch 修一下\nACCEPTANCE: ${word}`);
    assert.strictEqual(r.acceptance, undefined, `ACCEPTANCE: ${word}`);
  }
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nACCEPTANCE: 单测通过").acceptance, "单测通过");

  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nPARENT: none").parent, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nPARENT: no").parent, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nPARENT: #01").parent, "#01");
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nSUPERSEDE: no").supersede, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nSUPERSEDE: #03").supersede, "#03");
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nGROUP: —").group, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nGROUP: no").group, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nGROUP: #G1").group, "#G1");
});

test("K-08 不认 no 的字段：no 按字面值落字段，none 才算未写", () => {
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nTITLE: no").title, "no", "标题为 no，不应视为未填写");
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nTITLE: none").title, undefined);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nTITLE: —").title, undefined);

  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nPARENT_REASON: no").parentReason, "no");
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nPARENT_REASON: none").parentReason, undefined);

  /* AFTER 行按空白/标点切分：no 是一个依赖编号。 */
  assert.deepStrictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nAFTER: no").after, ["no"]);
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nAFTER: none").after, undefined);

  const revoked = ParseReplyService.of().parseReply("DO: dispatch 修一下\nREVOKE: no");
  assert.strictEqual(revoked.acts[0].revoke, "no");
  assert.strictEqual(ParseReplyService.of().parseReply("DO: dispatch 修一下\nREVOKE: none").acts[0].revoke, undefined);
});

/* ---------- K-10 测试命令 ---------- */

test("K-10 测试命令：三种入口都命中", () => {
  for (const cmd of ["npm test", "pnpm run test", "npm run test:unit", "yarn test", "bun test"]) {
    assert.strictEqual(ActivityService.of().isTestCommand(cmd), true, cmd);
  }
  for (const cmd of ["vitest run", "jest", "mocha --reporter dot"]) {
    assert.strictEqual(ActivityService.of().isTestCommand(cmd), true, cmd);
  }
  for (const cmd of ["cargo test --lib", "go test ./...", "node --test x.test.js", "playwright test", "pytest -q"]) {
    assert.strictEqual(ActivityService.of().isTestCommand(cmd), true, cmd);
  }
});

test("K-10 测试命令：无前缀与词界外都不命中", () => {
  for (const cmd of ["echo test", "npm run build", "testing", "npmxtest", "myvitest run", ""]) {
    assert.strictEqual(ActivityService.of().isTestCommand(cmd), false, cmd);
  }
});

/* ---------- K-11 构建命令 ---------- */

test("K-11 构建命令：各构建入口都命中", () => {
  for (const cmd of ["npm run build", "vite build", "npx tsc --noEmit", "make", "npm run build:docs"]) {
    assert.strictEqual(ActivityService.of().isBuildCommand(cmd), true, cmd);
  }
  for (const cmd of ["cargo build", "go build ./...", "dotnet build", "webpack", "rollup -c", "msbuild x.sln"]) {
    assert.strictEqual(ActivityService.of().isBuildCommand(cmd), true, cmd);
  }
});

test("K-11 构建命令：缺 run 不命中；make test 只归构建", () => {
  assert.strictEqual(ActivityService.of().isBuildCommand("npm build"), false, "包管理器脚本必须带 run");
  assert.strictEqual(ActivityService.of().isBuildCommand("yarn build"), false, "包管理器脚本必须带 run");
  assert.strictEqual(ActivityService.of().isBuildCommand("echo build"), false);
  assert.strictEqual(ActivityService.of().isTestCommand("make test"), false, "make test 不在测试词表里");
  assert.strictEqual(ActivityService.of().isBuildCommand("make test"), true, "make test 按构建归类，与改动前一致");
});

/* ---------- K-12 行首序号 ---------- */

test("K-12 行首序号：四种分隔符均剥离，其余行原样", () => {
  assert.strictEqual(TextUtils.stripListMark("1. 盘点"), "盘点");
  assert.strictEqual(TextUtils.stripListMark("2、整改"), "整改");
  assert.strictEqual(TextUtils.stripListMark("3) 收尾"), "收尾");
  assert.strictEqual(TextUtils.stripListMark("4：备注"), "备注");
  assert.strictEqual(TextUtils.stripListMark("  1. 缩进也算"), "缩进也算");
  assert.strictEqual(TextUtils.stripListMark("\t2、制表符"), "制表符");
});

test("K-12 行首序号：年份、小数、三位编号均不剥离", () => {
  assert.strictEqual(TextUtils.stripListMark("2026. 年度盘点"), "2026. 年度盘点");
  assert.strictEqual(TextUtils.stripListMark("3.5 倍的阈值"), "3.5 倍的阈值");
  assert.strictEqual(TextUtils.stripListMark("12.10 版本"), "12.10 版本");
  assert.strictEqual(TextUtils.stripListMark("123. 编号"), "123. 编号");
  assert.strictEqual(TextUtils.stripListMark("没有序号"), "没有序号");
});

/* ---------- K-13 重启判据 ---------- */

test("K-13 指令句里的重启要求命中", () => {
  for (const text of ["重启监工", "请重启监工", "监工需要重启", "必须重启监工", "然后重启一下监工", "重启 supervisor"]) {
    assert.strictEqual(RestartIntentRules.of().isRestartSupervisorDispatch(text), true, text);
  }
  assert.strictEqual(RestartIntentRules.of().isRestartSupervisorDispatch("restart the supervisor"), true);
});

test("K-13 否定、定语、疑问都不命中", () => {
  for (const text of [
    "无需重启监工",
    "不要重启监工",
    "重启监工的按钮",
    "重启监工蒙版文案",
    "监工重启了吗",
    "已经重启了监工",
    "",
  ]) {
    assert.strictEqual(RestartIntentRules.of().isRestartSupervisorDispatch(text), false, text);
  }
});

/* ---------- K-14 消息编号 ---------- */

test("K-14 消息编号：九个方向码均识别，尾部自增序可选", () => {
  for (const no of ["19-U2W-1732000000000", "19-U2W-1732000000000-2", "19-SP-1712", "19-W-1", "19-S-1", "#19-U2S-5"]) {
    assert.strictEqual(MsgIdModel.of().isMsgNo(no), true, no);
  }
});

test("K-14 消息编号：派单号、进程号、单独方向码均不识别", () => {
  for (const no of ["19-1", "19-P1", "19-W", "19-S", "19-XYZ-1", "19-u2w-1", "n0fg0v", ""]) {
    assert.strictEqual(MsgIdModel.of().isMsgNo(no), false, no);
  }
});

/* ---------- K-15 附件路径 ---------- */

test("K-15 行首附件：识别 [附件] 与 [图N]，路径到空白为止", () => {
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] out/a.png"), ["out/a.png"]);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[图2] build/b.jpg"), ["build/b.jpg"]);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("  [附件]   out/c.gif  "), ["out/c.gif"]);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] C:\\shots\\d.png"), ["C:\\shots\\d.png"]);
});

test("K-15 行内附件：句子中间也识别，且仅在行内形式识别 [附件]", () => {
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("这句话 [附件] out/x.png"), ["out/x.png"]);
  /* 仅行首形式识别 [图N]：行内写 [图2] 不作为附件。 */
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("这句话 [图2] out/y.png"), []);
  /* 重复出现的同一路径只保留一次。 */
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] out/a.png 和 [附件] out/a.png"), ["out/a.png"]);
});

test("K-15 不像路径的串被排除", () => {
  /* 没有目录分隔符：将“[附件] 已收到”视为普通正文。 */
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] 已收到"), []);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("这句话 [附件] x.png"), []);
  /* 扩展名 1 位或 6 位均不计入。 */
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] out/a.p"), []);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] out/a.abcdef"), []);
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("[附件] out/a.jpeg"), ["out/a.jpeg"]);
  /* 正文里无附件标记：一条均不返回。 */
  assert.deepStrictEqual(AttachmentsRules.of().attachmentsIn("没有附件"), []);
});

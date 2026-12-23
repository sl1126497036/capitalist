const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");
const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");
const {PREFLIGHT_MARKER} = require("../dist/service/worker/PreflightService.js");
const {PreflightService} = require("../dist/service/worker/PreflightService.js");
const {ClockUtils} = require("../dist/kernel/util/ClockUtils.js");
const AT = "2026-11-04T13:09:42.000Z";
/** 同一时刻的本机时区写法：提示词里只出现这一种，不出现 ISO 原串。 */
const LOCAL_AT = ClockUtils.dateTimeOf(AT);
/** 合并后的段落标题（带区块序号）。 */
const GROUNDING_HEAD = "动手前先核对现状";

function freshPrompt(dispatch) {
  return FirstPromptService.of().buildPrompt({
    root: "/tmp/x",
    target: "重构计费服务",
    id: "W-1",
    dispatch: {id: "D-1", stage: "S0", action: "改重试", status: "open", ...dispatch},
  });
}

test("首次派单提示词带“动手前先核对现状”，并写明五项核对", () => {
  const prompt = freshPrompt({at: AT});
  assert.ok(prompt.includes(GROUNDING_HEAD));
  assert.match(prompt, /读本派单作用对象的当前状态（文件、数据、页面、记录）/);
  assert.match(prompt, /若已完成，不要重做：在报告中指出已完成的位置与要求的差异/);
  assert.match(prompt, /只做了一半的只补缺，不整体重做/);
  assert.match(prompt, /与已验收的做法相反/);
  assert.match(prompt, /不按旧快照覆盖/);
});

test("有 at 时写进对应派单的创建时刻，并给出 mtime 比较方法", () => {
  const prompt = freshPrompt({at: AT});
  assert.ok(prompt.includes(LOCAL_AT), "提示词里应能看到本机时区的建单时刻");
  assert.ok(!prompt.includes(AT), "不得写入 ISO 原串，避免阅读者误读为本地时间");
  assert.match(prompt, /文件的修改时间晚于本派单创建时刻/);
  assert.ok(!prompt.includes("stat -c %Y"), "A6 已删除 GNU 专有比较命令");
  /* 返回 epoch 秒，可与文件 mtime 的秒级时间戳直接比较。 */
  assert.equal(PreflightService.of().preflightAtOf({at: AT}).epoch, Math.floor(Date.parse(AT) / 1000));
});

test("没有 at 时用通用说法，不出现具体时刻与比较命令", () => {
  const prompt = freshPrompt({at: ""});
  assert.ok(prompt.includes(GROUNDING_HEAD));
  assert.match(prompt, /本派单作用对象为文件时：文件在本派单创建之后被修改过，按最新内容处理/);
  assert.ok(!prompt.includes("date -d"));
  assert.equal(PreflightService.of().preflightAtOf({at: ""}), null);
  assert.equal(PreflightService.of().preflightAtOf({at: "not-a-date"}), null);
});

test("续跑提示词同样带这一段", () => {
  const prompt = ResumePromptService.of().buildResumePrompt({
    root: "/tmp/x",
    target: "重构计费服务",
    dispatch: {id: "D-1", at: AT, stage: "S0", action: "改重试", status: "open"},
  });
  assert.ok(prompt.includes(GROUNDING_HEAD));
  assert.ok(prompt.includes(LOCAL_AT));
  assert.match(prompt, /文件的修改时间晚于本派单创建时刻/);
});

test("正文已内联旧版核对段则不重复拼接", () => {
  // 旧派单正文可能内联无序号的【执行前先核对现状】段；命中旧标记后首次提示词不再拼新版 Grounding。
  const legacyBlock = `${PREFLIGHT_MARKER}本派单正文是派单创建时的快照，先核对本派单作用对象的现状。`;
  const prompt = freshPrompt({at: AT, action: `改重试\n\n${legacyBlock}`});
  assert.equal(prompt.split(PREFLIGHT_MARKER).length - 1, 1);
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {
  BlockerPromptService,
  BLOCKER_MARKER,
  LIMITS
} = require("../dist/service/worker/prompts/BlockerPromptService.js");
const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");
const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");
/* 卡点段与两个入口原本同处一文件，这里合成同一命名空间，用例正文不改。 */
const blocker = BlockerPromptService.of();
const worker = {
  buildSkipBlocker: (input) => blocker.buildSkipBlocker(input),
  findPreviousBlocker: (root, input) => blocker.findPreviousBlocker(root, input),
  blockerLines: (prev) => blocker.blockerLines(prev),
  BLOCKER_MARKER,
  LIMITS,
  buildPrompt: (opts) => FirstPromptService.of().buildPrompt(opts),
  buildResumePrompt: (opts) => ResumePromptService.of().buildResumePrompt(opts),
};

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-blocker-"));
  RootInitModel.of().createTaskRoot({target: "卡点测试", policySpec: "minimal", root: base});
  return base;
}

function fail(root, extra) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: extra.id,
    at: new Date(Date.now() - (extra.back ?? 1000)).toISOString(),
    stage: "S0",
    shard: "a",
    action: "改 A",
    status: "failed",
    ...extra,
  });
}

test("卡点段只写卡点与处置方式，长度不超过上限", () => {
  const text = worker.buildSkipBlocker({note: "跑测试时进程挂住，十分钟没有任何新输出。"});
  assert.ok(text.includes(worker.BLOCKER_MARKER), "须标明为上一轮卡点，而非新要求");
  assert.match(text, /挂住/);
  assert.ok(text.length <= worker.LIMITS.blockerMaxChars, `卡点段 ${text.length} 字，超过上限`);
});

test("缺少失败原因时如实说明，并要求 worker 先复现", () => {
  const text = worker.buildSkipBlocker({});
  assert.match(text, /未记录失败原因/);
  assert.match(text, /复现/);
});

test("重派后的正文只出现一次，卡点段追加在末尾", () => {
  const root = sandbox();
  fail(root, {id: "7-1", note: "端口被占，重启后再跑仍然挂住。"});

  const body = "把重派提示词改成追加卡点段。";
  const prev = worker.findPreviousBlocker(root, {id: "7-2"});
  const action = DirectivesModel.of().appendSection(body, worker.BLOCKER_MARKER, worker.blockerLines(prev));

  assert.equal(action.split(body).length - 1, 1, "原任务正文只能出现一次");
  assert.match(action, /端口被占/, "须携带上一轮的卡点");
  assert.ok(action.startsWith(body), "旧正文原样保留在前，不在中途改写");
});

test("同一派单连续重派两次，卡点段随最新的失败记录变化", () => {
  const root = sandbox();
  fail(root, {id: "7-1", back: 3000, note: "第一次：测试进程挂住。"});
  const first = worker.buildSkipBlocker(worker.findPreviousBlocker(root, {id: "7-2"}));

  fail(root, {id: "7-2", back: 1000, note: "第二次：这一片已被删掉，找不到入口。"});
  const second = worker.buildSkipBlocker(worker.findPreviousBlocker(root, {id: "7-3"}));

  assert.match(first, /第一次/);
  assert.match(second, /第二次/);
  assert.notEqual(first, second);
});

test("无先前失败记录时不追加卡点段；其他任务的失败记录不予采纳", () => {
  const root = sandbox();
  assert.equal(worker.findPreviousBlocker(root, {id: "8-1"}), null);

  fail(root, {id: "7-1", note: "另一个任务的失败。"});
  assert.equal(worker.findPreviousBlocker(root, {id: "8-1"}), null, "卡点仅从本任务内获取，分片相同也不采纳");
});

test("续跑提示词与重派共用同一份卡点段，正文重发一次且卡点只出现一次", () => {
  const root = sandbox();
  fail(root, {id: "7-1", note: "npm test 卡住，十分钟没有输出。"});
  const body = "把重派提示词改成追加卡点段。";
  const dispatched = DirectivesModel.of().appendSection(
    body,
    worker.BLOCKER_MARKER,
    worker.blockerLines(worker.findPreviousBlocker(root, {id: "7-2"})),
  );
  DispatchWriteModel.of().appendDispatch(root, {
    id: "7-2",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: dispatched,
    status: "running",
  });
  const prompt = worker.buildResumePrompt({
    root,
    target: "卡点测试",
    dispatch: {id: "7-2", stage: "S0", shard: "a", action: dispatched},
  });

  assert.equal(prompt.split(body).length - 1, 1, "续跑提示词自包含：正文原样重发一次");
  assert.equal(prompt.split(worker.BLOCKER_MARKER).length - 1, 1, "卡点段只出现一次");
});

test("续跑时上一轮失败、派单未携带卡点段，由续跑流程自行补全", () => {
  const root = sandbox();
  fail(root, {id: "7-1", note: "权限不足，写不进目标目录。"});
  const prompt = worker.buildResumePrompt({
    root,
    target: "卡点测试",
    dispatch: {id: "7-2", stage: "S0", shard: "a", action: "改 A"},
  });
  assert.match(prompt, /权限不足/);
  assert.equal(prompt.split(worker.BLOCKER_MARKER).length - 1, 1);
});

test("卡点段不超出提示词上限：追加后总长度增长不超过 15%", () => {
  const root = sandbox();
  fail(root, {id: "7-1", note: "测试进程把端口占住，重启后仍挂住。"});
  const body =
    "重派时不再重写提示词，改为在正文末尾追加一条跳过卡点的短消息，改动限定在重派与续跑两条路径。";
  const blocker = worker.blockerLines(worker.findPreviousBlocker(root, {id: "7-2"}));
  const mk = (action) =>
    worker.buildPrompt({
      root,
      target: "卡点测试",
      id: "7-2",
      dispatch: {id: "7-2", stage: "S0", shard: "a", action},
    }).length;
  const before = mk(body);
  const after = mk(DirectivesModel.of().appendSection(body, worker.BLOCKER_MARKER, blocker));
  assert.ok(after > before, "卡点段须实际追加");
  assert.ok((after - before) / before <= 0.15, `增长 ${(after - before) / before}，超过 15%`);
});

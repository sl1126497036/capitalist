/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

/*
 * 唤醒经 `capitalist update` 子进程，而 CLI 对带 `CAPITALIST_WORKER_ID` 的进程只放行汇报类命令
 * （进程边界，见 api/cli/CliEntry.ts）。测试宿主如果本身运行在 worker 环境中（比如从某个
 * 工作进程会话里起测试），子进程会继承这个变量并拒绝 update，这里是测试环境，
 * 并非真实 worker，因此将其移除。
 */
delete process.env.CAPITALIST_WORKER_ID;

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-quote-"));
  RootInitModel.of().createTaskRoot({target: "引用测试", policySpec: "minimal", root: base});
  return base;
}

/** 创建一张派单，返回前端视角下该派单的消息 ref（与界面 #编号 同一份身份）。 */
function seedDispatch(root, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-quote1",
    at: new Date().toISOString(),
    stage: "U1",
    shard: "s1",
    action: "把卡片样式改成同色系深浅区分，并加归属标识",
    status: "open",
    ...extra,
  });
  const {messages} = MessageStreamService.of().messages(root, "u1/s1", "");
  const hit = messages.find((m) => m.id.endsWith("quote1"));
  assert.ok(hit, "seeded 派单必须能投影到会话消息中");
  return hit.id;
}

test("带引用插话：落盘取回被引原文，领取时编号与原文一起拼进派单说明", () => {
  const root = sandbox();
  const ref = seedDispatch(root);

  const r = CommandRouterService.of().runCommand(root, {
    action: "say",
    id: "u1/s1",
    text: "照引用那条的正文来",
    quote: ref
  });
  assert.equal(r.ok, true, `登记失败：${JSON.stringify(r)}`);

  const [rec] = DirectivesModel.of().listDirectives(root);
  assert.equal(rec.quote, ref, "被引标识要原样落盘");
  assert.match(
    String(rec.quote_text || ""),
    /把卡片样式改成同色系深浅区分/,
    "落盘时必须按标识取回被引原文，若只保留 ref，消费端无法拼出内容",
  );

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "s1",
    stage: String(rec.stage || ""),
    dispatchId: "D-quote1",
    lane: "u1/s1",
  });
  assert.equal(taken.length, 1, "插话必须能被对应的派单领取");
  const action = DirectivesModel.of().spliceDirectives("原始派单正文", taken);
  assert.match(action, /\[引用 #/, "派单说明里要有引用编号");
  assert.match(action, new RegExp(`\\[引用 #${ref}\\]`), "编号要与界面 #编号 一致");
  assert.match(action, /把卡片样式改成同色系深浅区分/, "被引原文要进派单说明");
});

test("无法取得原文时回退到前端摘要，派单说明仍可显示被引内容", () => {
  const root = sandbox();
  const r = CommandRouterService.of().runCommand(root, {
    action: "say",
    id: "u1/s1",
    text: "照引用来",
    quote: "D-nothing",
    quote_text: "前端带来的首行摘要",
  });
  assert.equal(r.ok, true);
  const [rec] = DirectivesModel.of().listDirectives(root);
  assert.match(String(rec.quote_text || ""), /前端带来的首行摘要/);
  const action = DirectivesModel.of().spliceDirectives("原始派单正文", DirectivesService.of().claimDirectives(root, {
    shard: "s1",
    dispatchId: "D-x",
    lane: "u1/s1"
  }));
  assert.match(action, /\[引用 #D-nothing\] 前端带来的首行摘要/);
});

test("带引用的插话同样唤醒已结束的派单", () => {
  const root = sandbox();
  const ref = seedDispatch(root, {status: "done"});

  const r = CommandRouterService.of().runCommand(root, {
    action: "say",
    id: "u1/s1",
    shard: "s1",
    text: "继续改",
    quote: ref
  });
  assert.equal(r.ok, true);
  assert.equal(r.woke, "D-quote1", "带引用的插话须经与普通插话相同的唤醒路径");
  assert.equal(DispatchReadsModel.of().readDispatches(root)[0].status, "open", "原派单应恢复为 open 续跑");
});

test("不带引用的插话行为保持不变（登记 + 唤醒）", () => {
  const root = sandbox();
  seedDispatch(root, {status: "done"});

  const r = CommandRouterService.of().runCommand(root, {action: "say", id: "u1/s1", shard: "s1", text: "普通插话"});
  assert.equal(r.ok, true);
  assert.equal(r.woke, "D-quote1");
  assert.ok(!("quote" in r), "不带引用的结果不携带 quote 字段");
});

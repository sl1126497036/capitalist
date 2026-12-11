const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync} = require("node:fs");

/* 临时目录清理失败（本机安全策略会拦截删除）不应把已通过的断言判为失败。 */
function cleanup(p) {
  try {
    rmSync(p, {recursive: true, force: true});
  } catch {
    /* 留给系统回收。 */
  }
}

const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {ThreadNoService} = require("../dist/service/usage/ThreadNoService.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-promote-no-"));
  RootInitModel.of().createTaskRoot({target: "按号置顶", policySpec: "minimal", root: base});
  return base;
}

/** 创建一张派单并为其分配任务号，返回 { id, no }。 */
function seedWithNo(root, id, over = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "U1",
    shard: "",
    action: `做 ${id}`,
    status: "open",
    source: "adhoc",
    lineage: id,
    ...over,
  });
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
  const key = DirectiveRefRules.of().laneKeyOf({stage: d.stage, shard: d.shard, lineage: d.lineage || d.id});
  const nos = ThreadNoService.of().assignThreadNos(root, [key]);
  return {id, no: nos.get(key), key};
}

test("按号定位：`#75` 能定位到对应会话上的进行中派单", () => {
  const root = sandbox();
  try {
    const {id, no} = seedWithNo(root, "D-mw0vjtrbssn");
    assert.ok(Number.isFinite(no) && no > 0, "号已分配");
    const hit = ThreadNoService.of().dispatchOfThreadNo(root, no);
    assert.ok(hit, "按编号找到了派单");
    assert.equal(hit.id, id);
  } finally {
    cleanup(root);
  }
});

test("按号定位：派单已终结时不返回（不用已终结的派单置顶）", () => {
  const root = sandbox();
  try {
    const {no} = seedWithNo(root, "D-done1", {status: "done"});
    assert.equal(ThreadNoService.of().dispatchOfThreadNo(root, no), undefined, "终结的派单不应被返回");
  } finally {
    cleanup(root);
  }
});

test("按号定位：编号表中无对应编号时返回 undefined，不按队列顺序推断", () => {
  const root = sandbox();
  try {
    seedWithNo(root, "D-any");
    assert.equal(ThreadNoService.of().dispatchOfThreadNo(root, 999), undefined, "猜测相近的派单比报错更糟");
  } finally {
    cleanup(root);
  }
});

test("监工发出“立即执行 #N”：指令落实后置顶生效", async () => {
  const root = sandbox();
  try {
    const {id, no} = seedWithNo(root, "D-queued1");
    DirectService.of().appendSupervisorDirective(root, {action: "promote", arg: `#${no}`});
    await __testing.applySupervisorDirectives({
      root,
      policy: {data: {}},
      state: TaskStateModel.of().load(root),
      wopts: {},
      concurrency: null,
      out: () => {
      },
    });

    const rec = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "supervisor-direct.jsonl")).pop();
    assert.equal(rec?.result?.ok, true, `指令应成功，实际：${JSON.stringify(rec?.result)}`);

    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
    assert.ok(d?.promoted_at, "派单上应留下置顶标记");
  } finally {
    cleanup(root);
  }
});

test("监工发出“立即执行 #N”但该编号不存在时：返回明确的拒绝理由，不再沿用“未找到排队中的派单”", async () => {
  const root = sandbox();
  try {
    seedWithNo(root, "D-queued2");
    DirectService.of().appendSupervisorDirective(root, {action: "promote", arg: "#999"});
    await __testing.applySupervisorDirectives({
      root,
      policy: {data: {}},
      state: TaskStateModel.of().load(root),
      wopts: {},
      concurrency: null,
      out: () => {
      },
    });

    const rec = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "supervisor-direct.jsonl")).pop();
    assert.equal(rec?.result?.ok, false);
    assert.match(String(rec?.result?.reason ?? ""), /#999/, "应原样返回该编号");
  } finally {
    cleanup(root);
  }
});

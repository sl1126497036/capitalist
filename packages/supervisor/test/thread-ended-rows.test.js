/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 已结束的派单要进任务列表：谁结束的只决定归档档位，不决定要不要出现。
 *
 * 早先只收“用户取消”的结束单，监工作废的单在列表里直接缺号，任务树却仍标注该派单，
 * 两边无法与同一份记录对应。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {ThreadPageService} = require("../dist/service/board/thread/ThreadPageService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-thread-ended-"));
  RootInitModel.of().createTaskRoot({target: "已结束入列", policySpec: "minimal", root});
  return root;
}

function seedClosed(root, id, by, note) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    lineage: id,
    at: new Date().toISOString(),
    shard: "",
    action: `做 ${id}`,
    title: `做 ${id}`,
    status: "open",
  });
  DispatchWriteModel.of().cancelDispatch(root, id, note, by);
}

test("监工取消的派单进列表，归入“取消”桶并标操作者", () => {
  const root = sandbox();
  seedClosed(root, "20-1", "supervisor", "监工作废");
  const page = ThreadPageService.of().buildThreadsPageUncached(root, 50);
  const row = page.threads.find((t) => t.dispatch === "20-1");
  assert.ok(row, "监工作废的派单不能从列表里消失");
  assert.strictEqual(row.status, "canceled");
  assert.strictEqual(row.by, "supervisor");
  assert.strictEqual(page.counts.canceled, 1, "监工取消与用户取消同桶，不另列一桶");
});

test("用户取消的派单归入“取消”桶，操作者记用户", () => {
  const root = sandbox();
  seedClosed(root, "21-1", "user", "用户手动结束");
  const page = ThreadPageService.of().buildThreadsPageUncached(root, 50);
  const row = page.threads.find((t) => t.dispatch === "21-1");
  assert.strictEqual(row.status, "canceled");
  assert.strictEqual(row.by, "user");
  assert.strictEqual(page.counts.canceled, 1);
});

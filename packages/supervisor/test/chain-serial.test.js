/**
 * 任务内串行：同一任务同时只允许一个进行中的派单。
 *
 * 判据：同任务已有 claimed / reported / review 的派单时，新派单不启动；
 * 已有派单结束（failed）后放行；任务号不同的派单互不影响。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {WorkerLaunchService} = require("../dist/service/loop/phases/scheduling/WorkerLaunchService.js");
const {SlotPlanningService} = require("../dist/service/loop/phases/scheduling/SlotPlanningService.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {GroupOpsModel} = require("../dist/model/dispatch/GroupOpsModel.js");

function sandbox(name) {
  const root = mkdtempSync(join(tmpdir(), `capitalist-chain-serial-${name}-`));
  RootInitModel.of().createTaskRoot({target: "任务内串行", policySpec: "minimal", root, supervisor: false});
  return root;
}

function seed(root, id, status) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    status,
    action: `${id} 的正文`,
    title: id,
    shard: "",
    lineage: id,
  });
}

test("同任务已有进行中的派单：新派单本轮不启动", () => {
  const root = sandbox("busy");
  seed(root, "7-1", "claimed");
  seed(root, "7-2", "open");

  const d = {id: "7-2", shard: "", status: "open", action: "做第二段"};
  const blocked = WorkerLaunchService.of().blockedBeforeLaunch(root, d, 3);
  assert.strictEqual(blocked, true, "同一任务并行会同时写同一份上下文与产出");
});

test("同任务的前一条派单已结束：放行", () => {
  const root = sandbox("done");
  seed(root, "7-1", "failed");
  seed(root, "7-2", "open");

  const d = {id: "7-2", shard: "", status: "open", action: "做第二段"};
  assert.strictEqual(WorkerLaunchService.of().blockedBeforeLaunch(root, d, 3), false);
});

test("任务号不同：互不阻塞", () => {
  const root = sandbox("other");
  seed(root, "7-1", "claimed");
  seed(root, "8-1", "open");

  const d = {id: "8-1", shard: "", status: "open", action: "另一个任务"};
  assert.strictEqual(WorkerLaunchService.of().blockedBeforeLaunch(root, d, 3), false);
});

test("候选过滤：同任务的其余派单被排除，其他任务照常入队", () => {
  const root = sandbox("filter");
  seed(root, "7-1", "claimed");
  seed(root, "7-2", "open");
  seed(root, "8-1", "open");

  const rows = DispatchReadsModel.of().readDispatches(root);
  const gidx = GroupOpsModel.of().groupIndexFrom(root, rows);
  const open = SlotPlanningService.of().readyOpenOf(
    rows,
    gidx,
    {all: false, shards: []},
    new Set(),
    SlotPlanningService.of().chainBusyTaskNos(rows),
  );
  assert.deepStrictEqual(open.map((x) => x.id).sort(), ["8-1"], "7-2 待 7-1 结束后启动，8-1 不受影响");
});

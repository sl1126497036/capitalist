/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 接替通知：原单被重派成新派单后，原单会话里要能看到“已重派给谁”。
 *
 * 重派出来的是新派单，`lineage` 与原单各自独立，原单会话看不到接手方的任何动态。
 * 接替关系落在派单记录的 `supersedes` 上，消息由投影派生：同一原单被接替多次时，
 * 只按最后一条出通知，不重复堆积。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const OLD = "4-1";
const OLD_WORKER = "4-P1";

/** 一个已完成布局的任务根：旧单执行过一轮（有进程），新派单是为接替该派单而创建的。 */
function scenario(superseders) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-supersede-"));
  RootInitModel.of().createTaskRoot({target: "接替通知测试", policySpec: "minimal", root});

  const base = Date.now() - 600_000;
  DispatchWriteModel.of().appendDispatch(root, {
    id: OLD,
    at: new Date(base).toISOString(),
    action: "改 A",
    status: "failed",
    lineage: OLD,
    worker: OLD_WORKER,
    session: OLD_WORKER,
  });
  WorkersModel.of().registerWorker(root, {
    id: OLD_WORKER,
    host: "generic",
    pid: process.pid,
    session: "sess-supersede",
    dispatch: OLD,
    shard: "",
    started_at: new Date(base + 1000).toISOString(),
    heartbeat_at: new Date(base + 2000).toISOString(),
    heartbeat_ts: (base + 2000) / 1000,
    status: "gone",
  });

  superseders.forEach((s, i) => {
    DispatchWriteModel.of().appendDispatch(root, {
      id: s.id,
      at: new Date(base + 10_000 * (i + 1)).toISOString(),
      action: `重做 A 第 ${i + 1} 次`,
      status: s.status ?? "open",
      lineage: s.id,
      ...(s.supersedes === null ? {} : {supersedes: s.supersedes ?? OLD}),
    });
  });
  return {root, base};
}

const notices = (messages) => messages.filter((m) => m.event === "dispatch_superseded_by");

test("原派单会话里出现一条接替通知，指向接手的新派单", () => {
  const {root, base} = scenario([{id: "5-1"}]);
  const page = MessageStreamService.of().messages(root, OLD_WORKER, "", {limit: 400});
  const hit = notices(page.messages);
  assert.equal(hit.length, 1, "一次接替只出一条通知");
  assert.ok(String(hit[0].text).includes("已重派给") && String(hit[0].text).includes("5-1"), hit[0].text);
  assert.ok(hit[0].view === true, "派生消息不是真实事件，按视图块下发");
  assert.equal(Date.parse(String(hit[0].at)), base + 10_000, "通知时刻取接手方的建单时刻");
});

test("新派单会话不出现该通知：接替关系仅挂在被接替的一侧", () => {
  const {root} = scenario([{id: "5-1"}]);
  const page = MessageStreamService.of().messages(root, "5-1", "", {limit: 400});
  assert.equal(notices(page.messages).length, 0);
});

test("同一原派单被接替多次：只按最后一条出通知", () => {
  const {root} = scenario([{id: "5-1"}, {id: "6-1"}]);
  const page = MessageStreamService.of().messages(root, OLD_WORKER, "", {limit: 400});
  const hit = notices(page.messages);
  assert.equal(hit.length, 1, "重复接替不应堆积多条通知");
  assert.ok(String(hit[0].text).includes("6-1"), `通知应指向最后一次接手方：${hit[0].text}`);
});

test("没有接替关系时不出通知", () => {
  const {root} = scenario([{id: "5-1", supersedes: null}]);
  const page = MessageStreamService.of().messages(root, OLD_WORKER, "", {limit: 400});
  assert.equal(notices(page.messages).length, 0);
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 并发名额：运行中进程数之外，已领单但还没有进程记录的占用也要计入。
 *
 * 只数 worker 记录时，领单先于写记录、或记录被清除的派单会使名额看似为空，
 * 同一轮调度会再拉起一张。这里用容量 1 与三张就绪单复现并核验上限。
 */

const test = require("node:test");
const assert = require("node:assert");
const {chmodSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {SchedulingThrottle} = require("../dist/service/loop/phases/scheduling/SchedulingThrottle.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-slots-"));
  RootInitModel.of().createTaskRoot({target: "并发名额", policySpec: "minimal", root: base});
  const fake = join(base, "fake-worker.js");
  writeFileSync(fake, "#!/usr/bin/env node\nprocess.stdin.resume();\nsetTimeout(() => {}, 60000);\n");
  chmodSync(fake, 0o755);
  return {base, fake};
}

function append(base, id, patch = {}) {
  DispatchWriteModel.of().appendDispatch(base, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    action: `做点事 ${id}`,
    shard: "",
    status: "open",
    ...patch,
  });
}

function running(base) {
  return WorkersModel.of().listWorkers(base)
    .filter((w) => w.status === "running" || w.status === "starting");
}

function cleanup(base) {
  for (const w of WorkersModel.of().listWorkers(base)) {
    if (w.pid > 0) {
      try {
        process.kill(w.pid);
      } catch {
        /* 已经退出 */
      }
    }
  }
}

test("已领单但没有进程记录时占用一个名额，容量 1 不再拉起第二张", () => {
  const {base, fake} = sandbox();
  try {
    /* 模拟领单后进程记录尚未写入（或被清除）：派单 claimed，但没有任何 worker 记录。 */
    append(base, "D-run", {status: "claimed", worker: "W-missing"});
    for (const id of ["D-2", "D-3", "D-4"]) append(base, id);

    const slots = __testing.occupiedSlots(base, DispatchReadsModel.of().readDispatches(base));
    assert.strictEqual(slots, 1, "claimed 且无进程记录的派单要占一个名额");

    const out = [];
    __testing.fillSlots({
      root: base,
      policy: {
        name: "minimal",
        data: {}
      },
      state: TaskStateModel.of().load(base),
      host: "claude",
      capacity: 1,
      wopts: {cmd: `${fake} {prompt}`},
      throttle: new SchedulingThrottle()
    });

    const rows = DispatchReadsModel.of().readDispatches(base);
    assert.deepStrictEqual(
      rows.filter((d) => d.id !== "D-run").map((d) => d.status),
      ["open", "open", "open"],
      `名额已满时三张就绪单都应留在队列\n${out.join("\n")}`,
    );
    assert.strictEqual(running(base).length, 0, "不应拉起新进程");
  } finally {
    cleanup(base);
  }
});

test("容量 1：三张就绪单只拉起一张，另两张留在队列", () => {
  const {base, fake} = sandbox();
  try {
    for (const id of ["D-1", "D-2", "D-3"]) append(base, id);

    const out = [];
    const cmd = `${fake} {prompt}`;
    __testing.fillSlots({
      root: base,
      policy: {
        name: "minimal",
        data: {}
      },
      state: TaskStateModel.of().load(base),
      host: "claude",
      capacity: 1,
      wopts: {cmd},
      throttle: new SchedulingThrottle()
    });
    assert.strictEqual(running(base).length, 1, `容量 1 只应拉起一个\n${out.join("\n")}`);

    const first = DispatchReadsModel.of().readDispatches(base).filter((d) => d.status === "claimed").map((d) => d.id);
    assert.strictEqual(first.length, 1, "只应有一张派单被领取");

    /* 同一轮内再次填槽（进程仍在）：前一个的进程记录还在，名额仍被占住。 */
    __testing.fillSlots({
      root: base,
      policy: {name: "minimal", data: {}},
      state: TaskStateModel.of().load(base),
      host: "claude",
      capacity: 1,
      wopts: {cmd},
      throttle: new SchedulingThrottle()
    });
    assert.strictEqual(running(base).length, 1, "同一轮再次调度不能拉起第二张");
    assert.strictEqual(
      DispatchReadsModel.of().readDispatches(base).filter((d) => d.status === "open").length,
      2,
      "未派出的两张仍留在队列",
    );

    /* 启动记录：两次填槽之间没有第二张单的启动事件。 */
    const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
    const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
    const starts = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(base)).filter((e) => e.event === "worker_start");
    assert.strictEqual(starts.length, 1, "启动记录中只有一次 worker_start");
  } finally {
    cleanup(base);
  }
});

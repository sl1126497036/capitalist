/**
 * tick 驱动器：只用假阶段验三类出口与空闲时机的语义。
 *
 * 目标是把拆分前的 `break` / `return 0|1` / `continue` 三件事固定到驱动器上：
 * 顺序由表决定，出口由返回值决定，空闲由驱动器统一安排。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {TickService} = require("../dist/service/loop/TickService.js");

function runtime(over = {}) {
  const idles = [];
  const rt = {
    root: "/nonexistent",
    opts: {},
    out: () => {
    },
    detail: () => {
    },
    chosenHost: {id: "test"},
    wopts: {},
    spawnWorkers: false,
    tickSec: 1,
    workerTimeoutSec: 900,
    stuckSec: 600,
    maxWorkers: 1,
    leaseTask: "t",
    myLease: {instance_id: "i"},
    policy0: {name: "default"},
    board: {
      enabled: false,
      serving: null,
      listening: false,
      idle: async (ms) => {
        idles.push(ms);
      },
    },
    printStatus: () => {
    },
    rec: {ticks: 0},
    hot: null,
    lastPolicyError: null,
    recentChangeTicks: [],
    concurrencyOverride: null,
    stopping: false,
    boardDownTicks: 0,
    lastHookHeal: 0,
    stall: {sig: "", ticks: 0, reported: false},
    standby: false,
    doneAnnounced: false,
    prevLive: [],
    summaryRunning: false,
    deps: {step: () => "continue"},
    ...over,
  };
  return {rt, idles};
}

const phase = (name, run) => ({name, run});

test("全部 next：跑满 limit，轮与轮之间按 if-more 空闲一次", async () => {
  const {rt, idles} = runtime({opts: {maxTicks: 3}});
  let seen = 0;
  const out = await TickService.of().runTickLoopWith(rt, [phase("a", () => (seen += 1) || {kind: "next"})]);
  assert.deepEqual(out, {code: 0, announce: true});
  assert.equal(seen, 3);
  /* 3 轮之间 2 次；最后一轮后面没有下一轮，不空转。 */
  assert.deepEqual(idles, [1000, 1000]);
});

test("halt 立即结束，且执行正常收尾（announce）", async () => {
  const {rt, idles} = runtime({opts: {maxTicks: 3}});
  const ran = [];
  const out = await TickService.of().runTickLoopWith(rt, [
    phase("a", () => {
      ran.push("a");
      return {kind: "halt"};
    }),
    phase("b", () => {
      ran.push("b");
      return {kind: "next"};
    }),
  ]);
  assert.deepEqual(out, {code: 0, announce: true});
  assert.deepEqual(ran, ["a"], "halt 之后的阶段不得执行");
  assert.deepEqual(idles, [], "halt 不空闲");
});

test("stop 带退出码并抑制“已停止”播报", async () => {
  const {rt, idles} = runtime({opts: {maxTicks: 3}});
  const out = await TickService.of().runTickLoopWith(rt, [phase("a", () => ({kind: "stop", code: 1}))]);
  assert.deepEqual(out, {code: 1, announce: false});
  assert.deepEqual(idles, []);
});

test("end-tick(always) 在 --once 下也空闲，并跳过后续阶段", async () => {
  const {rt, idles} = runtime({opts: {once: true}});
  const ran = [];
  const out = await TickService.of().runTickLoopWith(rt, [
    phase("a", () => {
      ran.push("a");
      return {kind: "end-tick", sleep: "always"};
    }),
    phase("b", () => {
      ran.push("b");
      return {kind: "next"};
    }),
  ]);
  assert.deepEqual(out, {code: 0, announce: true});
  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(idles, [1000]);
});

test("信号停轮：整表跑完后不再空闲", async () => {
  const {rt, idles} = runtime({opts: {maxTicks: 5}});
  const out = await TickService.of().runTickLoopWith(rt, [
    phase("a", () => {
      rt.stopping = true;
      return {kind: "next"};
    }),
  ]);
  assert.deepEqual(out, {code: 0, announce: true});
  assert.deepEqual(idles, []);
});

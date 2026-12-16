/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * /api/threads 顶层的调度门状态 `gate`。
 *
 * 暂停/恢复后前端要靠它判断列表是否已同步，而不是依赖排队行文案：
 * 没有排队任务时，行内不会出现“全局调度暂停中”，只看行会永远等不到信号。
 * 这里直接走未缓存构建，避开页面级 TTL；HTTP 层缓存清理由命令出口负责。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {PauseModel} = require("../dist/model/record/PauseModel.js");
const {ThreadPageService} = require("../dist/service/board/thread/ThreadPageService.js");

function root() {
  const dir = mkdtempSync(join(tmpdir(), "capitalist-pause-gate-"));
  RootInitModel.of().createTaskRoot({target: "调度门视图", policySpec: "minimal", root: dir});
  return dir;
}

test("未暂停时 gate.paused 为 false 且不带门闩时间", () => {
  const dir = root();
  const page = ThreadPageService.of().buildThreadsPageUncached(dir, 50);
  assert.deepEqual(page.gate, {paused: false, at: ""});
});

test("写入全局暂停门闩后 gate 反映为暂停并给出时间", () => {
  const dir = root();
  PauseModel.of().setPauseGate(dir, "tester", "暂停调度");
  const page = ThreadPageService.of().buildThreadsPageUncached(dir, 50);
  assert.equal(page.gate.paused, true);
  assert.ok(page.gate.at, "门闩时间要随页面下发，便于排查与后续按时间比对");
});

test("删除门闩恢复后 gate 回到未暂停", () => {
  const dir = root();
  PauseModel.of().setPauseGate(dir, "tester", "暂停调度");
  PauseModel.of().removePauseFile(dir);
  const page = ThreadPageService.of().buildThreadsPageUncached(dir, 50);
  assert.deepEqual(page.gate, {paused: false, at: ""});
});

/** 重建任务根：旧数据归档到 `.capitalist_<时间戳>`，新根按全新默认状态生成（不沿用目标与守卫）。 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootCommand} = require("../dist/api/cli/cmd/RootCommand.js");
const {RootRebuildUsecase} = require("../dist/domain/root/RootRebuildUsecase.js");
const {RootRebuildRules} = require("../dist/domain/root/RootRebuildRules.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {SupervisorRecordModel} = require("../dist/model/record/SupervisorRecordModel.js");

const STAMP = "12142027";

function taskRoot(target = "重建测试") {
  const root = mkdtempSync(join(tmpdir(), "capitalist-rebuild-"));
  RootInitModel.of().createTaskRoot({target, policySpec: "minimal", root});
  return root;
}

/** 以命令行参数执行重建：`capitalist rebuild-root --root <root> --stamp <stamp>`。 */
function rebuild(root, stamp = STAMP) {
  return RootCommand.of().cmdRebuildRoot({cmd: "rebuild-root", positional: [], flags: {root, stamp}});
}

function writeArtifact(root, rel, text) {
  const file = join(root, ".capitalist", rel);
  mkdirSync(join(file, ".."), {recursive: true});
  writeFileSync(file, text, "utf8");
}

function runningRecord(root) {
  SupervisorRecordModel.of().saveSupervisor(root, {
    pid: process.pid,
    status: "running",
    started_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    heartbeat_ts: Date.now() / 1000,
    target: "重建测试",
    policy: "minimal",
    tick_sec: 10,
    worker_timeout_sec: 600,
    ticks: 1,
    max_workers: 3,
    worker_host: "generic",
  });
}

test("时间戳形态：8 位数字，按月日时分拼接", () => {
  assert.equal(RootRebuildRules.of().isValidStamp("12142027"), true);
  assert.equal(RootRebuildRules.of().isValidStamp("1214202"), false, "位数不足");
  assert.equal(RootRebuildRules.of().isValidStamp("121420270"), false, "位数超出");
  assert.equal(RootRebuildRules.of().isValidStamp("12-14-202"), false, "非数字");
  assert.equal(RootRebuildRules.of().stampOf(new Date(2026, 11, 14, 20, 27)), "12142027", "月日时分各两位");
  assert.equal(RootRebuildRules.of().stampOf(new Date(2026, 0, 5, 9, 3)), "01050903", "个位数补零");
});

test("重建：旧数据移入归档目录，新根为空目标的默认状态", () => {
  const root = taskRoot();
  writeArtifact(root, "ledger/events.jsonl", '{"event":"old"}\n');
  writeArtifact(root, "sessions/old.jsonl", "{}\n");

  assert.equal(rebuild(root), 0, "重建成功");
  const archive = join(root, ".capitalist_" + STAMP);
  assert.ok(existsSync(join(archive, "ledger", "events.jsonl")), "旧事件随目录归档");
  assert.ok(existsSync(join(archive, "sessions", "old.jsonl")), "旧会话随目录归档");
  assert.ok(!existsSync(join(root, ".capitalist", "sessions", "old.jsonl")), "新根不保留旧产物");

  const state = TaskStateModel.of().load(root);
  assert.ok(state, "新根状态可读");
  assert.equal(state.target, "", "原目标不保留，按全新任务根处理");
  assert.equal(state.policy, "minimal", "守卫恢复为内置通用策略");
  assert.equal(state.policy_fallback, true, "标记为通用回落守卫");
  assert.equal(state.next_action, "", "下一步恢复默认值");
  assert.deepEqual(state.blockers, [], "阻塞项恢复默认值");
  assert.ok(existsSync(join(root, ".capitalist", ".root")), "定位标记目录已建立");
  assert.ok(existsSync(join(root, ".capitalist", "inbox")), "收件目录已建立");
});

test("重建：自定义守卫不写回新根，只随归档保留", () => {
  const root = taskRoot();
  const guardFile = join(root, ".capitalist", "policies", "scope.policy.json");
  mkdirSync(join(guardFile, ".."), {recursive: true});
  writeFileSync(guardFile, JSON.stringify({name: "范围守卫", domain: "测试", redlines: []}), "utf8");
  TaskStateModel.of().update(root, (s) => {
    s.policy = "范围守卫";
    s.policy_path = guardFile;
    s.policy_fallback = false;
  });

  assert.equal(rebuild(root), 0, "重建成功");
  assert.ok(!existsSync(join(root, ".capitalist", "policies", "scope.policy.json")), "新根不沿用旧守卫文件");
  assert.ok(existsSync(join(root, ".capitalist_" + STAMP, "policies", "scope.policy.json")), "旧守卫保留在归档目录，需要时可取回");

  const state = TaskStateModel.of().load(root);
  assert.equal(state.policy, "minimal", "新根守卫名恢复默认");
  assert.equal(state.policy_fallback, true, "新根按通用回落守卫启动");
});

test("重建：旧守卫文件已丢失也不阻塞，仍恢复默认根", () => {
  const root = taskRoot();
  TaskStateModel.of().update(root, (s) => {
    s.policy = "已删除的守卫";
    s.policy_path = join(root, ".capitalist", "policies", "missing.policy.json");
    s.policy_fallback = false;
  });

  assert.equal(rebuild(root), 0, "不依赖旧守卫可读性");
  assert.equal(TaskStateModel.of().load(root).policy, "minimal");
});

test("重建：归档目录已存在时拒绝，旧任务根保持不变", () => {
  const root = taskRoot();
  writeArtifact(root, "ledger/events.jsonl", '{"event":"keep"}\n');
  mkdirSync(join(root, ".capitalist_" + STAMP), {recursive: true});

  assert.equal(rebuild(root), 1, "按失败退出");
  assert.ok(existsSync(join(root, ".capitalist", "ledger", "events.jsonl")), "旧产物仍在原位");
  assert.ok(TaskStateModel.of().load(root), "状态未被改动");
});

test("重建：时间戳不合法时拒绝，不做任何改动", () => {
  const root = taskRoot();
  assert.equal(rebuild(root, "1214202"), 1, "按失败退出");
  assert.ok(existsSync(join(root, ".capitalist", "runtime", "state.json")), "状态仍在原位");
});

test("拉起参数：重建分支不携带旧目标、守卫与并发数，只保留等待 pid 与时间戳", () => {
  const root = taskRoot();
  runningRecord(root);
  const spec = RootRebuildUsecase.of().launchSpec(root, STAMP);
  assert.equal(spec.cwd, root);
  assert.equal(spec.target, "", "旧目标不透传给重建后的监工");
  assert.equal(spec.policy, "");
  assert.equal(spec.workers, 0);
  assert.equal(spec.oldPid, process.pid, "等待当前监工退出后再执行重建");
  assert.deepEqual(spec.rebuild, {stamp: STAMP});
});

test("拉起参数：没有监工记录或归档目录已存在时拒绝", () => {
  const root = taskRoot();
  assert.throws(
    () => RootRebuildUsecase.of().launchSpec(root, STAMP),
    (e) => e.code === "bad_request" && /监工/.test(e.message),
    "没有运行中的监工不能在线重建",
  );

  runningRecord(root);
  mkdirSync(join(root, ".capitalist_" + STAMP), {recursive: true});
  assert.throws(
    () => RootRebuildUsecase.of().launchSpec(root, STAMP),
    (e) => e.code === "bad_request" && /归档目录已存在/.test(e.message),
  );
});

test("看板请求：时间戳格式不合法或没有监工记录时直接拒绝，不拉起任何进程", () => {
  const root = taskRoot();
  assert.throws(
    () => RootRebuildUsecase.of().request(root, "12-14"),
    (e) => e.code === "bad_request" && /8 位归档时间戳/.test(e.message),
  );
  assert.throws(
    () => RootRebuildUsecase.of().request(root, STAMP),
    (e) => e.code === "bad_request" && /监工/.test(e.message),
    "先校验再拉起：没有监工记录时不会遗留等待退出的拉起器进程",
  );
});

test("重建后的状态为新生成的默认状态，写入次数从 1 开始计数", () => {
  const root = taskRoot();
  // 在旧根上多次写入：若重建后的 rev 接着旧值增长，说明状态被沿用而不是重新生成。
  TaskStateModel.of().update(root, (s) => {
    s.next_action = "旧步骤";
  });
  TaskStateModel.of().update(root, (s) => {
    s.next_action = "又一步";
  });
  const before = JSON.parse(readFileSync(join(root, ".capitalist", "runtime", "state.json"), "utf8"));
  assert.equal(rebuild(root), 0);
  const after = JSON.parse(readFileSync(join(root, ".capitalist", "runtime", "state.json"), "utf8"));
  assert.equal(after.version, before.version);
  assert.equal(after.rev, 1, "写入次数重置为 1");
  assert.ok(after.created_at >= before.created_at, "创建时间按本次重建生成");
});

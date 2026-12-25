/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 工作进程命令白名单：唯一来源在 core/guard/permission.ts。
 *
 * 判定与文案分开：名单与判定属于 guard 模块，文案由 API 层生成。
 */

const test = require("node:test");
const assert = require("node:assert");
const {spawnSync} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {WORKER_COMMANDS} = require("../dist/model/rules/PermissionRules.js");
const {PermissionRules} = require("../dist/model/rules/PermissionRules.js");
test("W1：白名单常量完整", () => {
  assert.equal(WORKER_COMMANDS.length, 15, "集合逐字照搬，15 项");
  assert.equal(WORKER_COMMANDS[0], "report");
  assert.equal(WORKER_COMMANDS[WORKER_COMMANDS.length - 1], "history");
  assert.ok(WORKER_COMMANDS.includes("justify"), "补理由命令必须在白名单内");
});

test("W2：判定正确，首尾空格经 trim 归一", () => {
  assert.equal(PermissionRules.of().workerMayRun("report"), true);
  assert.equal(PermissionRules.of().workerMayRun("local-check"), true);
  assert.equal(PermissionRules.of().workerMayRun("justify"), true, "补理由通道对工作进程开放，但该命令没有裁决权");
  assert.equal(PermissionRules.of().workerMayRun(" report"), true, "首尾空格应归一");
  assert.equal(PermissionRules.of().workerMayRun("cancel"), false);
  assert.equal(PermissionRules.of().workerMayRun("close"), false, "旧名同样拒绝");
  assert.equal(PermissionRules.of().workerMayRun("dispatch"), false);
  assert.equal(PermissionRules.of().workerMayRun(""), false);
  assert.equal(PermissionRules.of().workerMayRun("report --x"), false, "整串匹配，不做前缀匹配");
});

test("W3：进程边界不变：工作进程执行监工命令仍以退出码 3 拒绝", () => {
  const bin = join(PKG, "dist", "api", "cli", "CliEntry.js");
  const env = {...process.env, CAPITALIST_WORKER_ID: "W-1", CAPITALIST_LANG: "zh"};
  const blocked = spawnSync(process.execPath, [bin, "cancel", "x"], {env, encoding: "utf8"});
  assert.equal(blocked.status, 3, `工作进程的监工命令要被拒绝：${blocked.stderr}`);
  assert.ok(
    String(blocked.stdout).includes("该命令仅限监工执行"),
    `拒绝文案保持不变：${blocked.stdout}`,
  );
  assert.ok(
    String(blocked.stdout).includes("justify"),
    `拒绝文案应从白名单动态列举可用命令：${blocked.stdout}`,
  );

  const noWorker = {...process.env, CAPITALIST_LANG: "zh"};
  delete noWorker.CAPITALIST_WORKER_ID;
  const free = spawnSync(process.execPath, [bin, "cancel", "x"], {env: noWorker, encoding: "utf8"});
  assert.notEqual(free.status, 3, "没有工作进程身份时不适用白名单");
});

test("W4：名单只有一个来源，CliEntry 不再自持", () => {
  const text = readFileSync(join(PKG, "src", "api", "cli", "CliMain.ts"), "utf8");
  assert.ok(!text.includes("WORKER_ALLOWED"), "cli/CliMain.ts 不得再定义白名单集合");
  assert.ok(text.includes("PermissionRules.of().workerMayRun("), "判定应调用 guard 模块的 workerMayRun");
});

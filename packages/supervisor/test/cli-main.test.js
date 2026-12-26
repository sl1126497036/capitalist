/** 内部结构测试：绑定 dist 内部产物，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 命令行分发的行为快照：命令名是否均由 help 列出、每条命令交由哪个实现处理、退出码与提示文案。
 *
 * 仅守“分发与文案”，不覆盖各命令内部的记录写入（各命令有专门用例覆盖细节）。
 * 可变值（版本号、临时根路径）在断言前归一，其余逐字对照 golden。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync, readFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");
const {spawnSync} = require("node:child_process");

const PKG = resolve(__dirname, "..");
const CLI = join(PKG, "dist", "api", "cli", "CliEntry.js");
const GOLDEN = JSON.parse(readFileSync(join(__dirname, "fixtures", "cli-main.golden.json"), "utf8"));

/** 跑一次真实入口，返回退出码与两路输出。 */
function runCli(args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: {...process.env, CAPITALIST_WORKER_ID: ""},
  });
  return {
    code: typeof r.status === "number" ? r.status : 1,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? "")
  };
}

/** 版本号随发版变化，快照里只留占位。 */
function projectVersion(text) {
  return text.replace(/capitalist \d+\.\d+\.\d+/g, "capitalist <version>");
}

test("帮助：所有命令都列在 help 里，退出码 0", () => {
  const r = runCli(["--help"], PKG);
  assert.equal(r.code, 0, "帮助正常退出");
  const text = projectVersion(r.stdout);
  assert.ok(text.startsWith(`capitalist <version>${GOLDEN.helpTitleSuffix}`), "首行是版本标题");
  for (const cmd of GOLDEN.helpCommands) {
    assert.match(text, new RegExp(`^\\s{2}${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "m"), `帮助里应有命令 ${cmd}`);
  }
});

test("单命令帮助：按命令名取到对应命令的规则，退出码 0", () => {
  for (const cmd of GOLDEN.commandHelp) {
    const r = runCli([cmd, "--help"], PKG);
    assert.equal(r.code, 0, `${cmd} --help 正常退出`);
    assert.ok(r.stdout.trim().length > 0, `${cmd} --help 有内容`);
  }
});

test("命令缩写：与完整命令名等价分发", () => {
  for (const [short, full] of Object.entries(GOLDEN.aliases)) {
    const aliasRun = runCli([short, "--help"], PKG);
    const fullRun = runCli([full, "--help"], PKG);
    assert.equal(aliasRun.code, fullRun.code, `${short} 与 ${full} 退出码一致`);
    assert.equal(aliasRun.stdout, fullRun.stdout, `${short} 与 ${full} 输出一致`);
  }
});

test("未知命令：给出可读提示与退出码 1", () => {
  const r = runCli(["nosuchcmd"], PKG);
  assert.equal(r.code, 1, "未知命令退出码 1");
  assert.equal(projectVersion(r.stderr).split("\n")[0], GOLDEN.unknownCommand, "首行指出未知命令");
});

test("tasks 旧开关：指出子命令写法，不静默忽略，退出码 1", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-cli-"));
  try {
    const r = runCli(["tasks", "--backfill", "--root", root], PKG);
    assert.equal(r.code, 1, "旧开关按失败退出");
    assert.match(r.stderr, /capitalist tasks backfill/, "给出可复制的替代命令");
    assert.ok(!r.stderr.includes("未知命令"), "不停留在未知命令上");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("已移除的 fire：给出替代写法与退出码 1，不落成一屏帮助", () => {
  const r = runCli(["fire", "--req", "x"], PKG);
  assert.equal(r.code, 1, "未执行，按失败退出");
  assert.match(r.stderr, /capitalist fire/, "点明是哪条命令");
  assert.match(r.stderr, /capitalist gate/, "给出替代命令");
  assert.ok(!r.stderr.includes("未知命令"), "不按未知命令处理");
});

test("未建根时的 status：说明缺哪个文件，退出码 1", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-cli-"));
  try {
    const r = runCli(["status", "--root", root], PKG);
    assert.equal(r.code, 1, "没有任务根时退出码 1");
    assert.equal(r.stderr.trim(), `${root}${GOLDEN.missingRootSuffix}`, "提示里带上任务根路径");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("宿主清单：--json 输出的宿主 id 与顺序与 golden 一致", () => {
  const r = runCli(["hosts", "--json"], PKG);
  assert.equal(r.code, 0, "hosts 正常退出");
  const rows = JSON.parse(r.stdout);
  assert.deepEqual(rows.map((x) => x.id), GOLDEN.hostIds, "宿主 id 列表一致");
  assert.ok(rows.every((x) => Array.isArray(x.capabilities) && x.capabilities.length > 0), "每个宿主都声明了能力");
});

test("init 后 status：在指定目录建立任务根，状态可读回", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-cli-"));
  try {
    const init = runCli(["init", GOLDEN.initTarget, "--root", root], root);
    assert.equal(init.code, 0, `init 成功：${init.stdout}${init.stderr}`);
    assert.ok(existsSync(join(root, ".capitalist", "runtime", "state.json")), "状态文件已写入");

    const status = runCli(["status", "--root", root], root);
    assert.equal(status.code, 0, `status 成功：${status.stderr}`);
    for (const line of GOLDEN.initStatusLines) {
      assert.ok(status.stdout.includes(line), `status 输出包含“${line}”`);
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

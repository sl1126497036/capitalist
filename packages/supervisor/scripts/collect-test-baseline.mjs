/**
 * 采集既有失败用例基线。
 *
 * 逐个测试文件运行 `node --test`（TAP 输出），解析 `not ok` 用例，写入
 * `test/baseline.failing.json`。后续重构以此为“不得新增失败”对照：
 * 基线之外出现的失败必须当场修复或登记原因。
 *
 * 用法：
 *   node scripts/collect-test-baseline.mjs            # 采集并写入基线；新增失败会被拒绝
 *   node scripts/collect-test-baseline.mjs --force    # 承认新增失败，连同原因一并写入提交说明
 *   node scripts/collect-test-baseline.mjs --check    # 只对照现有基线，不写盘
 *
 * 默认拒绝登记新失败：基线是已登记的技术债，只允许随修复收缩。
 * 否则一次采集即会将新增失败的用例记为“既有失败”。
 *
 * 前置：先 `npm run build`，测试依赖 `dist/` 产物。
 */

import {spawnSync} from "node:child_process";
import {readdirSync, readFileSync, writeFileSync, existsSync} from "node:fs";
import {join, relative} from "node:path";

const PKG = join(import.meta.dirname, "..");
const TEST_DIR = join(PKG, "test");
const BASELINE_FILE = join(TEST_DIR, "baseline.failing.json");
const CHECK = process.argv.includes("--check");
const FORCE = process.argv.includes("--force");

const files = readdirSync(TEST_DIR)
  .filter((f) => f.endsWith(".test.js"))
  .sort();

/** 解析单文件 TAP 输出，返回失败用例名列表。 */
function failedNames(tap) {
  const names = [];
  const re = /^\s*not ok\s+\d+\s+-\s+(.*)$/gm;
  let m;
  while ((m = re.exec(tap)) !== null) {
    const name = m[1].trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

const filesReport = {};
let totalFailed = 0;

for (const file of files) {
  const rel = relative(PKG, join(TEST_DIR, file)).split("/").join("/");
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", join(TEST_DIR, file)],
    {encoding: "utf8", timeout: 30_000, cwd: PKG},
  );
  const failed = failedNames(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  if (failed.length > 0) {
    filesReport[rel] = failed;
    totalFailed += failed.length;
  }
}

const baseline = {
  version: 1,
  generatedAt: new Date().toISOString(),
  command: "CAPITALIST_TEST_CONCURRENCY=1 node scripts/run-tests.mjs",
  totalFailed,
  files: filesReport,
};

if (CHECK) {
  if (!existsSync(BASELINE_FILE)) {
    console.error("[baseline] 基线文件不存在，先不带 --check 采集一次。");
    process.exit(2);
  }
  const prev = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
  const prevSet = keysOf(prev.files);
  const currentSet = keysOf(filesReport);
  const added = [...currentSet].filter((n) => !prevSet.has(n));
  const removed = [...prevSet].filter((n) => !currentSet.has(n));
  console.log(`[baseline] 现有失败 ${prev.totalFailed ?? prevSet.size}，当前 ${totalFailed}。`);
  if (removed.length > 0) console.log(`[baseline] 已修复 ${removed.length} 项：\n  ${removed.join("\n  ")}`);
  if (added.length > 0) {
    console.error(`[baseline] 新增失败 ${added.length} 项：\n  ${added.join("\n  ")}`);
    process.exit(1);
  }
  console.log("[baseline] 无新增失败。");
} else {
  if (existsSync(BASELINE_FILE)) {
    const prev = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
    const prevSet = keysOf(prev.files);
    const currentSet = keysOf(filesReport);
    const added = [...currentSet].filter((k) => !prevSet.has(k));
    const removed = [...prevSet].filter((k) => !currentSet.has(k));
    if (added.length > 0 && !FORCE) {
      console.error(`[baseline] 本次出现 ${added.length} 项基线之外的失败，已拒绝写入：`);
      for (const line of added.slice(0, 30)) console.error(`  ${line}`);
      console.error("[baseline] 先修复这些失败；确属既有问题，再带 --force 登记并写明原因。");
      process.exit(1);
    }
    if (removed.length > 0) console.log(`[baseline] 本次已通过、将从基线移除 ${removed.length} 项。`);
  }
  writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n");
  console.log(`[baseline] 已写入 ${BASELINE_FILE}：${Object.keys(filesReport).length} 个文件，${totalFailed} 个失败用例。`);
}

/** 基线里的失败按 `文件::用例名` 记录：同名用例换至其他文件仍计为新失败。 */
function keysOf(files) {
  const out = new Set();
  for (const [file, names] of Object.entries(files ?? {})) {
    for (const name of names) out.add(`${file}::${name}`);
  }
  return out;
}

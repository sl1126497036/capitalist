/**
 * 采集风格与架构机检基线（S1–S9、A1–A13）。
 *
 * 判据在 `scripts/style-rules.js`，与 `test/style.test.js` 共用同一套扫描。
 * 存量命中写入 `test/style.baseline.json`，后续只允许减少，新增命中判为失败。
 *
 * 用法：
 *   node scripts/collect-style-baseline.mjs            # 采集并写入基线；上调任何规则都会被拒绝
 *   node scripts/collect-style-baseline.mjs --force    # 承认上调，连同原因一并写入提交说明
 *   node scripts/collect-style-baseline.mjs --check    # 只对照，不写盘
 *
 * 默认拒绝上调：存量命中只允许减少。如需放宽，必须显式带 `--force`，
 * 否则一次无意的采集会将新增命中误记为存量。
 */

import {readFileSync, writeFileSync, existsSync} from "node:fs";
import {join} from "node:path";
import styleRules from "./style-rules.js";

const {scanSource, toBaseline} = styleRules;

const PKG = join(import.meta.dirname, "..");
const SRC = join(PKG, "src");
const BASELINE_FILE = join(PKG, "test", "style.baseline.json");
const CHECK = process.argv.includes("--check");
const FORCE = process.argv.includes("--force");

const measured = scanSource(SRC, PKG);
const rules = toBaseline(measured);

if (CHECK) {
  if (!existsSync(BASELINE_FILE)) {
    console.error("[style-baseline] 基线不存在，先不带 --check 采集一次。");
    process.exit(2);
  }
  const prev = JSON.parse(readFileSync(BASELINE_FILE, "utf8")).rules;
  let added = 0;
  for (const [id, rule] of Object.entries(rules)) {
    const before = prev[id]?.cap ?? 0;
    if (rule.cap > before) {
      console.error(`[style-baseline] ${id} 命中 ${rule.cap}，基线 ${before}：新增 ${rule.cap - before}`);
      added += rule.cap - before;
    }
  }
  if (added > 0) {
    console.error(`[style-baseline] 共新增 ${added} 处命中。`);
    process.exit(1);
  }
  console.log("[style-baseline] 无新增命中。");
} else {
  const prev = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, "utf8")).rules ?? {} : null;
  const rises = [];
  for (const [id, rule] of Object.entries(rules)) {
    const before = prev?.[id]?.cap ?? 0;
    if (rule.cap > before) rises.push(`  ${id}: 基线 ${before} → 命中 ${rule.cap}`);
  }
  if (rises.length > 0 && !FORCE) {
    console.error("[style-baseline] 以下规则命中数超过基线，已拒绝写入：");
    for (const line of rises) console.error(line);
    console.error("[style-baseline] 先消除新增命中；确属判据需要放宽，再带 --force 重新运行并写明原因。");
    process.exit(1);
  }
  const baseline = {version: 1, generatedAt: new Date().toISOString(), rules};
  writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n");
  console.log(`[style-baseline] 已写入 ${BASELINE_FILE}`);
  for (const [id, rule] of Object.entries(rules)) console.log(`  ${id}: ${rule.cap}`);
}

/*
 * 失败基线的比对逻辑：TAP 解析、按文件归属、与已登记清单相减。
 *
 * 这套判据决定流水线是否判红，单独立测：解析错一处，要么放过新失败，要么把既有失败判红。
 */

const test = require("node:test");
const assert = require("node:assert");

// 脚本是 ESM，测试是 CJS：Node 20 及以前不支持 require(ESM)，统一走动态 import。
const load = () => import("../scripts/tap-baseline.mjs");

const PKG = "/repo/packages/supervisor";

// 两个文件各有一条失败，另有一个同名用例落在不同文件。
const TAP = [
  "TAP version 13",
  "# Subtest: test/alpha.test.js",
  "    # Subtest: 甲用例",
  "    not ok 1 - 甲用例",
  "      ---",
  "      duration_ms: 3.1",
  "      location: '/repo/packages/supervisor/test/alpha.test.js:12:1'",
  "      ...",
  "    ok 2 - 乙用例",
  "    not ok 3 - 同名用例",
  "      ---",
  "      location: '/repo/packages/supervisor/test/alpha.test.js:20:1'",
  "      ...",
  "# Subtest: test/beta.test.js",
  "    not ok 1 - 同名用例",
  "      ---",
  "      location: '/repo/packages/supervisor/test/beta.test.js:8:1'",
  "      ...",
  "# fail 3",
].join("\n");

test("解析：失败行按 location 归到文件，同名用例不合并", async () => {
  const {parseTapFailures} = await load();
  const rows = parseTapFailures(TAP, PKG);
  assert.deepStrictEqual(rows.map((r) => r.key), [
    "test/alpha.test.js::甲用例",
    "test/alpha.test.js::同名用例",
    "test/beta.test.js::同名用例",
  ]);
});

test("解析：没有 location 的失败行不计入，避免错记到别的文件", async () => {
  const {parseTapFailures} = await load();
  assert.deepStrictEqual(parseTapFailures("not ok 1 - 脱离上下文的失败\n", PKG), []);
});

test("比对：基线内的失败放行，基线外的新失败单列", async () => {
  const {parseTapFailures, baselineKeys, classifyFailures} = await load();
  const known = baselineKeys({files: {"test/alpha.test.js": ["甲用例"]}});
  const {fresh, fixed, total} = classifyFailures(parseTapFailures(TAP, PKG), known);
  assert.equal(total, 3);
  assert.deepStrictEqual(fresh.map((f) => f.key), [
    "test/alpha.test.js::同名用例",
    "test/beta.test.js::同名用例",
  ]);
  assert.deepStrictEqual(fixed, []);
});

test("比对：本次通过但基线仍保留的，列为可收紧", async () => {
  const {parseTapFailures, baselineKeys, classifyFailures} = await load();
  const known = baselineKeys({files: {"test/alpha.test.js": ["甲用例", "已修复用例"]}});
  const failures = parseTapFailures(TAP, PKG).filter((f) => f.key === "test/alpha.test.js::甲用例");
  const {fresh, fixed} = classifyFailures(failures, known);
  assert.deepStrictEqual(fresh, []);
  assert.deepStrictEqual(fixed, ["test/alpha.test.js::已修复用例"]);
});

test("比对：全部失败都在基线内时不产生新失败", async () => {
  const {parseTapFailures, baselineKeys, classifyFailures} = await load();
  const known = baselineKeys({
    files: {
      "test/alpha.test.js": ["甲用例", "同名用例"],
      "test/beta.test.js": ["同名用例"],
    },
  });
  const {fresh, fixed} = classifyFailures(parseTapFailures(TAP, PKG), known);
  assert.deepStrictEqual(fresh, []);
  assert.deepStrictEqual(fixed, []);
});

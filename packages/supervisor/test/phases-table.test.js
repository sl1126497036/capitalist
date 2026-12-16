/**
 * tick 阶段表的结构守卫。
 *
 * 顺序的唯一来源是 `phases/PhaseTable.ts`：顺序被误改、阶段缺文件、或阶段回头 import `loop.ts`，
 * 都让本文件直接失败。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readdirSync, readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const SRC = join(PKG, "src/service/");
const PHASES_DIR = join(SRC, "loop/phases");

const EXPECTED_ORDER =
  "preflight,heartbeat,board-reload,stop,state,landing,standby,tick-meta,policy,directives,workers,recover,dispatch,post-dispatch,history";

const table = require("../dist/service/loop/phases/PhaseTable.js");

test("阶段表顺序固定，与阶段约定逐项一致", () => {
  assert.equal(table.TICK_PHASE_ORDER, EXPECTED_ORDER);
  assert.deepEqual(
    table.TICK_PHASES.map((p) => p.name),
    EXPECTED_ORDER.split(","),
  );
});

test("阶段是数据：每条有 run，名字唯一且为短横线小写", () => {
  assert.equal(table.TICK_PHASES.length, 15);
  const names = table.TICK_PHASES.map((p) => p.name);
  assert.equal(new Set(names).size, names.length, "阶段名不得重复");
  for (const p of table.TICK_PHASES) {
    assert.equal(typeof p.run, "function", `${p.name} 缺少 run`);
    assert.match(p.name, /^[a-z]+(-[a-z]+)*$/, `${p.name} 不是短横线小写`);
  }
});

test("每个阶段名对应 phases 下的一个文件，反之亦然", () => {
  const files = readdirSync(PHASES_DIR)
    .filter((f) => f.endsWith(".ts") && f !== "Types.ts" && f !== "PhaseTable.ts")
    .map((f) => f.replace(/\.ts$/, ""));
  // 阶段文件名即类名：`<驼峰阶段名>Phase`。
  const className = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase()).replace(/^./, (c) => c.toUpperCase()) + "Phase";
  const fromTable = table.TICK_PHASES.map((p) => className(p.name));
  assert.deepEqual([...fromTable].sort(), [...files].sort(), "阶段文件与表项必须一一对应");

  /* 表里逐条 import 各阶段：这是唯一 import 单个阶段文件的地方。 */
  const tableSrc = readFileSync(join(PHASES_DIR, "PhaseTable.ts"), "utf8");
  for (const f of files) {
    assert.ok(tableSrc.includes(`from "./${f}"`), `table.ts 没有引入 ${f}`);
  }
});

test("阶段不得回头 import loop.ts，阶段之间不互相 import", () => {
  /* 唯一允许的阶段间依赖：待命轮要消费面板指令，`standby` 复用 `directives` 的同一入口，
     不另起一套指令处理结构。`PhaseTable.ts` 是装配点，本身需要 import 各阶段，不在此列；
     `Types.ts` 是契约文件，不算阶段。 */
  const ALLOWED = new Set(["StandbyPhase.ts -> ./DirectivesPhase"]);
  const offenders = [];
  for (const f of readdirSync(PHASES_DIR).filter((x) => x.endsWith(".ts") && x !== "PhaseTable.ts")) {
    const text = readFileSync(join(PHASES_DIR, f), "utf8");
    if (/from "(?:\.\.\/)+loop"/.test(text)) offenders.push(`${f}: 反向 import loop`);
    for (const m of text.matchAll(/from "\.\/([a-zA-Z]+)"/g)) {
      if (m[1] === "Types" || ALLOWED.has(`${f} -> ./${m[1]}`)) continue;
      offenders.push(`${f}: 阶段之间互相 import ./${m[1]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("主循环文件不再持有阶段顺序", () => {
  const loopSrc = readFileSync(join(SRC, "LoopService.ts"), "utf8");
  assert.ok(!loopSrc.includes("TICK_PHASES"), "LoopService.ts 不得出现阶段表");
  assert.ok(!/from "\.\/loop\/phases\/(?!types")/.test(loopSrc), "LoopService.ts 不得直接 import 单个阶段");
});

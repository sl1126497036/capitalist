/**
 * 分层守卫（适配层）：依赖方向的硬约束。
 *
 * 与 `layering.test.js` 分开放：那份的规则 3 当前为红（宿主名出现在注释与必要文案里），
 * 新判据并进去就分不清“新规则失败”与“旧规则一直失败”。
 *
 * 两条规则的违规上限都是 0，不设基线、不设白名单：
 * “引了一处业务层”不会因为只引了一处而变合理。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readdirSync, readFileSync, statSync, existsSync} = require("node:fs");
const {join, relative, resolve, sep} = require("node:path");

const PKG = resolve(__dirname, "..");
const SRC = join(PKG, "src");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function rel(file) {
  return relative(PKG, file).split(sep).join("/");
}

function importsOf(text) {
  return [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
}

test("A1：适配层不直接引业务层，组装根唯一", () => {
  /*
   * 适配层 = 换一个宿主就要改的代码：`src/adapter/agent/**` 与 `src/adapter/install/**`（架构稿 §2.3）。
   * 它只能引 core（Model / kernel），需要业务取值时由组装根经端口传入。
   */
  const ADAPTER = [join(SRC, "adapter", "agent"), join(SRC, "adapter", "install")];
  const FORBIDDEN = /from "(?:\.\.\/)+(service|api)\//;

  const offenders = [];
  for (const dir of ADAPTER) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      if (FORBIDDEN.test(readFileSync(file, "utf8"))) {
        offenders.push(`${rel(file)} 直接引了业务层`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `适配层出现了对业务层的直接引用：\n${offenders.join("\n")}\n` +
    "业务取值经 src/adapter/agent/ports.ts 声明、由 src/WireHook.ts 装配后传入。",
  );

  /*
   * 组装根唯一：同时引 `./service/` 与 `./adapter/agent/` 的顶层文件只允许 WireHook.ts。
   * 规则只放行一个路径字面量，不按目录放行，避免例外口子越开越大。
   */
  const roots = [];
  for (const name of readdirSync(SRC)) {
    const full = join(SRC, name);
    if (!statSync(full).isFile() || !name.endsWith(".ts")) continue;
    const text = readFileSync(full, "utf8");
    const touchesService = /from "\.\/service\//.test(text);
    const touchesAdapter = /from "\.\/adapter\/agent\//.test(text);
    if (touchesService && touchesAdapter) roots.push(rel(full));
  }
  assert.deepEqual(
    roots.sort(),
    ["src/WireHook.ts"],
    `同时引用 Service 与适配层的顶层文件必须只有 src/WireHook.ts，实际：${roots.join(", ") || "（无）"}`,
  );
});

test("A2：kernel 区不引内部子目录", () => {
  /*
   * kernel 区顶层文件（Errors / Lang / Types）是公共能力的契约层：只允许 `node:*` 与同区文件，
   * 不引子目录、不上跳。守卫文件若引了 `kernel/util/*`，说明它把实现拉进了契约层。
   */
  const KERNEL = readdirSync(SRC + "/kernel")
    .filter((n) => n.endsWith(".ts"))
    .map((n) => join(SRC, "kernel", n));
  const ALLOWED = /^(?:node:[^/]+|\.\/[A-Za-z]+)$/;

  const offenders = [];
  for (const file of KERNEL) {
    if (!existsSync(file)) continue;
    for (const spec of importsOf(readFileSync(file, "utf8"))) {
      if (!ALLOWED.test(spec)) offenders.push(`${rel(file)} -> ${spec}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `kernel 区引了内部子目录或上层模块：\n${offenders.join("\n")}\n` +
    "公共能力只依赖 node 与同区文件；需要更多能力时把实现上移，不要向下引。",
  );
});

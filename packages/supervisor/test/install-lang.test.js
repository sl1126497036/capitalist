/**
 * 安装器的输出语言：`-cn` / `-en` 显式指定 > `CAPITALIST_LANG` > 系统语言 > 英文。
 *
 * 只守语言判定与开关接线。菜单与结果正文的措辞不在这里逐字比对——那是文案，不是契约。
 */

const test = require("node:test");
const assert = require("node:assert");
const {spawnSync} = require("node:child_process");
const {resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const CLI = resolve(PKG, "dist", "api", "cli", "CliEntry.js");
const {Lang} = require(resolve(PKG, "dist", "kernel", "Lang"));

const LANG_KEYS = ["CAPITALIST_LANG", "LC_ALL", "LC_MESSAGES", "LANG"];

/** 在给定环境变量下解析语言，返回是否中文；结束后恢复进程环境。 */
function picksZh(explicit, env) {
  const saved = new Map(LANG_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of LANG_KEYS) delete process.env[key];
    Object.assign(process.env, env);
    Lang.of().select(explicit);
    return Lang.of().t("en", "zh") === "zh";
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** 运行一次真实入口，只取两路输出。 */
function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: PKG,
    encoding: "utf8",
    timeout: 30_000,
    env: {...process.env, CAPITALIST_WORKER_ID: ""},
  });
  return {stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "")};
}

test("安装器语言：命令行取值优先于环境变量与系统语言", () => {
  assert.equal(picksZh("en", {CAPITALIST_LANG: "zh", LANG: "zh_CN.UTF-8"}), false);
  assert.equal(picksZh("cn", {CAPITALIST_LANG: "en", LANG: "en_US.UTF-8"}), true);
});

test("安装器语言：未给开关时 CAPITALIST_LANG 优先于系统语言", () => {
  assert.equal(picksZh(undefined, {CAPITALIST_LANG: "zh", LANG: "en_US.UTF-8"}), true);
  assert.equal(picksZh(undefined, {CAPITALIST_LANG: "en", LANG: "zh_CN.UTF-8"}), false);
});

test("安装器语言：系统语言按 LC_ALL / LC_MESSAGES / LANG 顺序取值", () => {
  assert.equal(picksZh(undefined, {LANG: "zh_CN.UTF-8"}), true);
  assert.equal(picksZh(undefined, {LANG: "zh_CN.UTF-8", LC_ALL: "en_US.UTF-8"}), false);
  assert.equal(picksZh(undefined, {LANG: "en_US.UTF-8", LC_MESSAGES: "zh_CN.UTF-8"}), true);
});

test("安装器语言：中文以外的语种按英文输出", () => {
  assert.equal(picksZh(undefined, {LANG: "ja_JP.UTF-8"}), false);
  assert.equal(picksZh(undefined, {LANG: "de_DE.UTF-8"}), false);
});

test("cap install -en / -cn：非交互提示的语言随开关，且 -cn 不被视为宿主名", () => {
  const en = run(["install", "-en"]);
  assert.match(en.stderr, /No host selected/, `实际输出：${en.stderr}`);

  const zh = run(["install", "-cn"]);
  assert.match(zh.stderr, /未指定宿主/, `实际输出：${zh.stderr}`);
  assert.doesNotMatch(zh.stderr, /未知的宿主/, `实际输出：${zh.stderr}`);
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 登记通道的免检识别。
 *
 * `justify` 是解除本机边界的唯一入口，该入口自身必须先通过边界判定，否则形成“要放行必须先放行”的循环，
 * 登记通道无法使用。识别过宽会让任意命令借 `justify` 字样绕过边界，过窄会让登记动作被
 * 被自身试图解除的规则拦截，两个方向都有代价，因此逐形态固定用例。
 */

const test = require("node:test");
const assert = require("node:assert");
const {spawnSync} = require("node:child_process");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {CmdParseRules} = require("../dist/model/rules/CmdParseRules.js");
/** 应当免检的形态：都是本命令行入口后紧跟 `justify`。 */
const ALLOWED = [
  'capitalist justify "/etc/hosts" "核对解析"',
  'cap justify "/etc/hosts" "核对解析"',
  'capitalist.js justify x y',
  'npx capitalist justify "/etc/hosts" r',
  'node packages/supervisor/dist/api/cli/CliEntry.js justify "/etc/hosts" r',
  'node /abs/path/dist/api/cli/CliEntry.js justify x r',
  'rm -rf /tmp/a && capitalist justify /tmp/a "清理临时目录"',
  'cd /tmp; capitalist justify /tmp/x r',
  'CAPITALIST_ROOT=/tmp capitalist justify /tmp/x r',
];

/** 不应免检的形态：不是登记动作，或入口不是本命令行。 */
const DENIED = [
  "",
  "git status",
  "capitalist status",
  'capitalist justify-x "/etc/hosts" r',
  'echo "capitalist justify /etc/hosts r"',
  "cat notes.txt | grep justify",
  'node -e "console.log(1)" justify',
  'node /other/project/main.js justify x y',
  'python justify.py "/etc/hosts"',
  "capitall justify x y",
];

test("登记动作的免检识别：应当放行的形态", () => {
  for (const cmd of ALLOWED) {
    assert.equal(CmdParseRules.of().isJustifyInvocation(cmd), true, `应识别为登记动作：${cmd}`);
  }
});

test("登记动作的免检识别：不应放行的形态", () => {
  for (const cmd of DENIED) {
    assert.equal(CmdParseRules.of().isJustifyInvocation(cmd), false, `不应识别为登记动作：${cmd}`);
  }
});

test("登记动作的免检识别：引号内的分隔符不切段", () => {
  /* 理由中含 `;` 时若切段失败，结果会退化为“未找到 justify”。 */
  assert.equal(CmdParseRules.of().isJustifyInvocation('capitalist justify "/tmp/a" "先备份；再删除"'), true);
});

test("登记动作的免检识别：同包的绝对路径入口", () => {
  const own = join(__dirname, "..", "dist", "api", "cli", "CliEntry.js");
  assert.equal(CmdParseRules.of().isJustifyInvocation(`node "${own}" justify /tmp/x r`), true);
});

test("没有匹配申请时明确报错，不误报已提交", () => {
  /* 理由只能补到已被拦下的申请上。凭空提交等于给了一个不存在的批准预期。 */
  const root = mkdtempSync(join(tmpdir(), "capitalist-justify-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  const r = spawnSync(
    process.execPath,
    [join(__dirname, "..", "dist", "api", "cli", "CliEntry.js"), "justify", "/tmp/probe-path", "核对文案", "--root", root],
    {encoding: "utf8"},
  );
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  assert.notEqual(r.status, 0, `没有申请时不应报成功：${out}`);
  assert.ok(out.includes("没有匹配的待裁决申请"), `要说明缺什么：${out}`);
  assert.ok(!out.includes("已提交申请"), `不能写成已经提交：${out}`);
});

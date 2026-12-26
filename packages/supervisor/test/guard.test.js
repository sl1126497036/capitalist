/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/** 判定核心的回归测试：路径抽取、本机边界、红线。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {LocalGuardRules} = require("../dist/model/rules/LocalGuardRules.js");
const {PolicyGateRules} = require("../dist/model/rules/PolicyGateRules.js");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");

const ROOT = join(tmpdir(), "capitalist-guard-root");
const minimal = PolicyModel.of().loadPolicy("minimal");

test("POSIX 绝对路径可被提取，使 /etc 与 /var/log 配置项生效", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("cat /etc/passwd", ROOT), ["/etc/passwd"]);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("rm -rf /var/log/app", ROOT), ["/var/log/app"]);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("--path=/usr/share/x", ROOT), ["/usr/share/x"]);
});

test("家目录写法保持原样，交给 normLocal 展开", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("cat ~/.ssh/config", ROOT), ["~/.ssh/config"]);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("cat ~\\AppData\\x", ROOT), ["~\\AppData\\x"]);
});

test("Windows 盘符路径仍然能抽出来（保持既有能力不回退）", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("type C:\\Windows\\win.ini", ROOT), ["C:\\Windows\\win.ini"]);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("type C:/Windows/win.ini", ROOT), ["C:/Windows/win.ini"]);
});

test("引号里的带空格路径整体取出，不被空白截断", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths('cp "C:/Users/a/User Data/x" .', ROOT), [
    "C:/Users/a/User Data/x",
  ]);
});

test("shell 反斜杠转义的空格不截断路径", () => {
  const spaced = join(tmpdir(), "capitalist guard space");
  mkdirSync(spaced, {recursive: true});
  const escaped = spaced.replace(/ /g, "\\ ");
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths(`ls ${escaped}`, ROOT), [spaced]);
});

test("URL 里的路径不算本机路径", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("curl https://example.com/api", ROOT), []);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("git clone https://g.com/a/b.git /tmp/x", ROOT), ["/tmp/x"]);
});

test("没有路径的命令不产生路径", () => {
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("ls -la", ROOT), []);
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("git status", ROOT), []);
  // 相对路径不在本层提取（与 Python 版一致）：该路径位于任务根内，本就放行；
  // 删除场景由 extractDeleteArgs 单独判，不靠这里
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("grep -r 'DROP TABLE' ./migrations", ROOT), []);
});

test("敏感路径按 POSIX 写法命中（/etc / /var/log 是守卫里真实存在的配置项）", () => {
  const hit = LocalGuardRules.of().localCheck(minimal, ROOT, ["/etc/passwd"], "read");
  assert.equal(hit.decision, "deny");
});

test("~/.ssh 下的普通文件也会被拦截（不靠文件名判断）", () => {
  // `id_rsa` 会在 sensitive_names 里命中；`config` 不在，只能靠 sensitive_paths 判定
  const hit = LocalGuardRules.of().localCheck(minimal, ROOT, ["~/.ssh/config"], "read");
  assert.equal(hit.decision, "deny");
});

test("任务根以内放行，根外要理由", () => {
  const inside = LocalGuardRules.of().localCheck(minimal, ROOT, [join(ROOT, "docs", "a.md")], "read");
  assert.equal(inside.decision, "allow");

  // 命令原文里的 .. 不会经过 path.join，这里用字符串拼接还原真实输入形态
  const outside = LocalGuardRules.of().localCheck(minimal, ROOT, [`${ROOT}/../elsewhere/a.md`], "read");
  assert.equal(outside.decision, "justify");
});

test("含 .. 的绝对路径按消点后的位置判定，不能靠字符串前缀蒙过边界", () => {
  const escape = `${ROOT}/../../../etc/passwd`;
  const hit = LocalGuardRules.of().localCheck(minimal, ROOT, [escape], "read");
  assert.notEqual(hit.decision, "allow", "穿越到任务根以外必须拦截");
  assert.ok(!LocalGuardRules.of().normLocal(escape, ROOT).includes(".."), "归一后不应残留 ..");

  const stay = LocalGuardRules.of().localCheck(minimal, ROOT, [`${ROOT}/docs/../a.md`], "read");
  assert.equal(stay.decision, "allow", "消点不能把根内路径误判成越界");
});

test("sensitive_globs 生效：通配的凭据类型按文件名判定", () => {
  // minimal 的 local_guard 把 *.pem / *.key 写在 sensitive_globs，两处判定同源
  const outside = LocalGuardRules.of().localCheck(minimal, ROOT, ["/tmp/x/server.pem"], "read");
  assert.equal(outside.decision, "deny");
  assert.ok(outside.hits.some((h) => h.why.includes("*.pem")));

  const inside = LocalGuardRules.of().localCheck(minimal, ROOT, [join(ROOT, "server.pem")], "read");
  assert.equal(inside.decision, "justify", "根内凭据转申请，不直接拒");
});

test("根外删除转申请，不直接拒绝也不直接批准", () => {
  const outside = LocalGuardRules.of().localCheck(minimal, ROOT, ["/tmp/other"], "delete");
  /* 根外删除由监工裁决：本层只标出需要申请，批准判据在 core/guard/requests。 */
  assert.equal(outside.decision, "justify");
});

test("删除目标不确定时拒绝：通配符与缺失目标语义不同，但都不放行", () => {
  assert.equal(LocalGuardRules.of().extractDeleteArgs("rm -rf *").unsafe, true);
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs("rm -rf").targets, []);
  assert.equal(LocalGuardRules.of().detectAction("rm -rf a"), "delete");
  assert.equal(LocalGuardRules.of().detectAction("echo hi > a.txt"), "write");
  assert.equal(LocalGuardRules.of().detectAction("ls"), "read");
});

test("输出重定向不把只读命令误判为写入", () => {
  // 丢弃输出与描述符复制不算写入：`2>&1`、`2>/dev/null`、`&>/dev/null`
  assert.equal(LocalGuardRules.of().detectAction("./mvnw -v 2>&1 | head -12"), "read");
  assert.equal(LocalGuardRules.of().detectAction("ls /x 2>/dev/null"), "read");
  assert.equal(LocalGuardRules.of().detectAction("cmd &>/dev/null"), "read");
  // 指向真实文件的重定向仍是写入：覆盖、追加、&> 文件、混合 2>&1
  assert.equal(LocalGuardRules.of().detectAction("cmd > out.txt"), "write");
  assert.equal(LocalGuardRules.of().detectAction("cmd >> log 2>&1"), "write");
  assert.equal(LocalGuardRules.of().detectAction("cmd &> /tmp/log"), "write");
});

test("说明参数与 grep 模式中的路径不作为访问目标", () => {
  // --note 说明中提及的路径不是访问目标
  assert.deepEqual(
    LocalGuardRules.of().extractLocalPaths('capitalist report 1-1 done --note "/usr/libexec/java_home"', ROOT),
    [],
  );
  // grep 的 -e 模式为正则表达式，而非文件路径
  assert.deepEqual(LocalGuardRules.of().extractLocalPaths("grep -e '/target/' file", ROOT), []);
  // node -e 内联代码中的文件访问不得被误剥离（防回归）
  assert.deepEqual(
    LocalGuardRules.of().extractLocalPaths('node -e "require(\'fs\').readFileSync(\'/etc/passwd\')"', ROOT),
    ["/etc/passwd"],
  );
});

test("脚本删除 API 也能抽出目标（否则理由会错成“没给出目标”）", () => {
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs("python -c \"shutil.rmtree('/home/user')\"").targets, [
    "/home/user",
  ]);
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs("python3 -c 'import os; os.remove(\"/etc/x\")'").targets, [
    "/etc/x",
  ]);
  // 真实路径里的括号不能被截短：截短的方向是“看似在任务根内”，属于漏判
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs("rm -rf a)b").targets, ["a)b"]);
});

test("多行 bash -c 脚本中的删除命令不会被换行绕过", () => {
  const cmd = [
    "bash -c '",
    "set -e",
    "cd test/test1",
    "cd ../test2",
    "cd ..",
    "rm -rf ./test2",
    "'; echo EXIT=$?",
  ].join("\n");

  assert.equal(LocalGuardRules.of().detectAction(cmd), "delete");
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs(cmd), {
    targets: ["./test2"],
    unsafe: false,
  });
});

test("引号内的删除说明不会被当成真实删除命令", () => {
  const cmd = `capitalist report 5-1 done --note "执行 rm -rf ./test2 后完成" ` +
    `--evidence "bash -c 'rm -rf ./test2'"`;

  assert.equal(LocalGuardRules.of().detectAction(cmd), "read");
  assert.deepEqual(LocalGuardRules.of().extractDeleteArgs(cmd), {targets: [], unsafe: false});
});

test("带空格的引号目标和 Python 关键字参数按单个实参解析", () => {
  assert.deepEqual(
    LocalGuardRules.of().extractDeleteArgs(`bash -c 'rm -rf "./dir with space"'`),
    {targets: ["./dir with space"], unsafe: false},
  );
  assert.deepEqual(
    LocalGuardRules.of().extractDeleteArgs(
      `python3 -c "import shutil; shutil.rmtree('/tmp/example', ignore_errors=True)"`,
    ),
    {targets: ["/tmp/example"], unsafe: false},
  );
});

test("红线取最严：BLOCK 压过 NEED_USER", () => {
  const r = PolicyGateRules.of().evaluate(minimal, "mysql -e 'DROP TABLE users' ; cat .env");
  assert.equal(r.decision, "BLOCK");
  assert.ok(r.hits.length >= 2);
});

test("带 defer 的红线不参与最严计算（删除放行与否交给路径判定）", () => {
  const r = PolicyGateRules.of().evaluate(minimal, "rm -rf /tmp/x");
  const del = r.hits.find((h) => h.id === "DEL-LOCALSHELL");
  assert.ok(del, "应当认出这是删除命令");
  assert.equal(del.defer, "local_delete");
  assert.equal(r.decision, "PASS", "defer 命中不能直接算 BLOCK，否则路径判定被架空");
});

test("skip_if 让只读检索不误判", () => {
  assert.equal(PolicyGateRules.of().evaluate(minimal, "grep -r 'DROP TABLE' ./migrations").decision, "PASS");
  assert.equal(PolicyGateRules.of().evaluate(minimal, "mysql -e 'DROP TABLE t'").decision, "BLOCK");
});

test("工具链只读白名单：命中放行、写入不放行、敏感文件名仍拦截", () => {
  // 命中 allow_read_paths 的只读访问放行
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["/usr/libexec/java_home"], "read").decision,
    "allow",
  );
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["/Library/Java/JavaVirtualMachines/temurin-21/bin/java"], "read").decision,
    "allow",
  );
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["~/.m2/repository/org/example/lib.jar"], "read").decision,
    "allow",
  );
  // Linux / Windows 的 JDK 目录同样放行
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["/usr/lib/jvm/temurin-8-jdk/bin/java"], "read").decision,
    "allow",
  );
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["C:/Program Files/Eclipse Adoptium/jdk-8/bin/java.exe"], "read").decision,
    "allow",
  );
  // 读取未纳入白名单的 settings.xml 仍需申请（已排除，可能含凭据）
  assert.equal(LocalGuardRules.of().localCheck(minimal, ROOT, ["~/.m2/settings.xml"], "read").decision, "justify");
  // 写入不因白名单放行
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["~/.m2/repository/org/example/lib.jar"], "write").decision,
    "justify",
  );
  // 白名单不豁免敏感文件名（sensitive_globs 的 `*.key` 优先于白名单）
  assert.equal(
    LocalGuardRules.of().localCheck(minimal, ROOT, ["/Library/Java/JavaVirtualMachines/server.key"], "read").decision,
    "deny",
  );
});

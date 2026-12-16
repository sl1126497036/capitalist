/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/** 执行前脚本正文判定的回归测试：目标定位、三态判定、审核队列与监工裁决。 */

const test = require("node:test");
const assert = require("node:assert");
const {chmodSync, mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ScriptTargetRules} = require("../dist/model/rules/ScriptTargetRules.js");
const {ScriptActionRules} = require("../dist/model/rules/ScriptActionRules.js");
const {ScriptMaterialGateway} = require("../dist/adapter/agent/ScriptMaterialGateway.js");
const {GuardGateGateway} = require("../dist/adapter/agent/GuardGateGateway.js");
const {GuardRequestsModel} = require("../dist/model/guard/GuardRequestsModel.js");
const {GuardLedgerModel} = require("../dist/model/guard/GuardLedgerModel.js");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");

const policy = PolicyModel.of().loadPolicy("minimal");

// 任务根：`.capitalist` 目录由记录层按需创建。
function sandbox() {
  return mkdtempSync(join(tmpdir(), "capitalist-script-root-"));
}

// 在任务根里写一个脚本文件。
function script(root, name, body) {
  const path = join(root, name);
  mkdirSync(join(path, ".."), {recursive: true});
  writeFileSync(path, body, "utf8");
  return path;
}

// 判定入口：规则表与免判目录都来自策略。
function scan(code, lang, root) {
  return ScriptActionRules.of().scan(code, `clean.${lang}`, {
    root,
    lang,
    rules: policy.scriptRules,
    allowPaths: policy.scriptGuard.allow_paths,
    hash: "h0",
  });
}

/*
 * 一、命令里的脚本入口定位
 */

test("命令行内代码不产出脚本目标：heredoc 与合并短参", () => {
  const root = sandbox();
  const names = (cmd) => ScriptTargetRules.of().targets(cmd, root).map((t) => `${t.kind}:${t.name}`);
  assert.deepEqual(names("python3 - <<'PY'\nprint(1)\nPY"), []);
  assert.deepEqual(names("bash -lc 'rm -rf /tmp/x'"), []);
  assert.deepEqual(names("perl -ne 'print' a.txt"), []);
  assert.deepEqual(names("node -e 'console.log(1)'"), []);
  assert.deepEqual(names("python3 -m json.tool x.json"), []);
});

test("解释器与开关组合能定位脚本文件", () => {
  const root = sandbox();
  const names = (cmd) => ScriptTargetRules.of().targets(cmd, root).map((t) => `${t.kind}:${t.name}`);
  assert.deepEqual(names("python3 scripts/clean.py"), ["file:scripts/clean.py"]);
  assert.deepEqual(names("node --test test/a.test.js test/b.test.js"), [
    "file:test/a.test.js",
    "file:test/b.test.js",
  ]);
  assert.deepEqual(names("timeout 30 python3 scripts/clean.py"), ["file:scripts/clean.py"]);
  assert.deepEqual(names("FOO=1 env -i node scripts/run.mjs"), ["file:scripts/run.mjs"]);
  assert.deepEqual(names("cc -o app app.c"), []);
});

test("段内 cd 决定后续段的解析基准", () => {
  const root = sandbox();
  const targets = ScriptTargetRules.of().targets("cd scripts && python3 clean.py", root);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].name, "clean.py");
  assert.equal(targets[0].base.toLowerCase(), join(root, "scripts").toLowerCase());
});

test("包管理器只认会执行项目脚本的子命令", () => {
  const root = sandbox();
  const names = (cmd) => ScriptTargetRules.of().targets(cmd, root).map((t) => `${t.kind}:${t.name}`);
  assert.deepEqual(names("npm run clean"), ["package:clean"]);
  assert.deepEqual(names("npm test"), ["package:test"]);
  assert.deepEqual(names("npm install"), []);
  assert.deepEqual(names("npm run"), []);
});

test("编译源入口按扩展名读取正文，编译产物不产出目标", () => {
  const root = sandbox();
  const names = (cmd) => ScriptTargetRules.of().targets(cmd, root).map((t) => `${t.kind}:${t.name}${t.exts ? `|${t.exts}` : ""}`);
  assert.deepEqual(names("javac src/Main.java"), ["file:src/Main.java"]);
  assert.deepEqual(names("javac *.java"), ["dir:.|.java"]);
  assert.deepEqual(names("go run ."), ["dir:.|.go"]);
  assert.deepEqual(names("go build ./..."), []);
  assert.deepEqual(names("cargo run --release"), ["dir:src|.rs"]);
  assert.deepEqual(names("dotnet build"), []);
});

test("测试与构建入口读取源码，编译产物仍不读取", () => {
  const root = sandbox();
  const names = (cmd) => ScriptTargetRules.of().targets(cmd, root).map((t) => `${t.kind}:${t.name}${t.exts ? `|${t.exts}` : ""}`);
  assert.deepEqual(names("python3 -m pytest"), ["dir:.|.py"]);
  assert.deepEqual(names("pytest tests/unit"), ["dir:tests/unit|.py"]);
  assert.deepEqual(names("go test ./..."), ["dir:.|.go"]);
  assert.deepEqual(names("cargo test --lib"), ["dir:src|.rs"]);
  assert.deepEqual(names("node --test"), ["dir:.|.js,.mjs,.cjs,.ts"]);
  assert.deepEqual(names("java Clean.java"), ["file:Clean.java"]);
  assert.deepEqual(names("java -cp out Clean"), []);
  assert.deepEqual(names("bun run scripts/a.ts"), ["file:scripts/a.ts"]);
  assert.deepEqual(names("./gradlew test"), ["dir:src|.java,.kt"]);
});

/*
 * 二、正文判定：三态判定与目标可解析性
 */

test("可解析的良性目标一律放行", () => {
  const root = sandbox();
  assert.equal(scan("shutil.rmtree('./dist')\n", "py", root).decision, "allow");
  assert.equal(scan("os.remove('/tmp/x')\n", "py", root).decision, "allow");
  assert.equal(scan("os.remove('build/cache')\n", "py", root).decision, "allow");
});

test("可解析的根外目标拒绝，命中带文件、行号与理由", () => {
  const root = sandbox();
  const verdict = scan("import shutil\n\nshutil.rmtree('/etc/nginx')\n", "py", root);
  assert.equal(verdict.decision, "deny");
  const hit = verdict.hits[0];
  assert.equal(hit.line, 3);
  assert.equal(hit.ruleId, "FS-DEL-QUALIFIED");
  assert.equal(hit.confidence, "high");
  assert.equal(hit.target, "/etc/nginx");
  assert.match(hit.why, /根外/);
  assert.match(hit.shape, /FS-DEL-QUALIFIED/);
});

test("目标不可解析时送审，不直接拒绝", () => {
  const root = sandbox();
  const verdict = scan("os.remove(path)\n", "py", root);
  assert.equal(verdict.decision, "review");
  assert.equal(verdict.hits[0].decision, "review");
  assert.match(verdict.hits[0].why, /赋值/);
});

test("同函数一次赋值回溯：值取自原文，跨函数不沿用", () => {
  const root = sandbox();
  assert.equal(scan("p = '/etc/x'\nos.remove(p)\n", "py", root).decision, "deny");
  assert.equal(scan("def clean():\n    p = '/tmp/x'\n    os.remove(p)\n", "py", root).decision, "allow");
  // 同名变量在另一个函数里赋过值，不能作为本次调用的目标。
  assert.equal(scan("def a():\n    p = '/tmp/x'\n\ndef b():\n    os.remove(p)\n", "py", root).decision, "review");
});

test("带类型标注的赋值也视为解析结果", () => {
  const root = sandbox();
  assert.equal(scan("Path p = Paths.get('/etc/passwd');\np.delete();\n", "java", root).decision, "deny");
  assert.equal(scan("Path p = resolve();\np.delete();\n", "java", root).decision, "review");
});

test("不可解析但落在产物目录时放行", () => {
  const root = sandbox();
  assert.equal(scan("shutil.rmtree(f'{base}/out')\n", "py", root).decision, "allow");
  assert.equal(scan("shutil.rmtree(where)\n", "py", root).decision, "review");
});

test("执行命令的调用核对实参是否含破坏性写法", () => {
  const root = sandbox();
  assert.equal(scan("subprocess.run(['rm', '-rf', '/etc'])\n", "py", root).decision, "deny");
  assert.equal(scan("os.system('git reset --hard')\n", "py", root).decision, "deny");
  assert.equal(scan("subprocess.run(['git', 'diff', '--stat'])\n", "py", root).decision, "allow");
  assert.equal(scan("subprocess.run(cmd)\n", "py", root).decision, "review");
  // 实参里的命令与 shell 正文同一套判据：临时目录里的删除放行。
  assert.equal(scan("subprocess.run(['rm', '-rf', '/tmp/x'])\n", "py", root).decision, "allow");
});

test("没有类型标注的语言按限定名与语言限定识别删除", () => {
  const root = sandbox();
  assert.equal(scan("new File('/etc/nginx').delete();\n", "java", root).decision, "deny");
  assert.equal(scan("Path('/etc/x').unlink()\n", "py", root).decision, "deny");
  assert.equal(scan("File.delete('/etc/x')\n", "rb", root).decision, "deny");
  assert.equal(scan("unlink '/etc/x';\n", "pl", root).decision, "deny");
  assert.equal(scan("unlink($p);\n", "php", root).decision, "review");
  assert.equal(scan("x = `rm -rf /etc`\n", "rb", root).decision, "deny");
  assert.equal(scan("fs::remove_dir_all('/etc/x');\n", "rs", root).decision, "deny");
  assert.equal(scan("os.Remove('/etc/x')\n", "go", root).decision, "deny");
});

test("SQL 调用按语句分级：删库拒绝，删表与按条件删除送审", () => {
  const root = sandbox();
  assert.equal(scan("await db.query('DROP DATABASE prod');\n", "js", root).decision, "deny");
  assert.equal(scan("await db.query('DROP TABLE users');\n", "js", root).decision, "review");
  assert.equal(scan("await db.query('DELETE FROM users WHERE id = 1');\n", "js", root).decision, "review");
  assert.equal(scan("await db.query('SELECT * FROM users');\n", "js", root).decision, "allow");
  // 空实参没有语句可供判定：建语句对象等工厂调用不产生命中。
  assert.equal(scan("const s = conn.createStatement();\ns.execute();\n", "java", root).decision, "allow");
  assert.equal(scan("await client.query(sql);\n", "js", root).decision, "review");
});

test("短名规则按接收者类型核对，同名不同域不误判", () => {
  const root = sandbox();
  // 路径类型的接收者：判定目标。
  assert.equal(scan("const f = new File('/etc/passwd');\nf.delete();\n", "js", root).decision, "deny");
  // 非路径类型（Map、Cache 等同名方法）不参与判定。
  assert.equal(scan("var m = new HashMap();\nm.delete(k);\n", "js", root).decision, "allow");
});

test("字符串与注释里的同名文本不视为调用", () => {
  const root = sandbox();
  const code = [
    "// shutil.rmtree('/etc')",
    "const t = \"os.remove('/etc/passwd')\";",
    "assert.match(out, /db.query\\('DROP TABLE/);",
  ].join("\n");
  assert.equal(scan(code, "js", root).decision, "allow");
});

test("良性调用不占判定预算，后面的越界删除仍会被检查", () => {
  const root = sandbox();
  const code = `${Array.from({length: 12}, () => "subprocess.run(['git','diff'])").join("\n")}\nshutil.rmtree('/etc/nginx')\n`;
  const verdict = scan(code, "py", root);
  assert.equal(verdict.decision, "deny");
  assert.equal(verdict.hits[0].line, 13);
});

test("记录条数不参与判定：十条送审之后仍能发现越界删除", () => {
  const root = sandbox();
  const code = `${Array.from({length: 10}, () => "os.remove(p)").join("\n")}\nshutil.rmtree('/var/lib/svc')\n`;
  const verdict = scan(code, "py", root);
  assert.equal(verdict.decision, "deny");
  assert.equal(verdict.hits.at(-1).line, 11);
});

test("实例删除要有类型标注或紧邻构造，同名集合方法不判定", () => {
  const root = sandbox();
  assert.equal(scan("StringBuilder sb = new StringBuilder();\nsb.delete(0, sb.length());\n", "java", root).decision, "allow");
  assert.equal(scan("var queue = new ArrayDeque();\nqueue.delete(k);\n", "kt", root).decision, "allow");
  assert.equal(scan("File f = new File('/etc/nginx');\nf.delete();\n", "java", root).decision, "deny");
});

test("字符串里提到命令不视为执行通道，真正的反引号才视为", () => {
  const root = sandbox();
  assert.equal(scan('puts "use `rm -rf /etc` carefully"\n', "rb", root).decision, "allow");
  const hit = scan("x = %x{rm -rf /etc}\n", "rb", root).hits[0];
  assert.equal(hit.decision, "deny");
  assert.equal(hit.expr, "%x{rm -rf /etc}");
  assert.equal(scan("x = `rm -rf /etc`\n", "rb", root).hits[0].expr, "`rm -rf /etc`");
});

test("`#` 只在支持它作为注释的语言里生效", () => {
  const root = sandbox();
  assert.equal(scan('#[allow(dead_code)]\nfn f() { std::fs::remove_file("/etc/x"); }\n', "rs", root).decision, "deny");
  assert.equal(scan('class C { m() { this.#cache.delete(k); } }\n', "js", root).decision, "allow");
  assert.equal(scan("# shutil.rmtree('/etc')\nx = 1\n", "py", root).decision, "allow");
});

/*
 * 三、材料网关：读取正文
 */

test("网关读取根内脚本的正文，命中根外删除即拦截", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", "import shutil\nshutil.rmtree('/etc/nginx')\n");
  const verdict = ScriptMaterialGateway.of().inspect({root, policy, cmd: "python3 scripts/clean.py"});
  assert.equal(verdict.decision, "deny");
  const notice = ScriptMaterialGateway.of().notice(verdict);
  assert.match(notice, /scripts\/clean\.py:2/);
  assert.match(notice, /字面量路径/);
});

test("网关放行良性脚本、内联代码与非脚本命令", () => {
  const root = sandbox();
  script(root, "scripts/build.py", "import shutil\nshutil.rmtree('dist')\nsubprocess.run(['git','diff'])\n");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "python3 scripts/build.py"}).decision, "pass");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "python3 -c 'shutil.rmtree(\"/etc\")'"}).decision, "pass");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "ls -la"}).decision, "pass");
});

test("网关对源目录逐个读取源码", () => {
  const root = sandbox();
  script(root, "cmd/app/main.go", 'package main\nfunc main() { os.RemoveAll("/etc/nginx") }\n');
  const verdict = ScriptMaterialGateway.of().inspect({root, policy, cmd: "go run ."});
  assert.equal(verdict.decision, "deny");
  assert.equal(verdict.hits[0].line, 2);
});

test("正文是命令的 shell 脚本逐行套用红线与删除判定", () => {
  const root = sandbox();
  script(root, "scripts/wipe.sh", "#!/bin/sh\nrm -rf /etc/nginx\necho done\n");
  script(root, "scripts/build.sh", "#!/bin/sh\nrm -rf dist\nnpm run build\n");
  const bad = ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/wipe.sh"});
  assert.equal(bad.decision, "deny");
  assert.equal(bad.hits[0].line, 2);
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/build.sh"}).decision, "pass");
});

test("无扩展名的脚本与可执行文件同样按命令判定", () => {
  const root = sandbox();
  script(root, "scripts/clean", "rm -rf /etc/nginx\n");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/clean"}).decision, "deny");
  // 无扩展名、无 shebang 的可执行文件：代码路径上没有调用形状可匹配，必须按命令判定。
  const bin = script(root, "run", "rm -rf /etc/nginx\n");
  chmodSync(bin, 0o755);
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "./run"}).decision, "deny");
});

test("shell 正文与代码路径同一套删除判据：临时目录放行、变量送审", () => {
  const root = sandbox();
  script(root, "scripts/tmp.sh", "rm -rf /tmp/x\necho ok\n");
  script(root, "scripts/var.sh", 'rm -rf "$OUT"\n');
  script(root, "scripts/cont.sh", "rm -rf \\\n/etc/nginx\n");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/tmp.sh"}).decision, "pass");
  const review = ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/var.sh"});
  assert.equal(review.decision, "review");
  assert.equal(review.hits[0].decision, "review");
  // 续行拼接后目标可解析，仍按越界拒绝。
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/cont.sh"}).decision, "deny");
});

test("shell 正文的变量目标进入审核通道，离线直接拒绝", () => {
  const root = sandbox();
  script(root, "scripts/vars.sh", 'rm -rf "$OUT"\n');
  const verdict = ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/vars.sh"});
  assert.ok(verdict.hits[0].hash, "shell 正文带内容哈希，批复可以绑定");
  const online = gate(root, "bash scripts/vars.sh");
  assert.equal(online.requests.length, 1, "变量目标入队 1 条");
  assert.equal(online.decision.code, 2);
  const offline = gate(root, "bash scripts/vars.sh", {offline: true});
  assert.equal(offline.decision.code, 2);
  assert.match(String(offline.decision.stdout), /不在线/);
});

test("shell 正文里送审条数不影响越界删除", () => {
  const root = sandbox();
  script(root, "scripts/mixed.sh", 'rm -rf "$D"\nrm -rf "$D"\nrm -rf "$D"\nrm -rf ../outside\n');
  const verdict = ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/mixed.sh"});
  assert.equal(verdict.decision, "deny");
  assert.equal(verdict.hits.at(-1).line, 4, "第四行的越界删除仍会被检查");
});

test("反引号执行通道里的越界删除不受送审条数影响", () => {
  const root = sandbox();
  const lines = Array.from({length: 10}, () => 'y = `rm -rf "$D"`');
  lines.push("z = `rm -rf ../outside`");
  const verdict = scan(`${lines.join("\n")}\n`, "rb", root);
  assert.equal(verdict.decision, "deny");
  assert.equal(verdict.hits.at(-1).line, 11);
});

test("红线命中时拦截文案定位到命令行原文", () => {
  const root = sandbox();
  script(root, "scripts/sql.sh", 'psql -c "DELETE FROM users"\n');
  const verdict = ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/sql.sh"});
  assert.equal(verdict.decision, "deny");
  const notice = ScriptMaterialGateway.of().notice(verdict);
  assert.match(notice, /→ psql -c "DELETE FROM users"/);
  assert.doesNotMatch(notice, /→ SQL-DESTRUCTIVE/);
});

test("脚本正文改动后判定随之更新，不复用旧结论", () => {
  const root = sandbox();
  const path = script(root, "scripts/swap.sh", "rm -rf /tmp/x\n");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/swap.sh"}).decision, "pass");
  writeFileSync(path, "rm -rf /etc/nginx\n", "utf8");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "bash scripts/swap.sh"}).decision, "deny");
});

test("包脚本按命令红线与删除判定拦截", () => {
  const root = sandbox();
  writeFileSync(join(root, "package.json"), JSON.stringify({scripts: {clean: "rm -rf /etc/nginx", ok: "tsc -p ."}}), "utf8");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "npm run clean"}).decision, "deny");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "npm run ok"}).decision, "pass");
});

test("目录扫描跳过构建产物，只判定源码", () => {
  const root = sandbox();
  script(root, "dist/a.js", 'const fs = require("node:fs");\nfs.rmSync("/etc/x");\n');
  script(root, "test/a.test.js", 'require("node:test");\n');
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy, cmd: "node --test"}).decision, "pass");
});

test("只改 pattern 的守卫热加载不会沿用旧结论", () => {
  const root = sandbox();
  script(root, "scripts/a.py", 'import subprocess\nsubprocess.run("dd if=/dev/zero of=/dev/sdb")\n');
  const load = (pattern) => {
    const raw = JSON.parse(JSON.stringify(policy.data));
    raw.script_rules = [{id: "CMD-RUN", kind: "command", confidence: "high", names: ["subprocess.run"], pattern}];
    const file = join(root, `policy-${pattern.length}.json`);
    writeFileSync(file, JSON.stringify(raw), "utf8");
    return PolicyModel.of().loadPolicy(file);
  };
  // 两个守卫只差 pattern，缓存键必须能区分：否则第二份沿用第一份的放行结论。
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy: load("zzz"), cmd: "python3 scripts/a.py"}).decision, "pass");
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy: load("\\bdd\\b"), cmd: "python3 scripts/a.py"}).decision, "deny");
});

test("策略关闭脚本闸后一律放行", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", "import shutil\nshutil.rmtree('/etc/nginx')\n");
  const off = {...policy, scriptGuard: {...policy.scriptGuard, enabled: false}};
  assert.equal(ScriptMaterialGateway.of().inspect({root, policy: off, cmd: "python3 scripts/clean.py"}).decision, "pass");
});

/*
 * 四、审核通道：入队、合并、预算、离线、超时与批复
 */

// 送审用的命中：目标不可解析的删除调用。
const REVIEW_BODY = "import shutil\nshutil.rmtree(where)\n";

// 网关判定 + 审核编排的一次完整链路。
function gate(root, cmd, extra = {}) {
  const verdict = ScriptMaterialGateway.of().inspect({root, policy: extra.policy ?? policy, cmd});
  const calls = {denied: [], passthrough: 0, violations: []};
  const hook = {
    passthrough: () => {
      calls.passthrough += 1;
      return {code: 0, stdout: ""};
    },
    deny: (reason) => {
      calls.denied.push(reason);
      return {code: 2, stdout: reason};
    },
  };
  const base = {
    hook,
    event: {point: "pre_tool_use", sessionId: "s-1", tool: "Bash", toolInput: {command: cmd}},
    root,
    policy: extra.policy ?? policy,
    offline: extra.offline === true,
    violate: (args) => {
      calls.violations.push(args);
      return {nth: 1};
    },
  };
  const decision = GuardGateGateway.of().scriptGate(base, verdict);
  const requests = GuardRequestsModel.of().scriptRequests(root);
  return {verdict, decision, calls, requests};
}

test("高置信但目标不可解析：入队 1 条，载荷只带定位与判定对象", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const {decision, calls, requests} = gate(root, "python3 scripts/clean.py");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, "script");
  assert.equal(requests[0].script.file, "scripts/clean.py");
  assert.ok(requests[0].script.hash, "载荷带内容哈希，批复按该哈希失效");
  assert.equal(requests[0].script.hits.length, 1);
  assert.equal(requests[0].script.hits[0].why.length > 0, true, "命中带不可解析的原因");
  assert.equal(decision.code, 2, "裁决前不执行");
  assert.match(String(decision.stdout), new RegExp(requests[0].id), "回执带审核编号");
  assert.deepEqual(calls.violations, [], "送审不记违规");
});

test("同一命中重复执行时 60 秒内不重复请求", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const first = gate(root, "python3 scripts/clean.py");
  const second = gate(root, "python3 scripts/clean.py");
  assert.equal(first.requests.length, 1);
  assert.equal(second.requests.length, 1, "复用打开中的请求");
  assert.match(String(second.decision.stdout), new RegExp(first.requests[0].id));
});

test("同文件三处命中合并为 1 条请求", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", "import shutil\nshutil.rmtree(a)\nshutil.rmtree(b)\nos.remove(c)\n");
  const {requests} = gate(root, "python3 scripts/clean.py");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].script.hits.length, 3, "载荷列出同文件的三处命中");
});

test("预算用尽后直接拒绝，不再入队", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const hit = ScriptMaterialGateway.of().inspect({root, policy, cmd: "python3 scripts/clean.py"}).hits[0];
  for (let i = 0; i < 3; i += 1) {
    GuardLedgerModel.of().appendRequest(root, {
      id: `S-fill-${i}`,
      at: new Date().toISOString(),
      atTs: Date.now() / 1000,
      kind: "script",
      action: "command",
      tool: "Bash",
      command: "python3 scripts/clean.py",
      paths: ["scripts/clean.py"],
      worker: "",
      dispatch: "",
      script: {file: "scripts/clean.py", hash: `h${i}`, hits: [{line: hit.line, shape: hit.shape, expr: hit.expr, target: hit.target, why: hit.why}], allow_file: true},
    });
  }

  const {decision, requests} = gate(root, "python3 scripts/clean.py");
  assert.equal(requests.length, 3, "第 4 条不入队");
  assert.equal(decision.code, 2);
  assert.match(String(decision.stdout), /上限/);
});

test("监工离线：不建请求、直接拒绝、不记违规", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const {decision, calls, requests} = gate(root, "python3 scripts/clean.py", {offline: true});
  assert.equal(requests.length, 0);
  assert.deepEqual(calls.violations, []);
  assert.equal(decision.code, 2);
  assert.match(String(decision.stdout), /不在线/);
});

test("超时未答复按拒绝处理，并写回裁决", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const hit = ScriptMaterialGateway.of().inspect({root, policy, cmd: "python3 scripts/clean.py"}).hits[0];
  GuardLedgerModel.of().appendRequest(root, {
    id: "S-old",
    at: new Date().toISOString(),
    atTs: Date.now() / 1000 - 300,
    kind: "script",
    action: "command",
    tool: "Bash",
    command: "python3 scripts/clean.py",
    paths: ["scripts/clean.py"],
    worker: "",
    dispatch: "",
    script: {file: "scripts/clean.py", hash: hit.hash, hits: [{line: hit.line, shape: hit.shape, expr: hit.expr, target: hit.target, why: hit.why}], allow_file: true},
  });
  const {decision, requests} = gate(root, "python3 scripts/clean.py");
  assert.equal(decision.code, 2);
  assert.match(String(decision.stdout), /超时/);
  assert.equal(requests[0].status, "denied");
  assert.match(requests[0].why, /超时/);
});

test("批复绑定内容哈希：文件改动一个字节后失效", () => {
  const root = sandbox();
  const file = script(root, "scripts/clean.py", REVIEW_BODY);
  const {requests} = gate(root, "python3 scripts/clean.py");
  GuardLedgerModel.of().appendDecision(root, requests[0].id, "allow", "supervisor", "目标确认在产物目录", "", undefined, "once");

  const allowed = gate(root, "python3 scripts/clean.py");
  assert.equal(allowed.decision.code, 0, "批复覆盖后放行");
  assert.equal(allowed.calls.passthrough, 1);
  assert.ok(GuardRequestsModel.of().scriptRequests(root)[0].used, "本次批复已使用一次");

  // 再执行一次：一次批复只放行一次。
  const again = gate(root, "python3 scripts/clean.py");
  assert.equal(again.decision.code, 2);

  // 改一个字节：哈希变化，原批复不再命中。
  writeFileSync(file, `${REVIEW_BODY} \n`, "utf8");
  const changed = gate(root, "python3 scripts/clean.py");
  assert.equal(changed.decision.code, 2);
  const last = changed.requests[changed.requests.length - 1];
  assert.notEqual(last.script.hash, requests[0].script.hash, "改一个字节后是新的审核请求");
});

test("本文件本形状的批复不因使用次数作废", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const {requests} = gate(root, "python3 scripts/clean.py");
  GuardLedgerModel.of().appendDecision(root, requests[0].id, "allow", "supervisor", "整份脚本已确认", "", undefined, "file");
  assert.equal(gate(root, "python3 scripts/clean.py").decision.code, 0);
  assert.equal(gate(root, "python3 scripts/clean.py").decision.code, 0, "文件作用域可重复放行");
});

test("审核通道关闭时送审项一律拒绝", () => {
  const root = sandbox();
  script(root, "scripts/clean.py", REVIEW_BODY);
  const closed = {...policy, scriptGuard: {...policy.scriptGuard, review: {...policy.scriptGuard.review, enabled: false}}};
  const {decision, requests} = gate(root, "python3 scripts/clean.py", {policy: closed});
  assert.equal(requests.length, 0);
  assert.equal(decision.code, 2);
  assert.match(String(decision.stdout), /关闭/);
});

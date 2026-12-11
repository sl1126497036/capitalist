/** 内部结构测试：插话携带的技能名单如何落盘、并入派单与补路径。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DeliverGateway} = require("../dist/adapter/agent/DeliverGateway.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-dirskill-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) {
    mkdirSync(join(base, ".capitalist", d), {recursive: true});
  }
  RootInitModel.of().createTaskRoot({target: "插话技能测试", policySpec: "minimal", root: base});
  return base;
}

function rows(root) {
  const raw = readFileSync(join(root, ".capitalist", "ledger", "direct.jsonl"), "utf8");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("技能名单随插话落盘，正文保持原文", () => {
  const root = sandbox();
  DirectivesService.of().appendDirective(root, {
    text: "能看到我指定的技能吗",
    thread: "x154-1",
    skills: ["code-craft", " code-craft ", "workbuddy-pdf"],
  });

  const [rec] = rows(root);
  assert.deepEqual(rec.skills, ["code-craft", "workbuddy-pdf"], "去重去空白后落盘");
  assert.equal(rec.text, "能看到我指定的技能吗", "正文不带技能段，气泡只显示原文");
});

test("未带技能时不写该字段，旧记录读取不受影响", () => {
  const root = sandbox();
  DirectivesService.of().appendDirective(root, {text: "普通补充", thread: "x154-1"});
  const [rec] = rows(root);
  assert.equal(rec.skills, undefined);
});

test("送达正文的技能段由组装根注入：解析不到路径时写明缺失", () => {
  const {HOOK_PORTS} = require("../dist/WireHook.js");
  const line = HOOK_PORTS.skillSuffixOf(sandbox(), ["capitalist-no-such-skill"]);
  assert.equal(line, "\n\n使用技能：capitalist-no-such-skill（未找到 SKILL.md）");
});

test("投递时按端口追加技能段，正文保持原文", () => {
  const root = sandbox();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-1", at: new Date().toISOString(), stage: "S0", action: "做事", shard: "a",
  });
  const asked = [];
  const ports = {
    claimDirectives: () => [{
      no: "3",
      at: new Date().toISOString(),
      text: "这段先按 A 做",
      skills: ["code-craft", "workbuddy-pdf"]
    }],
    skillSuffixOf: (taskRoot, names) => {
      asked.push({taskRoot, names});
      return "\n\n使用技能：code-craft（SKILL.md：/s/code-craft/SKILL.md）";
    },
  };
  const savedWorker = process.env.CAPITALIST_WORKER_ID;
  const savedDispatch = process.env.CAPITALIST_DISPATCH_ID;
  process.env.CAPITALIST_WORKER_ID = "W-1";
  process.env.CAPITALIST_DISPATCH_ID = "D-1";
  try {
    const decision = DeliverGateway.of().deliverPendingDirectives(
      {
        hook: {deny: (reason) => ({code: 2, stdout: reason})},
        event: {point: "pre_tool_use", sessionId: "s"},
        root,
        note: () => {
        }
      },
      ports,
    );
    assert.ok(String(decision.stdout).endsWith("这段先按 A 做\n\n使用技能：code-craft（SKILL.md：/s/code-craft/SKILL.md）"), `正文后接技能段：${decision.stdout}`);
    assert.deepEqual(asked, [{taskRoot: root, names: ["code-craft", "workbuddy-pdf"]}], "技能名与任务根原样传给端口");
  } finally {
    if (savedWorker === undefined) delete process.env.CAPITALIST_WORKER_ID;
    else process.env.CAPITALIST_WORKER_ID = savedWorker;
    if (savedDispatch === undefined) delete process.env.CAPITALIST_DISPATCH_ID;
    else process.env.CAPITALIST_DISPATCH_ID = savedDispatch;
  }
});

test("未开工派单并入插话时带上技能名", () => {
  const root = sandbox();
  DirectivesService.of().appendDirective(root, {text: "先按这个做", thread: "x154-1", skills: ["code-craft"]});
  const [rec] = rows(root);
  const action = require("../dist/model/dispatch/DirectivesModel.js").DirectivesModel.of().spliceDirectives("原派单正文", [rec]);
  assert.match(action, /\[技能\] code-craft/, "首次提示词的技能块按名字命中并补路径");
  assert.doesNotMatch(action, /SKILL\.md/, "并入派单只给名字，路径由技能块给出");
});


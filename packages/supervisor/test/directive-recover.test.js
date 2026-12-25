/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 被拒指令的补救。
 *
 * 指令被拒后由监工另行选择可执行的做法重试，达到上限后才交由用户处理。
 * 这里钉住三件事：模型输出只认首行 ACTION / ESCALATE；到上限直接写卡点不再排指令；
 * 补救指令带上来源与次数，随记录落盘：进程重启后仍按次数停手。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {DirectiveRecoveryService} = require("../dist/service/loop/DirectiveRecoveryService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-recover-"));
  RootInitModel.of().createTaskRoot({target: "指令补救", policySpec: "minimal", root});
  return root;
}

function rejected(extra = {}) {
  return {
    id: "S1U",
    at: new Date().toISOString(),
    at_ts: Date.now() / 1000,
    text: "redo #1",
    action: "redo",
    arg: "#1",
    consumed: true,
    result: {ok: false, reason: "没有可重开的 #01，该任务没有已结束的派单。", detail: ""},
    ...extra,
  };
}

function eventsOf(root) {
  return JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
}

test("模型输出：只认首行 ACTION，动作不在清单内按做不到处理", () => {
  const ok = DirectiveRecoveryService.of().parsePlan("ACTION: amend #01 改成 先修文案再跑测试");
  assert.deepStrictEqual(ok, {kind: "action", cmd: "amend #01 改成 先修文案再跑测试"});

  const fence = DirectiveRecoveryService.of().parsePlan("```text\nACTION: dispatch 重新做一遍\n```");
  assert.deepStrictEqual(fence, {kind: "action", cmd: "dispatch 重新做一遍"});

  const ask = DirectiveRecoveryService.of().parsePlan("ESCALATE: 需要用户给出改动范围");
  assert.deepStrictEqual(ask, {kind: "escalate", text: "需要用户给出改动范围"});

  // 对动作清单外的写法不作猜测：按无法执行处理，避免把普通表述当作指令写入调度。
  assert.deepStrictEqual(DirectiveRecoveryService.of().parsePlan("ACTION: restart #01"), {kind: "escalate", text: ""});
  assert.deepStrictEqual(DirectiveRecoveryService.of().parsePlan("我建议用 amend"), {kind: "escalate", text: ""});
});

test("未到上限：换一条指令排进下一轮，记来源与次数", async () => {
  const root = sandbox();
  const svc = DirectiveRecoveryService.of();
  svc.planner = async () => ({kind: "action", cmd: "amend #01 改成 先修文案"});
  svc.recover(root, rejected(), rejected().result);
  await svc.chain;

  const pending = DirectService.of().pendingSupervisorDirectives(root);
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].action, "amend");
  assert.strictEqual(pending[0].arg, "#01 改成 先修文案");
  assert.strictEqual(pending[0].via, "capitalist");
  assert.strictEqual(pending[0].recover_of, "S1U");
  assert.strictEqual(pending[0].recover_n, 1);

  const recover = eventsOf(root).filter((e) => e.event === "supervisor_recover");
  assert.strictEqual(recover.length, 1);
  assert.strictEqual(recover[0].attempt, 1);
});

test("到上限：只写卡点，不再排补救指令", async () => {
  const root = sandbox();
  const svc = DirectiveRecoveryService.of();
  // 到上限不应再问模型：计划器被调用即说明判断错了。
  svc.planner = async () => {
    throw new Error("到上限不应调用计划器");
  };
  svc.recover(root, rejected({id: "S2U", recover_n: DirectiveRecoveryService.LIMIT}), rejected().result);
  await svc.chain;

  assert.strictEqual(DirectService.of().pendingSupervisorDirectives(root).length, 0);
  const follow = eventsOf(root).filter((e) => e.event === "supervisor_followup");
  assert.strictEqual(follow.length, 1);
  assert.match(String(follow[0].text), /^【需要你定】/);
});

test("补救转为 dispatch 时继承原指令的标题与验收判据", async () => {
  const root = sandbox();
  const svc = DirectiveRecoveryService.of();
  svc.planner = async () => ({kind: "action", cmd: "dispatch 重做长毛金渐层猫 3D 形象静帧"});
  svc.recover(root, rejected({
    id: "S4U",
    action: "amend",
    arg: "#12 重做……",
    title: "以半写实长毛金渐层为目标重做3D静帧",
    acceptance: "experiments/verify-6/ 下产出 1920×1080 静帧",
  }), rejected().result);
  await svc.chain;

  const pending = DirectService.of().pendingSupervisorDirectives(root);
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].action, "dispatch");
  assert.strictEqual(pending[0].title, "以半写实长毛金渐层为目标重做3D静帧");
  assert.strictEqual(pending[0].acceptance, "experiments/verify-6/ 下产出 1920×1080 静帧");
});

test("模型明确说做不到：直接交用户，不排指令", async () => {
  const root = sandbox();
  const svc = DirectiveRecoveryService.of();
  svc.planner = async () => ({kind: "escalate", text: "原派单已作废，要用户给出新要求"});
  svc.recover(root, rejected({id: "S3U"}), rejected().result);
  await svc.chain;

  assert.strictEqual(DirectService.of().pendingSupervisorDirectives(root).length, 0);
  const follow = eventsOf(root).filter((e) => e.event === "supervisor_followup");
  assert.strictEqual(follow.length, 1);
  assert.match(String(follow[0].text), /原派单已作废/);
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {MqModel} = require("../dist/model/dispatch/MqModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");
const {MessageRenderService} = require("../dist/service/board/message/MessageRenderService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-mq-"));
  RootInitModel.of().createTaskRoot({target: "申报面板", policySpec: "minimal", root: base});
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(base, ".capitalist", _d), {recursive: true});
  mkdirSync(join(base, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(base, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(base, ".capitalist", ".root"), {recursive: true});
  return base;
}

function seed(root) {
  const now = new Date().toISOString();
  const dispatch = "D-mq-full-1";
  const worker = "W-mq-full-1";
  const log = join(root, ".capitalist", "workers", worker, "output.log");
  mkdirSync(join(root, ".capitalist", "workers", worker), {recursive: true});
  writeFileSync(log, "这一片只做 a\n", "utf8");
  DispatchWriteModel.of().appendDispatch(root, {
    id: dispatch,
    at: now,
    stage: "S0",
    shard: "a",
    action: "按原文显示申报与回执",
    status: "claimed",
    worker,
  });
  WorkersModel.of().registerWorker(root, {
    id: worker,
    host: "generic",
    pid: 4101,
    session: worker,
    dispatch,
    stage: "S0",
    shard: "a",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log,
  });
  return {dispatch, worker, now};
}

test("申报按 reports.jsonl 原文整篇下发，事件记录的 400 字截断不再是上限", () => {
  const root = sandbox();
  const {dispatch, worker} = seed(root);
  const tail = "TAIL-申报正文末尾";
  const full = `${"长".repeat(600)}${tail}`;
  const msg = MqModel.of().appendMq(root, {
    from: worker,
    dispatch,
    stage: "S0",
    shard: "a",
    kind: "stuck",
    severity: "warn",
    text: full,
    evidence: "EVIDENCE-证据原文",
    needs: "none",
  });
  /* 生产侧记录事件时仅保留前 400 字，此处按相同方式模拟，验证面板不受该截断影响。 */
  LedgerModel.of().recordEvent(root, "mq_message", {
    id: msg.id,
    from: worker,
    dispatch,
    stage: "S0",
    shard: "a",
    kind: "stuck",
    severity: "warn",
    needs: "none",
    text: full.slice(0, 400),
    evidence: "",
  });

  const rows = MessageStreamService.of().messages(root, "s0/a", "a", {limit: 400}).messages;
  const hit = rows.find((m) => m.event === "mq_message");
  assert.ok(hit, "申报必须出现在任务消息面板");
  assert.doesNotMatch(hit.text, /申报类型：/);
  assert.doesNotMatch(hit.text, /来自进程/);
  assert.ok(hit.text.startsWith("长"), `申报正文应直接从内容开始，实际开头 ${hit.text.slice(0, 12)}`);
  assert.ok(hit.text.length > 600, `申报正文应超过事件里的 400 字，实际 ${hit.text.length}`);
  assert.ok(hit.text.includes(tail), "申报末尾必须完整下发");
  assert.ok(hit.text.includes("EVIDENCE-证据原文"), "证据也要完整下发");
  assert.strictEqual(hit.status, "pending");
  assert.strictEqual(hit.kind, "verdict");
});

test("答复按 msg 回查所属派单后进入任务面板，并标为已答复", () => {
  const root = sandbox();
  const {dispatch, worker} = seed(root);
  const msg = MqModel.of().appendMq(root, {
    from: worker,
    dispatch,
    stage: "S0",
    shard: "a",
    kind: "question",
    severity: "warn",
    text: "要求自相矛盾，需要方向",
    needs: "decision",
  });
  LedgerModel.of().recordEvent(root, "mq_message", {
    id: msg.id,
    from: worker,
    dispatch,
    stage: "S0",
    shard: "a",
    kind: "question",
    severity: "warn",
    needs: "decision",
    text: "要求自相矛盾，需要方向",
  });
  LedgerModel.of().recordEvent(root, "mq_triage", {
    msg: msg.id,
    from: worker,
    decision: "nudge",
    why: "WHY-判定理由原文",
    say: "SAY-回给进程的话",
    fallback: false,
  });

  const rows = MessageStreamService.of().messages(root, "s0/a", "a", {limit: 400}).messages;
  const said = rows.find((m) => m.event === "mq_message");
  const receipt = rows.find((m) => m.event === "mq_triage");
  assert.ok(receipt, "答复必须出现在任务消息面板（mq_triage 自带 msg，不带 dispatch）");
  assert.match(receipt.text, /处理结论：已纠正方向/);
  assert.match(receipt.text, /WHY-判定理由原文/);
  assert.match(receipt.text, /SAY-回给进程的话/);
  assert.strictEqual(said.status, "done", "已有答复的申报应标为已答复");
});

test("裁决未写 WHY：不渲染空的理由行，只保留结论与答复", () => {
  const text = MessageRenderService.of().mqTriageText({
    decision: "nudge",
    why: "",
    say: "按验收证据补齐截图后再提交",
  });
  const lines = text.split("\n");
  assert.strictEqual(lines.length, 2, `应只有结论与答复两行，实际：${JSON.stringify(lines)}`);
  assert.match(lines[0], /^处理结论：已纠正方向/);
  assert.match(lines[1], /^答复：按验收证据补齐截图后再提交/);
  assert.doesNotMatch(text, /理由：/, "WHY 缺失时不得留下空的理由标签行");
  assert.ok(lines.every((line) => line.trim()), "不得出现空行");
});

test("WHY 与答复是同一句话（省略 WHY 后用正文兜底）：同句只显示一次", () => {
  const same = "证据足以结束，予以通过";
  const text = MessageRenderService.of().mqTriageText({decision: "accept", why: same, say: same});
  assert.strictEqual(text.split(same).length - 1, 1, "兜底导致两句相同时，答复正文只能出现一次");
  assert.doesNotMatch(text, /理由：/, "理由与答复同句时不再单独渲染理由行");
  assert.match(text, /^处理结论：报告通过\n答复：证据足以结束，予以通过$/);
});

test("WHY 与答复不同：理由行与答复行都保留，不被去重误删", () => {
  const text = MessageRenderService.of().mqTriageText({
    decision: "reject",
    why: "缺少可核对的产出证据",
    say: "补齐运行结果与产物清单后重新提交",
  });
  const lines = text.split("\n");
  assert.strictEqual(lines.length, 3);
  assert.match(lines[0], /^处理结论：报告驳回/);
  assert.match(lines[1], /^理由：缺少可核对的产出证据/);
  assert.match(lines[2], /^答复：补齐运行结果与产物清单后重新提交/);
});

test("模型始终没给理由（落库为占位文案）：卡片只保留结论一行，不显示占位理由", () => {
  const text = MessageRenderService.of().mqTriageText({
    decision: "accept",
    why: "(模型未给出理由)",
    say: "",
  });
  assert.strictEqual(text, "处理结论：报告通过", `无实质理由时应只剩结论行，实际：${JSON.stringify(text)}`);
  assert.doesNotMatch(text, /理由：/, "不得渲染空泛的占位理由行");
  assert.doesNotMatch(text, /模型未给出理由/, "占位文案只留在内部记录，不出现在卡片上");
});

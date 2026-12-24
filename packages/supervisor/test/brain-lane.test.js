/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
const {BrainLaneService} = require("../dist/service/judge/BrainLaneService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

function tmpRoot(tag) {
  const root = mkdtempSync(join(tmpdir(), `capitalist-${tag}-`));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  return root;
}

test("一条消息三件事：三个动作，各自携带附件", () => {
  const r = ParseReplyService.of().parseReply(
    [
      "三件事分开派了。",
      "DO: dispatch 1. 首屏加载慢：首屏改成骨架屏",
      "ATT: 1",
      "DO: dispatch 2. 表格列宽：按内容自适应",
      "ATT: 2",
      "DO: dispatch 3. 标题：字号减 2px",
      "ATT: none",
    ].join("\n"),
  );
  assert.equal(r.acts.length, 3);
  assert.deepEqual(r.acts[0].shots, [1]);
  assert.deepEqual(r.acts[1].shots, [2]);
  assert.deepEqual(r.acts[2].shots, [], "明确不带图要落成空数组，不能当成没写");
  assert.equal(r.act.action, "dispatch", "兼容字段取第一个动作");
  assert.equal(r.reply, "三件事分开派了。", "动作行与 ATT 行都不进气泡");
});

test("单动作：ATT 语义与改动前一致（未指定为 undefined，none 表示空数组）", () => {
  const none = ParseReplyService.of().parseReply("DO: dispatch 修一下\nATT: none");
  assert.deepEqual(none.shots, []);
  assert.equal(none.acts.length, 1);

  const plain = ParseReplyService.of().parseReply("DO: dispatch 修一下");
  assert.equal(plain.shots, undefined, "没写 ATT 时不能凭空造一个空数组");

  const picked = ParseReplyService.of().parseReply("DO: dispatch 修一下\nATT: 3");
  assert.deepEqual(picked.shots, [3]);
});

test("ATT 写在第一个 DO 之前：挂到第一个动作上", () => {
  const r = ParseReplyService.of().parseReply("ATT: 2\nDO: dispatch 甲\nDO: dispatch 乙");
  assert.deepEqual(r.acts[0].shots, [2]);
  assert.equal(r.acts[1].shots, undefined);
});

test("树边只在单动作时生效：多个动作时写 PARENT 会被忽略", () => {
  const multi = ParseReplyService.of().parseReply(
    ["DO: dispatch 甲", "DO: dispatch 乙", "PARENT: #01", "PARENT_REASON: 接着做"].join("\n"),
  );
  assert.equal(multi.parent, undefined, "一条消息里的几件事并行，串链会把并行归并为单列");
  assert.equal(multi.parentReason, undefined);

  const single = ParseReplyService.of().parseReply(["DO: dispatch 甲", "PARENT: #01", "PARENT_REASON: 接着做"].join("\n"));
  assert.equal(single.parent, "#01");
  assert.equal(single.parentReason, "接着做");
});

test("节流：窗口内只落一条，到期后的第一条带上累计次数", () => {
  const root = tmpRoot("throttle");
  const hit1 = LedgerModel.of().recordEventThrottled(root, "board_reload_blocked", {reason: "core 变了"}, {
    key: "k",
    windowMs: 60_000
  });
  const hit2 = LedgerModel.of().recordEventThrottled(root, "board_reload_blocked", {reason: "core 变了"}, {
    key: "k",
    windowMs: 60_000
  });
  assert.equal(hit1, true);
  assert.equal(hit2, false, "窗口内不应再写");

  let rows = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
  assert.equal(rows.length, 1);

  /* windowMs=0：下一次调用已在窗口外，将累积的 1 次一并写入。 */
  const hit3 = LedgerModel.of().recordEventThrottled(root, "board_reload_blocked", {reason: "core 变了"}, {
    key: "k",
    windowMs: 0
  });
  assert.equal(hit3, true);
  rows = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].repeat, 2, "连续发生的次数应留痕，以免被误认为仅发生一次");
});

test("节流按 key 分开：不同 key 各自记一条", () => {
  const root = tmpRoot("throttle2");
  LedgerModel.of().recordEventThrottled(root, "duplicate_launch_refused", {dispatch: "D-1"}, {
    key: "D-1",
    windowMs: 60_000
  });
  LedgerModel.of().recordEventThrottled(root, "duplicate_launch_refused", {dispatch: "D-2"}, {
    key: "D-2",
    windowMs: 60_000
  });
  const rows = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
  assert.equal(rows.length, 2);
});

test("调度层会话：首轮 fresh，之后同一条会话，轮次累加", () => {
  const root = tmpRoot("brainlane");
  /*
   * 会话名带随机后缀：占用估算按会话 id 去宿主的 projects 目录找记录，
   * 用固定名会读到这台机器上真实跑过的同一条会话（几 MB），测试结果将依赖运行环境。
   */
  const base = `capitalist-brain-t-${Date.now().toString(36)}`;
  const first = BrainLaneService.of().brainSessionOf(root, base);
  assert.equal(first.id, base);
  assert.equal(first.gen, 0);
  assert.equal(first.fresh, true, "首次要发全量规范");

  const second = BrainLaneService.of().brainSessionOf(root, base);
  assert.equal(second.id, first.id, "没超限不换代");
  assert.equal(second.fresh, false, "同一代里只发一次规范");
  assert.equal(second.gen, 0);

  const lane = JSON.parse(readFileSync(join(root, ".capitalist", "brain", `${base}.json`), "utf8"));
  assert.equal(lane.turns, 2, "每调用一次记一轮，占用无法估算时据此决定是否更换会话");
});

test("调度层会话：不同会话互不影响", () => {
  const root = tmpRoot("brainlane2");
  const tag = Date.now().toString(36);
  BrainLaneService.of().brainSessionOf(root, `capitalist-brain-triage-${tag}`);
  const retry = BrainLaneService.of().brainSessionOf(root, `capitalist-brain-retry-${tag}`);
  assert.equal(retry.id, `capitalist-brain-retry-${tag}`);
  assert.equal(retry.fresh, true);
});

test("调度层换代线：默认复用 supervisor 窗口 0.8（480k），env 覆盖优先且非法值回退", () => {
  const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
  const svc = SupervisorContextService.of();
  // estimateSessionContextTokens 是原型方法，测试用实例 own 属性临时替换，结束后 delete 恢复原型链。
  const prevEnv = process.env.CAPITALIST_BRAIN_CTX_CAP;
  const root = tmpRoot("braincap");
  const base = `capitalist-brain-cap-${Date.now().toString(36)}`;
  try {
    BrainLaneService.of().brainSessionOf(root, base);

    // 默认窗口 600k -> 480k：470k 不换代。
    svc.estimateSessionContextTokens = () => 470_000;
    const keep = BrainLaneService.of().brainSessionOf(root, base);
    assert.equal(keep.gen, 0, "低于 480k 不换代");

    // 490k 达到换代线：换代事件的 limit 必须是共用入口算出的 480000。
    svc.estimateSessionContextTokens = () => 490_000;
    const rotated = BrainLaneService.of().brainSessionOf(root, base);
    assert.equal(rotated.gen, 1, "达到 480k 应换代");
    const events = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
    const compact = events.filter((e) => e.event === "context_compacted" && e.scope === "brain");
    assert.equal(compact.length, 1);
    assert.equal(compact[0].limit, 480_000, "默认换代线应为 supervisor 600k×0.8");
    assert.equal(compact[0].source, "turn_cap");

    // env 覆盖优先级最高（≥50k 才采用）。
    process.env.CAPITALIST_BRAIN_CTX_CAP = "400000";
    const base2 = `${base}-env`;
    BrainLaneService.of().brainSessionOf(root, base2);
    svc.estimateSessionContextTokens = () => 410_000;
    assert.equal(BrainLaneService.of().brainSessionOf(root, base2).gen, 1);
    const envEvents = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
    const envEvent = envEvents.filter((e) => e.event === "context_compacted" && e.scope === "brain").pop();
    assert.equal(envEvent.limit, 400_000, "env 覆盖应作为换代线");

    // 非法 env（低于 50k）忽略，回退窗口线：470k 仍低于 480k，不换代。
    process.env.CAPITALIST_BRAIN_CTX_CAP = "1000";
    const base3 = `${base}-bad`;
    BrainLaneService.of().brainSessionOf(root, base3);
    svc.estimateSessionContextTokens = () => 470_000;
    assert.equal(BrainLaneService.of().brainSessionOf(root, base3).gen, 0, "非法 env 不应生效");
  } finally {
    delete svc.estimateSessionContextTokens;
    if (prevEnv === undefined) delete process.env.CAPITALIST_BRAIN_CTX_CAP;
    else process.env.CAPITALIST_BRAIN_CTX_CAP = prevEnv;
  }
});

test("提示词规范版本升级：旧 spec 的会话按首轮重发一次", () => {
  const root = tmpRoot("brainspec");
  const base = `capitalist-brain-spec-${Date.now().toString(36)}`;
  const at = new Date().toISOString();
  writeFileSync(
    join(root, ".capitalist", "brain", `${base}.json`),
    JSON.stringify({base, current: base, gen: 0, turns: 3, at, spec: 3}),
  );
  const upgraded = BrainLaneService.of().brainSessionOf(root, base);
  assert.equal(upgraded.fresh, true, "旧版规范会话必须按首轮重发");
  assert.equal(upgraded.rotated, false, "同代规范重发不算换代，不附带上一代摘要");
  const lane = JSON.parse(readFileSync(join(root, ".capitalist", "brain", `${base}.json`), "utf8"));
  assert.equal(lane.spec, 5, "判定后记录新规范版本");
  assert.equal(BrainLaneService.of().brainSessionOf(root, base).fresh, false, "重发后同一代不再重复");
});


test("换代首轮只发送一次规范与摘要：下一轮 fresh 与 rotated 均为 false", () => {
  const root = tmpRoot("brainrot");
  const base = `capitalist-brain-rot-${Date.now().toString(36)}`;
  const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
  const svc = SupervisorContextService.of();
  const had = Object.prototype.hasOwnProperty.call(svc, "estimateSessionContextTokens");
  const prev = svc.estimateSessionContextTokens;
  try {
    // 先完成首次建档（gen 0），再触发超限换代。
    BrainLaneService.of().brainSessionOf(root, base);
    svc.estimateSessionContextTokens = () => Number.MAX_SAFE_INTEGER;
    const rotated = BrainLaneService.of().brainSessionOf(root, base);
    assert.equal(rotated.gen, 1);
    assert.equal(rotated.fresh, true, "换代首轮要发送完整规范");
    assert.equal(rotated.rotated, true, "换代首轮附带上一代结论摘要");
    const lane = JSON.parse(readFileSync(join(root, ".capitalist", "brain", `${base}.json`), "utf8"));
    assert.equal(lane.turns, 1, "换代首轮即计入一轮，下一轮不再按首轮重发");
    svc.estimateSessionContextTokens = () => 0;
    const next = BrainLaneService.of().brainSessionOf(root, base);
    assert.equal(next.gen, 1, "未超限不换代");
    assert.equal(next.fresh, false, "换代后第二轮不再重发完整规范");
    assert.equal(next.rotated, false, "换代后第二轮不再附带上一代摘要");
  } finally {
    if (had) svc.estimateSessionContextTokens = prev;
    else delete svc.estimateSessionContextTokens;
  }
});

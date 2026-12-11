/**
 * `dispatch --now`：立即执行标记的解析、落记录与回执。
 *
 * 验收判据（派单 91-1）：带标记建单后，派单记录中有该标记且任务直接进入执行；
 * 无标记的同类指令仍按普通排队；抽 3 次执行能按记录复核。
 *
 * 这里沿同一路径依次经过看板对话的三段：`DO:` 行解析 → 指令入队 → 建单处理器，
 * 断言针对派单记录（`.capitalist/inbox/dispatch.jsonl` 的读模型）与回执文本。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
const {DispatchAction} = require("../dist/service/loop/actions/DispatchAction.js");

function sandbox(name) {
  const root = mkdtempSync(join(tmpdir(), `capitalist-now-${name}-`));
  RootInitModel.of().createTaskRoot({target: `立即执行标记 ${name}`, policySpec: "minimal", root});
  return root;
}

/** 模拟看板对话：模型回复 → `DO:` 行解析 → 指令入队 → 建单处理器。 */
function chatDispatch(root, replyText) {
  const parsed = ParseReplyService.of().parseReply(replyText);
  const act = parsed.acts.find((a) => a.action === "dispatch");
  assert.ok(act, `回复里应有 dispatch 动作行：${replyText}`);
  const rec = DirectService.of().appendSupervisorDirective(root, {
    action: act.action,
    arg: act.arg,
    confirm: true,
    via: "capitalist",
    msg_id: "U-1",
  }).rec;
  const r = DispatchAction.of().run({
    root,
    policy: {data: {}},
    out: () => {
    },
    state: TaskStateModel.of().load(root),
    action: "dispatch",
    arg: rec.arg,
    d: rec,
    detail: () => {
    },
  });
  assert.equal(r.ok, true, `建单应成功：${r.reason}`);
  const rows = DispatchReadsModel.of().readDispatches(root);
  return {r, row: rows.find((x) => x.id === r.dispatch), rows};
}

test("带 --now：标记写入派单记录，并置顶抢占（抽 3 次，逐次按记录复核）", () => {
  const root = sandbox("head");
  /* 三类对象各抽一次；分类不同则不会并入同一张单，三次都是独立建单。 */
  const samples = [
    ["ui", "立即执行顶部指标改动"],
    ["api", "立即执行接口鉴权修复"],
    ["db", "立即执行建表脚本重跑"],
  ];
  for (const [tag, head] of samples) {
    const {r, row} = chatDispatch(root, `好的。\n\nDO: dispatch --now [${tag}] ${head}`);
    assert.equal(row.now, true, `记录要有 now 标记：${JSON.stringify(row)}`);
    assert.ok(String(row.promoted_at ?? "").trim(), "记录要有置顶时刻，工作进程据此抢占槽位");
    assert.equal(row.status, "open", "建单后仍在排队，等待调度当轮领取");
    assert.doesNotMatch(row.action, /--now/, "标记不进入任务正文");
    assert.match(r.detail, /已立即执行：抢占槽位/, r.detail);
  }
  /* 3 次执行都能按记录复核：三张单都在，且都有标记与置顶时刻。 */
  const marked = DispatchReadsModel.of().readDispatches(root).filter((x) => x.now === true && String(x.promoted_at ?? "").trim());
  assert.deepEqual(
    marked.map((x) => x.action).sort(),
    samples.map(([, head]) => head).sort(),
    "三次带标记派单都要能在记录里复核到",
  );
});

test("标记紧跟分类标签之后同样生效（不留在正文里）", () => {
  const root = sandbox("after-tag");
  const {r, row} = chatDispatch(root, "DO: dispatch [ui] --now 立即执行标签之后的单");
  assert.equal(row.now, true);
  assert.ok(String(row.promoted_at ?? "").trim());
  assert.equal(row.action, "立即执行标签之后的单");
  assert.match(r.detail, /已立即执行/, r.detail);
});

test("标记与分类标签紧贴（`--now[分类]`）同样识别：写记录并置顶", () => {
  const root = sandbox("glued");
  const {r, row} = chatDispatch(root, "DO: dispatch --now[ui] 标记紧贴标签的单");
  assert.equal(row.now, true, "紧贴标签的写法也要写 now，不能静默降级");
  assert.ok(String(row.promoted_at ?? "").trim());
  assert.equal(row.action, "标记紧贴标签的单", "标记连同标签一起从正文里剥离");
  assert.match(r.detail, /已立即执行/, r.detail);
  /* 判据要求“派单记录中可见该标记字段”：直接核对落盘的原始记录行。 */
  const raw = readFileSync(join(root, ".capitalist/inbox/dispatch.jsonl"), "utf8");
  assert.match(raw, /"now":true/, "派单记录原始文件里能看到 now 字段");
});

test("标记后跟中文标点（未识别）：不生效但答复说明原因，不静默排队", () => {
  const root = sandbox("punct");
  const {r, row} = chatDispatch(root, "DO: dispatch --now：中文冒号后的内容");
  assert.equal(row.now, undefined, "未识别的写法不写标记");
  assert.equal(row.promoted_at, undefined);
  assert.match(row.action, /--now：/, "未识别的标记按正文保留，不静默改写任务内容");
  assert.match(r.detail, /仅在指令开头或分类标签之后/, r.detail);
  assert.doesNotMatch(r.detail, /已立即执行/, r.detail);
});

test("正文里残留第二个标记：已按一处立即执行，答复说明多余标记", () => {
  const root = sandbox("twice");
  const {r, row} = chatDispatch(root, "DO: dispatch --now [ui] 内容 --now");
  assert.equal(row.now, true);
  assert.ok(String(row.promoted_at ?? "").trim());
  assert.match(r.detail, /另有一处“--now”未识别/, r.detail);
});

test("无标记的同类指令仍按普通排队：记录无标记、无置顶时刻", () => {
  const root = sandbox("plain");
  const {r, row} = chatDispatch(root, "DO: dispatch [ui] 普通排队的一张单");
  assert.equal(row.now, undefined, "没写标记不应写 now");
  assert.equal(row.promoted_at, undefined, "没写标记不应置顶");
  assert.doesNotMatch(r.detail, /已立即执行/, r.detail);
  assert.match(r.detail, /本轮拉起进程|个并行槽位已占用/, r.detail);
});

test("标记写在正文中间：不吞进正文、不擅自生效，答复说明原因", () => {
  const root = sandbox("stray");
  const {r, row} = chatDispatch(root, "DO: dispatch [ui] 改完 --now 跑测试");
  assert.equal(row.now, undefined);
  assert.equal(row.promoted_at, undefined);
  assert.match(row.action, /--now/, "未识别的标记按正文保留，不静默改写任务内容");
  assert.match(r.detail, /仅在指令开头或分类标签之后/, r.detail);
});

test("并入进行中派单时 --now 不丢失：并入目标被置顶并补写标记", () => {
  const root = sandbox("merge");
  const first = chatDispatch(root, "DO: dispatch [ui] 把顶部指标改成标签加数值");
  assert.equal(first.row.now, undefined);
  const second = chatDispatch(root, "DO: dispatch --now [ui] 把顶部指标栏改成标签与数值");
  assert.equal(second.row.id, first.row.id, "同类相似要求并入原派单，不新建");
  assert.equal(second.row.now, true, "并入后仍要留下立即执行标记");
  assert.ok(String(second.row.promoted_at ?? "").trim(), "并入目标要被置顶");
  assert.match(second.r.detail, /已立即执行/, second.r.detail);
  assert.equal(DispatchReadsModel.of().readDispatches(root).length, 1);
});

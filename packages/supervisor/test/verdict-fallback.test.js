/** 判定通道不可用时，不能把“已报完成”的单悬空。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {VerdictService} = require("../dist/service/loop/VerdictService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-verdict-fb-"));
  RootInitModel.of().createTaskRoot({target: "判定默认", policySpec: "minimal", root: base});
  return {base, clean: () => rmSync(base, {recursive: true, force: true})};
}

function seed(base, status) {
  const d = DispatchWriteModel.of().appendDispatch(base, {
    id: "D-fb0001",
    stage: "U1",
    shard: "",
    action: "改点东西",
    status: "claimed",
  });
  if (status === "reported") DispatchWriteModel.of().markReported(base, "D-fb0001", "改了什么：加了 X；怎么验：tsc 通过");
  return d;
}

test("报完成 + 判定不可用：结束，并注明未经复核与具体原因", () => {
  const {base, clean} = sandbox();
  try {
    seed(base, "reported");
    VerdictService.of().applyVerdict({
      root: base,
      state: {},
      msg: {id: "M-1", kind: "done", dispatch: "D-fb0001", from: "9", text: ""},
      verdict: {
        decision: "continue",
        why: "判定通道不可用，按确定性流程走",
        fallback: true,
        error: "拿不到模型凭证：已过期"
      },
      out: () => {
      },
    });
    const row = DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-fb0001");
    assert.strictEqual(row.status, "done", "必须结束，不能悬空在 reported");
    assert.match(String(row.note ?? ""), /未经 AI 复核/, "note 应说明未经人工审核");
    assert.match(String(row.note ?? ""), /拿不到模型凭证/, "note 应说明 fallback 的真实原因");
    assert.match(String(row.note ?? ""), /加了 X/, "原报告内容应保留，不能被 note 覆盖");
  } finally {
    clean();
  }
});

test("报完成 + 判定不可用但未给出原因：仍应结束，理由采用通用表述", () => {
  const {base, clean} = sandbox();
  try {
    seed(base, "reported");
    VerdictService.of().applyVerdict({
      root: base,
      state: {},
      msg: {id: "M-2", kind: "done", dispatch: "D-fb0001", from: "9", text: ""},
      verdict: {decision: "continue", why: "判定通道不可用，按确定性流程走", fallback: true},
      out: () => {
      },
    });
    const row = DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-fb0001");
    assert.strictEqual(row.status, "done");
    assert.match(String(row.note ?? ""), /未经 AI 复核/);
  } finally {
    clean();
  }
});

test("非 done 类申报 + 判定不可用：不动状态，只记录", () => {
  const {base, clean} = sandbox();
  try {
    seed(base, "reported");
    VerdictService.of().applyVerdict({
      root: base,
      state: {},
      msg: {id: "M-3", kind: "stuck", dispatch: "D-fb0001", from: "9", text: ""},
      verdict: {decision: "continue", why: "判定通道不可用", fallback: true, error: "超时"},
      out: () => {
      },
    });
    const row = DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-fb0001");
    assert.strictEqual(row.status, "reported", "卡点类申报无法判定时，不得代对应派单结束");
  } finally {
    clean();
  }
});

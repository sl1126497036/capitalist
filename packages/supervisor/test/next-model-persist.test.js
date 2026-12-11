const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {DispatchMetaService} = require("../dist/service/loop/actions/shared/DispatchMetaService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-next-model-"));
  RootInitModel.of().createTaskRoot({target: "派单模型", policySpec: "minimal", root, supervisor: false});
  mkdirSync(join(root, ".capitalist", "model"), {recursive: true});
  return root;
}

test("readNextModel 只读不删：派单消费后设定仍在", () => {
  const root = sandbox();
  writeFileSync(
    join(root, ".capitalist", "model", "next.json"),
    JSON.stringify({model: "deepseek-v4.1-flash", at: new Date().toISOString(), by: "user"}),
  );

  assert.equal(DispatchMetaService.of().readNextModel(root), "deepseek-v4.1-flash");
  assert.ok(existsSync(join(root, ".capitalist", "model", "next.json")), "读一次不得删除设定");
  assert.equal(DispatchMetaService.of().readNextModel(root), "deepseek-v4.1-flash", "再读一次仍可读取");
  assert.ok(existsSync(join(root, ".capitalist", "model", "next.json")), "读两次也不得删除");
});

test("无设定或文件损坏时均返回空串，不报错", () => {
  const root = sandbox();
  assert.equal(DispatchMetaService.of().readNextModel(root), "");
  writeFileSync(join(root, ".capitalist", "model", "next.json"), "{ 不是 json");
  assert.equal(DispatchMetaService.of().readNextModel(root), "");
});

test("/api/supervisor 载荷带 next_model：刷新后按钮能回填", () => {
  const root = sandbox();
  const view = ViewsService.of().buildSupervisorStatus(root);
  assert.equal(view.next_model, "", "没有设定时为空串（按钮回到“派单模型”）");

  writeFileSync(
    join(root, ".capitalist", "model", "next.json"),
    JSON.stringify({model: "glm-5.3-flash", at: new Date().toISOString(), by: "user"}),
  );
  assert.equal(ViewsService.of().buildSupervisorStatus(root).next_model, "glm-5.3-flash");
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 归档与结构变更标记：两处“已写入台账但无人收尾”的情形。
 *
 * 这两处不会在功能测试里暴露，因为它们的后果都是“下次启动才看见”：
 *   - `restructured_at` 不清：退回重做的单跑完了，界面还标“待重做”；
 *   - 归档不管组：成员都进了归档，`tree group ls` 还列着一个 0/0 的幽灵组。
 *
 * 归档有一条必须遵守的边界：台账中仍有派单挂在组内时，不得移走组记录。
 * 移动后，这些派单的父节点将指向不存在的节点，从“等整组做完”变为永久等待。
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {NewDispatchModel} = require("../dist/model/dispatch/NewDispatchModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {LoopTreeService} = require("../dist/service/loop/LoopTreeService.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {GroupsModel} = require("../dist/model/record/GroupsModel.js");
const {ArchiveService} = require("../dist/service/context/ArchiveService.js");

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-archive-"));
  fs.mkdirSync(path.join(root, ".capitalist", "inbox"), {recursive: true});
  return root;
}

function dropRoot(root) {
  try {
    fs.rmSync(root, {recursive: true, force: true});
  } catch {
    /* 删除 shim 可能拦下清理 */
  }
}

function put(root, id, extra = {}) {
  NewDispatchModel.of().commitDispatch(
    root,
    NewDispatchModel.of().composeDispatch({
      id,
      stage: "S0",
      title: id,
      action: `做 ${id}`,
      status: extra.status ?? "open",
      source: "adhoc",
      attempt: 1,
      ...(extra.parent ? {parent: extra.parent, parentReason: extra.reason ?? "测试用"} : {}),
      ...(extra.group ? {group: extra.group} : {}),
    }),
  );
}

/** 直接把一单改成 `done`：归档只认状态，不关心怎么到的。 */
function markDone(root, id) {
  DispatchWriteModel.of().claimDispatch(root, id, "W1");
  DispatchWriteModel.of().settle(root, id, "done");
}

test("结构退回的标记：领取时清除", () => {
  const root = makeRoot();
  try {
    /* 锚点本身在途：插入要改挂该锚点，`halt` 将其退回重做。 */
    put(root, "1-1");
    DispatchWriteModel.of().claimDispatch(root, "1-1", "W1");
    put(root, "9-1");

    const r = LoopTreeService.of().insertNode(root, {newId: "9-1", anchor: "1-1", where: "before", mode: "halt"});
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.deepStrictEqual(r.stopDispatches, ["1-1"], "退回的进行中派单要交给调用方结束进程");

    const halted = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "1-1");
    assert.strictEqual(halted.status, "open", "halt 应退回排队");
    assert.ok(halted.restructured_at, "应写结构变更标记");

    /* 重新领取：标记至此清除，否则界面持续显示“待重做”。 */
    const claimed = DispatchWriteModel.of().claimDispatch(root, "1-1", "W2");
    assert.ok(claimed);
    assert.strictEqual(claimed.restructured_at, undefined);
  } finally {
    dropRoot(root);
  }
});

test("让位标记与结构标记同时存在时，领取一并清除", () => {
  const root = makeRoot();
  try {
    put(root, "1-1");
    /* 直接写两个标记，模拟“先被插队、后被结构退回”的派单。 */
    const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
    JsonFileUtils.of().writeJsonl(
      DispatchReadsModel.of().dispatchPath(root),
      DispatchReadsModel.of().readDispatches(root).map((d) => ({
        ...d,
        yielded_at: new Date().toISOString(),
        yield_rank: 1,
        restructured_at: new Date().toISOString(),
      })),
    );
    const claimed = DispatchWriteModel.of().claimDispatch(root, "1-1", "W1");
    assert.strictEqual(claimed.yielded_at, undefined);
    assert.strictEqual(claimed.yield_rank, undefined);
    assert.strictEqual(claimed.restructured_at, undefined);
  } finally {
    dropRoot(root);
  }
});

test("归档：成员全部归档且无下游时，组随之归档", () => {
  const root = makeRoot();
  try {
    const g = GroupsModel.of().issueGroupNo(root, {title: "并行改造", created_by: "llm"});
    put(root, "1-1", {group: g.group.id});
    put(root, "1-2", {group: g.group.id});
    markDone(root, "1-1");
    markDone(root, "1-2");

    const r = ArchiveService.of().archiveFinished(root, "done");
    assert.strictEqual(r.dispatches, 2);
    assert.deepStrictEqual(GroupsModel.of().readGroups(root), [], "成员清空后组不应留在记录中");

    /* 组记录进归档目录，便于追溯。 */
    const archived = path.join(r.dir, "groups.jsonl");
    assert.ok(fs.existsSync(archived), "归档目录应有 groups.jsonl");
    const rows = fs
      .readFileSync(archived, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepStrictEqual(
      rows.map((x) => x.id),
      [g.group.id],
    );
  } finally {
    dropRoot(root);
  }
});

test("归档：还有派单挂在组上时，组必须保留", () => {
  const root = makeRoot();
  try {
    const g = GroupsModel.of().issueGroupNo(root, {title: "并行改造", created_by: "llm"});
    put(root, "1-1", {group: g.group.id});
    put(root, "1-2", {group: g.group.id});
    put(root, "2-1", {parent: g.group.id, reason: "等整组"});
    markDone(root, "1-1");
    markDone(root, "1-2");

    /* 仅归档已完成：成员已清空，下游仍在排队。 */
    const r = ArchiveService.of().archiveFinished(root, "done");
    assert.strictEqual(r.dispatches, 2);
    assert.deepStrictEqual(
      GroupsModel.of().readGroups(root).map((x) => x.id),
      [g.group.id],
      "移走组记录会让下游的 parent 指向不存在的节点",
    );
    assert.strictEqual(DispatchReadsModel.of().readDispatches(root).length, 1, "下游仍在记录中");
  } finally {
    dropRoot(root);
  }
});

test("归档：没加过成员的空组是合法中间态，不归档", () => {
  const root = makeRoot();
  try {
    const empty = GroupsModel.of().issueGroupNo(root, {title: "刚建还没加人", created_by: "user"});
    put(root, "1-1");
    markDone(root, "1-1");

    ArchiveService.of().archiveFinished(root, "done");
    assert.deepStrictEqual(
      GroupsModel.of().readGroups(root).map((x) => x.id),
      [empty.group.id],
      "空组不等于成员清空，用户可能正要加人",
    );
  } finally {
    dropRoot(root);
  }
});

test("归档：成员与下游分两轮清空时，组也要收尾", () => {
  const root = makeRoot();
  try {
    const g = GroupsModel.of().issueGroupNo(root, {title: "并行改造", created_by: "llm"});
    put(root, "1-1", {group: g.group.id});
    put(root, "2-1", {parent: g.group.id, reason: "等整组"});
    markDone(root, "1-1");

    /* 第一轮：成员已移走，下游仍保留，组必须保留。 */
    ArchiveService.of().archiveFinished(root, "done");
    assert.deepStrictEqual(GroupsModel.of().readGroups(root).map((x) => x.id), [g.group.id]);

    /* 第二轮：下游也已移走。此时记录里已无成员，“原有成员”判据不成立，但组确实应收尾。 */
    DispatchWriteModel.of().cancelDispatch(root, "2-1", "测试清空", "supervisor");
    const r = ArchiveService.of().archiveFinished(root, "all");
    assert.strictEqual(r.dispatches, 1);
    assert.deepStrictEqual(GroupsModel.of().readGroups(root), [], "空组会以 0/0 节点留在看板上");
  } finally {
    dropRoot(root);
  }
});

test("整份清空：组记录随任务记录一并归档", () => {
  const root = makeRoot();
  try {
    const {ClearByBucketService} = require("../dist/service/board/thread/ClearByBucketService.js");
    const g = GroupsModel.of().issueGroupNo(root, {title: "源码文案细读", created_by: "llm"});
    put(root, "1-1", {group: g.group.id});
    markDone(root, "1-1");

    const r = ClearByBucketService.of().clearRuntimeLedger(root);
    assert.deepStrictEqual(GroupsModel.of().readGroups(root), [], "派单记录整份搬走后，组不可能还有成员或下游");
    assert.ok(fs.existsSync(path.join(r.dir, "groups.jsonl")), "组记录进同一归档目录，便于追溯");
  } finally {
    dropRoot(root);
  }
});

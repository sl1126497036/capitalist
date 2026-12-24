/**
 * 对话实时正文与本地回显的验收：实时行写入/收尾/撤行、实时行成型、回显按同文与时间认领。
 * 这些规则原先位于组件作用域，改一处须回归整页；抽成纯函数后可直接核对。
 *
 * 运行：node --test test/web-live-reply.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const {lib, close} = require("./web-lib.cjs");

test("putLive：逐字改写正文，同文不换对象，缺编号或缺正文不写", async () => {
  const {putLive} = await lib("/src/lib/liveReply.js");
  const at = "2026-01-01T00:00:00.000Z";
  const one = putLive({}, "2", {id: "R-1", role: "supervisor", text: "先", at});
  assert.deepStrictEqual(one["2"], {id: "R-1", role: "supervisor", text: "先", at});
  assert.strictEqual(putLive(one, "2", {id: "R-1", role: "supervisor", text: "先", at}), one);
  assert.strictEqual(putLive(one, "2", {id: "R-1", role: "supervisor", text: "先说", at})["2"].text, "先说");
  assert.strictEqual(putLive(one, "2", {id: "", role: "supervisor", text: "先说", at}), one, "缺编号");
  assert.strictEqual(putLive(one, "2", {id: "R-1", role: "supervisor", text: "", at}), one, "缺正文");
  assert.strictEqual(putLive({}, "", {id: "R-1", text: "先说"}).constructor, Object, "缺会话键");
  assert.deepStrictEqual(putLive({}, "", {id: "R-1", text: "先说"}), {}, "缺会话键不写");
  assert.strictEqual(putLive(one, "2", {id: "R-1", role: "worker", text: "先说", at})["2"].role, "worker");
});

test("settleLive：普通轮覆盖正文，动作轮记下本轮用户消息号，都沿用原编号", async () => {
  const {putLive, settleLive} = await lib("/src/lib/liveReply.js");
  const base = putLive({}, "2", {id: "R-1", text: "先说要", at: "t1"});
  const shown = settleLive(base, "2", {text: "先说要办的三件事。"});
  assert.deepStrictEqual(shown["2"], {id: "R-1", role: "supervisor", text: "先说要办的三件事。", at: "t1"});
  const waiting = settleLive(shown, "2", {turn: "19-U2S-9"});
  assert.strictEqual(waiting["2"].turn, "19-U2S-9");
  assert.strictEqual(waiting["2"].id, "R-1", "编号不变，打字机不重打");
  assert.strictEqual(waiting["2"].text, "先说要办的三件事。", "正文保留到卡片到达");
  assert.strictEqual(settleLive({}, "2", {text: "x"}).constructor, Object);
  assert.deepStrictEqual(settleLive({}, "2", {text: "x"}), {}, "没有实时行时不新建对象");
});

test("dropLive：撤行，缺失时不产生新对象", async () => {
  const {dropLive} = await lib("/src/lib/liveReply.js");
  const base = {"2": {id: "R-1", text: "abc"}};
  assert.ok(!("2" in dropLive(base, "2")));
  assert.strictEqual(dropLive(base, "nope"), base);
});

test("dropWaitingTurn：动作轮等卡超时只撤自身那一轮，卡片到达或已被新一轮覆盖时不动", async () => {
  const {dropWaitingTurn} = await lib("/src/lib/liveReply.js");
  const base = {"2": {id: "R-1", text: "先说", turn: "19-U2S-9"}};
  const messages = [{id: "m1", role: "user", text: "问"}];
  assert.deepStrictEqual(dropWaitingTurn(base, "2", "19-U2S-9", messages), {}, "无卡片时撤行");
  assert.strictEqual(dropWaitingTurn(base, "2", "19-U2S-9", [...messages, {id: "c1", turn: "19-U2S-9"}]), base, "卡片已到达不撤");
  assert.strictEqual(dropWaitingTurn(base, "2", "19-U2S-10", messages), base, "turn 不一致不撤");
  assert.strictEqual(dropWaitingTurn({"2": {id: "R-2", text: "新一轮"}}, "2", "19-U2S-9", messages).constructor, Object);
  assert.deepStrictEqual(dropWaitingTurn({"2": {id: "R-2", text: "新一轮"}}, "2", "19-U2S-9", messages), {"2": {id: "R-2", text: "新一轮"}});
});

test("liveRowOf：成型为与落成消息同形的行，不可复制不可引用", async () => {
  const {liveRowOf} = await lib("/src/lib/chatRows.js");
  const row = liveRowOf({id: "R-1", role: "worker", text: "在跑测试", at: "t1"});
  assert.deepStrictEqual(
    {c: row.c, role: row.m.role, key: row.key, ref: row.ref, live: row.m.live, text: row.text},
    {c: "worker", role: "worker", key: "R-1|live", ref: "R-1", live: true, text: "在跑测试"},
  );
  assert.strictEqual(row.quotable, false);
  assert.strictEqual(row.copyable, false);
  assert.strictEqual(liveRowOf({id: "R-1", role: "supervisor", text: "先说"}).c, "supervisorsay");
  assert.strictEqual(liveRowOf({id: "", text: "先说"}), null, "缺编号不成行");
  assert.strictEqual(liveRowOf({id: "R-1", text: "  "}), null, "空白正文不成行");
});

test("pushEcho：字段取值与角色固定", async () => {
  const {pushEcho} = await lib("/src/lib/echoes.js");
  const list = pushEcho([], {
    id: "L-1",
    at: "2026-01-01T00:00:00.000Z",
    thread: "2",
    text: "hi",
    attachments: ["a.png"],
    skills: ["s"]
  });
  assert.strictEqual(list.length, 1);
  const e = list[0];
  assert.deepStrictEqual(
    {id: e.id, role: e.role, kind: e.kind, local: e.local, thread: e.thread, text: e.text},
    {id: "L-1", role: "user", kind: "say", local: true, thread: "2", text: "hi"},
  );
  assert.deepStrictEqual(e.attachments, ["a.png"]);
  assert.deepStrictEqual(e.skills, ["s"]);
  assert.deepStrictEqual(pushEcho([], {
    id: "L-2",
    at: "",
    thread: "",
    text: "",
    attachments: null,
    skills: null
  })[0].skills, []);
});

test("pruneEchoes：超 TTL 移除，未变化时返回原数组", async () => {
  const {pruneEchoes, ECHO_TTL} = await lib("/src/lib/echoes.js");
  const now = Date.parse("2026-01-01T00:10:00.000Z");
  const old = {id: "L-1", at: "2026-01-01T00:00:00.000Z"};
  const fresh = {id: "L-2", at: "2026-01-01T00:09:50.000Z"};
  assert.deepStrictEqual(pruneEchoes([old, fresh], now), [fresh]);
  const same = [fresh];
  assert.strictEqual(pruneEchoes(same, now), same);
  assert.ok(ECHO_TTL > 0);
});

test("shownMessages：同文且服务端时间不早于本地 4 秒即认领", async () => {
  const {shownMessages} = await lib("/src/lib/echoes.js");
  const echoes = [
    {id: "L-1", at: "2026-01-01T00:00:10.000Z", thread: "2", role: "user", text: "你好"},
    {id: "L-2", at: "2026-01-01T00:00:20.000Z", thread: "2", role: "user", text: "没落库"},
    {id: "L-3", at: "2026-01-01T00:00:20.000Z", thread: "3", role: "user", text: "别的会话"},
  ];
  const messages = [
    {id: "m1", role: "assistant", text: "回答", at: "2026-01-01T00:00:12.000Z"},
    {id: "m2", role: "user", text: "你 好", at: "2026-01-01T00:00:13.000Z"},
  ];
  const out = shownMessages(messages, echoes, "2");
  assert.deepStrictEqual(out.map((m) => m.id), ["m1", "m2", "L-2"]);
  assert.strictEqual(out.at(-1).text, "没落库", "只有未认领的那条留在末尾");
});

test("shownMessages：服务端时间早于本地 4 秒以上不认领，避免误删新消息", async () => {
  const {shownMessages} = await lib("/src/lib/echoes.js");
  const echoes = [{id: "L-1", at: "2026-01-01T00:00:30.000Z", thread: "2", role: "user", text: "同一句"}];
  const messages = [{id: "m1", role: "user", text: "同一句", at: "2026-01-01T00:00:00.000Z"}];
  const out = shownMessages(messages, echoes, "2");
  assert.strictEqual(out.length, 2);
});

test("shownMessages：无回显时原样返回服务端消息", async () => {
  const {shownMessages} = await lib("/src/lib/echoes.js");
  const messages = [{id: "m1", role: "assistant", text: "x"}];
  assert.strictEqual(shownMessages(messages, [], "2"), messages);
});

test.after(async () => {
  await close();
});

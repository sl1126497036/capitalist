/**
 * 监工系统提示词快照：四组入参下的整段文本逐字对照 golden。
 *
 * 提示词是模型行为的唯一依据，拆函数时需防范顺序变化或遗漏一行；本文件仅约束输出字节，
 * 不解释规则含义（规则由人阅读）。新增规则时同一条消息中的顺序调整也会在此处显形。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SupervisorPolicyService} = require("../dist/service/board/chat/SupervisorPolicyService.js");
const GOLDEN = JSON.parse(readFileSync(join(__dirname, "fixtures", "supervisor-policy.golden.json"), "utf8"));

/** 两条截图：一条属于本条消息，一条属于更早的消息，用来同时命中两种取材口径。 */
const SHOTS = [
  {
    index: 1,
    path: ".capitalist/attachments/a.png",
    msg_id: "2-U2W-1000",
    thread: "",
    at: "2026-12-01T10:00:00.000Z",
  },
  {
    index: 2,
    path: ".capitalist/attachments/b.png",
    msg_id: "2-U2W-0900",
    thread: "t1",
    at: "2026-12-01T09:00:00.000Z",
  },
];

const CASES = [
  ["global", {shots: [], viaSupervisor: false}],
  ["thread", {shots: [], viaSupervisor: true}],
  ["globalShots", {shots: SHOTS, viaSupervisor: false, currentMsgId: "2-U2W-1000"}],
  ["threadOwnShots", {shots: SHOTS, viaSupervisor: true, currentMsgId: "2-U2W-1000", ownOnly: true}],
];

for (const [key, opts] of CASES) {
  test(`系统提示词：${key} 逐字一致`, () => {
    assert.strictEqual(SupervisorPolicyService.of().supervisorPolicy(opts), GOLDEN[key], "提示词文本逐字一致");
  });
}

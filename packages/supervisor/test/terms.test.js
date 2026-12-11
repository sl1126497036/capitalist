/**
 * 监工消息文案：中文语境下不得出现英文内部词，事件名必须有中文标签。
 *
 * 固定以下三项：
 *
 * 1. `dispatch_retry` 这类事件名仅存在于记录中，界面上必须译为“重派任务”；
 * 2. 标签表只有 `src/service/context/TermsService.ts` 一份，前端 `fmt.js` 直接读它。
 *    若再复制一份映射表，本测试会拦截（复制会导致漂移）。
 *
 * 空状态图标不放在此处（那是 .vue 的渲染规则），交付时用 SSR 探针验证。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {EVENT_ZH} = require("../dist/service/context/TermsService.js");
const {CMD_ZH} = require("../dist/service/context/TermsService.js");
const {TermsService} = require("../dist/service/context/TermsService.js");
const CJK = /[\u4e00-\u9fa5]/;
/** 界面上不该出现的英文内部词（整词匹配，避免误伤模型名、宿主名）。 */
const BANNED = /\b(worker|exit|pid|SIGTERM|hook|open|queued|closed|gone|missing|running|failed)\b/i;

test("术语表：每条事件 / 指令 / 状态都有中文，dispatch_retry 是“重派任务”", () => {
  assert.equal(TermsService.of().zhEvent("dispatch_retry"), "重派任务");
  assert.equal(TermsService.of().zhEvent("dispatch_orphan"), "判定失败重派");
  assert.equal(TermsService.of().zhStatus("open"), "待执行");
  assert.equal(TermsService.of().zhStatus("gone"), "已退出");
  assert.equal(TermsService.of().zhCommand("set-next"), "设定下一步");
  assert.equal(TermsService.of().zhCommand("dispatch"), "已派单");
  assert.equal(TermsService.of().zhCommandLabel("dispatch"), "已派单");
  assert.equal(TermsService.of().zhCommandLabel("dispatch", true), "插队派单");
  assert.equal(TermsService.of().zhCommandLabel("dispatch", false), "已派单");
  assert.equal(TermsService.of().zhCommandLabel("pause"), "暂停调度", "非 dispatch 动作不受标记影响");

  for (const [key, label] of Object.entries(EVENT_ZH)) {
    assert.match(label, CJK, `事件 ${key} 的标签没有中文`);
    assert.doesNotMatch(label, /^[a-z_]+$/, `事件 ${key} 的标签仍为英文枚举`);
  }
  for (const [key, label] of Object.entries(CMD_ZH)) {
    assert.match(label, CJK, `指令 ${key} 的名字没有中文`);
  }

  /* 未知值不显示原始枚举：一旦显示，界面上便多一行机器文本。 */
  assert.equal(TermsService.of().zhEvent("whatever_new_event"), "其他事件");
  assert.equal(TermsService.of().zhCommand("whatever_new_action"), "其他指令");
  assert.equal(TermsService.of().zhStatus("whatever_new_status"), "未知状态");
});

test("标签表只有一份：前端 fmt.js 直接读服务端 TermsService.ts", () => {
  const fmt = readFileSync(join(PKG, "web/src/lib/fmt.js"), "utf8");
  assert.match(fmt, /from "\.\.\/\.\.\/\.\.\/src\/service\/context\/TermsService\.ts"/);
  assert.doesNotMatch(fmt, /const EVT_LABEL\s*=/, "前端又复制了一份事件标签表");
});

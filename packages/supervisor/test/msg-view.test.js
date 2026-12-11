/** 监工叙述的显示规则：实时推送与刷新重建必须给出同一句话。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {MsgViewService} = require("../dist/service/board/message/MsgViewService.js");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");

const BODY =
  "调整聊天输入框正下方滚动提示文案的水平对齐：该行文字目前靠左，改为水平居中，与上方高度调节手柄的居中位置一致；确认轮换文案长短变化时不换行。";
const REPLY =
  "输入框下方的滚动提示文案靠左排，和上方居中的高度调节手柄明显错位。顺带把这次改动记进样式变量，方便下一轮复用。DO: dispatch [ui] " +
  BODY;

test("落成指令：叙述条不下发", () => {
  const out = MsgViewService.of().supervisorReplyView({
    reply: REPLY,
    acted: true,
    applied: "已加入队列",
    dispatch_text: BODY
  });
  assert.equal(out, "", "叙述不能单独成条，结构记录已经在流里");
});

test("整条都是复述：同样不下发", () => {
  const out = MsgViewService.of().supervisorReplyView({reply: BODY, acted: true, dispatch_text: BODY});
  assert.equal(out, "");
});

test("动作未落成：叙述是唯一说明，照常显示", () => {
  const out = MsgViewService.of().supervisorReplyView({reply: "这个动作需要确认", applied: "未执行：动作不在白名单内"});
  assert.equal(out, "这个动作需要确认（未执行：动作不在白名单内）");
});

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-msgview-"));
  mkdirSync(join(root, ".capitalist", "inbox"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  return root;
}

test("一次派单仅有一条结构记录，补充说明并入该结构记录；实时与重建一致", () => {
  const root = scratch();
  try {
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "dispatch",
      arg: BODY,
      confirm: true,
      via: "capitalist"
    });
    assert.ok(w.ok, w.ok ? "" : w.error);
    const directiveId = w.ok ? w.rec.id : "";
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: "改一下对齐",
      reply: REPLY,
      want: "",
      applied: "已加入队列",
      acted: true,
      dispatch_text: BODY,
      directive: directiveId,
      thread: "",
      from: "supervisor",
    });

    const live = MsgViewService.of().supervisorReplyView({
      reply: REPLY,
      acted: true,
      applied: "已加入队列",
      dispatch_text: BODY,
      directive: directiveId,
    });
    assert.equal(live, "", "实时路径同样不得再出现叙述条");

    const first = SupervisorLogService.of().buildSupervisorLog(root, {limit: 100, hours: 1});
    const second = SupervisorLogService.of().buildSupervisorLog(root, {limit: 100, hours: 1});

    const says = first.messages.filter(
      (m) =>
        m.role === "supervisor" &&
        m.kind === "say" &&
        !m.text.startsWith("调度指令：") &&
        m.text.includes("顺带"),
    );
    assert.equal(says.length, 0, `叙述条不得下发，实际 ${says.map((m) => m.text).join("｜")}`);

    /* 结构记录有一条，正文只在它身上出现一次。 */
    const card = first.messages.filter((m) => m.text.startsWith("调度指令："));
    assert.equal(card.length, 1, `指令卡应有且只有一条，实际 ${card.length} 条`);
    const bodyHits = first.messages.filter((m) => m.text.includes("水平居中"));
    assert.equal(bodyHits.length, 1, `完整派单正文只应出现在指令卡上，实际 ${bodyHits.length} 条`);
    assert.ok(bodyHits[0].text.startsWith("调度指令："), "带完整正文的是指令卡");

    /* 补充说明并入结构记录，不能因移除气泡而丢失正文。 */
    assert.ok(
      card[0].text.includes("顺带把这次改动记进样式变量"),
      `补充说明应并入指令卡，实际“${card[0].text}”`,
    );
    assert.equal(card[0].link, directiveId, "指令卡的归属标识应为指令 id");

    assert.deepStrictEqual(
      first.messages.map((m) => m.id),
      second.messages.map((m) => m.id),
      "两次重建的消息 id 必须稳定，否则前端会累积重复气泡",
    );
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

// 整段无换行的正文最常见：无法逐块推送便无逐字效果，仅在收尾时整段显示。
test("实时推送：无换行的正文在收尾前分块推送", () => {
  const {MessageRenderService} = require("../dist/service/board/message/MessageRenderService.js");
  const frames = [];
  const stream = MessageRenderService.of().replyStream((f) => frames.push(f));
  // 掩码层保留 12 个字符的尾部，正文需足够长才能看出逐块推送效果。
  const pieces = ["先把输入框下方", "的滚动提示文案", "改成水平居中，", "与上方手柄对齐，", "顺手记进样式变量。"];
  let seen = "";
  const grew = [];
  for (const piece of pieces) {
    stream.onDelta({kind: "text", text: piece});
    const now = frames.map((f) => f.text).join("");
    if (now !== seen) grew.push(now);
    seen = now;
  }
  assert.ok(grew.length >= 3, `中途应当多次推送正文，实际 ${JSON.stringify(grew)}`);
  assert.ok(grew[0] && grew[0] !== pieces.join(""), "首次推送不能是整段");
  stream.flush();
  assert.equal(frames.map((f) => f.text).join(""), pieces.join(""), "收尾后与原文逐字相同");
});

test("实时推送：控制行任意分块都不漏，结果与整篇过滤逐字相同", () => {
  const {MessageRenderService} = require("../dist/service/board/message/MessageRenderService.js");
  const src = `这段是叙述。\nDO: dispatch [ui] 把提示文案居中\nACTION: amend 顺手记进变量\nAFTER: 复核\n结尾一句。`;
  const run = (chunks) => {
    const frames = [];
    const stream = MessageRenderService.of().replyStream((f) => frames.push(f));
    for (const c of chunks) stream.onDelta({kind: "text", text: c});
    stream.flush();
    return frames.map((f) => f.text).join("");
  };
  const expect = MsgViewService.of().stripControlLines(src);
  assert.equal(expect, "这段是叙述。\n结尾一句。");
  assert.equal(run([src]), expect, "整篇一次");
  assert.equal(run([...src]), expect, "逐字符");
  assert.equal(run(src.match(/[\s\S]{1,3}/g)), expect, "每块三字符");
});


test("结构行整行不显示：标题、分组、验收、追加目标一律不进入正文", () => {
  const src = [
    "先看一眼现状再派单。",
    "TITLE: 顶栏去掉状态徽章",
    "GROUP: #G2",
    "ACCEPTANCE: 徽章不再渲染，抽 5 条能回查",
    "TARGETS: #01, #02",
    "STATUS: 待执行",
    "SCOPE: 只改顶栏",
    "WHY: 与滚动提示的改动冲突",
    "NEXT: review",
    "SUPERSEDE: #07",
    "最后一句照常显示。",
  ].join("\n");
  assert.equal(MsgViewService.of().stripControlLines(src), "先看一眼现状再派单。\n最后一句照常显示。");
});

test("结构行判定只认行首大写加冒号，正文里的同名词与中文别名不误杀", () => {
  const keep = [
    "Status: 都在跑，没有卡住",          // 大小写不完整，按正文保留
    "标题：这一轮先不改界面",            // 中文别名按正文保留
    "分组说明写在下一条里",
    "DO 这一行没有冒号，说明是正文",
  ];
  for (const line of keep) {
    assert.equal(MsgViewService.of().visibleLine(line), line, `不应删掉「${line}」`);
  }
  assert.equal(MsgViewService.of().visibleLine("TITLE：「改一处文案」"), "", "大写标记加冒号才是结构行");
});

/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 监工对话的抢占语义。
 *
 * 用户追加新内容时，正在提交的回执或报告不应继续占用通道：新消息要立刻被处理。
 * 但中断的是过程，不是要求：排队中的消息一条都不能丢。
 */

const {ChatAskService} = require("../dist/service/channel/ChatAskService.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const {ChatPreemptService} = require("../dist/service/board/chat/ChatPreemptService.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 模拟一次会响应中断的模型调用：收到中止即结束，不等自然到期。 */
function obey(signal, ms = 400) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("finished"), ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve("aborted");
      },
      {once: true},
    );
  });
}

test("新消息打断正在提交的轮次", async () => {
  let firstSignal = null;
  const first = CommandRouterService.of().serializeSupervisorChat(async (signal) => {
    firstSignal = signal;
    return await obey(signal);
  });
  await sleep(20);
  assert.equal(firstSignal.aborted, false, "刚启动的轮次不应被中断");

  const second = CommandRouterService.of().serializeSupervisorChat(async () => "second");
  assert.equal(firstSignal.aborted, true, "新消息到达时，正在执行的轮次必须中止");
  assert.equal(await first, "aborted", "被中止的一轮按中断收尾，不按正常完成");
  assert.equal(await second, "second");
});

test("排队中的消息不会因后续消息而丢失", async () => {
  const seen = [];
  const first = CommandRouterService.of().serializeSupervisorChat(async (signal) => {
    seen.push("A");
    return await obey(signal);
  });
  await sleep(10);
  /* 第二条在 A 仍在执行时入队：该派单只排队，不应被中断。 */
  const second = CommandRouterService.of().serializeSupervisorChat(async (signal) => {
    seen.push("B");
    assert.equal(signal.aborted, false, "排队中的消息不应在开始执行前被中止");
    await obey(signal, 20);
    return "B";
  });
  /* 第三条入队时，正在执行的仍是 A；B 只是排队，必须保留。 */
  const third = CommandRouterService.of().serializeSupervisorChat(async (signal) => {
    seen.push("C");
    assert.equal(signal.aborted, false, "排队中的消息不应在开始执行前被中止");
    await obey(signal, 20);
    return "C";
  });

  assert.deepEqual(await Promise.all([first, second, third]), ["aborted", "B", "C"]);
  assert.deepEqual(seen, ["A", "B", "C"], "三条消息都要轮到，顺序按发送序");
});

test("单条消息不被打断，正常执行完成", async () => {
  const out = await CommandRouterService.of().serializeSupervisorChat(async (signal) => {
    assert.equal(signal.aborted, false);
    return await obey(signal, 30);
  });
  assert.equal(out, "finished");
});

test("抢占之后通道仍可用，不进入失败态", async () => {
  const first = CommandRouterService.of().serializeSupervisorChat(async (signal) => await obey(signal));
  await sleep(10);
  const second = CommandRouterService.of().serializeSupervisorChat(async () => "after");
  assert.equal(await first, "aborted");
  assert.equal(await second, "after");
  /* 再执行一轮：链不会被中止遗留的残余状态阻塞。 */
  assert.equal(await CommandRouterService.of().serializeSupervisorChat(async () => "again"), "again");
});

test("信号已处于中止状态时不发起模型调用", async () => {
  const ctl = new AbortController();
  ctl.abort();
  const startedAt = Date.now();
  const r = await ChatAskService.of().askModelStream({
    prompt: "不会被发出去", signal: ctl.signal, onDelta: () => {
    }
  });
  assert.equal(r.ok, false);
  assert.equal(r.aborted, true, "已中止的信号要直接返回 aborted");
  assert.ok(Date.now() - startedAt < 200, "不应启动进程，也不应等待超时");
});

test("被打断的要求只提醒一轮", () => {
  const root = "/tmp/preempt-once";
  ChatPreemptService.of().rememberPreemptedAsk(root, "把编号统一成图号");
  assert.deepEqual(ChatPreemptService.of().takePreemptedAsks(root), ["把编号统一成图号"]);
  assert.deepEqual(ChatPreemptService.of().takePreemptedAsks(root), [], "取过一次后不再重复提醒");
});

test("连续打断保留最近五条，空文本不入列", () => {
  const root = "/tmp/preempt-keep";
  for (let i = 1; i <= 7; i += 1) ChatPreemptService.of().rememberPreemptedAsk(root, `要求 ${i}`);
  ChatPreemptService.of().rememberPreemptedAsk(root, "   ");
  assert.deepEqual(ChatPreemptService.of().takePreemptedAsks(root), ["要求 3", "要求 4", "要求 5", "要求 6", "要求 7"]);
});

test("不同任务根的打断记录互不干扰", () => {
  ChatPreemptService.of().rememberPreemptedAsk("/tmp/preempt-a", "A 的要求");
  ChatPreemptService.of().rememberPreemptedAsk("/tmp/preempt-b", "B 的要求");
  assert.deepEqual(ChatPreemptService.of().takePreemptedAsks("/tmp/preempt-a"), ["A 的要求"]);
  assert.deepEqual(ChatPreemptService.of().takePreemptedAsks("/tmp/preempt-b"), ["B 的要求"]);
});

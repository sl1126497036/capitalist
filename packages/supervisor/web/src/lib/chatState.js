/**
 * 消息流底部状态条的判定：将会话状态、过程文案与介入状态压成一行可渲染的文字。
 *
 * 只接收数据并返回数据，不碰 DOM、不发请求；`endOf` 与活动文案由调用方传入或取自 lib。
 */

import {actorNote, askHoldWord, endOf} from "./status.js";
import {supervisorActivityText, workerDoingText} from "./doing.js";

// 上层压成一行的思考占位文案不进入消息流。
export const THINKY = /^(思考中\s*[·\s]\s*|已发出)/;

/**
 * 状态条基行。
 *
 * @param {object} ctx
 * @param {{text: string, tone: string, final: boolean}} ctx.live 过程文案
 * @param {boolean} ctx.supervisor 是否监工面板
 * @param {object|null} ctx.capActivity 监工活动 {kind, ...}
 * @param {boolean} ctx.sending 回复尚未返回
 * @param {string} ctx.root 任务根；监工面板未选根时不显示状态条
 * @param {boolean} ctx.pendingTasks 有未完成任务
 * @param {object|null} ctx.thread 当前会话
 * @param {boolean} ctx.typing 正在生成
 * @param {Set<string>} ctx.talkBusy 等待回复的会话
 * @param {string} ctx.sel 当前会话
 * @param {string} ctx.activity 当前工具调用末行
 * @param {string} ctx.diedText 进程退出原因
 * @param {(s: string, vars?: object) => string} ctx.tr 文案函数
 */
export function stateRowBase(ctx) {
  const {
    live,
    supervisor,
    capActivity,
    sending,
    root,
    pendingTasks,
    thread,
    typing,
    talkBusy,
    sel,
    activity,
    diedText,
    tr
  } = ctx;
  if (live.tone === "bad") return {text: live.text, bad: true, warn: false, dots: false};
  const askHold = askHoldWord(thread);
  if (!supervisor && askHold) {
    return {text: askHold, bad: false, warn: false, run: true, dots: true};
  }
  // 重载期间服务端 activity.kind 为 compacting，气泡文案走 doing.js 的同一张表，不单独维护状态机。
  const act = supervisor ? capActivity || null : null;
  const kind = String(act?.kind || "");
  if (supervisor && kind === "compacting") {
    return {text: supervisorActivityText(act), bad: false, warn: true, dots: true};
  }
  if (live.tone === "warn") return {text: live.text, bad: false, warn: true, dots: false};
  /*
   * 结局取派单记录，避免同一派单在卡片与状态条上出现两种说法。
   * 等待回复期间不显示结局：已结束的会话接入新消息后由原会话续答，
   * 状态条此时应显示过程文案（正在续接会话、正在生成回复），否则会一直停在“已完成”。
   */
  if (!supervisor && thread) {
    // 监工正在判定该派单（申报裁决 / 重试判定等）：实时过程优先于静态结局词“待裁决”，
    // 有进度时显示跳动的过程气泡；判定结束 thread.judge 消失，自然回到下面的结局行。
    const judge = thread.judge || null;
    if (judge && judge.label) {
      return {
        text: judge.detail ? `${judge.label}：${judge.detail}` : judge.label,
        bad: false,
        warn: false,
        run: true,
        dots: true,
      };
    }
    const end = endOf(thread);
    const replying = talkBusy.has(sel) || typing;
    if (end.kind && !replying) {
      // 操作人只属于完成与取消，原因属于失败与等待；两者用括号并排，避免拼出不通顺的句子。
      const bits = [actorNote(thread).replace(/^，/, ""), String(thread.end_reason || "").trim()].filter(Boolean);
      return {
        text: bits.length ? `${end.word}（${bits.join("｜")}）` : end.word,
        bad: end.tone === "bad",
        warn: end.tone === "warn",
        dots: false,
      };
    }
  }
  const note = String(live.text || "");
  /*
   * 状态行只放过程文案：正文另有实时消息承载，这里不再与消息列表比对去重。
   * 监工取 live.text 的 process（派单卡全文走 acc 不进此路），live.final 已显示不重复；工作进程只过滤思考占位。
   */
  if (!supervisor && note && !THINKY.test(note)) {
    return {text: note, bad: false, warn: false, dots: false};
  }
  if (supervisor) {
    if (!root) return null;
    // 回复尚未返回时状态行持续占位：有过程文案时显示过程文案，否则显示“已发出，等待模型回复”。
    if (sending) {
      return {text: note || tr("已发出，等待模型回复"), bad: false, warn: false, run: true, dots: true};
    }
    // 状态行优先报过程内容，没有过程时才回退动作描述。
    if (note && !live.final) {
      return {text: note, bad: false, warn: false, run: true, dots: true};
    }
    /*
     * 指示气泡报监工正在做的事：一个动作一个词（正在分析 / 正在派单 / 正在回复 …），
     * 只有空闲（idle）才回落到“监管中”，且要求仍有未完成任务——任务全部结束时状态条不占位。
     */
    // 判定通道的实时细节优先级最高：即使活动类别暂时推断为 idle，只要判定仍在进行就展示过程。
    if (act?.detail) {
      return {text: String(act.detail), bad: false, warn: false, run: true, dots: true};
    }
    if (kind && kind !== "idle") {
      return {text: supervisorActivityText(act), bad: false, warn: false, run: true, dots: true};
    }
    if (pendingTasks) {
      return {text: tr("监管中"), bad: false, warn: false, run: true, dots: true};
    }
    return null;
  }
  if (!thread) return null;
  const s = String(thread.status || "");
  if (s === "failed" || s === "orphan") {
    const why = diedText;
    const normal = /exit\s*0\b|supervisor:exit0|被用户中断|SIGTERM|已收工/i.test(why);
    return normal
      ? {text: tr("本轮进程已退出，待派单（{why}）", {why}), bad: false, warn: true, dots: false}
      // 异常条显示状态；`why` 为工作进程末行消息。
      : {text: tr("进程异常"), bad: true, warn: false, dots: true};
  }
  // 运行中时状态行按 thread.doing 报当前动作，不复述思考内容；有工具调用时直接显示调用内容并替换动作词。
  if (s === "running" || s === "starting" || s === "claimed" || typing) {
    return {
      text: activity || workerDoingText(thread?.doing),
      bad: false,
      warn: false,
      run: true,
      dots: true,
    };
  }
  // 排队态不占用状态条；仅在进程运行中或异常时显示。
  if (s === "queued") return null;
  // 暂停态与左栏任务卡共用同一词条：暂停中的派单既未运行也未退出，气泡显示等待唤醒状态。
  if (s === "paused") return {text: tr("暂停中"), bad: false, warn: true, dots: false};
  // 会话结束后发起的新提问仍在等待回复，状态条保持生成中；会话存活且最近动作未超时（typing）同样按生成中处理。
  if (talkBusy.has(sel) || typing) {
    return {text: tr("正在生成回复"), bad: false, warn: false, run: true, dots: true};
  }
  // 结束态已按结束码给出，余下的只是记录缺失时的兜底。
  return {text: tr("进程已退出"), bad: false, warn: false, dots: false};
}

// “思考中 <后缀>”只保留“思考中”标签，后缀整段移除；进行态由动态点表达，文案不带省略号。
export function stateRow(base, actText = "", thinkWord = "思考中", actDots = false) {
  /*
   * 介入状态词优先于一切，包括基行为空的情况：排队与已停的派单原本没有状态条，
   * 介入期间若不补显一行，用户便无从得知介入是否已接手。
   */
  if (actText && !base) return {text: actText, bad: false, warn: false, run: true, dots: actDots};
  if (!base) return base;
  const prefix = thinkWord;
  let row = base;
  if (String(base.text || "").startsWith(prefix)) row = {...base, tag: prefix, text: ""};
  // 介入期间只显示状态词本身，作为正常状态词放在 .ltxt，不套弱化标签、不显示后缀。
  if (actText) return {...row, tag: "", text: actText, bad: false, warn: false, run: true, dots: actDots};
  return row;
}

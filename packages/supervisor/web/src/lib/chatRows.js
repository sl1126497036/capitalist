/**
 * 消息流的行投影：说话人分段、折叠判定、气泡朝向与 Markdown 开关。
 * 只接收投影结果并返回数据，不碰 DOM、不发请求。
 */

import {isProcNo} from "./no.js";

// 说话人分侧：工作进程一侧、本人一侧、监工一侧。工具与轨迹属于工作进程的动作。
export const sideOf = (c) =>
  c === "worker" || c === "think" || c === "engine" || c === "tool" || c === "trace" || c === "mqin"
    ? "worker"
    : c === "user" || c === "human"
      ? "me"
      : "capitalist";

/*
 * 消息编号里的方向段（`任务号-方向-时间戳`）：U2W/U2S/W2S/S2W/S2U/W2U。
 * 过程号与派单号没有方向段，返回空串，由调用方回落到类别。
 */
const DIR_RE = /^[^-]+-([^-]+)-\d/;

export const dirOf = (m) => {
  const s = String(m?.id || "");
  // 过程号的第二段固定为 `proc`，不是方向；当无方向处理，交给类别判定。
  if (isProcNo(s)) return "";
  const hit = DIR_RE.exec(s);
  return hit ? hit[1] : "";
};

/**
 * 一条消息的说话人分侧。
 *
 * 方向段是唯一的判定依据：谁发的就归谁那一侧，不看事件名或正文前缀。
 * 缺方向段的老记录按收件人兜底，再退回类别。
 */
export const sideOfMsg = (v) => {
  const dir = dirOf(v?.m);
  if (dir === "W2S" || dir === "W2U") return "worker";
  if (dir === "S2W" || dir === "S2U") return "capitalist";
  if (dir === "U2W" || dir === "U2S") return "me";
  // 工作进程写的记录事件（完成回报）没有编号，来源即方向。
  if (String(v?.m?.role || "") === "worker") return "worker";
  if (String(v?.m?.audience || "") === "worker") return "capitalist";
  return sideOf(v?.c);
};

/**
 * 工具行已经是独立消息（一次调用一条），不再汇成活动条；顺序由投影给出。
 */
export const seqOf = (view) => (Array.isArray(view) ? view : []);

/**
 * 实时正文的一行：服务端还在推、消息流里还没有这条消息时，按消息行的形状占住末尾的位置。
 *
 * 身份用服务端首帧给出的回复编号，落成后的消息用同一个编号，行随之让位；
 * 没有落盘就不能回查原文，引用与复制一律关闭。其余字段与 {@link viewOf} 的行保持同形，
 * 气泡、分侧、打字机都按同一条路径处理，不为实时正文另写一套渲染。
 */
export function liveRowOf(live) {
  const id = String(live?.id || "");
  const text = String(live?.text || "");
  if (!id || !text.trim()) return null;
  const worker = live?.role === "worker";
  return {
    m: {
      id,
      at: String(live?.at || ""),
      role: worker ? "worker" : "supervisor",
      kind: "say",
      text,
      tool: "",
      cmd: "",
      status: "",
      thread: "",
      live: true,
    },
    c: worker ? "worker" : "supervisorsay",
    tone: "",
    note: "",
    ref: id,
    key: `${id}|live`,
    fold: false,
    huge: false,
    full: false,
    text,
    atts: [],
    skills: [],
    assoc: "",
    quoteLabel: "",
    quoteRef: "",
    quotable: false,
    copyable: false,
    proc: false,
    card: false,
    jump: false,
  };
}

/**
 * 执行轨迹合并：连续的思考与工具调用合为一块，正文与流程事件各自独立。
 *
 * 消息仍是一条一段（各有身份、各自增量），本模块只决定渲染分组：
 * 一轮里的思考与工具排成一条竖线轨迹，避免三种卡片交替出现。
 */
export function groupRuns(seq) {
  const out = [];
  for (const v of seq) {
    const last = out[out.length - 1];
    const step = v.c === "tool" || v.c === "think";
    if (step && last && last.c === "trace") {
      last.items.push(v);
      if (v.m && v.m.at) last.endAt = v.m.at;
      continue;
    }
    if (!step) {
      out.push(v);
      continue;
    }
    out.push({
      c: "trace",
      key: `T|${v.ref}`,
      ref: v.ref,
      m: v.m,
      at: v.m ? v.m.at : "",
      endAt: v.m ? v.m.at : "",
      items: [v],
      text: "",
      atts: [],
      skills: [],
      tone: "",
      note: "",
      fold: false,
      huge: false,
      full: false,
      assoc: "",
      quoteLabel: "",
      card: false,
    });
  }
  return out;
}

/**
 * 行投影：相邻同类的首条标记、同侧连续分组、换侧时的分界标签。
 * @param {Array<object>} seq {@link seqOf} 的结果
 * @param {{newIds?: Set<string>, workerWord?: string, capitalWord?: string}} ctx
 */
export function rowsOf(seq, ctx = {}) {
  const newIds = ctx.newIds || new Set();
  const workerWord = ctx.workerWord || "";
  const capitalWord = ctx.capitalWord || "";
  const meWord = ctx.meWord || "";
     // 末尾一条正文单独收尾：末条需要露出引用、复制与时间，中间的片段保持一致的行节奏。
  let tailAt = -1;
  seq.forEach((v, i) => {
    if (v.c !== "trace") tailAt = i;
  });
  return seq.map((v, i) => {
    const prev = seq[i - 1];
    const bubble =
      v.c === "user" ||
      v.c === "human" ||
      v.c === "supervisorsay" ||
      v.c === "supervisorcmd" ||
      v.c === "worker" ||
      v.c === "mqin";
    const side = sideOfMsg(v);
    const prevSide = prev ? sideOfMsg(prev) : "";
    // 本人发言也要分隔：追加的提问夹在两段工作进程输出之间，不加分隔线无法看出说话人已切换。
    const swap = Boolean(prev) && prevSide !== side;
    /*
           * 进度通报独立成段：属于过程信息，但不像逐段输出那样连续流式追加。
           * 并入相邻输出会让组内后续片段丢掉行末时间，也压缩了与上下文的间距。
     * 判定规则与 chatView.isProgressNote 一致。
     */
    const standalone = (x) => x?.m?.event === "mq_message" && x?.m?.mqkind === "progress";
    return {
      ...v,
      first: !prev || prev.c !== v.c,
      grp: Boolean(prev) && prev.c === v.c && bubble && !standalone(v) && !standalone(prev),
      seam: swap ? (side === "worker" ? workerWord : side === "me" ? meWord : capitalWord) : "",
      tail: i === tailAt,
      fresh: v.c === "trace" ? v.items.some((it) => newIds.has(it.ref)) : newIds.has(v.ref),
    };
  });
}

/*
 * 过程块：紧挨正文的执行痕迹（思考、工具、引擎诊断），逐字展示要越过的行。
 *
 * 工作进程的逐段输出也带 `proc` 标记，但这类行就是正文本身，尾部帧只喂逐段输出；
 * 留在候选里，才能接住逐字，而不是让位给上一条已经打完的话。
 */
export const isProcRow = (v) =>
  Boolean(v) && (v.c === "tool" || v.c === "think" || v.c === "engine");

/*
 * 可逐字的行就是对话正文：工作进程的输出、监工说的话与发给工作进程的指令。
 *
 * 反过来列不可逐字的类别，新增的对话类别默认参与，不必再回来补一次名单。
 * 本人发言是已经写好的输入；状态行与申报卡是过程提示；执行痕迹不是对话正文。
 */
const NO_TYPE_CLASSES = new Set(["user", "human", "sys", "mqin", "tool", "think", "engine", "trace"]);
const isTypeText = (v) => Boolean(v) && !NO_TYPE_CLASSES.has(String(v?.c ?? ""));

/*
 * 最新一条可逐字展示的消息行。
 *
 * 从尾部跳过过程块后取第一行；取到的行若不是可打字的正文就返回空，不回退到更早的那条——
 * 否则末尾每插一条系统行或申报卡，上一条旧正文就会被重新打一遍。
 */
export function typeTextRow(rows) {
  for (let i = (rows?.length ?? 0) - 1; i >= 0; i -= 1) {
    const v = rows[i];
    if (isProcRow(v)) continue;
    return isTypeText(v) ? v : null;
  }
  return null;
}

// 思考块默认收起；展开态由组件的展开状态表决定。
export function foldedOf(v, thinkOpen = {}) {
  if (!v) return false;
  // 申报与汇报整篇显示，不参与任何折叠。
  if (v.full) return false;
  return v.c === "think" && !thinkOpen[v.ref];
}

// 用户、本人与监工发给工作进程的消息靠右，其余靠左。
export const bubblePlacement = (c) =>
  c === "user" || c === "human" || c === "supervisorcmd" ? "end" : "start";

/**
 * 气泡朝向：按消息编号的方向段判定，不看类别。
 *
 * 用户发言与监工发给工作进程的话靠右；工作进程的申报与输出、监工对用户说的话靠左。
 * 缺方向段时按收件人兜底，最后才回落到类别。
 */
export const placementOf = (v) => {
  const dir = dirOf(v?.m);
  if (dir === "S2W" || dir === "U2W" || dir === "U2S") return "end";
  if (dir === "W2S" || dir === "W2U" || dir === "S2U") return "start";
  if (String(v?.m?.audience || "") === "worker") return "end";
  return bubblePlacement(v?.c);
};

// 系统消息、思考块与折叠后的工作进程输出按块渲染，其余按气泡渲染。
export const isBlock = (v) => v.c === "sys" || v.c === "think" || (v.fold && v.c === "worker");

/*
 * 正文是否按 Markdown 渲染。
 *
 * 自然语言正文（用户、监工、工作进程输出、思考过程）按 Markdown 渲染；引擎诊断与工具调用摘要
 * 是程序拼装的状态快照，缩进与符号有意义，按纯文本显示。
 */
export const mdOf = (v) => Boolean(v) && v.c !== "engine" && v.c !== "tool";

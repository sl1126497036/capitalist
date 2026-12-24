/**
 * 编号显示与解析的统一入口。
 *
 * 系统里有两类号：任务号 / 派单号 / 进程号（`#02`、`#02-2`、`#02-P1`），
 * 以及树上的组号（`#G01`）。组号不分配任务号、不占派单序，显示时同样补零并补 `#`。
 * 任何地方不得各自拼 `#` 或自行去 `#`，否则各处格式不一致，解析与查号会失配。
 *
 * 服务端下发的 `no` 字段为不带 `#` 的裸编号（如 `"2"`、`"2-2"`、`"2-P1"`、`"G1"`），
 * 显示时经 {@link noLabel} 补 `#`；解析输入时经 {@link stripHash} 剥 `#`。
 */

// 任务号段补零到两位；超过 99 原样（不截断）。
function padTaskNo(n) {
  return /^\d+$/.test(n) ? n.padStart(2, "0") : n;
}

// 裸编号里第一段任务号补零到两位：`2-2` -> `02-2`、`2-P1` -> `02-P1`、`2` -> `02`；非数字开头原样。
function padNo(s) {
  const m = /^(\d+)(.*)$/.exec(s);
  return m ? `${padTaskNo(m[1])}${m[2]}` : s;
}

// 组号补零：`G1` -> `G01`。组号的补零规则与任务号不同，但共用同一出口。
function padGroupNo(s) {
  const m = /^G(\d+)$/i.exec(s);
  return m ? `G${String(Number(m[1])).padStart(2, "0")}` : s;
}

// 裸编号（补零、不带 `#`）：`"2-2"` -> `"02-2"`、`"G1"` -> `"G01"`；空值返回空串。
export function bareNoLabel(no) {
  const s = String(no ?? "").trim();
  if (!s) return "";
  const bare = s.replace(/^#/, "");
  return /^G\d+$/i.test(bare) ? padGroupNo(bare) : padNo(bare);
}

// 裸编号补 `#` 并补零：`"2"` -> `#02`、`"2-2"` -> `#02-2`、`"G1"` -> `#G01`；空值返回空串。
export function noLabel(no) {
  const bare = bareNoLabel(no);
  return bare ? `#${bare}` : "";
}

// 剥掉编号开头的 `#`，得裸编号；容忍用户带或不带 `#`。
export function stripHash(no) {
  return String(no ?? "").replace(/^#/, "").trim();
}

// 任务号显示：`"2"` -> `#2`。
export function taskNo(no) {
  return noLabel(no);
}

// 派单号显示：`"2-2"` -> `#2-2`。
export function dispatchNo(no) {
  return noLabel(no);
}

// 进程号显示：`"2-P1"` -> `#2-P1`。
export function workerNo(no) {
  return noLabel(no);
}

/**
 * 进程号降级为所属任务号：`"6-P1"` -> `"#06"`。
 *
 * 进程号是调度内部标识，界面不展示。文件锁持有者与待回收进程只显示所属任务。非进程号（如 `user`、空值）原样返回，不生成编号。
 */
export function workerOwnerNo(id) {
  const raw = String(id ?? "").trim();
  const m = /^(\d+)-P\d+$/.exec(stripHash(raw));
  return m ? noLabel(m[1]) : raw;
}

/**
 * 是否是消息编号形态：`任务号-方向-时间戳`，同毫秒冲突时尾部再加一段自增序。
 *
 * 与 `src/model/message/MsgIdModel.ts` 的 `isMsgNo` 同一判据。方向段是“发送方到接收方”：
 * `U2W` 用户发给工作进程、`U2S` 用户发给监工、`W2S` 申报、`S2W` 监工发给工作进程、
 * `S2U` 监工发给用户、`W2U` 工作进程发给用户。旧段 `W` / `S` / `SP` 只为读旧记录保留。
 *
 * 派单号（`19-1`）、进程号（`19-P1`）、过程块 id（第二段为 `proc`）、内容指纹（`n0fg0v`）
 * 均不是消息编号。
 */
export function isMsgNo(no) {
  return /^[^-\s]+-(?:U2W|U2S|W2S|S2W|S2U|W2U|W|S|SP)-\d+(?:-\d+)?$/.test(stripHash(no));
}

// 过程号的中间键，与 `src/service/board/message/IdentityService.ts` 的 `PROC_KEY` 同值。
export const PROC_KEY = "proc";

/**
 * 是否是过程信息编号：`任务号-proc-时间戳[-序号][-段-块键]`。
 *
 * 过程信息只在界面上有身份，没有可回查的原文；引用与复制一律跳过。
 * 与 `src/service/board/message/IdentityService.ts` 的 `isProcNo` 同一判据。
 */
export function isProcNo(no) {
  const parts = stripHash(no).split("-");
  return parts.length >= 3 && parts[1] === PROC_KEY;
}

/**
 * 申请号显示：`185-G-1797254000000` -> `#185-G-1797254000000`。
 *
 * 只认新形态（`任务号-G|S-时间戳`，任务号段补零到两位）；旧的 `G-mxo716ksier` 这类临时串原样返回，
 * 不补 `#`，处理规则与消息编号一致。
 */
export function guardNo(id) {
  const bare = stripHash(id);
  return /^[^-\s]+-[GS]-\d+(?:-\d+)?$/.test(bare) ? noLabel(bare) : String(id ?? "").trim();
}

/**
 * 消息编号里的方向段：`任务号-方向-时间戳` 的第二段，如 `S2W`。
 *
 * 方向段由发送方在落盘时写下，是收件人的第一手凭证。过程号（第二段固定为 `proc`）
 * 与派单号没有方向段，返回空串，由调用方回落到类别或收件人字段。
 */
export function dirOf(no) {
  const s = stripHash(no);
  if (isProcNo(s)) return "";
  const hit = /^[^-]+-([^-]+)-\d/.exec(s);
  return hit ? hit[1] : "";
}

/**
 * 消息编号显示：合法形态才补 `#`，其余返回空串。
 *
 * 界面任何位置显示消息编号均走本模块。调用方取得空串就不显示编号；不得将哈希、过程块 id、
 * 派单号补 `#` 后作为消息号显示。
 */
export function msgNo(no) {
  return isMsgNo(no) ? noLabel(stripHash(no)) : "";
}

/**
 * 引用条的编号：只给消息编号（`任务号-方向-时间戳`），其余形态显示为空、只显示摘要。
 *
 * 引用目标本身可以退到派单号（见 chatView 的 `refId`），派单号不是消息编号，
 * 不由本模块伪造一个号出来。
 */
export function refNo(ref) {
  return msgNo(ref);
}

/**
 * 消息编号形态判定：`id` 是否合 `任务号-方向-时间戳`。
 *
 * 只回答“是不是消息编号”，不决定能不能引用——引用目标与气泡判据集中在 chatView，
 * 下游模块还会退到派单号。
 */
export function refableOf(m) {
  if (!m) return false;
  return isMsgNo(m.id);
}

/**
 * 消息编号：发送方 + 接收方 + 毫秒时间戳，天然携带顺序。全系统一套，落盘不带 `#`。
 *
 * 提问编号采用同一形态，段位为 `Q`：`归属任务号-Q-毫秒`；无归属时使用 `S0`。
 *
 * 旧段 `W` / `S` / `SP` 只保留解析，不再生成：旧记录照常显示，不做数据迁移。
 */
import {IdMapModel} from "../record/IdMapModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";


// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 毫秒时间戳计数器，保证同一毫秒内仍有序。
   *
   * 只服务写入路径。读接口每轮将同一批记录重新构造成消息，若使用计数器，序号会从上一轮继续
   * 递增，同一条消息在两次重建之间换号。读路径改用 {@link msgIdScope}。
   */
  lastMs: 0,

  lastSeq: 0,
};


// 消息方向。前六段是“发送方到接收方”，后三段只为兼容旧记录保留。
export type MsgDirection = "U2W" | "U2S" | "W2S" | "S2W" | "S2U" | "W2U" | "W" | "S" | "SP";


// 发送方与接收方。方向段由双方的首字母拼成。
export type MsgParty = "user" | "worker" | "supervisor";


// 参与方到方向段首字母。
const PARTY_SEG: Record<MsgParty, string> = {user: "U", worker: "W", supervisor: "S"};


/**
 * 用户消息的承接方。
 *
 * 方向由承接方决定，不由请求中携带的参数决定。不能按“是否监工介入”判定方向：
 * 监工面板直发不带介入标记，会全部落成 `U2W`，与“用户发给工作进程”无法区分。
 */
export type UserMsgCarrier = "supervisor" | "worker";


// 用户消息可用的方向段；工作进程与监工的方向由各自模块生成，不接受调用方指定。
export const USER_MSG_DIRECTIONS: readonly MsgDirection[] = ["U2W", "U2S"];


// 监工面板全局消息的单号占位。
export const SUPERVISOR_NO = "S0";


// 提问编号的段位。提问不是两方之间的消息，段位固定为 `Q`，与过程号的 `proc` 一样单独解析。
export const ASK_SEG = "Q";


// 守卫申请段位：越界、删除等申请记 `G`，脚本审核记 `S`。
// `S` 与旧消息段同形（`185-S-1797…` 会命中 `isMsgNo` 的旧段分支）；申请号不参与消息判定，
// 不用于消息引用或复制，只在守卫记录和授权弹窗中展示。
export const GUARD_SEG = "G";

export const REVIEW_SEG = "S";


/**
 * 方向段。前六段是“发送方到接收方”：U2W 用户→工作进程，U2S 用户→监工，
 * W2S 工作进程→监工，S2W 监工→工作进程，S2U 监工→用户，W2U 工作进程→用户。
 * 后三段只为读旧记录保留，不再生成：W 工作进程申报，S 监工产出，SP 旧监工面板派单。
 * 与 `MsgDirection` 同源，两处必须同步修改；前缀关系（W 与 W2S）由末尾的 `-\d+` 消歧，
 * 顺序不影响结果，保留原顺序便于与原式逐字比对。
 */
const MSG_DIRECTIONS = ["U2W", "U2S", "W2S", "S2W", "S2U", "W2U", "W", "S", "SP"].join("|");

const MSG_NO = new RegExp(`^[^-\\s]+-(?:${MSG_DIRECTIONS})-\\d+(?:-\\d+)?$`);

export class MsgIdModel {
  private static instance: MsgIdModel | null = null;

  static of(): MsgIdModel {
    return (MsgIdModel.instance ??= new MsgIdModel());
  }

  /**
   * 方向段：发送方到接收方。全系统只在这一处拼装，调用方不得手写字面量。
   *
   * 旧段 `W` / `S` / `SP` 拼不出来，只为读旧记录保留。
   */
  directionOf(sender: MsgParty, receiver: MsgParty): MsgDirection {
    return `${PARTY_SEG[sender]}2${PARTY_SEG[receiver]}` as MsgDirection;
  }

  // 承接方到方向段：监工承接记 `U2S`，工作进程承接记 `U2W`。
  userMsgDirectionOf(carrier: UserMsgCarrier): MsgDirection {
    return MsgIdModel.of().directionOf("user", carrier);
  }

  /**
   * 回复用户的方向段，由发送方决定：监工回复记 `S2U`，工作进程回复记 `W2U`。
   *
   * 这两种回复都会落进同一个 `supervisor_reply` 事件，方向只能看 `from`，不依据事件名判定。
   */
  replyDirectionOf(sender: "supervisor" | "worker"): MsgDirection {
    return MsgIdModel.of().directionOf(sender, "user");
  }

  /**
   * 回复事件的编号：发送方决定方向，触发的用户消息号给归属任务号。
   *
   * 一处算齐，调用方不再各自取任务号、各自选方向——分开写过一次，工作进程的回复就记成了 `S2U`。
   */
  // `triggerNo` 是触发本轮回复的用户消息号；无触发（如结束总结）传空串，归属 `S0`。
  replyMsgIdOf(sender: "supervisor" | "worker", triggerNo = ""): string {
    return MsgIdModel.of().msgId(
      MsgIdModel.of().msgTaskNo(triggerNo) || SUPERVISOR_NO,
      MsgIdModel.of().replyDirectionOf(sender),
    );
  }

  // 判断字符串是否为用户消息方向段。
  isUserMsgDirection(value: string): value is MsgDirection {
    return (USER_MSG_DIRECTIONS as readonly string[]).includes(value);
  }

  /**
   * 方向段与显示形式：全系统消息只有这一套编号，落盘不带 `#`、展示才带（见 {@link msgNoLabel}）。
   * 方向段写成「发送方到接收方」而非单字母，否则监工回复用户、派单给工作进程、裁决申报三类会落入同一段：
   * `U2W` 用户→工作进程、`U2S` 用户→监工、`W2S` 申报、`S2W` 监工→工作进程、`S2U` 监工→用户、`W2U` 工作进程→用户、
   * `S0-S2U` 监工面板全局。旧段 `W` / `S` / `SP` 不再生成，只保留解析（旧记录照常显示，不做数据迁移）。
   * 时间戳取消息创建时刻而非完成时刻：追加写入的取落盘时间 `at`；工作进程的输出块与思考块取块首行日志的 `__timestamp`。
   * 历史行时间不变，重建得到同一个编号。
   */
  // 编号拼装：`任务号-段-毫秒`，同一毫秒从第二条起追加后缀 `-序号`。
  private composeMsgId(taskNo: string | number, seg: string, ms: number, seq: number): string {
    return `${taskNo}-${seg}-${seq > 0 ? `${ms}-${seq}` : ms}`;
  }

  // 毫秒时间戳与同毫秒序号。写入路径的计数器只在这里推进。
  private stampOf(now: number): { ms: number; seq: number } {
    const ms = Math.max(0, Math.trunc(now));
    if (ms === state.lastMs) state.lastSeq += 1;
    else {
      state.lastMs = ms;
      state.lastSeq = 0;
    }
    return {ms, seq: state.lastSeq};
  }

  /**
   * 生成消息编号（落盘形式，不带 `#`）。
   *
   * @param taskNo 归属任务号；监工面板全局消息传 {@link SUPERVISOR_NO}。
   * @param dir 方向。
   * @param now 毫秒时间戳，默认系统时间；传入固定值可使编号可重现。
   */
  msgId(taskNo: string | number, dir: MsgDirection, now = Date.now()): string {
    const {ms, seq} = MsgIdModel.of().stampOf(now);
    return MsgIdModel.of().composeMsgId(taskNo, dir, ms, seq);
  }

  /**
   * 生成提问编号：`归属任务号-Q-毫秒`。
   *
   * 提问没有收发方向，段位固定为 `Q`；监工发起的无归属提问传 {@link SUPERVISOR_NO}。
   * 编号形态与消息一致，同一毫秒冲突时追加序号，可按相同规则解析归属任务号。
   */
  askId(taskNo: string | number, now = Date.now()): string {
    const {ms, seq} = MsgIdModel.of().stampOf(now);
    return MsgIdModel.of().composeMsgId(taskNo, ASK_SEG, ms, seq);
  }

  /**
   * 生成守卫申请编号：`归属任务号-G-毫秒`。
   *
   * 归属任务号取申请所属派单的任务号；面板或监工直接发起、没有所属派单时归 {@link SUPERVISOR_NO}。
   * 编号规则和同毫秒序号与消息编号一致，可按相同规则解析归属任务号。
   */
  guardId(taskNo: string | number, now = Date.now()): string {
    return MsgIdModel.of().segId(GUARD_SEG, taskNo, now);
  }

  /** 生成脚本审核编号：`归属任务号-S-毫秒`，归属规则与 {@link guardId} 相同。 */
  reviewId(taskNo: string | number, now = Date.now()): string {
    return MsgIdModel.of().segId(REVIEW_SEG, taskNo, now);
  }

  // 两个申请段位仅段名不同，编号生成和序号规则一致。
  private segId(seg: string, taskNo: string | number, now: number): string {
    const {ms, seq} = MsgIdModel.of().stampOf(now);
    return MsgIdModel.of().composeMsgId(taskNo, seg, ms, seq);
  }

  /**
   * 单次重建内的编号生成器。
   *
   * 读接口要为缺号的事件补全编号，但补全的编号必须每轮一致：前端按 id 合并消息，编号一旦变化便被视为
   * 新消息追加，同一段文字会反复出现。序号限定在一次构建内按源记录顺序取，源顺序不变，
   * 重建结果相同。
   *
   * 视图块（思考、输出、工具、引擎）不使用该生成器：此类块不是消息，身份走 `viewId`。
   */
  msgIdScope(): (taskNo: string | number, dir: MsgDirection, now: number) => string {
    const used = new Map<string, number>();
    return (taskNo, dir, now) => {
      const ms = Math.max(0, Math.trunc(now));
      const key = `${taskNo}\u0000${dir}\u0000${ms}`;
      const seq = used.get(key) ?? 0;
      used.set(key, seq + 1);
      return MsgIdModel.of().composeMsgId(taskNo, dir, ms, seq);
    };
  }

  /**
   * 消息编号显示形式：合法形态才补 `#`，并将任务号段补零到两位。
   *
   * 非消息形态（派单号、进程号、视图块 id、内容指纹）返回空串：调用方取得空串时不显示编号，不得为上述字符串补 `#` 后按消息号展示。该判据与前端 `web/src/lib/no.js` 的 `msgNo` 一致。
   */
  msgNoLabel(no: string): string {
    const s = String(no ?? "").trim();
    if (!s || !MsgIdModel.of().isMsgNo(s)) return "";
    return `#${IdFormatUtils.of().padBareNo(MsgIdModel.of().msgNoStrip(s))}`;
  }

  // 去除消息编号开头的 `#`，得到落盘形式；兼容带与不带两种情况。
  msgNoStrip(no: string): string {
    return String(no ?? "").replace(/^#/, "").trim();
  }

  /**
   * 是否为消息编号形态：`任务号-方向-时间戳`，同毫秒冲突时尾部追加一段自增序号。
   *
   * 界面与引用只认该形态。派单号（`19-1`）、进程号（`19-P1`）、视图块 id（含 `~`）、
   * 内容指纹（`n0fg0v`）均不是消息编号，不得补 `#` 显示成消息，也不得写入引用。
   */
  isMsgNo(no: string): boolean {
    const bare = MsgIdModel.of().msgNoStrip(no);
    return MSG_NO.test(bare);
  }

  // 从消息编号解析归属任务号；监工面板全局消息返回 `S0`。
  msgTaskNo(id: string): string {
    const s = MsgIdModel.of().msgNoStrip(id);
    const m = /^([^-\s]+)-/.exec(s);
    return m && m[1] ? m[1] : "";
  }

  // 从消息编号解析方向段（`U2W` / `W2S` / `W2U` 等）。
  msgDirection(id: string): string {
    const s = MsgIdModel.of().msgNoStrip(id);
    const m = /^[^-]+-([^-]+)-/.exec(s);
    return m && m[1] ? m[1] : "";
  }
}

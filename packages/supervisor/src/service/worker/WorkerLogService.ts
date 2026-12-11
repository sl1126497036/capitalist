/**
 * 工作进程日志的唯一解析入口：调用方按 text / tools / thinking 取通道，噪声规则只在此处定义一次。
 *
 * 判定顺序：`LOG_KEEP` 优先；stream 模式只认 JSON 事件，其余按宿主诊断过滤；纯文本模式按 `LOG_NOISE` 过滤。模式由日志内容判定，不依赖配置，使同一份日志在两处判定一致。
 */

import {PathsModel} from "../../model/record/PathsModel";
import {TextUtils} from "../../kernel/util/TextUtils";


/**
 * 工作进程当前动作的枚举，仅取日志可直接读出的 reply / command / waiting；界面据此显示状态词。
 *
 * 本地读写工具不进枚举，调用方在无法判定时回退。
 */
export type WorkerLogPhase = "reply" | "command" | "waiting";


// 日志里最后一条可判定当前动作的事件。
export interface WorkerAction {
  phase: WorkerLogPhase;
  // 工具名（phase=command / waiting 时有值）。
  tool: string;
  // 命令原文（phase=command 时有值），供上层区分测试、构建等具体命令。
  command: string;
}


/**
 * 一次流式事件里的语义片段，按日志顺序排列。
 *
 * 消息投影按此序列一条一段地生成视图块，不再按行切块；纯文本日志不产生步骤。
 */
export interface WorkerLogStep {
  kind: "text" | "thinking" | "tool";
  // 事件创建时刻（毫秒），取 `__timestamp`；缺失为 0。
  at: number;
  // 视图块身份后缀：事件 uuid 加片段序号，或 tool_use_id。
  key: string;
  text?: string;
  tool?: string;
  toolId?: string;
  // 工具摘要与命令原文，摘要复用 `toolArgBrief`。
  brief?: string;
  cmd?: string;
  /*
   * 该调用落在任务根的 `.capitalist` 目录内：派单说明、调度记录这类由服务端写入的编排物料，
   * 读取结果不进界面，只留一行动作。
   */
  internal?: boolean;
  // 收尾事件回放的正文：多数 CLI 与最后一条 assistant 正文相同，投影时按需去重。
  echo?: boolean;
}

// 工具结果：按 tool_use_id 与调用关联，不单独成消息。
export interface WorkerLogResult {
  toolId: string;
  at: number;
  // `is_error` 取反。
  ok: boolean;
  text: string;
  lines: number;
  truncated: boolean;
}


// 单条工具结果保留的字符数；结果只用于展开查看，不做全文备份。
const RESULT_MAX_CHARS = 4_000;


// 一个事件解析出的各路内容；action 为 undefined 表示本事件无可判定动作。
interface EventPartsOut {
  text: string[];
  tools: string[];
  thinking: string[];
  steps: WorkerLogStep[];
  results: WorkerLogResult[];
  action: WorkerAction | null | undefined;
}

// 步骤写入所需的公共上下文：事件时刻、事件身份与输出容器。
interface StepContext {
  at: number;
  key: string;
  out: EventPartsOut;
}


export interface WorkerLogParts {
  // 工作进程输出的正文；不含工具调用与思考过程。
  text: string[];
  // 与 `text` 同索引的创建时刻（毫秒），取日志事件自带的 `__timestamp`；取不到为 0。
  textTimes: number[];
  // `▸ 读取 x` 这样的工具调用摘要，供标题下的活动条使用。
  tools: string[];
  // 模型的思考过程。
  thinking: string[];
  // 与 `thinking` 同索引的创建时刻（毫秒），取所在事件的 `__timestamp`；取不到为 0。
  thinkingTimes: number[];
  // 被过滤的宿主调试行数，供页面显示隐藏行数。
  hidden: number;
  // 被过滤的宿主调试行原文，默认不显示，供折叠展开与复制使用。
  debug: string[];
  // 按日志顺序排列的语义片段；纯文本日志为空。
  steps: WorkerLogStep[];
  // 工具结果，按 `toolId` 与步骤里的工具调用关联。
  results: WorkerLogResult[];
  // 日志是否为 stream-json 模式。
  stream: boolean;
  // 最后一条可判定当前动作的语义事件：对象表示动作进行中；`null` 表示明确无动作，界面不沿用旧动作；`undefined` 表示该段无可判定事件，增量合并时沿用上一段。
  lastAction?: WorkerAction | null;
}


/**
 * 宿主运维噪声，仅用于非 stream 模式；stream 模式按允许的事件清单判定，不依赖本表。
 *
 * `fetch config failed` 与缩进堆栈行保留；`[launch error]` 归入 `LOG_KEEP`；被过滤行由调用方计数挂到同一次输出。
 */
const LOG_NOISE: readonly RegExp[] = [
  /^\[CliMemWatch\]/,
  /^\[WB-Policy\]/,
  /^serve \d+$/,
  /^\[launch\]/,
  /^\[silent\]/,
];


// 无论 stream 与否均要保留的启动错误。
const LOG_KEEP: readonly RegExp[] = [/^\[launch error/, /^fetch config failed\b/];


// 命令类工具名列表，摘要与动作判定共用；覆盖各宿主的不同命令入口。
const SHELL_TOOL = /^(bash|shell|powershell|pwsh|terminal|cmd|exec|execute|run_command|run_shell_command)\b/;


// 纯等待命令，不代表本次调用意图。
const WAIT_CMD = /^(sleep|wait)\b/;


// 目录切换、变量准备与输出段，取命令意图时跳过。
const IDLE_CMD = new Set(["cd", "pushd", "popd", "echo", "export", "set", "unset", "true", ":"]);

export class WorkerLogService {
  private static instance: WorkerLogService | null = null;

  static of(): WorkerLogService {
    return (WorkerLogService.instance ??= new WorkerLogService());
  }

  // 依次匹配，命中即判为噪声；仅用于非 stream 模式。
  isLogNoise(line: string): boolean {
    return LOG_NOISE.some((re) => re.test(line));
  }

  // 判定整条事件是否只含思考片段；带正文或工具调用的事件不属于此类。判定层读取日志尾部前需剥离此类行。
  isThinkingOnlyLine(line: string): boolean {
    const s = String(line ?? "").trim();
    if (!s) return false;
    if (s.startsWith("[thinking]")) return true;
    if (!s.startsWith("{")) return false;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(s) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!ev || typeof ev !== "object") return false;
    if (String(ev.type ?? "") !== "assistant") return false;
    const msg = ev.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (!Array.isArray(content) || content.length === 0) return false;
    const kinds = content.map((c) => String((c as Record<string, unknown>)?.type ?? ""));
    return kinds.every((k) => k === "thinking" || k === "redacted_thinking");
  }

  // 逐行剥离纯思考行，保留原文与顺序，不重新序列化；返回被删行数。
  withoutThinking(lines: readonly string[]): { lines: string[]; dropped: number } {
    const kept: string[] = [];
    let dropped = 0;
    for (const line of lines) {
      if (WorkerLogService.of().isThinkingOnlyLine(line)) {
        dropped += 1;
        continue;
      }
      kept.push(line);
    }
    return {lines: kept, dropped};
  }

  /**
   * 按字符预算从后往前累加整行，使预算内每行完整。
   *
   * @param maxChars 预算（字符），至少容纳一行。
   * @returns 拼好的文本；单行超出预算时保留其末尾并标明截断。
   */
  tailWithinChars(lines: readonly string[], maxChars: number): string {
    const budget = Math.max(120, Math.floor(maxChars));
    const picked: string[] = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = String(lines[i] ?? "");
      // 只判空行，缩进原样保留，堆栈依赖缩进读取。
      if (!line.trim()) continue;
      if (used + line.length + 1 > budget) {
        // 单行超出预算时保留末尾；已收入其他行则不再追加。
        if (picked.length === 0) {
          const keep = Math.max(60, budget - 24);
          return `…（该行共 ${line.length} 字，只留末尾）\n${line.slice(-keep)}`;
        }
        break;
      }
      picked.push(line);
      used += line.length + 1;
    }
    return picked.reverse().join("\n");
  }

  // 日志中出现任一可解析且带 `type` 的 JSON 对象即判为 stream-json 模式，不限定事件类型。
  private detectStream(lines: readonly string[]): boolean {
    let inspected = 0;
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (String(ev.type ?? "") !== "") return true;
      } catch {
        // 坏行不影响判定
      }
      inspected += 1;
      if (inspected > 60) break;
    }
    return false;
  }

  // 判定命令类工具，大小写不敏感。
  isShellTool(toolName: string): boolean {
    return SHELL_TOOL.test(String(toolName ?? "").trim().toLowerCase());
  }

  // 剥离 `timeout` 外壳；无法识别参数形态时原样返回。
  private unwrapTimeout(seg: string): string {
    const m = /^timeout\s+(?:-{1,2}\S+\s+)*[0-9]+(?:\.[0-9]+)?[smhd]?\s+(.+)$/.exec(seg);
    return m && m[1] ? m[1].trim() : seg;
  }

  /**
   * 取 shell 命令的首段有效命令：跳过 `cd`、变量准备与等待段，并剥离 `timeout` 外壳。
   *
   * `waiting` 为真表示整条命令仅含等待或空闲段，调用方按“等待”显示。
   */
  summarizeCommand(cmd: string): { intent: string; waiting: boolean } {
    const flat = String(cmd ?? "").split(/\r?\n/).join(" ").replace(/\s+/g, " ").trim();
    if (flat === "") return {intent: "", waiting: false};
    let waiting = false;
    for (const raw of flat.split(/&&|\|\||;|\|/)) {
      const seg = WorkerLogService.of().unwrapTimeout(raw.trim());
      if (seg === "") continue;
      const head = (seg.split(" ")[0] ?? "").replace(/^[("']+/, "").replace(/[)"']+$/, "");
      if (head === "") continue;
      if (IDLE_CMD.has(head)) continue;
      if (WAIT_CMD.test(seg)) {
        waiting = true;
        continue;
      }
      return {intent: seg, waiting: false};
    }
    return {intent: "", waiting};
  }

  // 取工具入参的 `description` / `intent` / `purpose`，优先于命令原文作为摘要。
  private inputDescription(o: Record<string, unknown>): string {
    for (const key of ["description", "intent", "purpose"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim() !== "") return v.trim().replace(/\s+/g, " ");
    }
    return "";
  }

  // 按工具类型取关键字段生成摘要，只留文件名与命令首段；无法识别类型时回落为 JSON 截断。
  toolArgBrief(toolName: string, input: unknown): string {
    if (!input || typeof input !== "object" || Array.isArray(input)) return "";
    const o = input as Record<string, unknown>;
    // 按工具类型给出读取 / 修改 / 执行 / 搜索等语义词，不拼接原始参数。
    const verb = ((): string => {
      const n = toolName.toLowerCase();
      if (n.startsWith("read")) return "读取";
      if (n.startsWith("write") || n.includes("edit")) return "修改";
      if (SHELL_TOOL.test(n)) return "执行";
      if (n.startsWith("grep") || n.startsWith("glob")) return "搜索";
      if (n.startsWith("web") || n.includes("fetch")) return "联网";
      if (n.startsWith("task") || n.includes("todo")) return "任务";
      if (n.startsWith("agent")) return "派子任务";
      return "";
    })();

    const file = o.file_path ?? o.path ?? o.notebook_path;
    if (typeof file === "string" && file !== "") {
      // 派单说明由服务端写入，界面只报语义角色，不报具体文件；同目录下的调度记录仍报文件名。
      if (verb === "读取" && /(^|\/)brief\.md$/.test(file.replace(/\\/g, "/"))) return "读取派单说明";
      const parts = file.replace(/\\/g, "/").split("/");
      return `${verb || "打开"} ${parts.slice(-2).join("/")}`;
    }
    const cmd = o.command ?? o.cmd;
    if (typeof cmd === "string" && cmd !== "") {
      const flat = cmd.split(String.fromCharCode(10)).join(" ").replace(/[ ]+/g, " ").trim();
      // 描述文字优先于命令原文。
      const described = WorkerLogService.of().inputDescription(o);
      if (described !== "") return TextUtils.clipText(described, 72);
      if (!SHELL_TOOL.test(toolName.toLowerCase())) return TextUtils.clipText(flat, 72);
      // 命令含文件或文档路径时，摘要直接给出该路径。
      const fileHit = flat.match(/[A-Za-z0-9_./-]+\.(?:md|ts|tsx|js|mjs|cjs|json|html|css|yml|yaml|txt)/);
      const bare = flat.replace(/^cd\s+\S+\s*&&\s*/, "").replace(/^cd\s+\S+\s*;\s*/, "");
      if (fileHit && /^(sed|cat|head|tail|less|grep|rg|wc|nl|awk|diff)\b/.test(bare)) {
        const parts = fileHit[0].split("/");
        return `读取 ${parts.slice(-2).join("/")}`;
      }

      // 取首段有效命令，跳过 cd、变量准备与等待段并剥离 timeout；整条仅等待时显示“等待”。
      const {intent, waiting} = WorkerLogService.of().summarizeCommand(flat);
      if (intent !== "") return `执行 ${TextUtils.clipText(intent, 32)}`;
      return waiting ? "等待" : "执行命令";
    }
    const pattern = o.pattern;
    if (typeof pattern === "string" && pattern !== "") return `搜索 ${TextUtils.clipText(pattern, 48)}`;
    const url = o.url;
    if (typeof url === "string" && url !== "") return `联网 ${TextUtils.clipText(url, 60)}`;
    const query = o.query;
    if (typeof query === "string" && query !== "") return `检索 ${TextUtils.clipText(query, 48)}`;
    return verb || TextUtils.clipText(JSON.stringify(input), 60);
  }

  // 截断长文本并标明截断。
  // 仅命令类与外部类工具映射为动作；本地读写工具返回 null，界面按无法判定处理。
  private toolAction(name: string, input: unknown): WorkerAction | null {
    const n = String(name || "").trim();
    const low = n.toLowerCase();
    if (!low) return null;
    const cmd = input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>).command ?? (input as Record<string, unknown>).cmd
      : "";
    if (WorkerLogService.of().isShellTool(low)) {
      return {phase: "command", tool: n, command: typeof cmd === "string" ? cmd : ""};
    }
    if (low.startsWith("mcp__") || /^(web|fetch|search|browser|http|agent|task|skill)/.test(low)) {
      return {phase: "waiting", tool: n, command: ""};
    }
    return null;
  }

  /**
   * 事件身份：事件 uuid 优先，其次消息 id，最后按事件内容取指纹。
   *
   * 日志只追加，同一事件重复解析必须得到同一串 key，否则消息在每轮重建时换号。
   */
  private eventKey(ev: Record<string, unknown>): string {
    const own = String(ev.uuid ?? "");
    if (own !== "") return own;
    const message = (ev.message && typeof ev.message === "object" ? ev.message : {}) as Record<string, unknown>;
    const id = String(message.id ?? "");
    if (id !== "") return id;
    return `h${WorkerLogService.of().textHash(JSON.stringify(ev))}`;
  }

  // 内容指纹（djb2）；只用于缺 uuid 时的步骤身份。
  private textHash(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  // 工具结果正文：content 可能是字符串，也可能是 `{type:"text", text}` 数组。
  private resultText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const out: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const text = (item as Record<string, unknown>).text;
      if (typeof text === "string") out.push(text);
    }
    return out.join("\n");
  }

  // 一个事件解析出的各路内容；`action` 为 undefined 表示本事件无可判定动作。
  private emptyParts(): EventPartsOut {
    return {text: [], tools: [], thinking: [], steps: [], results: [], action: undefined};
  }

  /**
   * 解析 `assistant` / `user` 事件：`result` 取收尾文本，其余类型不进流。
   *
   * 步骤只收 assistant 的正文、思考与工具调用；工具结果放进 `results`，按 `tool_use_id` 关联。
   */
  private eventParts(ev: Record<string, unknown>, at: number, key: string): EventPartsOut {
    const out = this.emptyParts();
    const type = String(ev.type ?? "");
    if (type === "assistant" || type === "user") {
      const message = (ev.message && typeof ev.message === "object" ? ev.message : {}) as Record<string, unknown>;
      const seen = WorkerLogService.of().contentParts(message.content, type === "assistant", {at, key, out});
      out.action = seen.touched ? seen.action : undefined;
      return out;
    }
    if (type === "result") {
      // `result` 行表示本回合收尾，当前无动作进行中；正文是整回合的最后回复。
      const body = typeof ev.result === "string" ? ev.result.trim() : "";
      if (body !== "") {
        out.text.push(body);
        out.steps.push({kind: "text", at, key: `${key}#r`, text: body, echo: true});
      }
      out.action = null;
      return out;
    }
    return out;
  }

  /**
   * 遍历 content 数组，把正文、思考、工具调用与结果写入 `ctx.out`。
   *
   * 同一事件内的片段序号拼进步骤 key，保证多段正文各有身份。
   */
  private contentParts(
    content: unknown,
    fromAssistant: boolean,
    ctx: StepContext,
  ): { touched: boolean; action: WorkerAction | null } {
    const {at, key, out} = ctx;
    let textSeq = 0;
    let thinkSeq = 0;
    let toolSeq = 0;
    let touched = false;
    let action: WorkerAction | null = null;
    const touch = (a: WorkerAction | null): void => {
      touched = true;
      action = a;
    };
    if (!Array.isArray(content)) return {touched, action};
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const part = item as Record<string, unknown>;
      if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
        const body = part.text.trim();
        out.text.push(body);
        if (fromAssistant) out.steps.push({kind: "text", at, key: `${key}#t${textSeq++}`, text: body});
        touch({phase: "reply", tool: "", command: ""});
      } else if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim() !== "") {
        // 思考过程单独成一路，不混入正文；思考不表示动作进行中，按无法判定处理。
        const body = part.thinking.trim();
        out.thinking.push(body);
        if (fromAssistant) out.steps.push({kind: "thinking", at, key: `${key}#k${thinkSeq++}`, text: body});
        touch(null);
      } else if (part.type === "tool_use") {
        const name = String(part.name ?? "tool");
        // 摘要已含语义词，不再前置工具名。
        const brief = WorkerLogService.of().toolArgBrief(name, part.input);
        out.tools.push(`▸ ${brief || name}`);
        if (fromAssistant) WorkerLogService.of().pushToolStep(part, brief, {...ctx, seq: toolSeq++});
        touch(WorkerLogService.of().toolAction(name, part.input));
      } else if (part.type === "tool_result") {
        WorkerLogService.of().pushToolResult(part, at, out);
        touch(null);
      }
    }
    return {touched, action};
  }

  // 工具调用步骤：优先用 tool_use_id 作身份，摘要与命令一并带上。
  private pushToolStep(part: Record<string, unknown>, brief: string, ctx: StepContext & { seq: number }): void {
    const {at, key, out, seq} = ctx;
    const name = String(part.name ?? "tool");
    const input = part.input && typeof part.input === "object" ? (part.input as Record<string, unknown>) : {};
    const rawCmd = input.command ?? input.cmd;
    const file = input.file_path ?? input.path ?? input.notebook_path;
    // 编排物料的读取结果只留在工作进程日志里，不进界面。
    const internal = typeof file === "string" && file !== "" && PathsModel.of().inCapitalistDir(file);
    const toolId = String(part.id ?? "").trim();
    out.steps.push({
      kind: "tool",
      at,
      key: toolId !== "" ? toolId : `${key}#u${seq}`,
      tool: name,
      ...(toolId !== "" ? {toolId} : {}),
      brief: brief || name,
      ...(typeof rawCmd === "string" && rawCmd !== "" ? {cmd: TextUtils.clipText(rawCmd, 400)} : {}),
      ...(internal ? {internal: true} : {}),
    });
  }

  // 工具结果：按 tool_use_id 存一条，正文截断，行数照原文统计。
  private pushToolResult(
    part: Record<string, unknown>,
    at: number,
    out: ReturnType<WorkerLogService["emptyParts"]>,
  ): void {
    const toolId = String(part.tool_use_id ?? "").trim();
    if (toolId === "") return;
    const body = WorkerLogService.of().resultText(part.content);
    out.results.push({
      toolId,
      at,
      ok: part.is_error !== true,
      text: TextUtils.clipText(body, RESULT_MAX_CHARS),
      lines: body.split("\n").filter((x) => x.trim() !== "").length,
      truncated: body.length > RESULT_MAX_CHARS,
    });
  }


  /**
   * `stream` 可显式传入：增量推流在开头判定一次，后续分片沿用同一模式，避免无事件分片被误判为纯文本。
   *
   * 过滤仅作用于展示层，日志原文保留；隐藏行数返回调用方挂到同一次输出。
   */
  /**
   * 一条日志行的创建时刻（毫秒）。
   *
   * stream 事件取 `__timestamp`；非事件的启动横幅取行首 ISO 时间。均无法取得时返回 0，
   * 调用方回退到进程启动时刻。这里只解析日志原文里已有的时间，不读文件 mtime：
   * mtime 随每次追加变化，据此取号会让同一条消息在每次重建时换号。
   */
  private lineTime(line: string, ev: Record<string, unknown> | null): number {
    const fromEvent = ev ? String(ev.__timestamp ?? "") : "";
    const iso = fromEvent || (/^\[[^\]]+\]\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(line)?.[1] ?? "");
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
  }

  /**
   * 丢掉末尾的收尾回放：`result` 事件重放的正文与上一条正文相同时不再成块，否则同一段话出现两次。
   *
   * 判据看拼接后的完整步骤序列。增量读取按文件偏移分片解析，正文与回放常落进相邻两片，
   * 只在单片内与上一条步骤比较，会漏掉跨片的重复，界面上会出现两条同文消息。
   */
  dropEchoTail(steps: WorkerLogStep[]): WorkerLogStep[] {
    while (steps.length >= 2) {
      const last = steps[steps.length - 1]!;
      const prev = steps[steps.length - 2]!;
      if (!last.echo || prev.kind !== "text") break;
      if (String(prev.text ?? "").trim() !== String(last.text ?? "").trim()) break;
      steps.pop();
    }
    return steps;
  }

  parseWorkerLog(
    rawLines: readonly string[],
    opts: { stream?: boolean } = {},
  ): WorkerLogParts {
    const stream = opts.stream ?? WorkerLogService.of().detectStream(rawLines);
    const text: string[] = [];
    const textTimes: number[] = [];
    const tools: string[] = [];
    const thinking: string[] = [];
    const thinkingTimes: number[] = [];
    const steps: WorkerLogStep[] = [];
    const results: WorkerLogResult[] = [];
    const debug: string[] = [];
    let hidden = 0;
    let lastAction: WorkerAction | null | undefined;
    // 事件缺时间戳时沿用上一条：同一毫秒内的连续片段仍归同一个创建时刻。
    let lastTs = 0;
    // 保留行的出现序号：同一行文本重复出现时仍要各有身份，否则两条消息同号。
    let keepSeq = 0;
    // 事件身份去重：日志回放或引擎重发同一事件时，按出现次序补后缀，避免同号。
    const evSeen = new Map<string, number>();

    // 计数被过滤行；宿主运维噪声不保留原文，其余调试行保留供折叠展开。原文仍留在 .log 文件。
    const hide = (line: string): void => {
      hidden += 1;
      if (!WorkerLogService.of().isLogNoise(line)) debug.push(line);
    };

    for (const raw of rawLines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() === "") continue;

      if (LOG_KEEP.some((re) => re.test(line))) {
        const at = WorkerLogService.of().lineTime(line, null) || lastTs;
        if (at) lastTs = at;
        text.push(line);
        textTimes.push(at);
        // 启动错误是进程真实输出，不能被步骤投影遗漏；身份按行内容取指纹。
        if (stream) steps.push({
          kind: "text",
          at,
          key: `keep#${WorkerLogService.of().textHash(line)}#${keepSeq++}`,
          text: line
        });
        continue;
      }

      if (stream) {
        if (!line.startsWith("{")) {
          // stream 模式下非事件行按宿主诊断计数后过滤。
          hide(line);
          continue;
        }
        let ev: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ev = parsed as Record<string, unknown>;
        } catch {
          // 半截事件残片按调试输出过滤。
        }
        if (!ev) {
          hide(line);
          continue;
        }
        const at = WorkerLogService.of().lineTime(line, ev) || lastTs;
        if (at) lastTs = at;
        const base = WorkerLogService.of().eventKey(ev);
        const seen = evSeen.get(base) ?? 0;
        evSeen.set(base, seen + 1);
        const parts = WorkerLogService.of().eventParts(ev, at, seen === 0 ? base : `${base}@${seen}`);
        text.push(...parts.text);
        for (let i = 0; i < parts.text.length; i += 1) textTimes.push(at);
        tools.push(...parts.tools);
        thinking.push(...parts.thinking);
        for (let i = 0; i < parts.thinking.length; i += 1) thinkingTimes.push(at);
        for (const s of parts.steps) steps.push(s);
        results.push(...parts.results);
        // 仅本事件带语义片段时更新动作，宿主诊断与未知事件不覆盖已有动作。
        if (parts.action !== undefined) lastAction = parts.action;
        continue;
      }

      if (WorkerLogService.of().isLogNoise(line)) {
        hide(line);
        continue;
      }
      // 非 stream 模式下同样过滤可解析且带 `type` 的 JSON 事件行：推流路径开头可能误判模式并缓存，使事件行被当作正文。
      if (line.startsWith("{")) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && String((parsed as Record<string, unknown>).type ?? "") !== "") {
            hide(line);
            continue;
          }
        } catch {
          // 不是完整 JSON：按普通文本行处理
        }
      }
      const at = WorkerLogService.of().lineTime(line, null) || lastTs;
      if (at) lastTs = at;
      const m = /^\[thinking\]\s?(.*)$/.exec(line);
      if (m) {
        if ((m[1] ?? "").trim() !== "") {
          thinking.push((m[1] ?? "").trim());
          thinkingTimes.push(at);
        }
        continue;
      }
      text.push(line);
      textTimes.push(at);
    }

    return {
      text,
      textTimes,
      tools,
      thinking,
      thinkingTimes,
      hidden,
      debug,
      steps: WorkerLogService.of().dropEchoTail(steps),
      results,
      stream,
      ...(lastAction !== undefined ? {lastAction} : {}),
    };
  }
}

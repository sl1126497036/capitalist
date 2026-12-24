/**
 * 任务编号由后端分配、落盘，只增不复用；同一任务的号在队列重排、重派、重启后不变。
 *
 * 分配按任务创建时刻升序，不按队列顺序。
 */

import {DirectiveRefRules} from "../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {dirname} from "node:path";
import {DirectivesModel} from "../../model/dispatch/DirectivesModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {IdMapModel} from "../../model/record/IdMapModel";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {WorkersModel} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {NodeRefRules} from "../../model/rules/NodeRefRules";
import {TasksModel} from "../../model/record/TasksModel";


interface ThreadNoFile {
  // 下一个待分配的号。未提供时按已有最大值 +1 推导得出。
  next?: number;
  /**
   * 会话 id -> 号。会话 id 是分片名（无分片为 `x` 加派生链尾号）。
   * 旧记录中仍保留带阶段前缀的键，读取时按后段匹配。
   */
  ids?: Record<string, number>;
}

export class ThreadNoService {
  private static instance: ThreadNoService | null = null;

  static of(): ThreadNoService {
    return (ThreadNoService.instance ??= new ThreadNoService());
  }

  private pathOf(root: string): string {
    return ledgerLoc.threadNo(root);
  }

  private read(root: string): ThreadNoFile {
    try {
      const raw = readFileSync(ThreadNoService.of().pathOf(root), "utf8");
      const data = JSON.parse(raw) as ThreadNoFile;
      return data && typeof data === "object" ? data : {};
    } catch {
      // 文件缺失、损坏或读取失败时按空表处理。
      return {};
    }
  }

  // 先写临时文件再 rename：`/api/threads` 与对话接口可能并发写同一份表，原子替换避免读端解析到半写入的文件。
  private write(root: string, data: ThreadNoFile): void {
    const p = ThreadNoService.of().pathOf(root);
    try {
      mkdirSync(dirname(p), {recursive: true});
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      renameSync(tmp, p);
    } catch {
      // Windows 上目标文件被其他进程占用时 `renameSync` 返回 EPERM，改用直接覆盖写。
      try {
        writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      } catch {
        // 写入磁盘失败时号仅在当前进程内有效，重启后重排。
      }
    }
  }

  /**
   * @param orderedIds 须按创建时刻升序排列；调用方为唯一且顺序稳定的入口（`buildThreadsPage` 末尾）。
   * @returns 会话 id -> 号（正整数）；已有号原样返回，不修改、不复用。
   */
  /**
   * @deprecated 界面任务号已改为直接取派单号前缀，本函数不再为任何会话发号。
   *
   * 保留原因：旧格式派单（`D-` 前缀）无任务号，历史编号表仍需可读取。但不得再调用本函数为新会话
   * 分配号：按列表顺序发号将使任务号随启动时刻漂移，即为历史错乱的成因。
   */
  assignThreadNos(root: string, orderedIds: readonly string[]): Map<string, number> {
    const data = ThreadNoService.of().read(root);
    const ids: Record<string, number> = {...(data.ids ?? {})};
    const used = Object.values(ids).filter((n) => Number.isFinite(n) && n > 0) as number[];
    let next = Math.max(Number(data.next) || 1, ...used.map((n) => n + 1));

    let dirty = false;
    for (const raw of orderedIds) {
      const id = String(raw ?? "").trim();
      if (!id || ids[id]) continue;
      ids[id] = next;
      next += 1;
      dirty = true;
    }
    if (dirty) ThreadNoService.of().write(root, {next, ids});

    const out = new Map<string, number>();
    for (const id of orderedIds) {
      const n = ids[String(id ?? "").trim()];
      if (n !== undefined && Number.isFinite(n) && n > 0) out.set(String(id), n);
    }
    return out;
  }

  // 号 -> 显示串（裸，不带 `#`），任务号段补零到两位；超过 99 时三位，不截断。
  threadNoLabel(n: number | undefined | null): string {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return "";
    return IdFormatUtils.of().padBareNo(String(Math.trunc(v)));
  }

  /**
   * 从派单号或派生链号取任务号显示串（裸，补零）。
   *
   * 派单号形如 `2-3`，前缀即任务号；这是界面任务号的唯一来源，不再另发流水号。
   * 无法获取（旧 `D-` 派单、空值）返回空串，由调用方决定是否回查历史表。
   */
  taskNoOfRef(no: string): string {
    const m = /^(\d+)-/.exec(String(no ?? "").trim());
    return m ? IdFormatUtils.of().padBareNo(String(Number(m[1]))) : "";
  }

  // 读取某条会话的号（不分配）；无号时返回空串。
  threadNoOf(root: string, id: string): string {
    const s = String(id ?? "").trim();
    // 新格式：会话键 `s0/x2-3` 或派单号 `2-3`，任务号在前缀中。
    const direct = ThreadNoService.of().taskNoOfRef(s);
    if (direct) return direct;
    const m = /\/x(\d+-\d+)$/.exec(s);
    if (m) return ThreadNoService.of().taskNoOfRef(m[1] ?? "");
    // 旧格式：仅读历史编号表，不新建。
    return ThreadNoService.of().threadNoLabel(ThreadNoService.of().read(root).ids?.[s] ?? NaN);
  }

  // 号 -> 会话键；按号定位的入口经此转换，本函数仅查不建。
  threadIdByNo(root: string, no: number | string): string {
    const want = Math.trunc(Number(no));
    if (!Number.isFinite(want) || want <= 0) return "";

    /*
     * 新格式：任务号在派单号前缀中。取任务最新的一个派单，按该派单与建单同一份 `laneKeyOf`
     * 算出会话键，不再依赖历史编号表。
     */
    const rows = DispatchReadsModel.of().readDispatches(root);
    const hit = [...rows]
      .filter((d) => TasksModel.of().taskNoOfDispatchId(String(d.id)) === want)
      .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))[0];
    if (hit) {
      return DirectiveRefRules.of().laneKeyOf({
        shard: hit.shard,
        lineage: PrerequisitesRules.of().lineageOf(hit),
        id: hit.id,
      });
    }

    // 旧格式派单：回查历史编号表，仅兼容旧记录。
    const ids = ThreadNoService.of().read(root).ids ?? {};
    for (const [id, n] of Object.entries(ids)) {
      if (Number(n) === want) return String(id);
    }
    return "";
  }

  /**
   * 任务号 -> 该任务下的一个派单。新编号体系里派单号是 `任务号-派发序`（落盘无 `#`，如 `2-2`），任务号直接编码在派单号中，
   * 不再依赖 `thread-no.json` 反查会话键；按前缀 `2-` 匹配，取派发序最大的进行中单。默认仅认进行中状态，用于查看编号当前执行到哪一步；
   * 重开针对的是已结束的派单，须启用 `includeDone`，否则被 live 过滤、表现为「无编号 #01」。仅取终态时用 `settledOnly`：
   * 「派发序最大」可能命中同批新建的替代单，作为重开目标将使两个派单重复执行同一事项。
   * @param rows 传入已读记录可省一次 IO。@param opts.includeDone 为真时将已结束的派单也视为可取目标（仍取最近一条）。
   * @param opts.settledOnly 为真时仅取终态、进行中不参与，优先于其余选项。@returns 命中该派单；号不存在或已终结且未启用 includeDone 时为 undefined。
   */
  dispatchOfThreadNo(
    root: string,
    no: number,
    rows: Dispatch[] = DispatchReadsModel.of().readDispatches(root),
    opts: { includeDone?: boolean; anyStatus?: boolean; settledOnly?: boolean } = {},
  ): Dispatch | undefined {
    const want = Math.trunc(no);
    const prefix = `${want}-`;
    const settled: readonly string[] = [DISPATCH_STATUS.done, DISPATCH_STATUS.canceled, DISPATCH_STATUS.failed];
    const running: readonly string[] = [
      DISPATCH_STATUS.open,
      DISPATCH_STATUS.claimed,
      DISPATCH_STATUS.reported,
      DISPATCH_STATUS.review,
    ];
    const live = (s: string): boolean => {
      if (opts.settledOnly === true) return settled.includes(s);
      // 排结构、挂依赖要能指向已结束的派单，这些场合由调用方启用 `anyStatus`。
      if (opts.anyStatus === true) return true;
      if (running.includes(s)) return true;
      /*
       * 重开针对的是已结束的派单，而“结束”有三种终态：done、closed（用户结束）、failed。
       * 仅依据 done，用户点击“重开”时将得到“无编号 #NN”，而该派单在看板上。
       */
      return opts.includeDone === true && settled.includes(s);
    };
    // 新编号 id 形如 `2-2`，按 `-` 后的序比较，取最近一个。
    const pick = (list: Dispatch[]): Dispatch | undefined =>
      list
        .filter((x) => live(String(x.status ?? "")))
        .sort((a, b) => IdFormatUtils.of().dispatchSeq(b.id) - IdFormatUtils.of().dispatchSeq(a.id))[0];

    const fresh = pick(rows.filter((x) => String(x.id ?? "").startsWith(prefix)));
    if (fresh) return fresh;

    /*
     * 旧格式派单（`D-` 前缀）无任务号前缀，依赖历史编号表将号映射到会话键再查找。
     * 仅读不建：新派单不会经由该路径。
     */
    const ids = ThreadNoService.of().read(root).ids ?? {};
    const norm = (s: unknown): string => String(s ?? "").trim().toLowerCase();
    /*
     * 历史表里的键可能由旧版规则生成：早期仅记录“阶段 + 派生链尾号”，未包含分片。
     * 仅比较完整键会使这类旧记录无法按号定位；先比较完整键，不匹配时再比较派生链形态。
     * `x` 前缀用于区分派生链键与分片名，避免两种形态互相误认。
     */
    const wanted = new Set(
      Object.entries(ids)
        .filter(([, n]) => Number(n) === want)
        .map(([id]) => norm(id)),
    );
    if (wanted.size === 0) return undefined;
    const lineageKeyOf = (d: Dispatch): string => {
      const lin = norm(PrerequisitesRules.of().lineageOf(d));
      return `x${lin.slice(-6)}`;
    };
    return pick(
      rows.filter(
        (d) =>
          wanted.has(
            norm(
              DirectiveRefRules.of().laneKeyOf({
                shard: d.shard,
                lineage: String((d as Dispatch & { lineage?: string }).lineage ?? ""),
                id: d.id,
              }),
            ),
          ) || wanted.has(lineageKeyOf(d)),
      ),
    );
  }

  /**
   * 按任务号获取一条追加（amend）的目标派单。进行中优先：追加应落到正在运行的派单上；均已终结时取最近一个终态派单、由调用方重开——
   * 用户对已验收任务提出更正或返工是明确的重派意图，不能因“已完成”拒绝，监工的验收也未必正确。
   * 与 `redo` 共用 `settledOnly` 规则：均取「派发序最大的已终结派单」，不命中同批新建的替代单。
   * @param rows 传入已读记录可省一次 IO。@returns 命中的派单；该任务号不存在时为 undefined。
   */
  amendTargetOf(
    root: string,
    no: number,
    rows: Dispatch[] = DispatchReadsModel.of().readDispatches(root),
  ): Dispatch | undefined {
    return ThreadNoService.of().dispatchOfThreadNo(root, no, rows) ?? ThreadNoService.of().dispatchOfThreadNo(root, no, rows, {settledOnly: true});
  }

  /**
   * 将一次编号引用解析成记录行：全系统统一入口。命令行（`tree move` / `tree group`）、调度（`PARENT:` / `AFTER:`）、看板按号操作
   * 共用一套基准：任务号一律按「派单序最大」定位。调度层若另经由「at 最新 → 会话键 → 记录最后一行」，并发会打乱写入顺序，使定位指向旧派单、
   * 派生链与任务号脱钩时落到别的任务上且不报错。形态判定交由 `nodeRef.parseRef`，与显示层同一处规则；组不是派单记录，返回 undefined
   * 由调用方查组记录，无法识别的形态（历史 `D-` 号、会话键）同样返回 undefined。
   * @param opts.rows 复用已读记录。@param opts.anyStatus 为真时不按状态过滤：排结构、挂依赖要能指向已结束的派单。
   */
  dispatchOfRef(
    root: string,
    tok: string,
    opts: { rows?: Dispatch[]; anyStatus?: boolean; includeDone?: boolean } = {},
  ): Dispatch | undefined {
    const ref = NodeRefRules.of().parseRef(tok);
    if (!ref.id || ref.kind === "group" || ref.kind === "other") return undefined;
    const rows = opts.rows ?? DispatchReadsModel.of().readDispatches(root);

    if (ref.kind === "task-no") {
      return ThreadNoService.of().dispatchOfThreadNo(root, Number(ref.id), rows, {
        ...(opts.anyStatus ? {anyStatus: true} : {}),
        ...(opts.includeDone ? {includeDone: true} : {}),
      });
    }

    if (ref.kind === "worker-no") {
      /*
       * 进程号指认对应的派单：派单 id 是 `任务号-派单序`，去除 `-P1` 得到的是任务号，
       * 不是派单 id，必须查进程记录。记录已被回收时回退到按 id 精确匹配记录。
       */
      const held = String(WorkersModel.of().loadWorker(root, ref.id)?.dispatch ?? "");
      if (held) {
        const hit = rows.find((x) => String(x.id) === held);
        if (hit) return hit;
      }
      return rows.find((x) => String(x.id) === ref.id);
    }

    // 派单 id：`2-3` 与 `02-3` 在 parseRef 里均已归一为 `2-3`。
    return rows.find((x) => String(x.id) === ref.id);
  }

  // 整表仅读导出，供 /api/forest 一次取号；缺表时返回空对象。
  threadNoTable(root: string): Record<string, number> {
    return ThreadNoService.of().read(root).ids ?? {};
  }

  /**
   * 派单 id -> 派单号（裸编号，不带 `#`，如 `"2-2"`）。新编号体系里派单 id 即派单号，直接取 id 本身，不再查 `thread-no.json`；
   * 旧格式派单 id（随机串）按会话键查询旧编号表兜底。全系统落盘/下发规则统一不带 `#`，`#` 仅在显示层经 {@link idMap.dispatchNoLabel}
   * 等入口补充，任何消费点都不得自行拼 `#` 或自行去除 `#`。仅查不建，读取失败时返回空串；整表一次读完返回 Map。
   */
  dispatchNoTable(root: string): Map<string, string> {
    const out = new Map<string, string>();
    try {
      const table = ThreadNoService.of().threadNoTable(root);
      for (const d of DispatchReadsModel.of().readDispatches(root)) {
        const id = String(d.id ?? "");
        if (/^\d+-\d+$/.test(id)) {
          out.set(id, id);
          continue;
        }
        // 非新格式的派单 id：按会话键查询旧编号表，仅兜底。
        const key = DirectiveRefRules.of().laneKeyOf({
          shard: d.shard,
          lineage: String((d as Dispatch & { lineage?: string }).lineage ?? ""),
          id,
        });
        const no = ThreadNoService.of().threadNoLabel(table[key]);
        if (no) out.set(id, no);
      }
    } catch {
      // 记录或编号表无法读取仅影响显示前缀，不能使消息答复整体失败。
    }
    return out;
  }

  threadNoFileExists(root: string): boolean {
    return existsSync(ThreadNoService.of().pathOf(root));
  }
}

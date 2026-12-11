/** 派单工厂：派单字段组装的唯一入口，只组装不落盘（取号、写盘与任务池同步在 `commitDispatch`）。
 *  必填与默认值收在这里（`status` 默认 `open`、`lineage` 默认自指）；继承只按显式清单（`InheritKey`）取字段；
 *  空值落盘形态固定——`atts` 传入即写（含空数组），`after` / `tags` 为空不写。 */

import {DISPATCH_STATUS} from "../record/DispatchStatusModel";
import type {Dispatch} from "../record/DispatchReadsModel";
import {DispatchWriteModel} from "./DispatchWriteModel";
import {TasksModel} from "../record/TasksModel";
import {PauseModel} from "../record/PauseModel";
import {TextUtils} from "../../kernel/util/TextUtils";


// 派单上的扩展字段。与 `actions/types` 的 `DispatchEx` 同形，供组装结果带类型地读回。
export interface ComposedDispatch extends Dispatch {
  // 中文标题；创建派单时写入，旧记录读取时按分片映射补齐。
  title?: string;
  model?: string;
  // 模型指定方：`user` 表示在看板上显式切换过，补派与重派沿用该值。
  model_by?: "user";
  model_fallback?: string;
  model_fallback_used?: boolean;
  required?: boolean;
}


/**
 * 可继承的字段组。
 *
 * `tree` 是一个组而不是单个字段：`parent` / `parent_reason` / `group` 三者共同表达
 * “该派单在树上的位置”，必须同进同退。新增树字段时只改这里，调用方无需逐处补参数。
 */
export type InheritKey =
// 树边：`parent` / `parent_reason` / `group`。
  | "tree"
  // 接替关系：`supersedes`。重派后仍须记录所顶替的派单。
  | "supersede"
  // 标题（重派沿用首次登记值）。
  | "title"
  // 分类标签。
  | "tags"
  // 模型与回退模型。
  | "model"
  // 角色（work / diagnose / fix）。
  | "role"
  // 多前置（遗留 `after`）。
  | "after"
  /**
   * 本派单验收判据。
   *
   * 重派须带上：重派换的是做法，不是完成规则；若丢弃该判据，审查就退回通用规则，
   * 重做结果与前一次将按两套标准衡量。
   */
  | "acceptance";


// 继承的默认清单：重派场景的常规组合。
export const DEFAULT_INHERIT: readonly InheritKey[] = [
  "tree",
  "supersede",
  "title",
  "tags",
  "model",
  "role",
  "after",
  "acceptance",
];


// 组装输入。除 `id` / `action` 外均可省略。
export interface ComposeInput {
  // 派单 id（落盘形式 `2-3`），由取号入口发行后传入。
  id: string;
  action: string;
  // 验收判据：完成的判定标准。随派单下发，也是判定层的打回依据。
  acceptance?: string | undefined;
  at?: string | undefined;
  shard?: string | undefined;
  title?: string | undefined;
  status?: Dispatch["status"] | undefined;
  source?: Dispatch["source"] | undefined;
  attempt?: number | undefined;
  lineage?: string | undefined;
  urgent?: boolean | undefined;
  tags?: string[] | undefined;
  parent?: string | undefined;
  parentReason?: string | undefined;
  after?: string[] | undefined;
  // 所属分组（组号，落盘 `G1`）。
  group?: string | undefined;
  // 接替的目标派单 id（落盘 `supersedes`）。
  supersedes?: string | undefined;
  model?: string | undefined;
  // 标记模型由用户显式指定；后续补派按该值沿用，不再回到启动参数的默认模型。
  modelBy?: "user" | undefined;
  modelFallback?: string | undefined;
  // 附件路径。传空数组表示显式无附件。
  atts?: string[] | undefined;
  role?: Dispatch["role"] | undefined;
  retryAccept?: string | undefined;
  retryVerdict?: Dispatch["retry_verdict"] | undefined;
  srcMsg?: string | undefined;
  srcMsgs?: string[] | undefined;
  // 备注（复验派单用于记录重载代次与原因）。
  note?: string | undefined;
  cascadeResets?: number | undefined;
  // 从哪个派单继承、继承哪些字段。省略即不继承。
  inherit?: { from: Dispatch; keys?: readonly InheritKey[] | undefined } | undefined;
}

export class NewDispatchModel {
  private static instance: NewDispatchModel | null = null;

  static of(): NewDispatchModel {
    return (NewDispatchModel.instance ??= new NewDispatchModel());
  }

  private nonEmpty(v: unknown): string {
    return String(v ?? "").trim();
  }

  /**
   * 组装一个派单。
   *
   * 入参显式值优先于继承值；两者均无的字段不写入记录（读取方按默认处理）。
   */
  composeDispatch(input: ComposeInput): ComposedDispatch {
    const src = input.inherit?.from;
    const keys = new Set<InheritKey>(input.inherit?.keys ?? DEFAULT_INHERIT);
    const from = (k: InheritKey): Dispatch | undefined => (src && keys.has(k) ? src : undefined);

    const tree = from("tree");
    const supersedeSrc = from("supersede");
    const titleSrc = from("title");
    const tagsSrc = from("tags");
    const modelSrc = from("model");
    const roleSrc = from("role");
    const afterSrc = from("after");
    const acceptanceSrc = from("acceptance");

    const picked = <T>(v: T | undefined, alt: T | undefined): T | undefined => (v !== undefined ? v : alt);

    const title = picked(input.title, (titleSrc as { title?: string } | undefined)?.title);
    const tags = picked(input.tags, Array.isArray(tagsSrc?.tags) ? tagsSrc.tags : undefined);
    const parent = picked(input.parent, NewDispatchModel.of().nonEmpty(tree?.parent) || undefined);
    const parentReason = picked(input.parentReason, NewDispatchModel.of().nonEmpty(tree?.parent_reason) || undefined);
    const group = picked(input.group, NewDispatchModel.of().nonEmpty((tree as {
      group?: string
    } | undefined)?.group) || undefined);
    const supersedes = picked(
      input.supersedes,
      NewDispatchModel.of().nonEmpty((supersedeSrc as { supersedes?: string } | undefined)?.supersedes) || undefined,
    );
    const after = picked(input.after, Array.isArray(afterSrc?.after) ? afterSrc.after : undefined);
    const acceptance = picked(input.acceptance, NewDispatchModel.of().nonEmpty(acceptanceSrc?.acceptance) || undefined);
    const model = picked(input.model, NewDispatchModel.of().nonEmpty((modelSrc as {
      model?: string
    } | undefined)?.model) || undefined);
    /*
     * `model_by` 与 `model` 是一对：显式改了 model 就不继承标记（那是本次新定的规则），
     * 只有原样继承 model 时才连标记一并继承，否则补派会误认为用户切换过。
     */
    const modelBy = picked(
      input.modelBy,
      input.model === undefined ? (modelSrc as { model_by?: "user" } | undefined)?.model_by : undefined,
    );
    const modelFallback = picked(
      input.modelFallback,
      NewDispatchModel.of().nonEmpty((modelSrc as {
        model_fallback?: string
      } | undefined)?.model_fallback) || undefined,
    );
    const role = picked(input.role, roleSrc?.role);

    const d: ComposedDispatch = {
      id: String(input.id),
      at: String(input.at ?? "") || new Date().toISOString(),
      /*
       * 正文行首的列表序号在创建派单时去掉：一条消息拆分为多个派单时，模型会将“第几条”写进每个派单正文，
       * 而派单分头交给各自的进程，上下文互相隔离。只拿到 `2.` 的进程会以为前面还有一条
       * 未交给该进程。放在这里而不是各调用点，是因为创建派单的路径有多条（对话、命令行、重派、重开）。
       */
      action: TextUtils.stripLeadOrdinal(String(input.action ?? "")),
      status: input.status ?? DISPATCH_STATUS.open,
    };

    if (NewDispatchModel.of().nonEmpty(acceptance)) d.acceptance = String(acceptance);
    if (input.shard !== undefined) d.shard = String(input.shard);
    if (NewDispatchModel.of().nonEmpty(title)) d.title = String(title);
    if (input.source) d.source = input.source;
    if (input.attempt !== undefined) d.attempt = Number(input.attempt);
    if (input.urgent) d.urgent = true;
    if (Array.isArray(tags) && tags.length > 0) d.tags = [...tags];
    if (NewDispatchModel.of().nonEmpty(parent)) d.parent = String(parent);
    if (NewDispatchModel.of().nonEmpty(parentReason)) d.parent_reason = String(parentReason);
    if (Array.isArray(after) && after.length > 0) d.after = [...after];
    if (NewDispatchModel.of().nonEmpty(group)) d.group = String(group);
    if (NewDispatchModel.of().nonEmpty(supersedes)) d.supersedes = String(supersedes);
    if (NewDispatchModel.of().nonEmpty(model)) d.model = String(model);
    if (modelBy === "user") d.model_by = "user";
    if (NewDispatchModel.of().nonEmpty(modelFallback)) d.model_fallback = String(modelFallback);
    if (input.atts !== undefined) d.atts = [...input.atts];
    if (role) d.role = role;
    if (NewDispatchModel.of().nonEmpty(input.retryAccept)) d.retry_accept = String(input.retryAccept);
    if (input.retryVerdict) d.retry_verdict = input.retryVerdict;
    if (NewDispatchModel.of().nonEmpty(input.srcMsg)) d.src_msg = String(input.srcMsg);
    if (Array.isArray(input.srcMsgs) && input.srcMsgs.length > 0) d.src_msgs = [...input.srcMsgs];
    if (NewDispatchModel.of().nonEmpty(input.note)) d.note = String(input.note);
    if (input.cascadeResets !== undefined) d.cascade_resets = Number(input.cascadeResets);

    // 派生链：显式 > 原派单所属链 > 原派单自身 > 本派单自身。重派必须落在同一条链上。
    d.lineage = NewDispatchModel.of().nonEmpty(input.lineage) || NewDispatchModel.of().nonEmpty(src?.lineage) || NewDispatchModel.of().nonEmpty(src?.id) || d.id;

    return d;
  }

  /**
   * 在一个已有派单上派生下一个（重派 / 重开 / 子树重置）。
   *
   * 与 {@link composeDispatch} 的区别仅在于将“从原派单继承”设为默认值，
   * 避免每个调用点重复书写 `inherit: { from: old }`。
   */
  deriveDispatch(
    prev: Dispatch,
    input: Omit<ComposeInput, "inherit"> & { keys?: readonly InheritKey[] },
  ): ComposedDispatch {
    const {keys, ...rest} = input;
    return NewDispatchModel.of().composeDispatch(
      keys === undefined ? {...rest, inherit: {from: prev}} : {...rest, inherit: {from: prev, keys}},
    );
  }

  /**
   * 落盘一个新建或派生的派单，并同步任务池投影。
   *
   * 两件事必须一起做：任务池是派单的投影，只写记录不同步任务池，面板会停在旧数字上。
   * 调用点统一走这里，不再各自连写这两行——遗漏一处即出现“记录里有、任务列表里无”的派单。
   * 现统一由本函数完成，`appendDispatch` 只允许本模块导入（`test/structure.test.js` 有守卫）。
   */
  commitDispatch(root: string, d: Dispatch): void {
    DispatchWriteModel.of().appendDispatch(root, d);
    // 暂停期间创建的派单以暂停状态入列：创建照常，执行等恢复。
    PauseModel.of().pauseOnCreate(root, String(d.id));
    TasksModel.of().ensureTaskForDispatch(root, d);
  }
}

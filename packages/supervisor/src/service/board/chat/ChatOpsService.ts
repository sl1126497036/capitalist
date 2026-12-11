/**
 * 对话处置动作：未建单指令的建单或丢弃，以及记忆条目的增删改。
 *
 * 两者均为看板对单条对话结果的处置，共用任务根校验：请求里的 root 只有属于已知任务根
 * 时才采用，否则使用当前根。任务根来自界面，不能直接拼路径。
 */

import {resolve} from "node:path";


import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {MessagesModel} from "../../../model/message/MessagesModel";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";
import {MemoryModel, type MemorySnapshot} from "../../../model/record/MemoryModel";
import {DirectService} from "../../channel/DirectService";
import {ChatSettleService, type UnhandledChat} from "./ChatSettleService";
import {SourcesService} from "../message/SourcesService";


/**
 * 处置结果：建单后返回新派单 id，丢弃时为空串；items 是处置后的未建单列表。
 */
export interface UnhandledActResult {
  root: string;
  msg_id: string;
  directive: string;
  items: UnhandledChat[];
}


export interface MemoryActResult {
  root: string;
  // 受影响条目 id；删除时即请求里的 id。
  id: string;
  snapshot: MemorySnapshot;
}

export class ChatOpsService {
  private static instance: ChatOpsService | null = null;

  static of(): ChatOpsService {
    return (ChatOpsService.instance ??= new ChatOpsService());
  }

  // 请求体里指定的任务根，只接受已知任务根。
  targetRootOf(optsRoot: string, wanted: unknown): string {
    const raw = typeof wanted === "string" ? wanted.trim() : "";
    if (!raw) return optsRoot;
    const abs = resolve(raw);
    return SourcesService.of().listTaskRoots(optsRoot).includes(abs) ? abs : optsRoot;
  }

  /**
   * 建单或丢弃一条未建单指令。
   *
   * 已处置的消息按冲突拒绝：两个页面同时点击“建单”时，后到的请求必须失败，
   * 否则会对同一条消息重复派单。
   */
  unhandledAction(optsRoot: string, body: Record<string, unknown>): UnhandledActResult {
    const root = ChatOpsService.of().targetRootOf(optsRoot, body.root);
    const msgId = ParseUtils.asText(body.msg_id) ?? "";
    const op = ParseUtils.asText(body.op) ?? "";
    if (!msgId) throw new ApiError(API_CODE.bad_request, "msg_id 必填");
    const hit = ChatSettleService.of().listUnhandled(root).find((u) => u.msg_id === msgId);
    if (!hit) throw new DomainError(FUNCTION_CODE.conflict, "指令已处置或不在未建单列表中：刷新列表后重试");
    if (op === "dismiss") {
      ChatSettleService.of().dismissChat(root, {msg_id: msgId});
      return {root, msg_id: msgId, directive: "", items: ChatSettleService.of().listUnhandled(root)};
    }
    if (op === "dispatch") {
      const atts = MessagesModel.of().attachmentsOfMessage(root, msgId) ?? [];
      const arg = AttachmentsRules.of().bindAttachments(hit.text, atts).text;
      const w = DirectService.of().appendSupervisorDirective(root, {
        action: "dispatch",
        arg,
        confirm: true,
        via: "user",
        msg_id: msgId,
        atts,
      });
      if (!w.ok) throw new ApiError(API_CODE.internal, `建单失败：${w.error}`, {extra: {root, msg_id: msgId}});
      ChatSettleService.of().settleChat(root, {
        msg_id: msgId,
        verdict: "dispatched",
        text: hit.text,
        thread: hit.thread,
        dispatch: String(w.rec?.id ?? ""),
        action: "dispatch",
      });
      return {
        root,
        msg_id: msgId,
        directive: String(w.rec?.id ?? ""),
        items: ChatSettleService.of().listUnhandled(root)
      };
    }
    throw new ApiError(API_CODE.bad_request, `未知操作：${op || "（空）"}（dispatch / dismiss）`);
  }

  // 新增、修改或删除一条记忆。
  memoryAction(optsRoot: string, body: Record<string, unknown>): MemoryActResult {
    const root = ChatOpsService.of().targetRootOf(optsRoot, body.root);
    const op = ParseUtils.asText(body.op) ?? "";
    const id = ParseUtils.asText(body.id) ?? "";
    const note = ParseUtils.asText(body.note) ?? "";
    const kind = MemoryModel.of().isMemoryKind(body.kind) ? body.kind : undefined;

    if (op === "add") {
      if (!note.trim()) throw new ApiError(API_CODE.bad_request, "note 必填");
      if (body.kind !== undefined && !kind) throw new ApiError(API_CODE.bad_request, "kind 只能是 habit / blocker");
      const made = MemoryModel.of().addMemory(root, note, kind ?? "habit");
      if (!made) throw new ApiError(API_CODE.bad_request, "正文为空，没有可保存的内容");
      return {root, id: made.id, snapshot: MemoryModel.of().memorySnapshot(root)};
    }
    if (op === "update") {
      if (!id) throw new ApiError(API_CODE.bad_request, "id 必填");
      if (body.kind !== undefined && !kind) throw new ApiError(API_CODE.bad_request, "kind 只能是 habit / blocker");
      const next = MemoryModel.of().updateMemory(root, id, {...(body.note !== undefined ? {note} : {}), ...(kind ? {kind} : {})});
      if (!next) throw new ApiError(API_CODE.bad_request, "条目不存在，或修改后正文为空");
      return {root, id: next.id, snapshot: MemoryModel.of().memorySnapshot(root)};
    }
    if (op === "delete") {
      if (!id) throw new ApiError(API_CODE.bad_request, "id 必填");
      if (!MemoryModel.of().deleteMemory(root, id)) throw new DomainError(FUNCTION_CODE.target_missing, "条目不存在");
      return {root, id, snapshot: MemoryModel.of().memorySnapshot(root)};
    }
    throw new ApiError(API_CODE.bad_request, `未知操作：${op || "（空）"}（add / update / delete）`);
  }
}

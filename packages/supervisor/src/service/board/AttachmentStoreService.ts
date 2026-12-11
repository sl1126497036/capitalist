/**
 * 附件与目录浏览：上传校验、命名与索引，图片读取和目录列举。文件读写由 model/record/attachmentFiles 处理。
 */

import {extname, isAbsolute, join, relative, resolve, sep} from "node:path";


import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {attachments as attachmentsLoc} from "../../model/record/PathLayoutModel";
import {AttachmentFilesModel} from "../../model/record/AttachmentFilesModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../kernel/Errors";
import {TextUtils} from "../../kernel/util/TextUtils";
import {BOARD_WEB_TYPES} from "./AssetsService";


// 本文件的阈值。调整参数时只需修改此处。
const LIMITS = Object.freeze({
  // 单张图片字节上限：图片过大会超出前端预览的承载能力，保存前直接拒绝。
  maxImageBytes: 8_000_000,
  // 目录浏览最多返回的条目数。
  dirMaxEntries: 500,
  nameMax: 120,
  tagMax: 40,
  threadMax: 80,
});


// data URL 中允许的图片类型：扩展名依据类型确定，不信任前端提供的后缀。
const DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/;


// 目录浏览中跳过的名称：工具链目录与宿主配置目录，不应在界面中显示。
const SKIP_DIRS = new Set([".capitalist", ".git", "node_modules", ".tmp"]);


export interface SavedAttachment {
  path: string;
  bytes: number;
  mime: string;
  thread: string;
  tag: string;
}


export interface AttachmentBytes {
  type: string;
  body: Buffer;
}


export interface DirListing {
  root: string;
  path: string;
  rel: string;
  outside: boolean;
  entries: Array<{ name: string; dir: boolean; rel: string; outside: boolean; size: number }>;
}

export class AttachmentStoreService {
  private static instance: AttachmentStoreService | null = null;

  static of(): AttachmentStoreService {
    return (AttachmentStoreService.instance ??= new AttachmentStoreService());
  }

  /**
   * 保存一张 base64 data URL 图片。
   *
   * 文件名用时间戳加随机后缀，不采用原名：同名上传会互相覆盖，原名也可能含不适合界面显示的字符。
   * 原名只写入索引，供界面显示。
   */
  saveAttachment(root: string, payload: {
    name?: string;
    dataUrl?: string;
    thread?: string;
    tag?: string
  }): SavedAttachment {
    const m = DATA_URL.exec(String(payload.dataUrl ?? ""));
    if (!m) throw new ApiError(API_CODE.bad_request, "只接受 png / jpeg / webp / gif 的 base64 data URL");
    const mime = m[1] as string;
    const ext = mime === "image/jpeg" ? "jpg" : (mime.split("/")[1] as string);
    let buf: Buffer;
    try {
      buf = Buffer.from((m[2] as string).replace(/\s+/g, ""), "base64");
    } catch {
      throw new ApiError(API_CODE.bad_request, "base64 解码失败");
    }
    if (buf.length === 0) throw new ApiError(API_CODE.bad_request, "图片为空");
    if (buf.length > LIMITS.maxImageBytes) {
      throw new ApiError(API_CODE.payload_too_large, `图片太大（${buf.length} 字节，上限 8 MB）`);
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const rand = Math.random().toString(36).slice(2, 8);
    const fileName = `${stamp}-${rand}.${ext}`;
    const thread = String(payload.thread ?? "").slice(0, LIMITS.threadMax);
    const tag = String(payload.tag ?? "").slice(0, LIMITS.tagMax);
    try {
      AttachmentFilesModel.of().writeAttachment(root, fileName, buf);
      AttachmentFilesModel.of().appendAttachmentIndex(root, {
        path: `.capitalist/attachments/${fileName}`,
        at: new Date().toISOString(),
        bytes: buf.length,
        mime,
        thread,
        tag,
        name: String(payload.name ?? "").slice(0, LIMITS.nameMax),
      });
    } catch (err) {
      throw new ApiError(API_CODE.internal, `保存失败：${TextUtils.errText(err)}`);
    }
    return {path: `.capitalist/attachments/${fileName}`, bytes: buf.length, mime, thread, tag};
  }

  /**
   * 读一张附件图片。
   *
   * `want` 来自查询串，先转为绝对路径再判断是否落在附件目录内：`..` 能绕过仅比较字符串前缀的判断。
   * 非图片扩展名按“没有这张图”处理，不将目录里的其他文件当作图片返回。
   */
  readAttachment(root: string, want: string): AttachmentBytes {
    const dir = resolve(attachmentsLoc.dir(root));
    const full = resolve(root, String(want ?? "").replace(/^[\\/]+/, ""));
    const inside = full === dir || full.startsWith(dir + sep);
    if (!want || !inside) throw new DomainError(FUNCTION_CODE.target_missing, "没有这张图");
    const type = BOARD_WEB_TYPES[extname(full).toLowerCase()];
    if (!type || !type.startsWith("image/")) throw new DomainError(FUNCTION_CODE.target_missing, "没有这张图");
    const body = AttachmentFilesModel.of().readAttachmentBytes(full);
    if (!body) throw new DomainError(FUNCTION_CODE.target_missing, "没有这张图");
    return {type, body};
  }

  // 附件索引投影：`path` → 会话、标签、时间与原名；同路径多条时后者覆盖前者。
  listAttachments(root: string): {
    count: number;
    items: Record<string, { thread: string; tag: string; at: string; name: string }>
  } {
    const items: Record<string, { thread: string; tag: string; at: string; name: string }> = {};
    let rows: Array<{ path?: string; thread?: string; tag?: string; at?: string; name?: string }> = [];
    try {
      rows = AttachmentFilesModel.of().attachmentIndex(root);
    } catch {
      // 索引读取失败时按“没有附件”处理：界面上的角标缺失不影响正文。
      return {count: 0, items};
    }
    for (const r of rows) {
      const p = String(r.path ?? "");
      if (!p) continue;
      items[p] = {
        thread: String(r.thread ?? ""),
        tag: String(r.tag ?? ""),
        at: String(r.at ?? ""),
        name: String(r.name ?? ""),
      };
    }
    return {count: Object.keys(items).length, items};
  }

  /**
   * 目录浏览。
   *
   * 根外的路径允许查看（用户可能在 `..` 中查找文件），但每条均标记 `outside`，由前端决定是否以只读方式展示。
   * 宿主配置目录属于工具链，混在业务文件中容易导致误删，因此一并跳过。
   */
  listDirView(root: string, want: string): DirListing {
    const abs = want ? (isAbsolute(want) ? resolve(want) : resolve(root, want)) : root;
    const outside = !(abs === root || abs.startsWith(root + sep));
    const skip = new Set([...SKIP_DIRS, ...AgentRegistry.of().all().map((h) => h.configDir)]);
    const toRel = (p: string): string => (outside ? p : relative(root, p).split(sep).join("/"));
    const entries = AttachmentFilesModel.of().listDir(abs)
      .filter((e) => !skip.has(e.name) && !(e.name.startsWith(".") && e.name !== ".env"))
      .map((e) => ({
        name: e.name,
        dir: e.dir,
        rel: toRel(join(abs, e.name)),
        outside,
        size: e.size,
      }))
      .slice(0, LIMITS.dirMaxEntries);
    return {root, path: abs, rel: toRel(abs), outside, entries};
  }
}

/** 附件、目录浏览与上传路由。
 *  只做收发与入参校验：不写状态码、不访问文件系统；落盘、索引、越界判定与目录投影均在 `attachmentStore`。 */

import type {RouteDef} from "../RouteDef";
import {type BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";
import {MessageSnapshotService} from "../../../service/board/message/MessageSnapshotService";
import {AttachmentStoreService} from "../../../service/board/AttachmentStoreService";

export class FilesApi {
  private static instance: FilesApi | null = null;

  static of(): FilesApi {
    return (FilesApi.instance ??= new FilesApi());
  }

  handleUpload(ctx: BoardCtx): void {
    const payload = (ctx.body ?? {}) as { name?: string; dataUrl?: string; thread?: string; tag?: string };
    const saved = AttachmentStoreService.of().saveAttachment(ctx.opts.root, payload);
    BoardHttp.of().sendJson(ctx, {
      ok: true,
      path: saved.path,
      bytes: saved.bytes,
      mime: saved.mime,
      thread: saved.thread,
      tag: saved.tag
    });
  }

  handleAttachment(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const want = BoardHttp.of().queryText(ctx, "path") ?? "";
    const {type, body} = AttachmentStoreService.of().readAttachment(root, want);
    // 图片字节流不走 sendJson：JSON 序列化会二次包装，缓存策略也不同。
    ctx.res.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "cache-control": "private, max-age=86400",
    });
    ctx.res.end(body);
  }

  handleAttachments(ctx: BoardCtx): void {
    BoardHttp.of().sendJson(ctx, AttachmentStoreService.of().listAttachments(ctx.opts.root));
  }

  handleFsList(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const want = BoardHttp.of().queryText(ctx, "path") ?? "";
    BoardHttp.of().sendJson(ctx, AttachmentStoreService.of().listDirView(root, want));
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleUploadRoute: RouteDef = {
  path: "/api/upload",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "upload",
  handler: FilesApi.of().handleUpload
};

export const handleAttachmentRoute: RouteDef = {
  path: "/api/attachment",
  exact: true,
  method: "GET",
  handler: FilesApi.of().handleAttachment
};

export const handleAttachmentsRoute: RouteDef = {
  path: "/api/attachments",
  exact: true,
  method: "GET",
  handler: FilesApi.of().handleAttachments
};

export const handleFsListRoute: RouteDef = {
  path: "/api/fs-list",
  exact: true,
  method: "GET",
  localOnly: "all",
  handler: FilesApi.of().handleFsList
};

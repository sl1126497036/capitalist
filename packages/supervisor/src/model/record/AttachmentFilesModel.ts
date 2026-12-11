/** 附件目录与目录浏览的文件语义：写一个文件、读回字节、列目录、追加索引集中在本模块，上层只获取字节与条目。
 *  Service 不直接访问 fs（结构规则 16），因此这些操作必须在 model 层实现。 */

import {mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {attachments as attachmentsLoc} from "./PathLayoutModel";

// 附件索引行：原样写入，原样读出。
export interface AttachmentIndexRow {
  path?: string;
  at?: string;
  bytes?: number;
  mime?: string;
  thread?: string;
  tag?: string;
  name?: string;
}

// 目录里的一项。`size` 对目录恒为 0，由调用方决定如何展示。
export interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

export class AttachmentFilesModel {
  private static instance: AttachmentFilesModel | null = null;

  static of(): AttachmentFilesModel {
    return (AttachmentFilesModel.instance ??= new AttachmentFilesModel());
  }

  // 建目录（目录已存在时不视为错误），返回附件目录的绝对路径。
  ensureAttachmentsDir(root: string): string {
    const dir = attachmentsLoc.dir(root);
    mkdirSync(dir, {recursive: true});
    return dir;
  }

  // 写入一个附件，返回文件的绝对路径。
  writeAttachment(root: string, fileName: string, buf: Buffer): string {
    const full = join(this.ensureAttachmentsDir(root), fileName);
    writeFileSync(full, buf);
    return full;
  }

  // 追加一条索引。索引写入失败时，由调用方决定是否按保存失败处理。
  appendAttachmentIndex(root: string, row: AttachmentIndexRow): void {
    JsonFileUtils.of().appendJsonl(attachmentsLoc.index(root), row);
  }

  // 返回索引全部行；文件不存在时返回空数组，不抛异常。
  attachmentIndex(root: string): AttachmentIndexRow[] {
    return JsonFileUtils.of().readJsonl<AttachmentIndexRow>(attachmentsLoc.index(root));
  }

  /**
   * 读一个附件的字节；不是普通文件时返回 null。
   *
   * 只判断能否按文件读取；是否为图片、采用何种 content-type 由 Service 按扩展名决定。
   */
  readAttachmentBytes(full: string): Buffer | null {
    try {
      if (!statSync(full).isFile()) return null;
      return readFileSync(full);
    } catch {
      return null;
    }
  }

  /**
   * 列目录，按“目录在前、同类按名字”排序。
   *
   * 只返回条目，不筛选也不裁剪：跳过哪些、保留前几条由上层规则决定（看板有自己的隐藏目录清单与条数上限）。
   */
  listDir(abs: string): DirEntry[] {
    const entries = readdirSync(abs, {withFileTypes: true}).map((e) => {
      const full = join(abs, e.name);
      const dir = e.isDirectory();
      let size = 0;
      if (!dir) {
        try {
          size = statSync(full).size;
        } catch {
          size = 0;
        }
      }
      return {name: e.name, dir, size};
    });
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return entries;
  }
}

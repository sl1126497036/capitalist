import {join} from "node:path";
import {reload as reloadLoc} from "../../model/record/PathLayoutModel";

/**
 * 重载目录下各文件的路径约定。
 *
 * 路径是磁盘上的布局，不承载业务判断；读写操作由 model/record 下的读写模型负责。
 */
export class ReloadPathsModel {
  private static instance: ReloadPathsModel | null = null;

  static of(): ReloadPathsModel {
    return (ReloadPathsModel.instance ??= new ReloadPathsModel());
  }

  // 重载工作目录 `.capitalist/reload/`：标记、快照、会话记录均写入此处。
  reloadDir(root: string): string {
    return reloadLoc.dir(root);
  }

  // 重载进行中的标记 `active.json`；入口收尾时按该路径删除。
  activePath(root: string): string {
    return join(this.reloadDir(root), "active.json");
  }

  // 最近一次进度快照。
  snapshotPath(root: string): string {
    return join(this.reloadDir(root), "snapshot.json");
  }

  // 压缩后的上下文简报（纯文本，注入模型提示词）。
  contextPath(root: string): string {
    return join(this.reloadDir(root), "context.md");
  }

  // 重载后的恢复计划：跳过的条目与需复验的条目。
  resumePath(root: string): string {
    return join(this.reloadDir(root), "resume.json");
  }

  // 当前重载代次与监工对话会话 id。
  sessionPath(root: string): string {
    return join(this.reloadDir(root), "session.json");
  }

  // 守卫文件上次登记的位置；变更比对在违规检测中执行。
  policySeenPath(root: string): string {
    return join(this.reloadDir(root), "policy-seen.json");
  }

  // 每代快照的历史副本，用于复盘。
  historyDir(root: string): string {
    return join(this.reloadDir(root), "history");
  }
}

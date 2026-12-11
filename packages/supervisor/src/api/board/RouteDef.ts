/**
 * 路由声明：每条路由是一份显式数据（路径、方法、准入条件、处理器），分发表在 http.ts 一处按顺序列出。
 * 新增接口 = 在 routes/*.ts 增加一个表项 + 在分发表增加一行，不向函数对象附加属性。
 */

import type {BoardCtx} from "../../service/board/BoardTypes";

// 请求体上限（字节）。
const BODY_LIMIT = {
  // 普通命令：整段派单/命令正文。
  command: 1_000_000,
  // 对话与守卫：对话正文、裁决理由、记忆条目。
  prose: 40_000,
  // 确认派单与控制类小请求：短结构化入参。
  control: 10_000,
  // 附件上传：base64 图片体。
  upload: 12_000_000,
} as const;

export type BodyTier = keyof typeof BODY_LIMIT;

// 分发表项
export interface RouteDef {
  path: string;
  exact: boolean;
  method: "GET" | "POST" | "GET|POST";
  localOnly?: "all" | "write";
  body?: BodyTier;
  empty?: "object" | "reject";
  handler: (ctx: BoardCtx) => void | Promise<void>;
}

export {BODY_LIMIT};

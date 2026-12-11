/** impl 清单：目录名 → 加载器。宿主集合只由本文件定义，能力、探测顺序与配置目录从 impl 读。
 *  显式清单在编译期绑定（缺文件即报错），加载器 `require` 到真正取用时才发生。
 *  `test/layering.test.js` 断言清单与 `impl/<id>/` 目录一一对应、id 等于目录名。 */

import type {HostImpl} from "../ContractGateway";


/**
 * 加载器：延迟取用某个宿主的 impl。
 *
 * 返回值不做校验，调用方按 `HostImpl` 使用。加载失败（文件缺失、模块抛错）时抛异常，
 * 由取用方决定怎么处理。
 */
export type ImplLoader = () => HostImpl;


/**
 * 宿主 id 到加载器的映射。
 *
 * 键即目录名，也是 impl 自报的 `id`；注册表按这里的键取用。取值顺序固定，不随探测优先级
 * 变化。
 */
export const IMPL_LOADERS: Readonly<Record<string, ImplLoader>> = {
  // 顺序即 `all()` / `dirs()` 的输出顺序，也是文档里的列举顺序。稳定，不随探测优先级变化。
  "claude-code": () => require("./claude-code/ClaudeCodeHost").default as HostImpl,
  codebuddy: () => require("./codebuddy/CodebuddyHost").default as HostImpl,
  workbuddy: () => require("./workbuddy/WorkbuddyHost").default as HostImpl,
  generic: () => require("./generic/GenericHost").default as HostImpl,
};

export class ManifestGateway {
  private static instance: ManifestGateway | null = null;

  static of(): ManifestGateway {
    return (ManifestGateway.instance ??= new ManifestGateway());
  }

  // 清单里的 id，按声明顺序。
  implIds(): string[] {
    return Object.keys(IMPL_LOADERS);
  }
}

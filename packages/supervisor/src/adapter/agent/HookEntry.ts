#!/usr/bin/env node
/** hook 入口：只做进程收尾，事件处理在 MainGateway。 */
import {MainGateway} from "./MainGateway";

// 未捕获异常一律放行：hook 报错不应让宿主的命令失败。
MainGateway.of().main()
  .then((code) => process.exit(code))
  .catch(() => process.exit(0));

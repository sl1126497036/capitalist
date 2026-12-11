#!/usr/bin/env node
/** `capitalist` 命令行入口：只将退出码交回 shell，分发与命令实现在 CliMain。 */
import {TextUtils} from "../../kernel/util/TextUtils";
import {CliMain} from "./CliMain";

CliMain.of().main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`${TextUtils.errText(err)}\n`);
    process.exit(1);
  },
);

/** 看板客户端的出站调用：出现新申报时向监工发起出站 HTTP 唤醒；出站 HTTP 属适配层职责，不放 Model 层。
 *  地址取 `runtime/supervisor.json` 的 `board_url`，取不到表示监工不在线。 */

import {readFileSync} from "node:fs";
import {request} from "node:http";


import {runtime as runtimeLoc} from "../../model/record/PathLayoutModel";

export class BoardClientGateway {
  private static instance: BoardClientGateway | null = null;

  static of(): BoardClientGateway {
    return (BoardClientGateway.instance ??= new BoardClientGateway());
  }

  // 推送唤醒：提醒监工“有新的申报，立即查看”。
  wakeSupervisor(root: string, timeoutMs = 1200): Promise<boolean> {
    return new Promise((resolve) => {
      let base = "";
      try {
        const capitalist = JSON.parse(readFileSync(runtimeLoc.supervisor(root), "utf8")) as {
          board_url?: string;
        };
        base = String(capitalist.board_url ?? "").trim();
      } catch {
        resolve(false);
        return;
      }
      if (!/^https?:\/\//.test(base)) {
        resolve(false);
        return;
      }
      let url: URL;
      try {
        url = new URL("/api/mq", base);
      } catch {
        resolve(false);
        return;
      }
      const req = request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {"content-type": "application/json", "content-length": 2},
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode === 200));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
      req.end("{}");
    });
  }
}

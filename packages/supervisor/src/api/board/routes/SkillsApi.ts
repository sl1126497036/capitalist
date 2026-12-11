/** 技能清单接口：与工作进程注入提示词时扫描的清单是同一份（`supervisor/skills`），避免两端规则分叉。
 *  只返回名称与一行说明，正文由工作进程按需自行读取。 */

import type {RouteDef} from "../RouteDef";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";
import {SkillsService} from "../../../service/SkillsService";

export class SkillsApi {
  private static instance: SkillsApi | null = null;

  static of(): SkillsApi {
    return (SkillsApi.instance ??= new SkillsApi());
  }

  handleSkills(ctx: BoardCtx): void {
    const skills = SkillsService.of().listSkills(ctx.opts.root).map((s) => ({
      name: s.name,
      desc: s.desc,
      path: s.path
    }));
    BoardHttp.of().sendJson(ctx, {count: skills.length, skills});
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleSkillsRoute: RouteDef = {
  path: "/api/skills",
  exact: true,
  method: "GET",
  handler: SkillsApi.of().handleSkills
};

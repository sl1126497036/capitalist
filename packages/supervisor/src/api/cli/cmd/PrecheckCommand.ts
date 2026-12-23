/** 预检类命令：红线预检（gate）、本机边界预检（local-check）、越界理由登记（justify）。
 *  三者共用同一套守卫判定（`model/guard/localGuard`、`model/policy`），均不改任务树与记录。 */

import {GuardLedgerModel} from "../../../model/guard/GuardLedgerModel";
import {readFileSync} from "node:fs";


import {PolicyGateRules} from "../../../model/rules/PolicyGateRules";
import {PolicyModel, type Policy} from "../../../model/policy/PolicyModel";
import {LocalGuardRules} from "../../../model/rules/LocalGuardRules";
import {GUARD_KIND, GuardRequestsModel} from "../../../model/guard/GuardRequestsModel";
import {PathsModel} from "../../../model/record/PathsModel";
import {PermissionRules} from "../../../model/rules/PermissionRules";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {SkillsService} from "../../../service/SkillsService";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {PolicyArg} from "../PolicyArg";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";


// 疑似凭据内容：私钥头、常见令牌前缀、长串无分隔的随机字符。
const SECRET_RX =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|pk|ghp|gho|github_pat|xox[bap])[-_][A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,}|[A-Za-z0-9+/=]{32,})/;

export class PrecheckCommand {
  private static instance: PrecheckCommand | null = null;

  static of(): PrecheckCommand {
    return (PrecheckCommand.instance ??= new PrecheckCommand());
  }

  /**
   * 红线预检。
   *
   * 返回码：0 放行 / 2 需授权 / 3 禁止。只判定，不执行，也不写记录。
   */
  cmdGate(p: Parsed): number {
    const inline = CommandArgs.of().flagString(p, "text") ?? "";
    const reqFile = CommandArgs.of().flagString(p, "req") ?? "";
    const text = inline || (reqFile ? readFileSync(reqFile, "utf8") : "");
    if (!text) OutputUtils.die("用法：capitalist gate --text <命令> 或 --req <请求文件>");
    const root = PathsModel.of().findRoot(CommandArgs.of().flagString(p, "root"));
    const spec = PolicyArg.of().policyArgOf(p) ?? "minimal";
    const policy = root ? CommandContext.of().loadOrDie(root).policy : PolicyModel.of().loadPolicy(spec, HostPaths.of().skillDirs());
    if (!policy) OutputUtils.die(`未找到守卫：${spec}。`);

    const mode = root ? TaskStateModel.of().resolveMode(root, policy) : "default";
    const gate = PolicyGateRules.of().evaluate(policy, text);
    const act = LocalGuardRules.of().detectAction(text);
    gate.rule_decision = gate.decision;
    gate.mode = mode;
    gate.tightened = false;

    // 删除类红线带 defer：仅用于标识删除动作，实际判定交由更具体的路径检查先行完成。
    // 静态动作解析也作为入口，避免换行或内联脚本导致红线正则未命中时跳过删除检查。
    if (act === "delete" || gate.hits.some((h) => h.defer === "local_delete")) {
      const blocked = PrecheckCommand.of().localDeleteBlocked({p, policy, root, text, mode});
      if (blocked !== null) return blocked;
    }

    // 与 hook 同一规则：技能目录内的读取不算越界，预检不能比实际拦截更严。
    const extra = root ? PrecheckCommand.of().skillExtraOf(root) : {};
    const local = root ? LocalGuardRules.of().localCheck(policy, root, LocalGuardRules.of().extractLocalPaths(text, root), act, extra) : null;
    const localDecision = local ? LocalGuardRules.of().tightenLocal(mode, local.decision, act, PermissionRules.of().decide) : null;

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(`${JSON.stringify({
        decision: gate.decision,
        mode,
        local: localDecision,
        hits: gate.hits
      }, null, 2)}\n`);
    } else {
      OutputUtils.write(
        `红线预检：${gate.decision}${localDecision && localDecision !== "allow" ? ` | 本机边界：${localDecision}` : ""}\n`,
      );
      for (const h of gate.hits) OutputUtils.write(`  [${h.level}] ${h.id} ${h.label}\n         命中：…${h.snippet}…\n`);
    }

    if (localDecision === "deny") return 3;
    if (localDecision === "justify") return 2;
    if (gate.decision === "BLOCK") return 3;
    if (gate.decision === "NEED_USER") return 2;
    return 0;
  }

  /**
   * 删除范围越出任务根时拦下，返回 3；放行时返回 null。
   *
   * 删除类红线只标记删除动作，真正的边界判定由路径检查完成：路径检查比红线更具体。
   */
  private localDeleteBlocked(input: {
    p: Parsed;
    policy: Policy;
    root: string | null;
    text: string;
    mode: string;
  }): number | null {
    const {p, policy, root, text, mode} = input;
    const del = LocalGuardRules.of().localDeleteCheck(policy, root, text);
    if (del.decision !== "deny") return null;
    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(`${JSON.stringify({
        decision: "BLOCK",
        reason: "local_delete",
        mode,
        hits: del.hits
      }, null, 2)}\n`);
      return 3;
    }
    OutputUtils.write("本机边界拦截：删除范围须限于任务根以内。\n");
    for (const h of del.hits) OutputUtils.write(`  ${h.path}\n    ${h.why}\n`);
    OutputUtils.write("\n只删除任务根以内的路径；如需修改任务根以外的路径，请先征得用户同意。\n");
    return 3;
  }

  /**
   * 只读白名单的技能根，规则与 hook（agent/dispatch）一致。
   */
  private skillExtraOf(root: string): { skillRoots: string[]; skillCacheRoots: string[] } {
    const r = SkillsService.of().skillAllowRoots(root);
    return {skillRoots: r.skills, skillCacheRoots: r.cache};
  }

  /**
   * 本机边界预检。
   *
   * 只判一条路径，不执行。返回码：0 放行 / 2 需说明理由或被拒。
   */
  cmdLocalCheck(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const {policy} = CommandContext.of().loadOrDie(root);
    const one = CommandArgs.of().flagString(p, "path") ?? "";
    if (!one) OutputUtils.die("用法：capitalist local-check --path <路径> [--action read|write|delete]");

    const action = (CommandArgs.of().flagString(p, "action") ?? "read") as "read" | "write" | "delete";
    const mode = TaskStateModel.of().resolveMode(root, policy);
    const res = LocalGuardRules.of().localCheck(policy, root, [one], action, PrecheckCommand.of().skillExtraOf(root));
    const decided = LocalGuardRules.of().tightenLocal(mode, res.decision, action, PermissionRules.of().decide);

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(`${JSON.stringify({
        decision: decided,
        mode,
        rule_decision: res.decision,
        hits: res.hits
      }, null, 2)}\n`);
    } else {
      for (const h of res.hits) OutputUtils.write(`${h.path}：${h.why}\n`);
      if (decided !== res.decision) OutputUtils.write(`（权限模式 ${mode} 将原判定 ${res.decision} 收紧为 ${decided}）\n`);
    }
    return decided === "deny" || decided === "justify" ? 2 : 0;
  }

  // 理由里不该出现凭据内容：理由会写入记录，也会被监工读取。
  private looksLikeSecret(text: string): boolean {
    return SECRET_RX.test(text);
  }

  // 逗号、顿号、换行分隔的多个路径。路径内部的空格不切分。
  private splitPaths(raw: string): string[] {
    return raw
      .split(/[,，、\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // 申请类型的展示文案。脚本审核、搜索与越界、删除同一队列，列表需能区分，否则无法按编号提交理由。
  private kindLabel(kind: string): string {
    if (kind === GUARD_KIND.delete) return "删除";
    if (kind === GUARD_KIND.script) return "脚本";
    if (kind === GUARD_KIND.search) return "搜索";
    return "越界";
  }

  /**
   * 提交越界或删除申请的理由。
   *
   * 理由与路径写入申请记录，由监工裁决。本命令不产生批准记录：批准由监工或用户给出，
   * 且只对一次动作有效。
   */
  cmdJustify(p: Parsed): number {
    const [pathArg, reason] = p.positional;
    if (!pathArg || !reason) {
      OutputUtils.die('用法：capitalist justify "<路径>[,<路径>]" "<为什么必须做这次操作>" [--id <编号>]');
    }
    const root = CommandContext.of().rootOrDie(p);

    if (PrecheckCommand.of().looksLikeSecret(reason) || PrecheckCommand.of().looksLikeSecret(pathArg)) {
      OutputUtils.die(
        "理由里疑似包含凭据内容，已拒绝提交。\n" +
        "只写用途与影响，例如“读取构建配置以确认端口”。不要粘贴密钥、令牌或密码。",
      );
    }

    const paths = PrecheckCommand.of().splitPaths(pathArg);
    const open = GuardRequestsModel.of().openGuardRequests(root);
    const wanted = String(CommandArgs.of().flagString(p, "id") ?? "").trim();
    const hit = wanted
      ? open.find((r) => r.id === wanted)
      : open.find((r) => {
        const have = new Set(r.paths.map((x) => LocalGuardRules.of().normLocal(x)));
        return paths.every((x) => have.has(LocalGuardRules.of().normLocal(x)));
      });

    if (!hit) {
      const list = open
        .slice(-5)
        .map((r) => `  ${r.id}  ${PrecheckCommand.of().kindLabel(r.kind)}  ${r.paths.join("、")}`)
        .join("\n");
      OutputUtils.die(
        "没有匹配的待裁决申请。\n" +
        "先执行原动作，被拦截后按答复里的编号提交：capitalist justify \"<路径>\" \"<理由>\" --id <编号>\n" +
        (list ? `当前待裁决：\n${list}` : "当前没有待裁决申请。"),
      );
    }

    // 合并提交：补充的路径并入同一条申请，便于监工一次查看全部路径。
    const merged = [...new Set([...hit.paths, ...paths])];
    GuardLedgerModel.of().appendReason(root, hit.id, reason, merged);
    OutputUtils.write(
      `已提交申请 ${hit.id}：${merged.join("、")}\n` +
      "等待监工裁决。批准后按原命令重试一次；未批准时不要反复重试。\n",
    );
    return 0;
  }
}

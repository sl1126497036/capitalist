/**
 * 帮助文本：`HELP` 覆盖全部子命令；`COMMAND_HELP` 只列出生效时机特殊的命令（say / direct / takeover /
 *  release / stop-worker / cancel / reload）。
 */

import {PermissionRules} from "../../model/rules/PermissionRules";
import {COMMAND_ALIASES} from "./CommandAliases";

// 版本号的唯一来源在 core：安装流程属适配层，不能为展示而引用本层字符串。
import {VERSION} from "../../model/VersionModel";


interface HelpOpt {
  // 参数写法，如 `--port 7788`。
  f: string;
  // 参数的解释；每条一行，首行有空间时跟在参数后并补齐到说明列。
  d: string[];
}


interface HelpItem {
  // 命令写法（含位置参数，不含选项）。
  cmd: string;
  // 命令整体说明；首行有空间时跟在命令后并补齐到说明列。
  brief: string[];
  // 选项表：每个选项一行，右侧带各自的解释。
  opts?: HelpOpt[];
}


interface HelpGroup {
  title: string;
  items: HelpItem[];
}


const HELP_GROUPS: HelpGroup[] = [
  {
    title: "流程",
    items: [
      {
        cmd: "start <目标>",
        brief: ["创建任务根，未指定守卫时使用 minimal；已有任务根时改为打印 status，不读取新传入的 <目标>。"],
        opts: [
          {f: "--policy <名|路径>", d: ["守卫名或路径"]},
          {f: "--root <目录>", d: ["任务根目录"]},
        ],
      },
      {
        cmd: "init <目标>",
        brief: ["强制新建任务根，已存在时返回错误；与 start 的唯一区别是不续用"],
        opts: [
          {f: "--policy <名|路径>", d: ["守卫名或路径"]},
          {f: "--root <目录>", d: ["任务根目录"]},
        ],
      },
      {
        cmd: "restart <目标>",
        brief: ["更换目标重开：旧 .capitalist 归档为 .capitalist.closed.<时间>，再就地重建"],
        opts: [
          {f: "--policy <名|路径>", d: ["新守卫"]},
          {f: "--root <目录>", d: ["任务根目录"]},
        ],
      },
      {
        cmd: "rebuild-root",
        brief: ["归档旧 .capitalist 为 .capitalist_<月日时分>，按全新默认根重建（清空目标、守卫恢复通用）；失败时自动回滚"],
        opts: [
          {f: "--stamp <8 位>", d: ["归档时间戳，默认取当前时间"]},
          {f: "--root <目录>", d: ["任务根目录"]},
        ],
      },
      {
        cmd: "adopt",
        brief: ["为已有任务根更换守卫（红线、本机边界、判据来源），更换后按新守卫执行。"],
        opts: [{f: "--policy <名|路径>", d: ["新守卫"]}],
      },
      {cmd: 'set-next "<下一步>"', brief: ["更新下一步动作"]},
      {cmd: "scope <k=v ...>", brief: ["就绪标记，写入 .capitalist/scope.json（如 scope assets=1 rules=1）"]},
    ],
  },
  {
    title: "缩写",
    items: Object.entries(COMMAND_ALIASES).map(([short, full]) => ({
      cmd: short,
      brief: [`等价于 capitalist ${full}`],
    })),
  },
  {
    title: "记录",
    items: [
      {cmd: "record <名> <json>", brief: ["向 .capitalist/<名>.jsonl 追加一条业务数据"]},
      {
        cmd: "update <名> <id> <字段> <值>",
        brief: ["修改 jsonl 中指定记录的字段"],
        opts: [{f: "--key id", d: ["查找记录用的键名，默认 id"]}],
      },
      {
        cmd: "ledger <add|list|assert>",
        brief: ["证据记录；confirmed 且证据不全时自动降级"],
        opts: [
          {f: "--claim ...", d: ["主张"]},
          {f: "--verdict confirmed", d: ["结论"]},
          {f: "--baseline ...", d: ["基线"]},
          {f: "--probe ...", d: ["探针"]},
          {f: "--diff ...", d: ["差异"]},
          {f: "--repro ...", d: ["复现"]},
        ],
      },
      {
        cmd: "justify <路径> <理由>",
        brief: ["登记越界理由；有效期内指定路径放行，放行时记入待复核"],
        opts: [{f: "--ttl <秒>", d: ["有效期，默认 300 秒"]}],
      },
    ],
  },
  {
    title: "问答",
    items: [
      {
        cmd: 'ask "<问题>"',
        brief: ["登记待裁决问题；登记后收工闸放行"],
        opts: [{f: "--id X", d: ["问题编号"]}],
      },
      {cmd: "inbox [id]", brief: ["查看待裁决问题"]},
      {cmd: 'answer <id> "<指导>"', brief: ["关闭问题，并将指导写入下一步"]},
      {cmd: 'block <类型> "<受阻原因>"', brief: ["登记阻塞（验证码 / 账号 / 授权），收工闸放行"]},
      {
        cmd: "unblock",
        brief: ["清除阻塞，继续执行"],
        opts: [
          {f: "--type <类型>", d: ["清除指定类型"]},
          {f: "--all", d: ["清除全部"]},
        ],
      },
      {
        cmd: 'notify <类型> "<内容>"',
        brief: ["工作进程上报：progress / stuck / question / blocked / risk 等，写入回报流水（feed 可见）。",
          "用 ask 表示等待裁决，用 block 表示受外部条件限制；notify 只上报，不登记阻塞"],
        opts: [
          {f: "--needs none|decision|intervention", d: ["需要监工裁决或干预时标注"]},
          {f: "--severity info|warn|critical", d: ["省略时按类型推断：progress 为 info，blocked / risk 为 critical"]},
          {f: '--evidence "..."', d: ["可核对的产出物或报错片段"]},
        ],
      },
    ],
  },
  {
    title: "任务池",
    items: [
      {
        cmd: "tasks [backfill|merge]",
        brief: [
          "任务池汇总与清单；未完成 = 总数 - 已验收 - 已关闭。不带子命令时只列清单",
          "状态：待派 -> 进行中 -> 待确认 -> 已验收 / 失败 / 已关闭",
        ],
        opts: [{f: "--json", d: ["输出 JSON"]}],
      },
      {
        cmd: "tasks backfill",
        brief: ["将历史派单投影成任务项，可重复执行；每个派单登记一项，同一分片的重派归并到同一项"],
      },
      {
        cmd: "tasks merge",
        brief: ["归并同义重复项：默认只预览，加 --apply 后执行；归并项转为已关闭，不删除，可追溯"],
        opts: [{f: "--apply", d: ["写入结果"]}],
      },
    ],
  },
  {
    title: "派单树",
    items: [
      {
        cmd: "tree [list]",
        brief: ["输出树结构与节点状态；默认只显示仍有活动节点的树"],
        opts: [{f: "--all", d: ["含已收尾的树"]}],
      },
      {cmd: "tree next", brief: ["下一轮将派出的派单，按调度顺序排列"]},
      {
        cmd: "tree rebuild",
        brief: ["存量重建：同一事项的多条记录归并，按已有 after/parent 连边"],
        opts: [{f: "--apply", d: ["写入结果；默认只输出计划"]}],
      },
      {
        cmd: "tree restructure",
        brief: ["冻结全部进程、核对并更正状态、合并多棵树、核对后放行；记录写入 ledger/restructure.jsonl"],
        opts: [
          {f: "--apply", d: ["执行完整的冻结到放行；默认只输出计划"]},
          {f: "--plan <文件>", d: ["重构计划 JSON：complete / supersede / rehang / group / mergeRootsUnder"]},
          {f: "--reason X", d: ["本次重构的原因，写入记录"]},
        ],
      },
      {
        cmd: "tree group ls",
        brief: ["查看分组：成员、完成数、是否断链"],
      },
      {
        cmd: "tree group new <标题> <派单...>",
        brief: ["将多条并行派单归入一组：组内并行，整组完成后才放行挂在组上的派单"],
      },
      {
        cmd: "tree group add|rm <#G> <派单...>",
        brief: ["增补或移出成员；成员必须共享同一个父节点"],
      },
      {
        cmd: "tree group attach <#G> <父|none>",
        brief: ["整组改挂：批量修改成员父节点，none 表示摘出为根"],
        opts: [{f: "--reason X", d: ["改挂理由"]}],
      },
      {
        cmd: "tree group cancel <#G>",
        brief: ["取消：挂在组上的派单按已收尾放行"],
      },
      {
        cmd: "tree move <派单...> --under <父|#G|none>",
        brief: ["单点改挂父节点：适用于已有树的结构调整，不影响整组；none 表示摘出为根"],
        opts: [{f: "--reason X", d: ["改挂理由"]}],
      },
    ],
  },
  {
    title: "复核",
    items: [
      {cmd: "review [list]", brief: ["待复核项（越界但放行的动作）"]},
      {cmd: "review resolve <序号|片段>", brief: ["消解待复核项"]},
      {
        cmd: "correct",
        brief: ["标记违规已改正；存在未消解项时，收工闸按第三次违规拦截"],
        opts: [
          {f: "--rule X", d: ["违反的规则"]},
          {f: "--note Y", d: ["改正说明"]},
        ],
      },
    ],
  },
  {
    title: "会话",
    items: [
      {cmd: "sessions", brief: ["会话记录：hook 登记的会话、role 与退役状态；lane 摘要见 history"]},
      {
        cmd: "history [<lane>] [--gen <n>]",
        brief: ["列出会话历史摘要，或查看某一代详情"],
        opts: [
          {f: "--json", d: ["输出与看板接口同构的 JSON"]},
          {f: "--limit N", d: ["最多显示行数，默认 20，上限 200"]},
          {f: "--since 7d", d: ["按摘要时间过滤：7d / 24h / ISO 时间"]},
          {f: "--include-archived", d: ["含已归档 lane 的索引行"]},
        ],
      },
      {
        cmd: 'history search "<关键词>"',
        brief: ["在摘要条目与首句中检索，命中段名标在行尾"],
        opts: [{f: "--lane <lane>", d: ["限定一条 lane"]}],
      },
      {
        cmd: "history --rebuild <lane> --gen <n>",
        brief: ["重算一代摘要（rev + 1）"],
        opts: [{f: "--rebuild-all", d: ["删除摘要后重新扫描生成"]}],
      },
      {
        cmd: "retire [<id>]",
        brief: ["退役会话"],
        opts: [{f: "--note 说明", d: ["退役原因"]}],
      },
    ],
  },
  {
    title: "监工进程",
    items: [
      {
        cmd: "supervise <目标>",
        brief: [
          "创建任务根并常驻：派单、验收、回收重派。队列无待办时转入待命。",
          "在终端前台运行，随终端存活；关闭终端后监工下线。",
          "沙箱化的宿主会话不能在会话内启动；其他宿主可直接启动。",
          "启动等同一次暂停调度：未完成的派单全部显示暂停中，暂停期间新派入的派单",
          "同样以暂停状态入列、等待恢复。在看板点击“恢复调度”后按原状态继续，也可用 capitalist resume。",
          "监工按任务树派单：树上的节点均交付后转入待命，不自造任务。",
          "派单入口：看板；追加要求请使用 capitalist say。",
          "看板默认随监工启动（127.0.0.1:7788，端口占用时顺延），启动时输出地址。",
          "令牌默认不下发，工作进程与对话通道使用宿主 CLI 登录态；",
          "置 CAPITALIST_TOKEN_INJECT=1 时读取一次宿主登录态并注入子进程，",
          "宿主弹出一次确认，选择“本次会话内始终允许”后覆盖监工与全部",
          "工作进程；未授权时启动日志输出“未下发宿主令牌”。",
        ],
        opts: [
          {f: "--workers N", d: ["并行度上限，默认 3"]},
          {f: "--tick <秒>", d: ["调度轮询间隔，默认 5 秒"]},
          {
            f: "--agent <id>",
            d: ["监工所在宿主；", "未声明时按环境特征判定，工作进程宿主跟随监工宿主"],
          },
          {f: "--worker-model <模型>", d: ["工作进程使用的模型"]},
          {
            f: "--effort <档>",
            d: ["推理强度，默认 high；只改思考深度，不改模型；", "非法值按 high 处理，并在启动时输出说明"],
          },
          {
            f: "--capitalist-model <模型>",
            d: ["监工对话层模型（看板对话 / 申报判定 / 派单前检查），", "默认沿用宿主配置；选择结果写入监工状态，看板指标条可见"],
          },
          {
            f: "--capitalist-context <上限>",
            d: ["监工对话上下文上限，默认 1m；", "面板显示与超限重载取配置上限与模型实际上限中的较小值"],
          },
          {f: '--worker-cmd "<模板含 {prompt}>"', d: ["自定义工作进程启动命令模板"]},
          {f: "--worker-timeout <秒>", d: ["工作进程超时"]},
          {f: "--worker-visible", d: ["为每个工作进程打开独立控制台窗口"]},
          {
            f: "--stuck-sec <秒>",
            d: ["卡点观察窗口，默认 300（环境变量 CAPITALIST_STUCK_SEC）；", "心跳与日志均超过窗口时长未更新时判为卡点，任一在窗口内更新即视为存活"],
          },
          {f: "--no-spawn", d: ["只写派单，由另一个会话执行 capitalist next 领取"]},
          {f: "--no-board", d: ["不启动看板"]},
          {f: "--secure", d: ["校验访问 key；默认不校验，地址不带 key"]},
          {f: "--board-quiet-ms N", d: ["看板合并窗口，默认 8000ms（CAPITALIST_BOARD_RELOAD_QUIET_MS）"]},
          {f: "--board-min-gap-ms N", d: ["看板最小间隔，默认 60000ms（CAPITALIST_BOARD_RELOAD_MIN_GAP_MS）"]},
          {f: "--force", d: ["接管并清除熔断"]},
          {
            f: "--verbose",
            d: ["打印启动参数、守护进程、守卫热加载等运行细节（环境变量 CAPITALIST_VERBOSE=1）；", "默认只输出看板地址、运行状态与错误"],
          },
        ],
      },
      {cmd: "supervise-stop", brief: ["请求监工退出"]},
      {cmd: "auth", brief: ["已移除；认证使用宿主自身登录态"]},
      {
        cmd: "auth-check",
        brief: ["检查宿主能否正常调用模型；可用时退出码 0，其余 1"],
        opts: [
          {f: "--agent <id>", d: ["指定宿主；默认取任务的工作进程宿主"]},
          {f: "--no-probe", d: ["跳过探测，只报告令牌来源"]},
          {f: "--json", d: ["输出 JSON"]},
        ],
      },
      {
        cmd: 'pause ["<原因>"]',
        brief: ["暂停调度：不再启动新的工作进程，运行中的进程停止，", "未结派单显示暂停中；建派单、回复与任务树照常"]
      },
      {
        cmd: "resume",
        brief: ["恢复调度：清除暂停标记，未结派单按原状态继续。", "进程未退出的派单保留暂停，先中断再恢复"],
        opts: [
          {
            f: "--user",
            d: ["表示用户已明确要求；非交互终端（宿主会话代执行）默认拒绝。", "看板“恢复调度”按钮不经过本命令"],
          },
        ],
      },
      {
        cmd: "next",
        brief: ["领取一个派单（外部会话作为工作进程时使用）"],
        opts: [{f: "--session <名>", d: ["会话名"]}],
      },
      {
        cmd: "wake [<派单id|分片>]",
        brief: ["单个恢复：只解除指定派单的暂停，不解除全局暂停。", "用于恢复指定派单，包括因进程未退出而保持暂停的派单"],
        opts: [{f: "--user", d: ["唤醒属用户动作：非交互终端默认拒绝，须加 --user"]}],
      },
      {
        cmd: "workers",
        brief: ["各工作进程的 pid / 宿主 / 派单 / 状态"],
        opts: [{f: "--json", d: ["输出 JSON"]}],
      },
      {
        cmd: "workers <进程号>",
        brief: ["单个进程的详情与最近 15 条动作（文本输出）"],
      },
      {
        cmd: "reload",
        brief: [
          "上下文重载：写入进度快照 -> 压缩心跳、调度轮次与已完成明细 ->",
          "切换对话会话 -> 写出恢复计划。已做但未验证的条目由监工下一轮调度",
          "派出复验单；已完成且证据齐全的条目不重派。",
        ],
        opts: [
          {f: "--status", d: ["输出状态"]},
          {f: "--hold <秒>", d: ["延长看板“监工重载中”的显示时间"]},
          {f: "--json", d: ["输出 JSON"]},
        ],
      },
      {
        cmd: "report <派单id>",
        brief: ["工作进程上报，由工作进程内部调用；", "结束状态 done|failed 可直接跟在派单 id 后"],
        opts: [
          {f: "--status done|failed", d: ["结束状态"]},
          {f: '--note "..."', d: ["结束说明"]},
          {f: '--evidence "..."', d: ["可核对的产出物位置与核对结果"]},
          {
            f: '--outcome "<编号>=<结论>;…"',
            d: [
              "为派单正文中的每条用户插话给出结论，编号取正文里的",
              "[方括号]；结论取 done / not_mine / blocked，not_mine 注明",
              "归属派单，blocked 注明阻塞原因，可在结论后用冒号补充说明。",
              "未给出结论的条目阻止结束，并输出可复制的命令行。",
            ],
          },
        ],
      },
    ],
  },
  {
    title: "指令与中断",
    items: [
      {
        cmd: 'say "<文本>"',
        brief: ["给派单追加一条消息，写入 .capitalist/ledger/direct.jsonl。", "尚未启动的派单在启动时并入原派单；运行中的派单由 hook 在", "下一次工具调用前送达，不中断进程，送达后标记已用。", "旧名 direct 仍可用，行为相同"],
        opts: [
          {f: "--target <派单id>", d: ["绑定到指定派单或同派生链的重派单"]},
          {f: "--lineage <派生链>", d: ["按派生链定位派单"]},
          {f: "--shard <分片>", d: ["只对目标分片的派单生效"]},
          {f: "--thread <会话>", d: ["用于界面回显归属，不改变生效范围"]},
          {f: "--skills <名单>", d: ["随消息携带的技能名，逗号分隔；", "气泡按所选名单出标签"]},
        ],
      },
      {
        cmd: "takeover [<分片>]",
        brief: ["接管指定分片（省略分片时为整个任务根）：监工暂停分片的", "自动重派与自动验收，直到 release"],
        opts: [{f: '--reason "<原因>"', d: ["接管原因，写入 .capitalist/takeover.json"]}],
      },
      {cmd: "release [<分片>]", brief: ["交还被接管的分片，恢复监工自动重派与自动验收"]},
      {
        cmd: "stop-worker <worker-id>",
        brief: ["中断指定工作进程：终止进程，并将派单置为已取消（操作者：用户）。",
          "不带 --requeue 即为“中断并取消”；--requeue 退回待派、随后重新启动"],
      },
      {
        cmd: "cancel <派单id|worker-id|分片>",
        brief: ["取消：运行中与排队中的派单均可取消，状态置为终态 canceled", "并写操作者；监工不再重新派单"],
        opts: [{f: '--reason "<原因>"', d: ["取消原因"]}],
      },
      {
        cmd: "promote <派单id|worker-id|分片>",
        brief: ["手动插队：将排队中的派单提至队首，下一次分配并发名额时最先启动", "（有并发名额空闲时立即启动；不越过并行度与暂停状态，不新建派单）"],
      },
    ],
  },
  {
    title: "文件锁",
    items: [
      {cmd: "lock status [<路径>]", brief: ["输出锁的持有者、持有时长与排队项；省略路径时列出全部"]},
      {
        cmd: "lock release <路径>",
        brief: ["释放指定锁"],
        opts: [{f: "--force", d: ["不校验持有者"]}],
      },
      {cmd: "lock reap", brief: ["回收持有者进程已退出且心跳超时的锁；监工每轮调度自动执行"]},
    ],
  },
  {
    title: "看板",
    items: [
      {
        cmd: "board",
        brief: ["实时看板：工作进程状态、派单与回报流水，页面按间隔轮询状态"],
        opts: [
          {f: "--port 7788", d: ["监听端口，默认 7788"]},
          {f: "--host <地址>", d: ["监听地址，默认 127.0.0.1"]},
          {f: "--secure", d: ["校验访问 key；默认不校验"]},
          {f: "--json", d: ["输出单次快照"]},
        ],
      },
      {
        cmd: "feed",
        brief: ["回报流水（工作进程上报、判定失败、重派）最近 N 条"],
        opts: [
          {f: "--limit N", d: ["条数"]},
          {f: "--json", d: ["输出 JSON"]},
        ],
      },
    ],
  },
  {
    title: "查看",
    items: [
      {
        cmd: "status",
        brief: ["任务树进度 / 门槛 / 权限模式"],
        opts: [{f: "--json", d: ["输出 JSON"]}],
      },
      {
        cmd: "migrate",
        brief: ["将上一版的落盘数据改为当前命名；监工启动时也会自动执行"],
        opts: [{f: "--check", d: ["只报告将要修改的内容，不写入文件"]}],
      },
      {cmd: "brief", brief: ["极短状态（hook 注入用）"]},
      {
        cmd: "mode [模式]",
        brief: [`查看或切换权限模式：${PermissionRules.of().modeNames().join(" | ")}`],
        opts: [{f: "--json", d: ["输出 JSON"]}],
      },
    ],
  },
  {
    title: "预检与安装",
    items: [
      {
        cmd: "gate",
        brief: ["红线预检，不执行命令；判定已含本机边界，无需再运行 local-check"],
        opts: [
          {f: "--text <命令>", d: ["预检单条命令"]},
          {f: "--req <文件>", d: ["预检请求体文件"]},
          {f: "--json", d: ["输出 JSON"]},
        ],
      },
      {
        cmd: "local-check",
        brief: ["本机边界预检"],
        opts: [
          {f: "--path <路径>", d: ["目标路径"]},
          {f: "--action read|write|delete", d: ["预检动作"]},
          {f: "--json", d: ["输出 JSON"]},
        ],
      },
      {
        cmd: "hosts",
        brief: ["列出全部宿主的 id / 别名 / 能力"],
        opts: [{f: "--json", d: ["输出 JSON"]}],
      },
      {
        cmd: "install",
        brief: [
          "安装 hook 与手册。必须指定宿主；交互终端下省略 --agent / --all",
          "时进入选择菜单。hook 写入当前项目 <配置目录>/settings.local.json，",
          "手册写入用户目录；换项目时在对应项目目录再执行一次",
        ],
        opts: [
          {f: "--agent <宿主...>", d: ["指定宿主，取值见 capitalist hosts 输出"]},
          {f: "--all", d: ["安装到全部已检测宿主"]},
          {f: "--yes", d: ["跳过交互确认"]},
          {f: "--dry-run", d: ["只展示计划，不写入"]},
          {f: "--verbose", d: ["输出细节"]},
          {f: "-cn / -en", d: ["菜单与结果用中文 / 英文；省略时依次取 CAPITALIST_LANG、系统语言"]},
        ],
      },
      {
        cmd: "uninstall",
        brief: ["卸载 hook 与手册，保留任务数据；省略 --agent 时进入选择菜单"],
        opts: [
          {f: "--agent <宿主...>", d: ["指定宿主"]},
          {f: "--all", d: ["卸载全部已检测宿主"]},
          {f: "--keep-skill", d: ["保留用户目录手册"]},
          {f: "--verbose", d: ["输出细节"]},
          {f: "-cn / -en", d: ["菜单与结果用中文 / 英文；省略时依次取 CAPITALIST_LANG、系统语言"]},
        ],
      },
      {
        cmd: "check-update",
        brief: ["与 npm 上的版本比对；结论缓存 24 小时"],
        opts: [{f: "--force", d: ["重新联网"]}],
      },
    ],
  },
];


// 命令与参数所在的左列最大显示宽度；超过则说明整体换行到说明列。
const SIG_MAX = 35;


// 命令行与参数行右侧的说明固定从显示列起，命令区与说明区界限分明。
const DESC_COL = 38;

const CONT_PAD = " ".repeat(DESC_COL - 1);


/**
 * 单命令帮助。
 *
 * 条目说明生效时机：尚未启动的派单并入原派单，运行中的派单由 hook 送达；中断会触发重派。
 */
export const COMMAND_HELP: Record<string, string> = {
  history: `capitalist history [<lane>] [--gen <n>] [--json] [--limit 20]
  · 不带参数：每个 lane 列出最新一代，一行一条
  · --gen <n>：分六段输出指定代的摘要，末尾给出原文在 .capitalist/ledger/events.jsonl 的时间窗
  · history search "<关键词>"：大小写不敏感，命中段名标在行尾
  · --include-archived：将已归档 lane 的索引行一并列出
  · --rebuild <lane> --gen <n> / --rebuild-all：重算摘要，仅监工或人工可执行
  · 摘要仅由 capitalist 的记录生成，不读宿主会话正文；不改变会话续接与调度结果`,
  migrate: `capitalist migrate [--check]
将上一版的落盘数据改为当前命名。监工启动时自动执行，本命令用于在不启动监工的情况下完成迁移。
  - state.json：contract / contract_path / contract_fallback 改为 policy 系，并清除已废弃的阶段字段
  - supervisor.json：contract 改为 policy
  - config/contract-prev.json、reload/contract-seen.json：改名为 policy-prev.json、policy-seen.json
  - reload/snapshot.json：contract_freshness 改为 policy_freshness
  - ledger/events.jsonl：contract_* 事件名改为 policy_*（逐条精确映射）
  - 自动纳管配置：rules[].contract 改为 policy
  - state.policy_path 指向的 <名>.contract.json：改名为 <名>.policy.json
  - 改写前将原文件备份到 .capitalist/archive/migrate-<时间>/；幂等，没有旧数据时立即返回
  - --check 只报告将要修改的内容，不写入文件，也不创建备份`,
  say: `capitalist say "<文本>" [--target <派单id>] [--lineage <派生链>] [--shard <分片>] [--thread <会话>]
给派单追加一条消息。
  - 写入 .capitalist/ledger/direct.jsonl，字段 at / text / target / lineage / shard / thread / consumed
  - 尚未启动的派单：监工派单时读取未消费消息拼入 action，追加内容并入原派单，消费后标记 consumed
  - 运行中的派单：hook 在工作进程下一次工具调用前将消息随拒绝理由送达模型，不中断进程；
    送达后标记已用（consumed_via=hook），不重复注入
  - 记录 consumed_by / consumed_at / consumed_via，标明接收派单与送达方式，
    记录另有 direct_inject（登记）与 direct_deliver（送达）事件
  - --target 将消息绑定到指定派单或同派生链重派单；绑定到工作进程时不转发给其他派单
  - 不带定位参数时对下一次任意派单生效；带 --shard 时只对目标分片的派单生效
  - --thread 用于界面回显归属，不改变生效范围`,
  direct: `capitalist direct "<文本>"（旧名，等价于 capitalist say）
与 capitalist say 等价：同一实现、同一文件、同一生效时机，参数一致。
  - 参数与生效时机见 capitalist say --help`,
  takeover: `capitalist takeover [<分片>] [--reason "<原因>"]
接管指定分片。省略分片时为整个任务根。
  - 写入 .capitalist/takeover.json，记 root / shard / at / reason / active
  - 生效时机：监工不再自动重派分片，也不再自动验收分片
  - 不终止运行中的进程；中断进程使用 capitalist stop-worker
  - 交还：capitalist release [<分片>]`,
  release: `capitalist release [<分片>]
交还被接管的分片。省略分片时交还全部接管项。
  - 将 .capitalist/takeover.json 里对应条目的 active 置为 false，并记录 released_at
  - 生效时机：监工恢复分片的自动重派与自动验收`,
  "stop-worker": `capitalist stop-worker <worker-id> [--requeue]
中断指定工作进程，中断按用户取消处理。
  - 结束进程（SIGTERM），派单状态置为 canceled，操作者记 user
  - 不加 --requeue 时监工不再重派；--requeue 退回待派，随后在同一会话继续执行
  - worker-id 由 capitalist workers 输出`,
  cancel: `capitalist cancel <派单id|worker-id|分片> [--reason "原因"]（close 是旧名）
取消：运行中与排队中的派单均可取消，关闭 / 中断 / 结束 / 作废 / 撤回均是取消。
  - 派单状态置为终态 canceled，写 done_at / by / note
  - 存在运行中的进程时，先写 canceled 再发送 SIGTERM；顺序颠倒会让进程退出回调
    按失败处理并触发重派
  - 写 dispatch_canceled 事件到 .capitalist/ledger/events.jsonl（含原状态、是否发送过 SIGTERM、操作者）
  - 用户取消优先级最高：监工不再自动重派，只有用户明确要求重派时才重开
  - 目标写法：派单 id（D-…）、worker id（W-…）、分片名或 shard:xxx（排队行）`,
  reload: `capitalist reload [--status] [--hold <秒>] [--json]
监工上下文重载：从事件记录提取进度，切换会话后继续执行。
  - 写入 .capitalist/reload/snapshot.json（+ history/ 副本）：任务树进度、已达标的验收项、
    各分片的最后状态与未完成条目、用户未处理的插话、未裁决提问、重派计数
  - 压缩成 .capitalist/reload/context.md：移除心跳 / 重复调度轮次 / 已完成条目详情 / 一次性调试输出；
    保留需求原文、未完成项、决策结论、待复验清单
  - 切换监工对话会话，原会话中的工具输出不再读取
  - 写 .capitalist/reload/resume.json：done_verified 不重派；done_unverified（已做但未验证）
    由监工派出 source=reverify 的复验单，不按完成处理
  - 重载期间看板监工面板显示“监工重载中”，结束后隐藏（.capitalist/reload/active.json）
  - 生效时机：复验单随后由监工补出；完成判定不受影响`,
};

export class HelpText {
  private static instance: HelpText | null = null;

  static of(): HelpText {
    return (HelpText.instance ??= new HelpText());
  }

  // 全角字符按 2 列计的终端显示宽度，用于计算说明列对齐。
  private dispWidth(s: string): number {
    let w = 0;
    for (const ch of s) w += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    return w;
  }

  // 渲染单个命令条目：命令行 + 各参数行，说明统一落在说明列。
  renderItem(item: HelpItem): string[] {
    const out: string[] = [];
    const put = (left: string, d: string[]) => {
      out.push(d.length > 0 && HelpText.of().dispWidth(left) <= SIG_MAX ? left + " ".repeat(DESC_COL - 1 - HelpText.of().dispWidth(left)) + d[0] : left);
      for (const line of d.length > 0 && HelpText.of().dispWidth(left) <= SIG_MAX ? d.slice(1) : d) out.push(CONT_PAD + line);
    };
    put(`  ${item.cmd}`, item.brief);
    for (const opt of item.opts ?? []) put(`   ${opt.f}`, opt.d);
    return out.map((l) => l.trimEnd());
  }
}


// 总帮助文本。`capitalist --help` 与无参数时打印全文；末尾带换行，终端不留半行。
export const HELP =
  [
    `capitalist ${VERSION} 长流程任务监工`,
    "",
    "用法：capitalist <命令> [选项]",
    ...HELP_GROUPS.flatMap((g) => ["", g.title, ...g.items.flatMap(HelpText.of().renderItem)]),
    "",
    ...HelpText.of().renderItem({cmd: "--version", brief: ["输出版本号；缓存中有新版本结论时附一行提示"]}),
  ].join("\n") + "\n";

export {VERSION};

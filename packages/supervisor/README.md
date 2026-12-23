<div align="center">

# Capitalist

[![Node 18.17+](https://img.shields.io/badge/node-18.17%2B-blue.svg)](https://nodejs.org/)
[![npm](https://img.shields.io/npm/v/capitalist.svg)](https://www.npmjs.com/package/capitalist)

[English](README.en.md)
</div>

这是一个 AI 自动化任务调度插件：可进行长任务流自动化拆解，多任务调配，同类任务分片并发。任务下达后将自动生成任务树，每个任务上下文独立，由监工进程统一调度，调度时会单独维护一份上下文和记忆。设计与测试、复核由人工完成，编码由
DeepSeek 实现。

## 工作内容

`capitalist` 是一个跨 Agent 的 AI 插件，用于自动化 AI 进程调度并帮助用户完成任务验收。

| Agent 痛点   | 本插件方案                                                                                                     |
|--------------|----------------------------------------------------------------------------------------------------------------|
| 长任务中断   | “监工”扮演用户角色，对长任务实施拆解，自主决策，对任务进行放行、拦截、报告验收。                               |
| 长上下文污染 | 每个工作进程各自独立、会话与上下文，互不共享。                                                                 |
| 并行冲突     | 对并行文件操作加锁；同一任务的分片各自对应一个工作进程，改动范围按分片隔离。                                   |
| 反复输入指令 | 宿主 hook 在提交输入时注入在途派单、未达项与下一步动作。“监工”根据工作内容自动生成并优化提示词，无需用户介入。 |

## 安装

npm 命令：

```bash
npm i -g capitalist
capitalist install --agent <宿主>   # 选择要接入的宿主，写入 hook 与监工手册
```

`--agent` 取值见“宿主支持”表。安装项按所选宿主写入，未指定时不写入；交互终端下可省略，安装器会给出选择菜单。

`npm i -g` 之后须执行一次 `capitalist install`：hook 与手册才会写入，未执行时宿主不会加载本插件。

环境要求：Node.js ≥ 18.17；macOS / Windows；工作进程宿主需提供非交互入口（`claude -p`、`codebuddy -p`）。

### WorkBuddy 中的注意事项

- WorkBuddy存在沙箱环境，只能手动从终端执行命令启动，否则会出现“对话通道不可用”问题。
- 终端启动后仍可通过 WorkBuddy 向监工发送指令，监工也可从 WorkBuddy 识别可调用的模型和技能。

## 在宿主中快捷使用

对已安装本插件的宿主下达指令（建议手动选择`capitalist`skill后执行）：

- 帮我启动一下监工进程然后待命。
- 帮我启动一个监工进程，并完成计费服务重构。
- 给监工加派一个登录页联调任务。
- 给这个项目开一个监工，并按“xxx”skill 的流程创建任务树。

宿主执行 `capitalist supervise`，在当前目录创建任务根并拉起常驻监工；“加派”类需求由 `capitalist say` 追加到派单，未开工的并入原派单，执行中的由
hook 在下次工具调用前送达。触发词见 `skill/SKILL.md` 的 description。

在宿主中引用第三方skill时，监工可以按skill流程自动生成守卫与任务树。也可以按工作内容拆分skill要点，并附上完整skill技能地址供工作进程自取。

推荐使用监工面板进行任务监管和调度。启动日志会输出看板地址，形如 `http://127.0.0.1:7788/`，也可以通过`capitalist status` 的
`board_url` 查看面板地址。面板可恢复派单、查看任务树，可与在途工作进程交互、写入新指令、裁决提问。访问 key
缺省时不做校验，但是可能存在内网安全问题；以 `--secure` 启动时将输出带 `?key=` 地址，key 每次启动变更。

## 安全策略

单独提供本地安全策略，便于在宿主沙箱外运行。

### 1. 看板安全

监工看板提供了本地文件夹访问，局域网内可能造成文件泄露，可以通过--secure指定访问key。

### 2. 文件安全

1、敏感路径，密钥凭证类访问默认拒绝；
2、通配符、无参删除默认拒绝；
3、工作空间内的操作或者白名单内的只读操作默认放行；
4、工作空间外的其余操作转监工决策，监工将根据影响面进行裁决。

## 使用场景

任务可在宿主中直接下发，也可通过监工面板下发。

### 1. 文学创作

在文学创作中，将时代背景，故事大纲，人物关系，各章详细内容分别交由不同进程完成，由监工按要求验收和推进。

### 2. 编码任务：前后端并行

编码任务中，监工可按项目需求让前后端独立推进，待前后端编码完成后，再创建联调和自动化测试进程。

把前端与后端拆成两张并行的派单，各自拉起一个工作进程；联调与自动化测试按任务树父子节点关系创建，前置任务交付后自动放行。

### 3. 网络安全任务：批量下发与分域拆分

网络安全任务中，可结合 skill 一次性下发多个网站的漏洞挖掘工作，由监工按 skill 要求执行红线监督与结果验收；也可按单个网站分工，在资产采集完成后按子域下发给多个进程。
多站点可按站点并行，单站点可按子域拆成后续节点，也可一次性下发多个src挖掘指令。

## 详细介绍

### 进程模型

| 角色      | 启动方式                                     | 职责                                                               |
|-----------|----------------------------------------------|--------------------------------------------------------------------|
| 监工进程  | `capitalist supervise`，常驻                 | 创建任务根、选定守卫、派单、验收、回收重派                         |
| 工作进程  | 独立宿主进程（`claude -p` / `codebuddy -p`） | 执行派单任务，各自持有 pid、会话与上下文，任务完成后将上报监工验收 |
| 宿主 hook | 宿主在会话生命周期点调用                     | 注入状态、按守卫红线与本机边界判定命令                             |

`capitalist` 提供三个可执行文件：主命令 `capitalist`、短名 `cap`、hook 入口 `capitalist-hook`。`capitalist board` 在
`127.0.0.1:7788` 提供本地看板（端口占用时顺延，仅本机可访问）。

### 一次任务的流程

1. 在项目目录执行 `capitalist supervise "<目标>" --policy minimal`。命令创建 `.capitalist/`，写入 `runtime/state.json`
   与 `inbox/`，启动常驻监工与本地看板。
2. 在看板点“恢复派单”或下发新任务。监工按任务树写入派单，每张派单拉起一个独立工作进程。
3. 工作进程会话中，宿主在提交输入时调用 hook，注入在途派单、未达项与下一步动作；在工具调用前按守卫红线与本机边界判定命令，命中
   `BLOCK` 时拒绝执行。
4. 工作进程使用 `capitalist record` 写验收凭据、用 `capitalist report` 结单。监工按本单的验收判据验收；未达标时重派，达标则按任务树放行下一张单。
5. 会话结束或进程退出后状态仍在磁盘。重新执行 `capitalist supervise` 续用同一任务根；`capitalist reload`
   生成快照与恢复计划，下一派单补出复验单。

### 任务树

任务树：监工可以按用户指令拆解任务，构建任务树，并行切片任务将被划分Group，如果后续任务依赖前序Group，则当前序Group全部执行完成后才会放行。
任务树中无法成功的任务可以被移除或重派，防止堵塞，下图是一个简单的文案整理任务树：
![work-tree.png](work_tree.png)

### 任务根与数据

`capitalist supervise` 在任务目录下创建 `.capitalist/`，主要路径：

| 路径                                            | 内容                                    |
|-------------------------------------------------|-----------------------------------------|
| `.root/`                                        | 任务根标记与全局索引                    |
| `runtime/`                                      | 运行时热状态：`state.json`（目标、守卫、任务树进度、下一步动作）、`supervisor.json`（监工心跳与看板地址）、`pause.json` 等 |
| `inbox/dispatch.jsonl` / `inbox/qa.jsonl`       | 派单队列 / 待裁决问题                   |
| `ledger/`                                       | 追加写入的记录：`events.jsonl`（事件）、`tasks.jsonl`（任务池）、`review.jsonl`（待复核项）、`violations.jsonl`（红线命中）、`justify.jsonl`（越界理由）、`sessions.json`（会话登记） |
| `workers/`                                      | 工作进程记录与日志                      |
| `reload/`                                       | 快照、压缩上下文与恢复计划              |

该目录由仓库 `.gitignore` 忽略，任务数据不进入版本库。除上表外，会话与历史相关路径还包括 `sessions/`（工作进程会话代次，会话 id 为 UUID）、`brain/`（调度层 lane 状态）、`history/`（换代时确定性折叠出的摘要）与 `config/ctx-window.json`（窗口配置）；`reload/session.json` 记录监工对话层的当前会话身份。

### 上下文与会话管理

capitalist 不替代宿主自身的上下文压缩，两者按“会话内 / 跨会话”分工：

- **会话内压缩由宿主 CLI 完成**：Claude Code、CodeBuddy 的 autocompact 在同一条宿主会话内压缩历史，capitalist 只在压缩后按 token 降幅推断并记账。
- **跨会话延续由 capitalist 管理**：工作进程、监工对话层、调度层各有独立会话与代次；占用达到阈值后丢弃旧宿主会话、另开新一代，并把确定性规则折叠出的摘要与每轮从台账重建的任务状态注入新会话，折叠不调用模型生成摘要。
- **默认换代线**：工作进程为生效窗口的 0.6（默认 600k 窗口下约 360k）；监工对话层轻量换代与调度层均取监工窗口的 0.8（默认约 480k）。监工对话层另有占比 0.85 且已用不低于 60k 的完整自动重载线，走快照与恢复计划；手动 `capitalist reload` 走同一链路。窗口可在看板或 `config/ctx-window.json` 按默认、监工、单个任务分别配置，预设为 300k / 600k / 1M。
- **总目标与协调状态不随换代丢失**：任务总目标 `target` 每轮恒定注入监工对话与调度层提示词；任务编号表行尾显示等待的任务号、任务组或屏障计数，完整父子与依赖关系用 `capitalist tree [--all]` 回查。对话中的自由讨论细节会按预算折叠，原文仍保留在 `history/` 与 `ledger/` 可供回查。
- **会话隔离与宿主参数**：同一任务的重开、追加与暂停恢复续接同一条工作进程会话，不同任务号不共享会话；Claude Code 新会话传 `--session-id <uuid>`、续接传 `--resume <uuid>`。

### 常用命令

| 用途         | 命令                                                                                                        |
|--------------|-------------------------------------------------------------------------------------------------------------|
| 创建任务根   | `capitalist start "<目标>" --policy <守卫名>`（只建任务根，不启动监工）                                     |
| 启动与停止   | `capitalist supervise "<目标>" --policy minimal`、`capitalist supervise-stop`                               |
| 暂停与恢复   | `capitalist pause`、`capitalist resume`                                                                     |
| 唤醒旧派单   | `capitalist wake [<派单id\|分片>]`（非交互终端加 `--user`）                                                 |
| 查看状态     | `capitalist status`、`capitalist workers`、`capitalist board`                                               |
| 派单与裁决   | `capitalist tree`、`capitalist say "<文本>"`、`capitalist ask "<问题>"`、`capitalist answer <id> "<指导>"`  |
| 干预在途任务 | `capitalist say "<文本>"`、`capitalist takeover [分片]`、`capitalist promote <目标>`                        |
| 证据与预检   | `capitalist record <名> <json>`、`capitalist ledger <add\|list\|assert>`、`capitalist gate --text '<命令>'` |
| 重建任务根   | `capitalist rebuild-root [--stamp <月日时分>]`（旧 `.capitalist` 归档为 `.capitalist_<时间戳>`，按全新默认根重建：清空目标、守卫恢复通用） |
| 上下文重载   | `capitalist reload`                                                                                         |
| 安装与卸载   | `capitalist install --agent <宿主>`、`capitalist uninstall`、`capitalist hosts`                             |
| 登录态       | `capitalist auth-check`（宿主能否正常调用模型）                                                             |

全部子命令与参数见 `capitalist --help`；监工侧与工作进程侧的职责划分见 `skill/SKILL.md` 第 4 节。

### 术语

| 术语            | 含义                                                                       |
|-----------------|----------------------------------------------------------------------------|
| 宿主 / hook     | 提供模型调用与登录态的 agent CLI；hook 是它在会话生命周期点调用的判定入口  |
| 任务根          | 含 `.capitalist/.root` 标记的项目目录；命令向上查找最近的一个             |
| 守卫            | 纯 JSON 文件：红线、本机边界与判据来源                                     |
| 任务树          | 由派单的 `parent` / `after` 连成的有向图；监工只派前置已交付的单           |
| 派单 / 分片     | 监工写入 `inbox/dispatch.jsonl` 的工作单元；同分片共用一个会话与一份上下文 |
| 补派            | 收尾复核发现缺口后补发的派单。看板输入框底部可设定自动补派模式             |
| 红线 / 本机边界 | 守卫中的命令文本正则规则与路径范围；级别为 `BLOCK` / `NEED_USER` / `WARN`  |
| 权限档位        | `plan` / `default` / `accept_edits` / `bypass`，改变规则判定尺度           |
| 验收凭据        | `.capitalist/` 下的 JSONL 文件，记录需求、改动、结论与违规                 |
| 看板            | 本地 HTTP可视化页面，展示任务树、派单、工作进程与回报流水                  |

### 宿主支持

| 宿主        | 配置位置                     | 说明                                                        |
|-------------|------------------------------|-------------------------------------------------------------|
| Claude Code | `~/.claude/settings.json`    | 写入即生效                                                  |
| CodeBuddy   | `~/.codebuddy/settings.json` | 作为工作进程宿主时在受限环境不可用                          |
| WorkBuddy   | `~/.workbuddy/settings.json` | 与 Claude Code 同一套 `hooks` 结构；命令经 POSIX shell 执行 |
| generic     | —                            | 探测不到宿主时的退出码通路                                  |

### 安装故障

| 现象                                                       | 处理                                                                                                                                                                                                    |
|------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `npm i -g capitalist` 报 `EEXIST .../bin/capitalist`       | 该路径可能存在手工软链或旧版残留。执行 `npm uninstall -g capitalist`，仍存在时移走该文件再安装                                                                                                          |
| 报 `EISDIR` 或 `ENOTEMPTY .../lib/node_modules/capitalist` | 该目录为旧安装或指向源码的软链，npm 无法覆盖。移走该目录（`$(npm prefix -g)/lib/node_modules/capitalist`）后重装；该目录不承载任务数据                                                                  |
| 报 `Your cache folder contains root-owned files`           | npm 缓存目录属主异常。执行 `sudo chown -R $(id -u):$(id -g) ~/.npm` 后重装                                                                                                                              |
| 安装后 `capitalist` 指向源码目录                           | 曾用 `npm link` 或手工软链。`readlink -f $(which capitalist)` 确认指向，移走该软链后重新安装                                                                                                            |
| 安装后命令立即消失，或 `command not found`                 | 全局目录里存在同名旧包（`package.json` 的 `name` 同为 `capitalist`），npm 重排 `bin` 时删掉新链接。列出 `$(npm prefix -g)/lib/node_modules` 与 `$(npm prefix -g)/bin`，移走改名或指向源码的旧条目后重装 |

### 适用范围与限制

适用：跨多个会话的编码任务；有明确验收判据与任务依赖的任务；需要留存改动与结论记录的任务；按分片并行改动不同文件的任务；需要对破坏性命令做统一拦截的
agent 会话。

不适用：单轮问答与一次性脚本；终端里直接执行的动作；工作内容的质量判定。hook 只覆盖装有它的 agent 会话，红线只判定命令文本。

### 项目结构

```
packages/supervisor/    npm 包：引擎、宿主实现、CLI、安装器
  src/kernel/           零内部依赖的基础工具：文本、时间、JSON、HTTP 等
  src/domain/           业务概念：一个概念一个目录，文件位置决定职责
    dispatch/           派单标题取值规则
    ask/                问题归属派单或分片的判定
    worker/             工作进程状态存取与存活判定
    tree/               任务树归并规则与分组视图
  src/model/            数据与规则：记录、派单、守卫、消息、平台接口
    record/             存储格式、任务状态、记录读写、目录路径、文件锁
    dispatch/           派单队列、树重建、指令追加与投递、接管、插队
    policy/             守卫加载、红线检查、任务根创建
    rules/              跨域判定规则：前置依赖、权限、本机边界、指令引用
    guard/              权限、配额、上下文窗口、本机边界
    message/            消息、附件、通道状态
    platform/           HTTP、工作进程启动通道、按规则自动建根
    context/            重载与恢复计划的路径
    usage/              模型用量日志扫描
  src/adapter/          宿主与看板差异：接口、注册表与分派；install/ 安装器
  src/api/              入口：cli/ 命令行，board/ 看板路由与 SSE
  src/service/          业务编排
    board/              看板：thread / message / chat / command / view 五个子域
    loop/               监工调度：阶段、动作、失败处理、进程终止与回收
    judge/              申报裁决、会话更替与续接、模型策略
    worker/             工作进程拉起与终止、日志、停滞识别、收尾
    usage/              用量、成本、任务编号与标题
    context/            重载上下文、项目记忆、术语
    channel/            模型调用、指令通道、子进程令牌
    guard/              守卫判定
    bootstrap/          数据迁移与任务根创建
    platform/           按规则自动建根
  policies/             内置守卫：minimal
skill/                  agent 手册（安装到各宿主的 skills 目录）
web/                    看板前端源码（构建产物进 dist/board-web）
```

### 许可证

Apache License 2.0。Copyright 2026 sl1126497036 (https://github.com/sl1126497036)。

全文: [LICENSE](LICENSE)，归属声明: [NOTICE](NOTICE)，第三方组件许可: [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES)。

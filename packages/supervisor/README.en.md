<div align="center">

# Capitalist

[![Node 18.17+](https://img.shields.io/badge/node-18.17%2B-blue.svg)](https://nodejs.org/)
[![npm](https://img.shields.io/npm/v/capitalist.svg)](https://www.npmjs.com/package/capitalist)

[中文](README.md)
</div>

An AI automated task scheduling plugin: long task flows are broken down automatically, multiple tasks are allocated, and
similar tasks run as concurrent shards. Once a task is issued, a task tree is generated automatically, each task keeps
its own context, and a supervisor process schedules everything, maintaining its own separate context and memory during
scheduling. Designed, tested and reviewed by hand; coded with DeepSeek.

## What it does

`capitalist` is a cross-agent AI plugin that automates AI process scheduling and helps the user verify task results.

| Agent pain point                   | What this plugin does                                                                                                                                                                                                 |
|------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Long tasks getting interrupted     | The supervisor plays the user: it breaks long tasks down, decides on its own, and lets tasks pass, blocks them, or reports for acceptance                                                                             |
| Long contexts getting polluted     | Every work process is separate, each with its own session and context, sharing nothing                                                                                                                                |
| Parallel work colliding            | Parallel file operations are locked; within one task, each shard maps to one work process and the change scope is isolated per shard                                                                                  |
| Instructions having to be repeated | The host hook injects in-flight dispatches, unmet items and the next action at input submission. The supervisor generates and optimizes prompts automatically from the work content, with no user intervention needed |

## Install

npm commands:

```bash
npm i -g capitalist
capitalist install --agent <host>   # choose a host; writes the hook and the supervisor manual
```

For `--agent` values see the "Supported hosts" table. Installation items are written for the selected host and nothing
is written when none is given; on an interactive terminal the flag may be omitted and the installer shows a menu.

`capitalist install` must be run once after `npm i -g`: only then are the hook and the manual written, and hosts do not
load the plugin without it.

Requirements: Node.js ≥ 18.17; macOS / Windows; the work-process host must offer a non-interactive entry point
(`claude -p`, `codebuddy -p`).

### Notes for WorkBuddy

- WorkBuddy runs inside a sandbox, so the supervisor can only be started by running the command manually from a
  terminal; otherwise the host reports "chat channel unavailable".
- Once started in a terminal, you can keep sending instructions to the supervisor from WorkBuddy, and the supervisor can
  also identify the models and skills available in WorkBuddy.

## Quick use from a host

Send these to a host with the plugin installed (selecting the `capitalist` skill manually is recommended):

- Start a supervisor process and then leave it on standby.
- Start a supervisor process and finish the billing service refactor.
- Add a login-page integration task to the supervisor.
- Open a supervisor for this project and create a task tree following the "xxx" skill workflow.

The host runs `capitalist supervise`, which creates the task root in the current directory and starts a resident
supervisor; "add task" requests are appended with `capitalist say` and merged into the existing dispatch when work has
not started, or delivered by the hook before the next tool call while it runs. Trigger words are listed in the
description of `skill/SKILL.md`.

When a third-party skill is referenced in a host, the supervisor can generate the guard and the task tree automatically
following that skill's workflow. It can also split the skill into key points by work content and attach the full skill
address so work processes can fetch it themselves.

The supervisor panel is recommended for task supervision and scheduling. The startup log prints the board address, for
example `http://127.0.0.1:7788/`, and the same address can be read from `board_url` in `capitalist status`. From the
panel you can resume dispatches, inspect the task tree, interact with running work processes, write new instructions and
adjudicate questions. The access key is not checked by default, but leaving it unchecked may pose an intranet security
risk; starting with `--secure` prints an address carrying `?key=`, and the key changes on every start.

## Security policy

The project implements its own local security policy so it can run outside the host sandbox.

### 1. Board security

The supervisor board provides access to local folders, which may leak files on a LAN; an access key can be required with
`--secure`.

### 2. File security

1. Access to sensitive paths and to keys or credentials is denied by default.
2. Deletions with wildcards or without arguments are denied by default.
3. Operations inside the workspace, and whitelisted read-only operations, are allowed by default.
4. Any other operation outside the workspace goes to the supervisor, which decides by impact.

## Use cases

Tasks can be issued from the host directly or from the supervisor panel.

### 1. Literary creation

For literary creation, the historical setting, story outline, character relationships and the detailed content of each
chapter can be handed to separate processes, with the supervisor accepting and advancing the work as required.

### 2. Coding tasks: frontend and backend in parallel

For coding tasks the supervisor can let frontend and backend proceed independently and start integration and
automated-test processes once both are done.

Dispatch frontend and backend as two parallel dispatches, one work process each; integration and automated tests are
created as parent-child nodes in the task tree and released automatically once the prerequisites are delivered.

### 3. Security tasks: batch dispatch and split by domain

For security tasks a skill can drive vulnerability hunting across several sites in one dispatch, with the supervisor
enforcing redlines and accepting results as the skill requires; alternatively, split by site and dispatch by subdomain
once asset collection is done.
Multiple sites can be split into parallel dispatches per site, a single site into follow-up nodes per subdomain, or
several src hunting instructions issued in one dispatch.

## Details

### Process model

| Role               | How it starts                                        | Responsibility                                                                                                                       |
|--------------------|------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------|
| Supervisor process | `capitalist supervise`, resident                     | Creates the task root, selects the guard, dispatches, accepts, reclaims and re-dispatches                                            |
| Work process       | Separate host process (`claude -p` / `codebuddy -p`) | Executes dispatches; holds its own pid, session and context, and reports back to the supervisor for acceptance once the task is done |
| Host hook          | Called by the host at session lifecycle points       | Injects state, judges commands against guard redlines and local boundaries                                                           |

`capitalist` ships three executables: the main command `capitalist`, the short alias `cap`, and the hook entry
`capitalist-hook`. `capitalist board` serves a local board on `127.0.0.1:7788` (the port shifts when occupied, loopback
only).

### Lifecycle of one task

1. In the project directory run `capitalist supervise "<target>" --policy minimal`. The command creates `.capitalist/`,
   writes `runtime/state.json` and `inbox/`, and starts the resident supervisor and the local board.
2. Click "resume dispatch" on the board or issue a new task there. The supervisor writes dispatches from the task tree,
   and each dispatch starts a separate work process.
3. In the work process session the host calls the hook on input submission, injecting in-flight dispatches, unmet items
   and the next action; before each tool call it judges the command against guard redlines and local boundaries and
   rejects it on a `BLOCK` hit.
4. The work process writes acceptance evidence with `capitalist record` and closes the dispatch with
   `capitalist report`. The supervisor accepts against the dispatch's acceptance criteria: when unmet it re-dispatches,
   when met it releases the next dispatch in the tree.
5. State stays on disk after the session ends or the process exits. Running `capitalist supervise` again reuses the same
   task root; `capitalist reload` produces a snapshot and a resume plan, and the next dispatch adds a re-verification
   dispatch.

### Task tree

Task tree: the supervisor can break a task down on user instruction and build a task tree. Parallel slices are grouped,
and when a later task depends on an earlier group, it is released only after every task in that group finishes.
A task that cannot succeed can be removed or re-dispatched to avoid blocking. The figure below is a simple copy-editing
task tree:
![work-tree.png](work_tree.png)

### Task root and data

`capitalist supervise` creates `.capitalist/` in the task directory. Main paths:

| Path                                            | Content                                                                |
|-------------------------------------------------|------------------------------------------------------------------------|
| `.root/`                                        | Task-root marker and the global index                                   |
| `runtime/`                                      | Hot runtime state: `state.json` (target, guard, task tree progress, next action), `supervisor.json` (supervisor heartbeat and board address), `pause.json` and more |
| `inbox/dispatch.jsonl` / `inbox/qa.jsonl`       | Dispatch queue / pending questions                                     |
| `ledger/`                                       | Append-only ledger: `events.jsonl` (events), `tasks.jsonl` (task pool), `review.jsonl` (items awaiting review), `violations.jsonl` (redline hits), `justify.jsonl` (registered out-of-bound reasons), `sessions.json` (session registry) |
| `workers/`                                      | Work process records and logs                                          |
| `reload/`                                       | Snapshots, compacted context and resume plans                          |

The directory is ignored by the repository `.gitignore`, so task data never enters version control. Beyond the table
above, session- and history-related paths also include `sessions/` (work-process session generations, whose session
ids are UUIDs), `brain/` (lane state of the scheduling layer), `history/` (summaries folded deterministically when a
generation is rotated) and `config/ctx-window.json` (window configuration); `reload/session.json` records the current
session identity of the supervisor conversation layer.

### Context and session management

capitalist does not replace the host's own context compaction; the two split the work between "inside a session" and
"across sessions":

- **In-session compaction is handled by the host CLI**: Claude Code and CodeBuddy autocompact history within the same
  host session, and capitalist only infers and records the event from the token drop after compaction.
- **Cross-session continuity is handled by capitalist**: work processes, the supervisor conversation layer and the
  scheduling layer each keep independent sessions and generations. Once usage reaches the threshold, the old host
  session is dropped and the generation is rotated; deterministic folded summaries and task state rebuilt from the
  ledger on every round are injected into the new session. Folding does not call a model to generate summaries.
- **Default rotation thresholds**: 0.6 of the effective window for work processes (about 360k under the default 600k
  window); the lightweight rotation of the supervisor conversation layer and the rotation of the scheduling layer
  both use 0.8 of the supervisor window (about 480k by default). The supervisor conversation layer additionally has a
  full automatic-reload line at 0.85 occupancy once at least 60k tokens are used, which goes through the snapshot and
  resume plan; manual `capitalist reload` follows the same pipeline. The window can be configured on the board or in
  `config/ctx-window.json` for the default, the supervisor and individual tasks, with presets of 300k / 600k / 1M.
- **Goals and coordination state survive rotation**: the task goal `target` is injected verbatim every round into the
  prompts of the supervisor conversation and scheduling layers; the end of each row in the task numbering table shows
  the task numbers, task groups or barrier counts currently awaited, and the full parent-child and dependency
  relations can be reviewed with `capitalist tree [--all]`. Free-form discussion details in a conversation are folded
  within budget, while the original text remains available under `history/` and `ledger/` for later review.
- **Session isolation and host parameters**: for the same task, redo, amendment and pause-resume continue the same
  work-process session; different task numbers do not share a session. Claude Code receives `--session-id <uuid>` for
  a new session and `--resume <uuid>` for continuation.

### Common commands

| Purpose                   | Command                                                                                                            |
|---------------------------|--------------------------------------------------------------------------------------------------------------------|
| Create task root          | `capitalist start "<target>" --policy <guard>` (creates the root only, does not start the supervisor)               |
| Start and stop            | `capitalist supervise "<target>" --policy minimal`, `capitalist supervise-stop`                                    |
| Pause and resume          | `capitalist pause`, `capitalist resume`                                                                            |
| Wake old dispatches       | `capitalist wake [<dispatch id\|shard>]` (add `--user` on a non-interactive terminal)                              |
| Inspect state             | `capitalist status`, `capitalist workers`, `capitalist board`                                                      |
| Dispatch and adjudicate   | `capitalist tree`, `capitalist say "<text>"`, `capitalist ask "<question>"`, `capitalist answer <id> "<guidance>"` |
| Intervene in running work | `capitalist say "<text>"`, `capitalist takeover [shard]`, `capitalist promote <target>`                            |
| Evidence and pre-checks   | `capitalist record <name> <json>`, `capitalist ledger <add\|list\|assert>`, `capitalist gate --text '<command>'`   |
| Rebuild task root         | `capitalist rebuild-root [--stamp <MMDDhhmm>]` (archives `.capitalist` to `.capitalist_<stamp>` and creates a fresh default root with an empty goal and the built-in guard) |
| Context reload            | `capitalist reload`                                                                                                |
| Install and remove        | `capitalist install --agent <host>`, `capitalist uninstall`, `capitalist hosts`                                    |
| Login state               | `capitalist auth-check` (whether the host can call models)                                                         |

All subcommands and flags are listed in `capitalist --help`; the split of duties between supervisor side and
work-process side is in section 4 of `skill/SKILL.md`.

### Terms

| Term                     | Meaning                                                                                                                                    |
|--------------------------|--------------------------------------------------------------------------------------------------------------------------------------------|
| Host / hook              | The agent CLI providing model calls and login state; the hook is the judging entry point it calls at session lifecycle points              |
| Task root                | A project directory containing the `.capitalist/.root` marker; commands search upward for the nearest one                  |
| Guard                    | A plain JSON file: redlines, local boundaries and where criteria come from                                                                 |
| Task tree                | A directed graph formed by each dispatch's `parent` / `after`; the supervisor issues a dispatch only after its prerequisites are delivered |
| Dispatch / shard         | A work unit written by the supervisor to `inbox/dispatch.jsonl`; dispatches of the same shard share one session and one context            |
| Redispatch               | A dispatch issued when the wrap-up check finds a gap. The board composer sets the redispatch mode: off, N rounds or unlimited.             |
| Redline / local boundary | Command-text regex rules and path scope in a guard; levels are `BLOCK` / `NEED_USER` / `WARN`                                              |
| Permission mode          | `plan` / `default` / `accept_edits` / `bypass`, changing how strictly rules are judged                                                     |
| Acceptance evidence      | JSONL files under `.capitalist/` recording requirements, changes, conclusions and violations                                               |
| Board                    | A local HTTP visual page showing the task tree, dispatches, work processes and report history                                              |

### Supported hosts

| Host        | Config location              | Notes                                                                     |
|-------------|------------------------------|---------------------------------------------------------------------------|
| Claude Code | `~/.claude/settings.json`    | Effective immediately                                                     |
| CodeBuddy   | `~/.codebuddy/settings.json` | Unavailable in restricted environments when used as the work-process host |
| WorkBuddy   | `~/.workbuddy/settings.json` | Same `hooks` structure as Claude Code; commands run through a POSIX shell |
| generic     | —                            | Exit-code path when no host is detected                                   |

### Install troubleshooting

| Symptom                                                         | Action                                                                                                                                                                                                                                                                          |
|-----------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `npm i -g capitalist` reports `EEXIST .../bin/capitalist`       | The path may hold a manual symlink or leftovers from an older version. Run `npm uninstall -g capitalist`; if it remains, move the file away and reinstall                                                                                                                       |
| Reports `EISDIR` or `ENOTEMPTY .../lib/node_modules/capitalist` | The directory is an older install or a symlink to the source, which npm cannot overwrite. Move the directory (`$(npm prefix -g)/lib/node_modules/capitalist`) and reinstall; it holds no task data                                                                              |
| Reports `Your cache folder contains root-owned files`           | The npm cache has a wrong owner. Run `sudo chown -R $(id -u):$(id -g) ~/.npm` and reinstall                                                                                                                                                                                     |
| `capitalist` points to the source directory after install       | An earlier `npm link` or manual symlink. Check with `readlink -f $(which capitalist)`, move the symlink away and reinstall                                                                                                                                                      |
| The command disappears after install, or `command not found`    | An older package with the same name exists globally (`package.json` has `name` set to `capitalist` as well) and npm removes the new link when it reshuffles `bin`. List `$(npm prefix -g)/lib/node_modules` and `$(npm prefix -g)/bin`, move the stale entry away and reinstall |

### Scope and limits

Applicable: coding tasks spanning several sessions; tasks with explicit acceptance criteria and dependencies; tasks that
must retain changes and conclusions; tasks that change different files in parallel shards; agent sessions that need
uniform blocking of destructive commands.

Not applicable: single-turn Q&A and one-off scripts; actions run directly in a terminal; judging the quality of the
work. The hook only covers agent sessions that have it installed, and redlines only judge command text.

### Project layout

```
packages/supervisor/    npm package: engine, host implementations, CLI, installer
  src/kernel/           dependency-free helpers: text, time, JSON, HTTP
  src/domain/           business concepts: one directory per concept; file position defines the role
    dispatch/            title generation rules for a dispatch
    ask/                 which session a question belongs to
    worker/              process primitives and liveness checks
    tree/                tree grouping and group-view projection
  src/model/            data and rules: records, dispatch, guards, messages, platform
    record/              on-disk format, task root state, ledger, paths, file locks
    dispatch/            dispatch queue, tree rebuild, directive delivery, takeover, preemption
    policy/              guard loading, redline checks, task root creation
    rules/               cross-cutting rules: prerequisites, permissions, local boundaries, directive references
    guard/               permissions, quotas, context window, local boundaries
    message/             messages, attachments, channel state
    platform/            HTTP, worker launch channel, auto-adoption
    context/             paths for reload and resume plans
    usage/               model usage log scanning
  src/adapter/          host and board differences: interface, registry, dispatch; install/ installer
  src/api/              entry points: cli/ command line, board/ board routes and SSE
  src/service/          orchestration
    board/               board: thread / message / chat / command / view
    loop/                supervisor scheduling: phases, actions, failure handling, worker teardown and reaping
    judge/               verdicts, session rotation and resumption, model policy
    worker/              worker launch and termination, logs, stuck detection, wrap-up
    usage/               usage, cost, task numbering and titles
    context/             reload context, project memory, terms
    channel/             model calls, directive channel, subprocess tokens
    guard/               guard adjudication
    bootstrap/           migrations and task root creation
    platform/            auto-adoption
  policies/             built-in guards: minimal
skill/                  agent manual (installed into each host's skills directory)
web/                    board frontend source (built into dist/board-web)
```

### License

Apache License 2.0. Copyright 2026 sl1126497036 (https://github.com/sl1126497036).

See [LICENSE](LICENSE) for the full text, [NOTICE](NOTICE) for attribution,
and [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES) for third-party licenses.

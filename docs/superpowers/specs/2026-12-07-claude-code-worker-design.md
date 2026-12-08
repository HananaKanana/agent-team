# 指定角色用 Claude Code 启动 worker

## 为什么

DeepSeek Harness / WorkBuddy 的模型做架构设计、界面设计这类关键决策时质量不够。希望这类角色改由 Claude Code 来做，其余角色仍用原来的平台（省额度）。

所有角色都能用 Claude Code 启动（产品、前端、后端、测试、审卡、自定义角色都行），默认只勾架构和设计（ux）。

## 要什么

两种用法都要：

1. **配置好，自动走**：设置里列出「改用 Claude Code 的角色」。看板「启动」、菜单栏「启动 worker」、leader 自动启动（`ateam spawn`）、换会话（rotate）开的新 worker，凡是这些角色都在 Claude Code 里开。
2. **当场选**：用户在看板上手动启动时，可以临时选这次用哪个平台，不改设置。

不做：
- 不在界面上显示或选择模型（用 Claude Code 自己的默认模型 / 用户在 Claude Code 里的设置）。
- leader 不能自己挑平台：`ateam spawn` 一律按设置走，避免 leader 随手开 Claude 消耗用户的订阅额度。

## 方案对比

| 方案 | 做法 | 取舍 |
|---|---|---|
| A. 新开终端窗口跑 `claude`（选用） | Mac 用 osascript 让「终端」执行 `cd <项目> && claude --settings <ateam 生成的文件> "使用 ateam-worker skill，角色 X"`；Windows 用 `start` 开一个 cmd 窗口执行同样的命令 | 用户看得见、能随时插话；提示词直接带在命令里，不用模拟回车、不要辅助功能权限。终端窗口会出现在前台（和 WorkBuddy 一样） |
| B. 后台 `claude -p` 无界面运行 | 服务直接起子进程 | 用户看不见、不能插话，worker 要问人时没法回答，违背「浏览器 / 窗口前台可见」的习惯，不用 |
| C. 让用户自己开 Claude Code | 只给出提示词 | leader 自动启动用不了，达不到要求 1 |

## 设计

### 设置

- 新增 `claudeRoles`：角色列表，默认 `architect`、`ux`。任何角色都可以勾。
- 没装 Claude Code（找不到 `claude` 命令）时：用户手动选 Claude Code 启动的，直接报错；按设置自动走的（看板主按钮、菜单栏、leader、换会话），退回默认平台启动，并在结果里说明「没有找到 Claude Code，已改用 X」。这样默认勾了架构和设计也不会让没装 Claude 的用户启动失败。
- 看板「设置」里放在「启动 worker 的平台」下面：标题「以下角色改用 Claude Code」，内容是标准角色（产品、架构、设计、前端、后端、测试、审卡）的勾选块，再加一个输入框填自定义角色。不显示模型。
- 原「启动 worker 的平台」改叫默认平台，说明文字相应改短。

### 平台怎么定

服务端一个函数 `platformFor(role)`：角色在 `claudeRoles` 里 → `claude`，否则 → `spawnPlatform`。
- `POST /api/spawn`：`by: 'user'` 且带了 `platform`（`dsh` / `workbuddy` / `claude`）时用它（要求 2）；否则 `platformFor(role)`。leader 的请求忽略 `platform` 参数。
- `rotateSpawn` 用 `platformFor(role)`。
- `spawnRoles()`（菜单栏）每个角色带上它的平台名；菜单项显示「架构 · Claude Code」这样的后缀，标题里的平台名去掉。

### 启动 Claude Code（`src/spawn.js` 新增 `spawnClaude`）

- 在 `.ateam/` 的运行时目录写一个 worker 专用的 Claude Code 设置文件（`claude-worker.json`，已在 .gitignore 覆盖范围内），每次启动重写：
  - `hooks`：和 WorkBuddy 同一套（post-tool、pre-job-output、pre-browser），matcher 补上 Claude Code 的工具名：读后台输出 `BashOutput|TaskOutput`，浏览器 `mcp__claude-in-chrome__.*`。
  - `permissions.allow`：`Bash(ateam:*)` 和读写文件类工具，免得 worker 每条 ateam 命令都弹确认；其他命令照常在终端里问用户。
- **hook 只通过 `--settings` 给这个会话**，不写 `~/.claude/settings.json` 和项目的 `.claude/settings.json`：leader 也是 Claude Code、在同一个项目目录里，写进全局或项目设置会把 leader 也拦住。
- Mac：`osascript -e 'tell application "Terminal" to do script "<命令>"'` 再 `activate`。命令在登录 shell 里执行，PATH 里有 `claude`。启动前用 `zsh -lc 'command -v claude'` 检查，找不到就报「没有找到 Claude Code（claude 命令）」。
- Windows：`cmd /c start "ateam <角色>" cmd /k <命令>`，同样先 `where claude` 检查。
- 返回 `{ platform: 'claude', sessionId: null, inWorkspace: true, text, sent: true }`，和其他平台一致。

### 浏览器（ux 卡）

- 设置选 ego-browser：Claude Code 里已有 ego-browser skill，照常。
- 设置选「平台自带」：Claude Code 对应 Claude in Chrome。启动命令加 `--chrome`；`browserAction()` 认出 `tabs_create_mcp` 为 open，没有切前台的工具，其余为 use。
- worker skill 里「用哪个浏览器」一段补上 Claude Code 对应的工具。
- 测试卡同样适用：在 Claude Code 上测试，平台自带 = Claude in Chrome，浏览器前台可见、只开一个标签页、不切前台的规则不变。
- 演播卡：调视口在 Claude in Chrome 上用 `resize_window`（调的是真实窗口），录下的「工具：」写 Claude in Chrome；ego-browser 照旧。worker skill 演播一节补一句。

### worker skill（所有角色都可能在 Claude Code 上跑）

- 等待一段：Claude Code 也有 `run_in_background`，读后台输出的工具是 `BashOutput` / `TaskOutput`，补上名字。
- 浏览器一段按上一节补。

### 看板「当场选」

- 「启动」按钮改成分体按钮：主按钮按设置定的平台启动，悬停提示写明平台；右边一个小箭头展开菜单，列出三个平台，点哪个就这次用哪个（`platform` 参数）。
- 成功提示里的平台名用这次实际用的。

### 其他会跟着变的

- 用量：`usage.js` 已经读 Claude Code 的会话记录，hook 绑定了会话就能按 worker 算；换会话（rotate）因此照常生效。
- 无 leader 模式的 `platform` 字段、`ateam spawn` 的输出文案，改成按角色给平台名。
- README「看板 → 设置」表格、「每次开工」里启动 worker 的说明、核对清单（派发与 review 组）加条目。

## 交给实现者决定的

- 设置文件的具体权限列表。
- Windows 上 `claude` 命令路径的引号处理。

## 用户那边要跟着改的

- 你的全局 CLAUDE.md「测试 worker 用哪个浏览器」一段只写了 DeepSeek Harness 和 WorkBuddy，测试卡改用 Claude Code 后要补一句「Claude Code 用 Claude in Chrome」。这是用户的个人文件，实现时不改，由用户决定。

## 风险

- Claude Code 的 worker 和 leader 用同一份订阅额度，额度用完两者都停。看板设置说明里提一句。
- 终端窗口会被带到前台，抢一次焦点（和 WorkBuddy 现在一样）。

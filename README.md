# DSH MCP Server

本工程使用 TypeScript、官方 `@deepseek-ai/dsh-sdk-client` 和官方 `@modelcontextprotocol/sdk`。已实现 DSH SDK 控制层、标准 MCP stdio 接入、独立常驻任务服务及 SQLite 持久状态。

## 运行模式：attach（缺省）与 spawn（显式）

配置中的 `mode` 字段决定 `serve` 的执行通道，缺省为 `attach`：

- **attach（缺省）**：`serve --stdio` 由本进程直接通过 HTTP 连接已运行的 DSH Web 实例（配置 `gateway.base_url`，可含 `host_file` / `token_file`），不 spawn DSH 子进程，也不再需要 daemon。没有 `mode` 字段的配置即按 attach 解析，因此必须提供 `gateway` 节（至少 `base_url`），否则配置解析失败。attach 下 `dsh_runtime_info` 回报 `mode: "attach"` 与 `spawn_capable: false`；提问与审批直接在 Web GUI 中作答，`dsh_respond` 为退役桩。
- **spawn（显式）**：仅当配置显式写 `"mode": "spawn"` 时走旧路径——本地 daemon 加 spawn 的 DSH 运行时。本 README 其余章节（daemon 启动、`doctor`、`smoke`、SDK 版本对齐等）描述的是该模式；attach 下不适用。

Attach 模式按父会话历史中的委派登记及结果回传跟踪任务。父轮次空闲时，只要本 run 发起的子代理仍待结算或父会话仍待处理回传，任务就保持 `running`。`dsh_wait` 在父会话空闲期间通过 WebSocket 的 `session/follow` 等待后续事件。任务收口后，原 `run_id` 返回最终 `result` 和 `end_cursor`。`dsh_events` 用 `next_cursor` 继续分页。

## 运行环境

使用当前默认 Node.js 及其全局安装的 `@deepseek-ai/dsh`。`doctor` 根据当前 Node.js 的 npm 全局模块目录读取 DSH 清单，将其真实入口显式传递给 SDK。SDK 和全局 DSH 的版本须匹配。

当前锁定 DSH SDK 和本机 DSH 为 `0.3.0-rc.4`。本机开发环境为 Node.js `26.13.1`。

如使用 NVM 调整 Node.js，请先停止服务，切换后安装与当前 DSH 对应的官方 SDK 依赖，再按需重新构建项目。

## 安装与验证

在正常用户终端中进入本目录执行：

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run doctor
npm run smoke
npm run smoke -- --profile sdk-preset
npm run test:mcp
npm run test:codex
npm run test:daemon
npm run test:workspace
```

`smoke` 通过本地模拟 Messages API 驱动真实的本机 DSH 运行时，并验证 SDK 握手、任务返回、会话事件、失败握手、未知会话、工作目录和跨进程会话恢复。测试 home 和工作区在 `.smoke/` 中创建并保留，以便诊断。

`test:mcp` 经官方 MCP SDK 客户端调用 11 个工具，验证实际工作区文件写入、状态与事件分页、输入去重、非法工作区、原生会话恢复、用户问题、拒绝审批和取消。`test:codex` 启动本机 Codex app-server，使用其 `mcpServerStatus/list` 和 `mcpServer/tool/call` 接口实际连接同一个 MCP Server，完成分派、查询、文件写入、关闭和续接，并在异步子代理等待期间禁用、重新启用 MCP，验证 daemon PID 保持一致、任务最终回复以及取消。默认测试使用隔离的模拟模型与真实 DSH 进程，无需外部模型请求；Codex 测试配置存于临时 CODEX_HOME。

`test:daemon` 使用真实 Windows 命名管道及不同 MCP 客户端测试 daemon 未启动时接入进程的明确拒绝、断线接续、单实例约束、SQLite 持久状态、工作区独立取消、正常停止和强制中断后的恢复。SQLite 单元测试另外覆盖未确认提交去重、过期事件清理及游标。

`test:workspace` 使用隔离 DSH_HOME、真实 DSH Web 进程与本地模拟模型，通过 Web 工作区控制器验证现有工作区复用、Web 离线期间的待处理会话、重启后的自动归属和既有成员保留。

## 通用 MCP 服务

复制 `config.example.json` 为使用者的配置文件，根据现有 DSH 设置填写模型路由、DSH_HOME、可信 patch 和授权工作区。配置中的相对路径以配置文件目录为基准，MCP 工具调用的 `workspace` 应使用项目绝对路径。

在独立 Windows 用户终端先启动 daemon 后，当前 NVM 默认 Node.js 下的 MCP 接入命令为：

```powershell
node dist/cli.js serve --stdio --config C:/path/to/config.json
```

`serve` 是标准 MCP stdio 接入进程。它连接同一配置对应的本地 daemon；未启动时返回明确的启动命令。关闭某个 MCP 客户端只关闭其连接，daemon 及正在执行的任务继续运行。Windows 客户端可能在 MCP 刷新时终止其 Job Object 中的所有子进程。必须从独立的正常用户终端先启动 daemon，`serve` 只连接已有服务。

```powershell
node dist/cli.js daemon start --config C:/path/to/config.json
node dist/cli.js daemon status --config C:/path/to/config.json
node dist/cli.js daemon stop --config C:/path/to/config.json
```

第一条命令后台启动单实例任务服务，也可省略 `start` 在前台运行。第二、三条可从其他终端执行。默认仅使用 Windows 本地命名管道及每次启动生成的访问令牌，服务状态和令牌文件默认位于用户主目录的 `.dsh-mcp-server/<配置路径摘要>/` 下。可在配置中指定 `state_dir`（相对路径基于配置文件），该目录应位于当前用户私有、受 Windows ACL 保护的位置。多个客户端应使用同一配置和 state_dir。daemon 不监听 TCP 端口。

标准 MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "dsh": {
      "command": "node",
      "args": ["C:/path/to/dsh-mcp-server/dist/cli.js", "serve", "--stdio", "--config", "C:/path/to/config.json"]
    }
  }
}
```

适配本机 Codex 时也可使用 NVM 稳定 shim 作为 `command`，确保使用用户的默认 Node.js。Codex CLI 的注册命令为 `codex mcp add dsh -- node C:/path/to/dsh-mcp-server/dist/cli.js serve --stdio --config C:/path/to/config.json`。

本机正式注册已经完成，实际配置位置、允许的工作区、执行 profile 以及不调用模型的复核命令见 [Codex 正式 MCP 接入](doc/client-setup.md)。

| 工具 | 用途 |
| --- | --- |
| `dsh_runtime_info` | 获取当前 Node.js、DSH、SDK 版本及可选执行配置。 |
| `dsh_start` | 提交任务，立即取得 session/run ID。 |
| `dsh_status`, `dsh_wait`, `dsh_events`, `dsh_list` | 查询进度、有限等待、分页读取通知及会话列表。 |
| `dsh_send` | 向空闲会话发送新的任务或修订消息。 |
| `dsh_respond` | 回答原生 DSH 问题或单次审批请求。 |
| `dsh_cancel` | 停止活动轮次并关闭其运行时。 |
| `dsh_close`, `dsh_resume` | 关闭空闲运行时及按 DSH 原生会话恢复。 |

`dsh_start` 和 `dsh_send` 返回业务 `session_id` 与 `run_id`，调用方可并行查询进度。`dsh_wait` 默认最多等待 5 秒，可重复调用；`awaiting_user` 表示需通过 `dsh_respond` 提交交互响应。任务的 `completed` 表示 DSH 根会话及本轮异步子代理均已结束，包含子代理结果唤醒根会话后的最终回复。调用方根据实际任务验收条件继续审查。

### DSH Web 工作区归属

在与 MCP 共用 DSH_HOME 的 Web profile 的 `cordis.patch.yml` 中追加以下插件配置（路径和授权根目录按实际配置替换）。

```yaml
- insert:
    - id: dsh-mcp-web-workspace-sync
      name: 'E:/code/lvfeng/dsh-mcp-server/dist/web-workspace-sync.js'
      config:
        queueDir: 'C:/Users/Adminstrator/.dsh/mcp-workspace-sync'
        allowedRoots:
          - 'E:/code/lvfeng'
```

MCP 在 SDK 建立会话、确认原生工作目录且完整任务轮次结束后，将归属请求持久化到 `DSH_HOME/mcp-workspace-sync`。运行中（包括根会话已空闲而子代理仍在运行）通过 MCP 查询状态；Web 读取独立 SDK 进程的活动历史时可能将未结束的轮次显示为中断。Web 插件校验原生会话头与授权目录，通过 DSH 的工作区注册表复用真实路径完全匹配的工作区（保留名称与 ID），或创建该目录对应的工作区，并挂接原生会话 ID。在原生会话有消息后，插件向 Web 客户端发布会话列表新增事件。Web 在线时自动处理；离线时请求保留，待下次 Web 启动处理。一个 DSH_HOME 应由一个 Web 主机负责工作区管理。已挂接的历史会话保持工作区成员关系，续接实施期间仍以 MCP 状态为准。中断状态不确定的会话在成功恢复后可重新提交归属请求。

`dsh_status`、`dsh_wait` 和 `dsh_list` 返回 `web_workspace`：`not_queued` 表示还未提交归属请求，`pending` 表示等待 Web 处理，`attached` 表示 Web 已确认归属并提供工作区 ID、路径和标题，`rejected` 表示校验拒绝，`unavailable` 表示读取状态失败。归属确认记录的是首次成功关联；用户在 Web 中删除或调整工作区后，历史确认不会自动重写其操作。

### 断线重连与重启恢复

独立 MCP 客户端连接同一 daemon 后，都可调用 `dsh_list`、`dsh_status` 及 `dsh_events` 定位该服务管理的历史任务，并用原 `session_id` 发送后续任务。同一 `request_id` 和相同输入始终返回原轮次，输入不同时报告冲突。SQLite 将任务标识、输入摘要和初始状态在单笔事务中保存，之后才向 DSH 发送输入。

daemon 重启后，已完成任务保持原结果和事件。未完成轮次标记 `interrupted`，保留 `submission_state`（`not_submitted`、`unconfirmed`、`admitted`）及可取得的 SDK 消息 ID。旧的待处理问答、审批不再可回答。对于可能已经执行的轮次，使用 `dsh_resume` 恢复 DSH 原生会话，审查状态、文件和事件后，再通过 `dsh_send` 明确提交下一步。原轮次不会自动重放。

当前对相互重叠的工作区活动任务串行控制，其他工作区独立运行。显式取消只关闭目标会话的 DSH 运行时。`idle_runtime_timeout_ms` 默认 300000，空闲五分钟后释放运行时，保留业务会话及原生历史；设为 0 则关闭此机制。若退出状态未能确认，服务会阻止该会话继续使用，重启后的原生恢复由 DSH 自身会话占用检查确认。

`max_events_per_session` 默认 10000，`event_retention_days` 默认 30，控制 SQLite 中的 MCP 事件保存窗口。`dsh_events` 会返回 `history_truncated` 和 `pruned_through`；游标仍保持单调递增。任务索引、请求去重记录、原生 DSH 会话继续保留，事件清理不会删除 DSH 会话。

### 可选真实模型验证

以下命令使用指定 DSH home 内的凭据与已经配置的 provider。自定义 provider 可通过可信的 DSH patch 加载，`--patch` 可重复指定。执行前按需确认模型 API 的使用权限。

```powershell
npm run smoke -- --live --home <DSH_HOME> --provider <PROVIDER> --model <MODEL> --patch <OVERLAY_PATH> --workspace <WORKSPACE>
```

真实模型验证运行两轮简短提示词。第一轮生成持久会话并关闭运行时，第二轮由新的 SDK 实例恢复该会话。验证值为每次运行随机生成的字符串，两轮均须返回 `completed` 且包含同一验证值。

可选的 Codex 真实模型端到端验收使用相同参数，例如 `npm run test:codex -- --live --home <DSH_HOME> --provider <PROVIDER> --model <MODEL> --patch <OVERLAY_PATH>`。它使用临时 Codex 配置及隔离工作区，通过 Codex 原生 MCP 调用接口实测 DSH 写入文件、查询事件和会话续接。

## Codex 原会话通知（attach，默认关闭）

[Windows 部署、登录自启和回滚](doc/client-setup.md)

DSH Web 的 workspace/create 返回 workspace.workspaceId。新建会话必须使用这个 ID，且返回目录须与授权的物理目录一致；ID 为空或路径不符时拒绝建会话。已有会话不会迁移目录。

### 启动与停止

1. Codex 桌面端与监听器必须使用同一个受信任的本机 App Server。仅支持 ws://127.0.0.1:端口。确认桌面进程实际连接此端口。不要将控制服务暴露到外网。Windows 桌面 WebSocket 接入属实验功能。
2. 在 attach 服务 JSON 顶层选择性设置 `"codex_wake_url": "ws://127.0.0.1:48763"`，为每个不同的 App Server 分配独立的 state_dir。重新加载 MCP。不要在任务中途换库、换端点或使用不同的临时线程配置。桌面端冷恢复会读取常规 MCP 配置。
3. 构建后在工作目录用同一 Windows 用户另开一个进程。PowerShell 示例（变量中填入各自的绝对路径）：

```powershell
node dist/cli.js watch $codexExe --config $configPath
```

监听器和 serve 使用同一份配置、同一个 attach.sqlite。每个库仅运行一个独立监听器，建议交由本地进程管理器监督。Ctrl+C 停止，重启后从数据库继续。加 --once 仅执行一轮（可能只完成入队，需再执行以确认新轮次）。普通 MCP 进程和桌面轮次不必持续等待。本命令不创建 DSH 宿主，不启停 Codex 服务，也不注册开机任务。

升级后，`dsh_status` 或 `dsh_wait` 可校正旧版提前完成的记录。服务重放会话历史，确认直属子代理的回传与父会话续轮，遇到人工输入或下一个 MCP run 时停止归属推断。有完整证据表明原任务在更晚的游标收口时，服务更新原 `run_id` 的最终结果及游标。历史不足、网关离线或原任务尚未收口时保留旧记录，后续查询可重试。恢复保留原通知路由和投递回执。已经处理的 `:end` 仍占用原去重键，查询恢复不会补投。

### 投递语义与排查

- attach 下 dsh_start、dsh_send 从 SDK extra._meta.threadId 读取原线程，随 run_id 同事务登记，用户输入不得指定目标。只给可信本地 Codex 客户端启用。返回 wake=registered 代表已登记，并不表示监听进程在线。缺少 ID 返回 missing_thread_id，只能手动查。旧运行不追溯。每个后续 run 独立绑定；相同 request_id 跨线程重用会被拒绝。
- 本地监听每三秒检查活跃运行，与 MCP 使用同一任务完成条件。本 run 的子代理回传且父会话处理结果并结束轮次后，监听器按任务状态回投终态。遇到 pendingInput 时按问题事件序号去重，问题与审批仍由用户在 DSH Web 处理。已经解决且未送出的提醒可过期。终态由原会话核对业务验收。连接中断先保留进度，在标准错误报告异常。
- 队列按原线程串行。每条通知仅包含固定模板、状态、事件键及会话和运行编号。调用 codex queue --remote … --thread … --resume，忙碌会话等到空闲。Codex 自动开启新轮次会消耗模型额度。回投绝不代答审批。使用 dsh_status 时须指定 session_id 和 run_id。
- 故障时先查 wake_routes 和 wake_outbox。pending 表示等待，sending 表示尚未确认 CLI 结果，accepted 表示已受理或轮次进行中，handled 表示在目标线程看见含事件标记的用户消息且该轮已完成，turn_failed 表示回投轮失败，obsolete 表示提醒已过期。handled 不代表项目验收通过，也不保证模型成功读取 DSH 结果。对 turn_failed 应人工核对，避免自动重复执行。
- 重启先查询目标线程历史和排队消息。对发送结果不明的事件等待 60 秒，优先启动同一队列项。只有线程空闲、没有投递证据并复读历史仍未命中时才补投。禁止人工重复发送同一事件。SQLite 与 Codex 之间没有分布式事务；若服务重置、线程删除、历史与队列均丢失或不再保留事件标记，无法保证严格恰好一次。保留可追溯的 attach.sqlite，勿清空状态目录。
- 验证：npm test，npm run test:attach。实机用同工作区两个独立持久线程、隔离 state_dir 和单独测试会话。核对 Web 的实际 cwd、各自的 thread_id、每个事件在目标历史中的唯一用户消息、turn_id、处理结果和对侧零命中。测试停机间结束，以及入队成功后、本地回执写入之前退出两种场景。

[双会话实机记录与证据边界](doc/codex-wake-validation.md)

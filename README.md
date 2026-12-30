# DSH MCP Server

本工程使用 TypeScript、官方 `@deepseek-ai/dsh-sdk-client` 和官方 `@modelcontextprotocol/sdk`。已实现 DSH SDK 控制层、标准 MCP stdio 接入、独立常驻任务服务及 SQLite 持久状态。

## 运行模式：attach（缺省）与 spawn（显式）

配置中的 `mode` 字段决定 `serve` 的执行通道，缺省为 `attach`：

- **attach（缺省）**：`serve --stdio` 由本进程直接通过 HTTP 连接已运行的 DSH Web 实例（配置 `gateway.base_url`，可含 `host_file` / `token_file`），不 spawn DSH 子进程，也不再需要 daemon。没有 `mode` 字段的配置即按 attach 解析，因此必须提供 `gateway` 节（至少 `base_url`），否则配置解析失败。attach 下 `dsh_runtime_info` 回报 `mode: "attach"` 与 `spawn_capable: false`；提问与审批直接在 Web GUI 中作答，`dsh_respond` 为退役桩。
- **spawn（显式）**：仅当配置显式写 `"mode": "spawn"` 时走旧路径——本地 daemon 加 spawn 的 DSH 运行时。本 README 其余章节（daemon 启动、`doctor`、`smoke`、SDK 版本对齐等）描述的是该模式；attach 下不适用。

Attach 委派由 DSH 主会话主动报告。即使主轮正常结束、父子会话全部空闲，原任务仍保持开放。监听器只在符合条件时向原会话发一次自查。只有根会话调用 `mcp__dsh__report` 提交 `kind: "final"`，主历史中的调用 ID、参数、成功结果和独立回执通过核验，且该轮正常结束，才会回投 `completed`。自然语言、子代理提交和等待超时均不能替代这条证据。业务交付由调用方另行验收。

需要 Codex 决策时使用 `kind: "handoff"`；等待外部触发时用 `mcp__dsh__register_wait`。工具返回 pending_verification 后等待主历史核对。超时用 `mcp__dsh__report_status` 查询，最多重试两次同一 report_id 和相同内容，每次请求独立取回执。连续超时保持待核验。

### Attach 委派状态

查看 `dsh_status`、`dsh_wait`、`dsh_events` 或 `dsh_list` 的 sessions 条目时，先看 state 和 tracking.terminal。tracking.parent_turn 表示父历史最近的轮次边界（started、idle、unknown）。unsettled_children 列出待结算子会话 ID，delivered_start_unknown 标出其中已送达、启动未确认的续派。pending_settlements 列出父会话尚未消费的结算消息 ID。离线列表可能使用缓存。

子代理续派成功只说明已送达。父会话消费结算通知后继续跟踪同一 run。请核对 report_state、review_state、waiting_external、delivery_state 和 observed_cursor。正常父轮结束没有最终报告时，watch 复核父子状态、队列与待审批项后才投递自查。自查仍无结论时只提醒一次。子会话状态不可读时保留待核查标记。最终报告若仍有未结算项，请同时检查 outcome 和报告证据。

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
npm run test:attach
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

attach 部署共三个 CLI 入口，共用同一份配置与 `state_dir`：

| 入口 | 命令 | 职责 |
| --- | --- | --- |
| `serve` | `node dist/cli.js serve --stdio --config PATH` | 标准 MCP stdio 服务，供 MCP 客户端调用全部 `dsh_*` 工具。 |
| `watch` | `node dist/cli.js watch --config PATH [--once]` | 常驻监听器：推进任务状态、空闲自查与终态回投 Codex 线程（见下文「启动与停止」）。 |
| `reports` | `node dist/cli.js reports --config PATH` | 独立 stdio MCP 服务（`dsh-reports`），把 `report`、`register_wait`、`report_status` 暴露给被委派的 DSH 根会话，负责暂存与验证状态记录。 |

DSH Web 的 MCP 客户端须以服务名 `dsh` 拉起 `reports`。根历史的工具名依赖这个名字。`watch` 与 `reports` 在同一库内均须有最近 30 秒的心跳，缺任一项时拒绝新委派。心跳只能证明进程已连接，正式部署时还须核对主会话可见工具。后文的 daemon 和 SDK 恢复说明仅用于显式 spawn 模式。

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

### 状态库 attach.sqlite（schema v2）

新版 attach 使用独立的空 state_dir，初始化 attach.sqlite（user_version=2、protocol_v2 标记表）。旧库或同目录存在 tasks.sqlite 会被拒绝。旧实例与未完成 run 由操作者另行接管。保留原目录，不迁移、不补投、不覆盖。回滚应切回原配置和原库。请保管好新版数据库及回执记录。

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

以下为 attach 工具。部署步骤见 [Windows 配置](doc/client-setup.md)。

| 工具 | 用途 |
| --- | --- |
| `dsh_runtime_info` | 获取网关连通性、模型目录及可选执行配置。 |
| `dsh_start` | 提交任务，立即取得 session/run ID。 |
| `dsh_send` | 向空闲会话发送新的任务或修订消息。 |
| `dsh_status`, `dsh_wait`, `dsh_events`, `dsh_list` | 查询进度、有限等待、分页读取通知及会话列表。 |
| `dsh_respond` | 退役桩：提问与审批一律在 DSH Web GUI 作答。 |
| `dsh_cancel` | 停止活动轮次；网关会话缺失视为已结束。 |
| `dsh_close`, `dsh_resume` | 本地关闭标记及状态别名。 |
| `dsh_continue` | 继续绑定的未收口 run；带 wait_id 恢复已登记的外部回调。 |
| `dsh_resolve_delivery` | 运维者显式确认或重试投递不明的通知；重试可能造成重复送达。 |

dsh_start 和 dsh_send 创建新 run。已有开放委派时使用 dsh_continue，沿用原 session_id 和 run_id。审批、提问请在 DSH Web 处理。dsh_wait 超时仅返回进度。completed 表示主会话报告已核验并正常收口，投递与业务验收另查。下方工作区同步、daemon 恢复和真实模型测试章节仅说明 spawn 模式。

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

`dsh_status`、`dsh_wait` 和 `dsh_list` 返回 `web_workspace`：`not_queued` 表示还未提交归属请求，`pending` 表示等待 Web 处理，`attached` 表示 Web 已确认归属并提供工作区 ID、路径和标题，`rejected` 表示校验拒绝，`unavailable` 表示读取状态失败。归属确认记录的是首次成功关联；用户在 Web 中删除或调整工作区后，历史确认不会自动重写其操作。DSH Web 的 workspace/create 返回 workspace.workspaceId，新建会话必须使用这个 ID，且返回目录须与授权的物理目录一致；ID 为空或路径不符时拒绝建会话，已有会话不会迁移目录。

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

## Codex 原会话通知（attach）

[Windows 部署、登录自启和回滚](doc/client-setup.md)

使用受信任的回环 App Server，在 attach 配置中设置 codex_wake_url 和独立 state_dir。serve、reports 和 watch 读取同一配置，每个库仅运行一个常驻监听器：

```powershell
node dist/cli.js watch --config $configPath
```

watch --once 只执行一次检查，无法替代常驻心跳。现用服务切换前应单独安排部署。不要同时用不同协议的进程访问同一状态库。

### 投递语义与排查

- 原 Codex 线程主动调用 `dsh_cancel` 后，若返回 `state=cancelled` 和 `cancel_receipt`，请立即用返回的 `session_id`、`run_id` 和 `ack_receipt=cancel_receipt` 再调用一次 `dsh_cancel`。确认操作幂等，只登记回执。监听器也会从原线程中核对已成功的取消工具结果，匹配会话、run 和回执。已确认时取消通知显示 `acknowledged`，保留 run 的取消终态。取消响应返回后至少预留 30 秒，仍无确认则按原路补投一次。已经开始入队的事件继续对账，迟到的确认无法撤回它。Web 取消和其他线程发起的取消保留原有通知。
- 首次投递前若 Codex 读取历史返回 -32600，监听器会另查原线程元数据。无法安全判断时进入 `thread_unavailable`，每 30 秒重新探测。检查 `dsh_status.deliveries`，在原线程发送首条消息后等待自动恢复。如果线程从未持久化且无法重新打开，直接通过 `dsh_status` 查看结果；系统不会将通知转给其他线程。已经尝试过入队的事件继续按原投递记录核对，不能按空白线程处理。


- dsh_start、dsh_send 通过 SDK 的 _meta.threadId 绑定目标线程。没有来源的 run 不创建回投，仍可查询状态。dsh_continue 与 dsh_resolve_delivery 校验原线程。
- 等待审批、接手、跟踪异常和自查未解决分别去重。取消、异常和正常完成共用每个 run 唯一的 :end，正文区分原因。已登记的接手请求不会仅凭内部续轮自动作废。提醒只携带固定模板和事件标记，Codex 应读取 dsh_status 核对原报告。
- 发送前保存 client_id，调用 thread/queue/add。按 thread/read 的用户消息和 thread/queue/list 中的原项复查，核对线程、事件标记和客户端 ID。队列项需要恢复时按原 ID 启动。handled 只表明 Codex 轮次已完成。
- 两边都未命中时保持 delivery_unknown 并退避查询。禁止按超时自动重发。操作员核对后才可通过 dsh_resolve_delivery 明确确认或重试，重试可能产生重复消息。

[双会话验证记录与证据边界](doc/codex-wake-validation.md)

# 通用 DSH MCP Server 开发方案

## 审查摘要

- 建立独立的本地 DSH MCP Server，向 Codex、Claude Code、具备 MCP 客户端能力的 DSH 和其他 Agent 提供统一的任务、会话及交互接口。
- 本机 NVM 环境下实际运行的 Node.js 为 `v26.13.1`，DSH 为 `0.3.0-rc.4`。另一个 Node.js 版本 `v24.14.0` 安装了 DSH `0.2.2-rc.5`。
- 正常用户环境实测 `node -p "JSON.stringify({version:process.version,execPath:process.execPath})"` 返回当前真实 Node.js 路径，`dsh --version` 返回当前 DSH 版本，可作为启动预检依据。
- Codex 沙箱中的同一 NVM shim 返回 `No active Node.js version is configured`。需要在正常用户环境中运行 DSH 服务，并验证各 MCP 客户端与该服务的连接权限。
- DSH SDK 已提供持久化会话、提示词、事件、问答和审批接口。`0.3.0-rc.4` 新增的 `sdk-preset` 支持 Web Agent preset 组合。具体协议见附录 A。
- 采用 TypeScript、官方 MCP TypeScript SDK（`@modelcontextprotocol/sdk`）和官方 DSH TypeScript SDK（`@deepseek-ai/dsh-sdk-client`）。官方 DSH SDK `0.3.0-rc.4` 已验证可以匹配本机运行时。
- 使用独立常驻任务服务和标准 MCP stdio 接入，支持多客户端、长任务、断开后查询与恢复；按需增加本地 Streamable HTTP 接入。
- 当前默认 Node.js 是唯一可用运行时。NVM 切换前停稳服务，切换后重启并检查当前版本与 SDK 依赖的兼容性，历史会话通过当前 DSH 的原生恢复能力恢复。
- MVP 仅以当前 DSH `0.3.0-rc.4` 为实现及验收基准，支持其 preset 扩展。升级后按普通依赖更新流程验证 SDK 兼容性。
- 第一至第三阶段均已实现，项目位于独立 Git 仓库 `E:\code\lvfeng\dsh-mcp-server`。当前任务服务实现以 Windows 为验收环境，第四阶段负责实际配置部署与项目协作流程验收。

## 1. 目标与交付范围

用户通过任何支持 MCP 的 Agent 讨论需求并确认方案，主控 Agent 将明确的实施任务交给本地 DSH，跟踪执行、检查结果、提出修订意见，直至用户要求的验收目标完成。

### 1.1 通用能力

| 能力 | 交付要求 |
| --- | --- |
| 外部 Agent 泛用性 | 使用标准 MCP 协议与工具 schema。服务无需识别 Codex 私有 API 或依赖某个宿主的内部会话机制。 |
| DSH Agent 泛用性 | 支持已配置的 DSH provider、model、reasoning effort、profile 和可用 preset；按工作任务选择执行配置。 |
| 任务实施 | 指定工作区、提交文本任务、执行、查询进度、获取最终结果，在原会话上追加指令。 |
| 人机交互 | 将 DSH 提出的问题及审批请求交给调用方处理，适配具备不同交互能力的 MCP 客户端。 |
| 生命周期 | 支持任务持续运行、重新连接、会话恢复、取消及进程清理。 |
| Node.js 环境 | MCP 和 DSH 均使用当前默认 Node.js，切换后重新启动服务；客户端配置路径保持稳定。 |
| 本地项目兼容 | 保留 DSH 项目指令、技能、既有模型配置及经验证的 hooks、MCP 等能力。 |

第一版以 Windows 本机开发为验收环境。远程网络执行、第三方 Agent 执行后端、浏览器 GUI 操作及自动发布属于后续可选能力，本期无需实现。

### 1.2 参与方职责

| 参与方 | 职责 |
| --- | --- |
| 用户 | 确认需求及方案，决定需要人工参与的实施问题和审批事项。 |
| 主控 Agent | 制定任务说明与验收条件，调用 MCP，审查实施结果，发出修订指令。 |
| DSH MCP Server | 启动环境检查、会话关联、任务提交、事件回传、交互转发、进程及持久状态管理。 |
| DSH | 加载自身配置和项目上下文，执行模型推理与工具调用，持久化原生会话。 |

核心 MCP Server 保持任务中立，规划、编码、测试、审查或调研均由调用方任务内容决定。Codex 专属协作 skill 作为可选消费方资产单独编写。

## 2. 总体设计

```mermaid
flowchart TB
    subgraph Clients [MCP 客户端]
        A[Codex]
        B[Claude Code]
        C[其他 Agent / DSH]
    end
    A --> S[MCP stdio 接入进程]
    B --> S
    C --> S
    S <-->|本机 IPC| D[DSH MCP 任务服务]
    D --> M[任务与会话管理]
    M <--> DB[(状态与事件库)]
    M --> R[官方 DSH TypeScript SDK]
    N[NVM 当前默认 Node.js] --> D
    N --> V[当前 DSH 安装]
    V --> R
    R <--> E[DSH 会话进程 A]
    R <--> F[DSH 会话进程 B]
    E --> W[本地项目工作区]
    F --> W2[其他项目工作区]
    E --> H[DSH_HOME / 原生会话]
    F --> H
```

### 2.1 稳定的服务入口

创建独立 TypeScript 工程，使用标准 npm 依赖与锁文件，通过 `tsc` 构建 JavaScript 入口 `dist/cli.js`。服务及 DSH 子进程均使用当前默认 Node.js。MCP 官方 SDK 负责协议、工具注册、stdio 传输及数据类型；DSH 官方 SDK 负责运行时启动、JSON-RPC 通信、模型事件、双向问答和生命周期管理，应用代码集中实现任务管理与 MCP 工具封装。

同一个 JavaScript CLI 入口提供以下子命令（规划中的接口）。

| 子命令 | 用途 |
| --- | --- |
| `node dist/cli.js serve --stdio --config <path>` | 作为标准 MCP stdio 接入进程，由任意客户端启动，通过本地 IPC 调用任务服务。 |
| `node dist/cli.js daemon --config <path>` | 运行单实例本地任务服务，独立持有 DSH 子进程和任务状态。若已有任务服务，防止重复启动。 |
| `node dist/cli.js daemon status/stop --config <path>` | 查询常驻任务服务状态或请求有界停止。 |
| `node dist/cli.js doctor --workspace <path>` | 检查当前 Node.js、DSH 安装、SDK 版本、profile、IPC 和协议兼容性，输出脱敏诊断。 |

任务服务在 Windows 正常用户身份下启动，通过本地命名管道和每次启动生成的令牌认证连接。默认状态目录是当前用户主目录的 `.dsh-mcp-server/<配置路径摘要>/`，自定义 `state_dir` 需要使用当前用户私有目录。使用稳定命名管道进行 OS 单实例约束，实际 MCP 数据连接使用随机命名管道。首次部署时验证各客户端能否连接该管道；客户端不具备管道访问能力时，可以在用户确认后使用标准 Streamable HTTP 作为本地接入方式，限制为回环地址并启用客户端认证和 Origin 验证。接入许可由宿主及本机策略决定。

运行中的任务归本地任务服务所有。调用方关闭或 MCP stdio 连接断开后，已提交任务继续执行；重新连接可以按 ID 查询结果。任务服务关闭时执行有界的正常退出，并对未完成任务记录中断状态。后续可配置用户登录时自动启动，安装和启动的权限使用正常本机机制。

### 2.2 SDK 依赖与实现边界

| 依赖 | 责任 |
| --- | --- |
| 官方 MCP TypeScript SDK | 工具注册、调用契约、MCP 能力协商、stdio 传输以及后续可选的 Streamable HTTP。 |
| `@deepseek-ai/dsh-sdk-client` | 优先使用 `DeepSeekHarness` 高层 API 执行任务；多轮任务、状态控制及双向交互需要的底层能力使用其公开 `HarnessClient` API。 |
| TypeScript 与 Node.js 标准库 | 类型检查、构建、任务状态管理、文件持久化和本机 IPC。 |

直接使用 SDK 的公开导出及类型，避免重复实现 JSON-RPC 分帧、请求关联、SDK 子进程关闭等已有逻辑。第一阶段核对 npm 可用版本及其显式运行时入口参数；限制 SDK 的运行时定位行为，使其驱动当前默认 Node.js 版本下安装的 DSH。第一阶段可直接通过 stdio 原型验证 SDK，后续在同一工具接口下引入常驻任务服务。

## 3. 当前默认 Node.js 与 DSH

### 3.1 启动约定

当前默认 Node.js 为唯一可用的 Node.js。MCP 入口与任务服务均由正常用户环境中的 `node` 启动。SDK 负责创建 DSH 运行时，需要明确指定当前默认 Node.js 全局安装的 DSH 入口，避免 SDK 自动选择与本机 DSH 不同的项目内运行时。

服务启动时完成轻量预检即可。

1. 使用 `process.version`、`process.execPath` 记录服务实际运行的 Node.js 及路径，检查与正常环境中的默认 Node.js 一致。本机客户端必要时直接配置已确认的 NVM 稳定 shim 路径 `D:\ProgramFile\nvm\.nodejs\node.exe`。
2. 使用 `dsh --version` 和当前 npm 全局包根目录确认 DSH 已安装。读取该包的 `package.json` 中 `bin.dsh`，通过 SDK 的公开运行时入口配置使用该安装，并用 SDK 公开接口完成握手检查。
3. 记录当前 Node.js、DSH 及 DSH SDK 客户端版本，作为诊断信息提供给调用方。缺少 DSH 或 SDK 无法驱动当前 DSH 时报告明确错误，依照正常依赖安装或更新流程处理。

全局 DSH 安装仍由用户通过 npm 管理。项目依赖锁定 SDK 与构建工具版本。第一版以当前 `0.3.0-rc.4` 为基准验证 `sdk` 与 `sdk-preset`。若该版本的官方 SDK 客户端没有对应发布包，阶段一核实官方可用的同源 SDK 分发方式及版本兼容性。

### 3.2 版本切换

| 场景 | 行为 |
| --- | --- |
| 使用 NVM 切换默认 Node.js | 停稳现有 MCP 和 DSH 任务进程，完成 NVM 切换后重启服务。 |
| 切换后的 Node.js 已安装 DSH | 服务启动检查通过即可使用当前安装的 DSH。 |
| 当前 Node.js 未安装 DSH | 报告缺少 DSH，请用户按现有安装方式安装。 |
| 当前 DSH 升级 | 验证对应官方 SDK 版本兼容性，必要时更新项目依赖并重新构建服务。 |
| 恢复历史会话 | 通过当前 DSH 和 SDK 原生接口恢复；无法恢复时报告实际错误。 |

客户端使用同一 JavaScript 入口及默认 Node.js 命令。此约定将版本切换视为正常开发环境变更，省去常驻服务热切换、旧版本绑定、运行时选择器、版本矩阵与跨版本并行控制等额外机制。

## 4. MCP 工具契约

所有客户端均可通过 `tools/list` 发现以下工具。基础契约采用 MCP 工具调用与结构化 JSON 结果，同时提供文本表示以兼容不消费结构化结果的客户端。任务查询使用业务 ID 和事件游标；MCP 连接 ID 与 DSH 会话 ID 各自独立。

| 工具 | 主要输入 | 返回与执行语义 |
| --- | --- | --- |
| `dsh_runtime_info` | `workspace?`, `execution_profile?` | 当前 Node.js、DSH、可用执行配置以及运行时能力，附服务版本和必要诊断。 |
| `dsh_start` | `workspace`, `task`, `execution_profile?`, `request_id?` | 创建业务会话和运行任务，及时返回 `session_id`、`run_id`、受理状态。 |
| `dsh_send` | `session_id`, `message`, `request_id?` | 在原会话上开启下一轮任务；活动轮次未完成时返回忙碌状态及已有 `run_id`，避免多客户端输入串扰。 |
| `dsh_status` | `session_id`, `run_id?` | 当前会话与指定轮次的状态、运行时、最近活动、待处理用户交互、结果摘要。 |
| `dsh_events` | `session_id`, `run_id?`, `cursor?`, `limit?` | 分页读取消息、工具调用、错误和状态历史，返回下一游标。 |
| `dsh_list` | `workspace?`, `status?`, `cursor?` | 查询这个 MCP 服务管理的会话及任务，便于客户端重连后定位。 |
| `dsh_wait` | `run_id`, `timeout_ms?` | 有界等待状态变化或任务终态，超时返回当前状态，调用方可继续查询。 |
| `dsh_respond` | `session_id`, `interaction_id`, `response` | 回答 DSH 当前问题或处理一次审批，校验关联的会话、问题 ID、合法选项及是否仍有效。 |
| `dsh_cancel` | `session_id`, `run_id?` | 中止活动任务；返回实际中止或清理状态，并提示工作区可能存在部分修改。 |
| `dsh_close` | `session_id` | 关闭空闲 DSH 运行时、释放资源，保留会话历史以供恢复。 |
| `dsh_resume` | `session_id` | 使用当前 DSH 恢复持久会话并返回当前状态。 |

`execution_profile` 为本机预配置的执行配置名称，默认 `default`。常规输入采用文本任务；DSH SDK 原生支持的图片或 `/goal` 等原生命令可在第一版核心完成后通过明确的能力参数扩展。具备高级能力的 MCP 客户端可以使用可选进度通知等特性，基础工作流仍以常规工具查询和有限等待完成。

### 4.1 调用示例

以下为规划中的工具请求示例。具体项目路径与执行配置由用户本机授权和配置决定。

```json
{
  "workspace": "E:\\code\\example-dev",
  "execution_profile": "coding",
  "request_id": "implement-approved-plan-001",
  "task": "实施 doc/plan/feature-plan.md 中已确认的方案。完成相应代码和测试，报告修改文件、检查命令、退出状态、遗留问题。"
}
```

受理响应应立即返回稳定的 ID，以使主控 Agent 可以并行完成审查准备工作或继续与用户沟通。

```json
{
  "session_id": "session-example-001",
  "run_id": "run-example-001",
  "state": "queued",
  "workspace": "E:\\code\\example-dev"
}
```

调用方随后使用 `dsh_wait`、`dsh_status`、`dsh_events` 获取结果，并用相同 `session_id` 调用 `dsh_send` 提交修订意见。

### 4.2 MCP 客户端接入

客户端注册配置使用默认 Node.js 命令、稳定的 JavaScript 入口绝对路径和本地可信配置文件。不同客户端按各自的 MCP 配置格式填写以下通用字段。

```json
{
  "mcpServers": {
    "dsh": {
      "command": "node",
      "args": ["C:\\Tools\\dsh-mcp-server\\dist\\cli.js", "serve", "--stdio", "--config", "C:\\Tools\\dsh-mcp-server\\config.json"]
    }
  }
}
```

以上路径是部署位置示例，实际安装路径由部署配置确定。`node` 指向当前默认 Node.js；Windows 客户端如果容易选中内置 Node.js，可以将 `command` 配置为本机 NVM 的稳定 shim 路径。切换版本并重新启动服务后，客户端继续使用这一入口。DSH 作为主控 Agent 时允许在独立客户端 profile 中配置该 MCP Server；受委派的 DSH 执行 profile 默认不再挂载这一个 MCP Server，规避意外的无限递归委派。

## 5. DSH SDK 适配与会话管理

### 5.1 协议对应关系

基于官方 `@deepseek-ai/dsh-sdk-client` 公开 API 和类型实现，以下表格列出预期使用的 SDK 底层语义，以本机 `dsh-sdk-protocol` 安装包为协议参考。由 SDK 管理 JSON-RPC 传输及请求生命周期。

| 服务能力 | DSH SDK 实现方式 |
| --- | --- |
| 创建并提交会话 | `initialize` 后，用服务生成的 DSH session ID 调用 `session/prompt`。支持的版本可以使用 `session/query` 执行原生命令。 |
| 会话恢复 | 调用 `session/resume`，验证工作区、会话 ID、模型、preset 和运行时兼容性。 |
| 等待结果 | `session/wait` 与持久化轮次结束事件联合判断。`/goal` 由 `session.query.completed` 的相关标识判断命令活动完成。 |
| 进度 | 消费 `session.event`、`session.status` 和可用的子 Agent 通知。 |
| 问答 | 宣告 `capabilities.userQuestions` 后处理 `user-question/ask`、`user-question.cancelled`。 |
| 审批 | 宣告 `approvalRequests` 后处理 `approval/request`，按 DSH 原生合法结果应答。 |
| 关闭/取消 | 支持 `shutdown` 的正常停稳，必要时清理本服务拥有的进程树。SDK `0.3.0-rc.4` 的公开方法表未提供单会话 `session/cancel` 或 `session/close`，因此第一版以独占进程生命周期实现。 |
| 任务列表 | 使用 MCP 服务自己的持久会话索引。基础 SDK 方法表未提供会话列表，原生 DSH 全局会话浏览可在后续通过经过验证的 ACP `session/list` 集成。 |

DSH SDK 集成模块使用官方类型将 SDK 事件、返回结果和错误映射为 MCP 的任务业务数据。ACP 在本机版本也提供原生 `session/cancel`、`session/list` 和 `session/close`，未来若需要更细粒度的多会话共享进程，可评估 ACP 作为另一适配器；采用它前需核实原生命令及用户问答能力差异。

### 5.2 会话及运行任务的关系

- 每个并发活动业务会话初期使用独立 DSH SDK 进程。SDK 的 `initialize` 绑定该进程的 provider、model 和默认工作目录，这种安排便于隔离工作区、模型、权限及取消影响。
- `session_id` 为 MCP 服务的稳定会话标识，与其保存的 DSH 原生 `sessionId` 关联。`run_id` 标识一次实施或修订轮次。保持原会话上下文，避免每次修订重新发送全部对话。
- MVP 每个会话仅允许一个活动轮次；一条输入对应的 SDK `messageId` 只能证明已入队。服务结合后续事件和等待结果确认轮次完成，避免把空闲或入队回执误判为任务成功。
- 支持同一工作区的多个读任务。写任务并行时要求调用方提供独立工作区或 worktree；服务根据规范化路径校验作用范围，并检测本服务内工作区的并发写冲突。外部 Git 或 DSH Web 操作不属于该锁的控制范围。
- 空闲 SDK 进程可按配置的闲置时限通过 SDK 接口关闭；服务停止时等待其管理的运行时有序退出。

### 5.3 任务状态

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> starting
    starting --> running
    running --> awaiting_user
    awaiting_user --> running
    running --> completed
    starting --> failed
    running --> failed
    queued --> cancelled
    running --> cancelling
    awaiting_user --> cancelling
    cancelling --> cancelled
    starting --> interrupted
    running --> interrupted
    awaiting_user --> interrupted
    cancelling --> interrupted
```

`completed` 表示 DSH 按已验证的协议终止条件完成本轮运行。主控 Agent 仍根据预先确定的验收条件、代码差异和测试证据判断实施是否合格。

取消 MCP 工具调用或查询超时仅停止本次请求的等待；执行任务的中止由 `dsh_cancel` 明确触发。正常关闭收到确认且进程实际退出后再释放会话运行资源。强制清理只针对该服务创建且经所有权核验的子进程树，记录强制停止原因和未确认状态。

### 5.4 提问和批准

DSH 服务端的提问或审批 RPC 可能发生在普通任务执行期间。任务服务持续读取 DSH 双向通道，将等待交互登记为 `awaiting_user` 并公开 `interaction_id`、问题内容、选项及已知审批依据。

- 所有 MCP 客户端都可通过 `dsh_status` 与 `dsh_respond` 完成基本交互；具备 MCP elicitation 能力的客户端可在适当的交互请求中使用标准用户提问机制。
- 普通问题由主控 Agent 根据用户已经给出的需求及权限回答；缺少必要信息时由主控 Agent 向用户确认。
- 涉及授权的审批需要实际授权依据。DSH SDK 的 `approval/request` 提供 `toolName`、可选 `callId` 和 `reason`，不能假定总有完整工具参数；信息不足时不得自动允许。
- 询问超时、取消、无效或过期的授权应答采用 DSH 原生拒绝/取消语义；服务记录结果。连接中断期间任务可等待重连，直至交互被响应或配置的超时到期。
- DSH 模型的原始消息、代码及工具输出作为执行数据传递。主控 Agent 仍依据用户要求和任务权限决定后续操作。

## 6. DSH 执行配置和项目接入

### 6.1 可复用配置

服务启动配置管理工作区授权范围、DSH_HOME、任务策略以及命名执行配置。客户端通常只指定 `workspace` 与 `execution_profile`。

| 配置字段 | 含义 |
| --- | --- |
| `dsh_home` | 使用明确的 DSH_HOME，初始推荐用户既有 `~/.dsh`，兼容测试采用临时 home。 |
| `profiles.<name>.dsh_profile` | 当前 SDK 兼容的 DSH profile。 |
| `profiles.<name>.preset` | `sdk-preset` 等支持该能力的组合配置中可用的 Agent preset。 |
| `profiles.<name>.provider/model` | DSH 已配置并可使用的模型路由。SDK 初始化需要明确提供这两项；通过部署配置选定或经确认从已支持的配置接口发现，缺失时给出诊断。 |
| `profiles.<name>.reasoning_effort` | 可选的模型推理等级。 |
| `profiles.<name>.permission_mode` | 选定 DSH 权限预设。施加方式与版本匹配，确保初次任务之前已经生效。 |
| `profiles.<name>.patches` | 由本地配置明确指定的可信 DSH overlay 文件，如 MCP、hooks、Agent 工具组合等。 |
| `allowed_workspaces` | 用户实际授权的工作区根路径。检查真实物理路径及 Windows 重解析点，避免错误的前缀匹配。 |

`sdk-preset` 在 `0.3.0-rc.4` 提供 `standard`、`chat`、`ptc`、`minimal`、`cordis` 等随附 preset。用启动 overlay 的 `agent-preset-registry.config.default` 选择新会话的默认 preset。恢复已有会话时服从其持久化 preset 及 DSH 原生检查。具体可用配置以当前版本及自定义 profile 为准。

建议提供 `coding`、`review` 等按实际需求配置的执行入口；默认路由、模型和权限由用户现有 DSH 配置与授权决定，MCP 工具代码无需内置任何特定供应商或密钥。配置要求的 preset 不可用时，返回能力不匹配的诊断，由用户调整配置。

### 6.2 复用现有 DSH 配置

现有本机 `~/.dsh/profiles/web` 具备用户自定义配置。该 Web profile 的专属插件、配置项及 hooks 需要在独立的 SDK 兼容 profile 中按需迁入或以 overlay 复用，并经过 `--dump-config`、版本兼容性和实际工具行为验证。`sdk-preset` 可复用 DSH 随附的 Web Agent preset，用户自定义 Web 插件仍需单独确认。

MCP 服务对 DSH_HOME 中的凭据使用 DSH 自身机制，不序列化或通过工具输出 API key。工作区按 DSH 运行时正常指令发现逻辑加载 AGENTS.md、技能及项目文档；调用方应选择正确的工作区根，包括用户现有多仓环境仓。

### 6.3 运行权限

主控 Agent 的工具授权负责是否委派任务，服务配置负责受委派进程的工作区和执行策略，DSH 权限预设负责其工具操作。三者对齐后实现用户授权的自动化执行。

初始执行配置采用经本机验证的工作区写入权限，并保留 DSH 的审批机制。`dsh_start` 和 `dsh_send` 仅提交任务内容与受控配置标识；可执行路径、DSH_HOME、任意 overlay 路径及权限预设由本机配置确定。配置支持用户明确授权更广的项目范围，服务不会因客户端类型而自动增加权限。

## 7. 持久化和恢复

DSH 原生 Session 继续管理完整对话、模型历史和附件。MCP 任务服务持久化自身需要的任务元数据、事件索引和审计信息。第三阶段采用当前 Node.js 内置 SQLite API，使用 WAL、事务及同步持久化，已验证本机 SQLite `3.54.1`。

| 数据 | 用途 |
| --- | --- |
| sessions | 业务 session ID、DSH 原生会话 ID、工作区、执行配置和运行时快照。 |
| runs | run ID、关联 session ID、输入摘要、任务状态、提交状态、消息 ID、时间、结束原因及结果。 |
| events | 单调事件游标、时间、所属 run/session、事件类型、脱敏后的数据。 |
| interactions | 问题/审批关联 ID、待处理状态、响应结果、失效或取消原因。 |
| requests | 可选 request_id、输入摘要、提交状态及相关 run_id，用于重复提交检测。 |

任务提交前持久化标识和输入摘要。调用方使用相同 `request_id` 重试，相同请求返回已有任务；ID 相同但内容不同返回冲突。同一会话只会有一个未结算的提交。从 DSH 发出请求但未收到入队回执时，属于未确认提交，服务保留该状态及已知证据，先核实会话历史再由主控 Agent 决定是否重试，避免重复实现。

服务异常重启后，通过进程所有权、已持久化事件和 DSH 会话恢复能力核对状态；无法证明仍在运行或已经完成的任务记录为 `interrupted` 并返回最后可靠状态。恢复会话保持同一业务 ID，通过当前 DSH 的 SDK 原生恢复方法核实历史可读性及会话状态。

事件接口采用分页而非一次性返回完整日志，状态响应展示最后活动时间与错误摘要。日志保存策略、大小和保留期可配置，避免长期运行造成无界增长。任务元数据与原生会话分别管理，清理服务自己的过期索引不删除用户的 DSH 会话。

## 8. 计划实施阶段和验收标准

创建独立 TypeScript 工程 `dsh-mcp-server/`，通过 npm 和锁文件管理官方 SDK 的版本，编译后发布普通 JavaScript。以下文件为实施规划，具体路径可结合创建时的工程规范调整。

```text
dsh-mcp-server/
  src/cli.ts
  src/runtime.ts
  src/dsh-client.ts
  src/task/
  src/store/
  src/mcp-server.ts
  src/ipc/
  test/
  tsconfig.json
  config.example.json
  doc/
  package.json
  package-lock.json
```

### 阶段一：官方 SDK 接入和运行环境验证

- 目标：验证官方 DSH TypeScript SDK 对当前默认 Node.js 下 DSH 的控制方式，同时建立 TypeScript 及官方 MCP SDK 工程。
- 文件：`src/cli.ts`、`src/runtime.ts`、`src/dsh-client.ts`、`package.json`、`package-lock.json`、`tsconfig.json`。
- 依赖：当前默认 Node.js、全局 DSH `0.3.0-rc.4`、官方 DSH SDK 和 MCP SDK；临时 DSH_HOME、配置好的测试模型或测试用 SDK 进程。
- 验证命令：`npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`node dist/cli.js doctor --workspace <测试路径>`。
- 通过条件：诊断结果与正常用户环境的 `node -p ...` 及 `dsh --version` 一致；使用官方 SDK 显式控制当前 DSH，验证真实 SDK 握手、普通任务、事件、关闭与恢复；测试缺少 DSH、握手失败及中文/空格工作区。确认 SDK 客户端安装及兼容方式后锁定其版本。

**实施记录（2026-12-22，已通过）**

工程已建立在 [dsh-mcp-server](../../README.md)，依赖锁定官方 DSH SDK `0.3.0-rc.4`、MCP SDK `1.32.3`。本机默认 Node.js `v26.13.1`，通过 SDK 的 `dshBin` 参数显式使用全局 DSH 入口 `D:\ProgramFile\nvm\installs\v26.13.1\node_modules\@deepseek-ai\dsh\lib\bin.js`。官方 npm 注册源连接失败后，使用 npm 镜像安装同名同版 SDK，并生成锁文件。

| 验证项目 | 实际结果 |
| --- | --- |
| TypeScript 编译与类型检查 | 通过 |
| 缺少 DSH、中文及空格安装路径单元测试 | 2 项通过 |
| `sdk` 隔离联调 | 握手成功；首次完成/恢复完成各一次；首次返回 15 个会话事件、17 个通知；恢复后返回 9 个会话事件，模拟端点确认恢复历史。 |
| `sdk-preset` 隔离联调 | 同样通过两轮任务及跨进程恢复，实际验证真实 DSH 的 preset profile。 |
| 错误处理 | 两种 profile 均拒绝未知 provider 握手及不存在的 session 恢复请求。 |
| 本机真实模型 | 经用户明确授权，以现有 `zhipu-glm / glm-5.3-flash` 配置执行两轮短任务。同一 session `session-b0ffbd9492b04eab9d55c744b95b9d43` 两次均为 `completed`，事件数分别为 16、9；重启 DSH 进程后正确回忆第一轮随机验证值。 |

隔离联调使用临时 DSH_HOME 与本地确定性 Messages API。真实模型验证使用用户授权的现有 DSH_HOME 和仅包含已配置模型路由的临时 overlay，保留 DSH 原生测试会话，未将凭据复制到工程中。第二阶段可以直接复用 `src/dsh-client.ts` 和 `src/runtime.ts`。

### 阶段二：最小 MCP 闭环

- 目标：通过标准 stdio MCP 工具建立分派、进度查询、审查修订、任务关闭的基础流程，并打通 DSH 双向问答。
- 文件：`src/mcp-server.ts`、`src/task/`、`src/dsh-client.ts`、`config.example.json`、`test/`。
- 依赖：阶段一、官方 MCP TypeScript SDK、可配置的模型与权限策略。
- 验证命令：`npm run typecheck`、`npm test`、`npm run build`、通过独立 MCP 客户端运行 `tools/list` 和核心工具调用。
- 通过条件：标准 MCP 客户端成功发现工具；在明确授权的测试项目中完成一个实际文件修改任务、获得事件和测试报告、在同一 DSH 会话追加修订指令。触发 DSH 提问与审批并验证正确应答。未知会话、超时、取消、权限问题及 SDK 错误返回可诊断结果，下一任务仍可正常执行。

**实施记录（2026-12-22，已通过）**

已实现基于官方 MCP SDK 的 stdio 服务、11 个工具及当前连接内的异步任务与会话管理。入口为 `node dist/cli.js serve --stdio --config <配置路径>`，实现位于 `dsh-mcp-server/src/mcp-server.ts`、`dsh-mcp-server/src/task/manager.ts` 及 `dsh-mcp-server/src/config.ts`。第二阶段的任务和索引由当前 MCP 服务进程持有，服务跨客户端接续与持久业务索引仍依照第三阶段实现。

| 验证 | 实际结果 |
| --- | --- |
| `npm run typecheck`、`npm test`、`npm run build` | 全部通过 |
| `npm run test:mcp` | 独立 MCP SDK 客户端发现 11 个工具；实际 DSH 写入测试文件，通过分页事件与进度查询、请求去重、未授权工作区/未知会话检测、原生恢复、问题回答、审批拒绝以及取消。最终集成会话 ID 为 `session-ea55b84ab7e344eb92d6f5864ef17d2c`。 |
| `npm run test:codex` | 通过本机 Codex app-server 原生 `mcpServerStatus/list` 和 `mcpServer/tool/call` 接口发现并调用服务；真实 DSH 进程完成文件写入，Codex 查询进度及事件后关闭进程、恢复原生会话，再提交续接任务并取得正确结果。 |

Codex 最终验收 thread ID 为 `01a29bb5-95ac-7af3-806a-61cfd558c5e4`，DSH session ID 为 `session-10c00e8ed5c34ab68191f94fa5ac6f78`。两次轮次 ID 分别为 `run-db35005e3db040948692e01cf385aafc` 和 `run-cb90a5117d9847f3b68d8e49156ef2e3`。测试使用真实 Codex、MCP 传输和 DSH 运行时，模型端点为本地确定性 fixture，使用独立临时 Codex 配置与测试工作区进行实际文件操作。真实模型调用已在第一阶段通过，第二阶段也提供 `test:codex -- --live ...` 入口进行真实模型验收。

### 阶段三：常驻任务服务与持久状态

- 目标：使任务脱离 MCP 客户端进程独立运行；实现持久状态、双客户端接续与取消清理。
- 文件：`src/task/`、`src/store/`、`src/ipc/`、`src/mcp-server.ts`、`src/cli.ts`。
- 依赖：阶段二、Windows 本机用户 IPC、SQLite 驱动及进程管理。
- 验证命令：`npm run typecheck`、`npm test`、`npm run build`、`node dist/cli.js daemon`，两个独立 MCP 连接分别提交与查询任务。
- 通过条件：关闭第一个 MCP 客户端后任务继续，第二个客户端按 ID 查询并在同一会话继续工作；同 request_id 的重试产生一条实施任务；未确认提交不会自动重复执行；中途中止后只关闭目标 DSH 进程树，另一个工作区任务不受影响；服务停稳和重启后能够定位历史任务和恢复会话。

**实施记录（2026-12-22，已通过）**

在独立仓库实现 `src/ipc/connection.ts`、`src/ipc/daemon.ts`、`src/store/task-store.ts`，由 daemon 持有 DSH SDK 运行时及 SQLite，多个 stdio 接入进程共享该服务。`src/task/manager.ts` 将每次任务提交、输入摘要、请求去重、轮次状态和事件记录持久化，并在中断后要求显式恢复可能已提交的任务。业务状态和 DSH 原生历史分别保存。

| 验收项目 | 实际结果 |
| --- | --- |
| TypeScript 类型检查、构建、单元测试 | 通过，5 个单元测试包含未确认提交恢复、持久事件保留策略和旧数据库迁移。 |
| 单实例及本地 IPC 认证 | 第二个 daemon 启动被拒绝，错误令牌连接被拒绝。 |
| 独立 MCP 客户端接续 | 客户端 A 提交任务并断开，B 从同一 daemon 读取进度、取得实际文件写入结果和事件游标，在原会话追加任务。 |
| 空闲回收 | DSH 运行时超时关闭，会话仍可恢复。 |
| 正常重启 | 完成任务的 ID、结果、请求去重记录及历史上下文保持一致，重新启动 DSH 后继续会话。 |
| 独立取消 | 两个工作区同时运行任务，取消仅停止目标准备中的 DSH，另一工作区正常完成。 |
| 异常退出及恢复 | 强制终止专用测试 daemon，重启后轮次标记 `interrupted`，旧交互失效，相同请求 ID 返回原轮次；恢复原生会话后继续新任务。 |
| SQLite 完整性 | `PRAGMA integrity_check` 返回 `ok`，所有测试轮次均具有输入摘要，重启后无遗留待处理交互。 |
| MCP 与 Codex 回归 | 标准 MCP 客户端和实际 Codex app-server 均完成任务分派、查进度、写入测试文件和续接；独立 MCP 客户端恢复 Codex 创建的会话。 |
| 官方 SDK 兼容 | `sdk` 和 `sdk-preset` 隔离 smoke 回归均通过。 |

最终常驻服务集成测试业务会话为 `session-000e4396022742308845eca5cc461fcb`，异常中断轮次为 `run-e839e5c56b2841baa16dc56168547c9d`，正常停止时的活动轮次为 `run-4feb470e12204881b6240333750b8668`。测试均使用隔离的本地模型 fixture、真实 Codex/MCP/DSH 进程以及真实 SQLite 文件，测试 daemon 已停止。生产环境的 Codex 配置注册和实际项目配置复用属于第四阶段。

### 阶段四：配置复用与交付验收

- 目标：形成可安装、可构建的 Node.js 应用，完成真实主控 Agent 和多 DSH 执行配置的验收。
- 文件：`config.example.json`、`doc/usage.md`、`doc/client-setup.md`、可选 Codex 协作 skill；发布 `dist/` 及 npm 依赖清单。
- 依赖：阶段三、用户确认的本地安装位置、实际使用的 MCP 客户端、DSH SDK 执行配置。
- 验证命令：`npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`node dist/cli.js doctor --workspace <用户测试项目>`；通过 Codex 与另一个独立 MCP 客户端执行完整协作流程。
- 通过条件：两个不同 MCP 客户端无需服务端专属协议适配即可调用；正常启动和停止服务可复用当前默认 Node.js 与 DSH；DSH `0.3.0-rc.4` 至少验证两个可用 Agent preset 或两套不同的模型/执行配置；项目技能、必要 MCP、hooks 与执行权限按明确配置工作；依据已确认的实际需求完成方案分派、实现、审查、修订、验收。

**实施记录（2026-12-22，正式配置已完成，真实模型协作验收暂停）**

- 第三阶段已提交至 Git，提交 `68bc88f`。
- 用户确认正式服务允许 `E:\code\lvfeng` 下的项目，生产配置存于 `C:\Users\Adminstrator\.dsh-mcp-server\config.json`，采用原有 DSH_HOME 及 `zhipu-glm / glm-5.3-flash` 路由的独立 overlay，仅复用凭据引用。
- Codex 全局已注册 `dsh`，使用实际 NVM 稳定 shim 及新仓库的 `dist/cli.js`。正式 daemon 已正常启动。
- 实际 Codex app-server 无模型探针通过，发现全部 11 个工具，成功调用 `dsh_runtime_info` 和 `dsh_list`。`default` 与 `coding` 分别使用 `sdk`、`sdk-preset`，DSH `--dump-config` 已检查两个组合中 GLM 路由有效，后者启用 preset registry。
- 用户确认真实模型调用暂停。本次没有提交模型任务、创建 DSH 实施会话或修改测试项目文件。实际 Codex 方案分派、真实 GLM 实施、审查、修订及项目 hooks/MCP 行为验收待用户恢复该项工作后执行。
- 详细配置及复核命令见 [Codex 正式 MCP 接入](../client-setup.md)。

可选后续增强包括本地 Streamable HTTP 接入、经验证的 ACP 会话浏览/接管、完整多模态输入和额外操作系统支持。这些增强由实际使用需求决定。

## 9. 需要确认的关键取舍

| 事项 | 推荐默认值 | 其他选择及代价 |
| --- | --- | --- |
| 任务是否独立于主控客户端 | 第一版完整交付包含常驻单实例任务服务，支持断开重连。 | 仅 stdio 直接子进程方式开发更快，客户端退出及多客户端接续能力有限，后续迁移代价是补齐持久管理。 |
| 已有 DSH 数据复用 | 经验证后使用用户现有 DSH_HOME，独立配置 SDK 执行 profile。 | 独立 DSH_HOME 可隔离测试数据和配置，需要显式配置模型、凭据和项目相关工具，历史会话也分属不同 home。 |
| 外部已有 Web 会话接管 | 第一版管理 MCP 创建的会话。 | 可通过 ACP 或已验证的原生恢复接口扩展，必须解决会话占用、跨 profile 及模型配置兼容。 |

以上默认值足以开展前两个阶段的原型验证。正式安装位置、项目授权范围与默认模型/权限配置，在部署阶段根据用户实际环境决定。Node.js 版本管理遵循用户确认的当前默认版本约定。

## 附录 A. 依据与可复现命令

### A.1 本机事实验证

以下命令已经在正常用户环境中执行成功。

```powershell
node -p "JSON.stringify({version:process.version,execPath:process.execPath})"
dsh --version
where.exe node
where.exe dsh
```

实际结果为：

```text
{"version":"v26.13.1","execPath":"D:\\ProgramFile\\nvm\\installs\\v26.13.1\\node.exe"}
0.3.0-rc.4
```

两套已安装 DSH 的清单位于：

- `D:\ProgramFile\nvm\installs\v26.13.1\node_modules\@deepseek-ai\dsh\package.json`
- `D:\ProgramFile\nvm\installs\v24.14.0\node_modules\@deepseek-ai\dsh\package.json`

本方案依据的 `0.3.0-rc.4` 本机协议文件，可以通过以下路径复核。`<pkg>` 为 Node.js 26 安装目录下的 `node_modules/@deepseek-ai/dsh`。

| 本机文件 | 依据 |
| --- | --- |
| `<pkg>/README.zh.md` 和 `package.json` | CLI 启动语义、profile 与 DSH 入口。 |
| `<pkg>/node_modules/@deepseek-ai/dsh-sdk-protocol/src/types.ts` | `InitializeParams`、请求表、消息类型及扩展参数。 |
| `<pkg>/node_modules/@deepseek-ai/dsh-sdk-protocol/README.zh.md` | JSON-RPC 方法及通知、等待及问答行为。 |
| `<pkg>/node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/README.zh.md` | SDK 会话所有权、恢复、原生命令、审批及生命周期。 |
| `<pkg>/node_modules/@deepseek-ai/dsh-sdk-preset/README.zh.md` | preset、兼容性与启动 overlay 选择。 |
| `<pkg>/node_modules/@deepseek-ai/dsh-acp/README.zh.md` | ACP 的会话列表、取消、关闭和自动化支持边界。 |

第一阶段的 SDK 依赖安装、真实模型任务及会话恢复，以及第二、三阶段的 MCP 工具、常驻服务和 SQLite 持久状态均按第 8 节实际验证。

### A.2 公开资料

- [MCP Transport Specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [MCP Tools Specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- [MCP Elicitation Specification](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)
- [官方 MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [DeepSeek Harness TypeScript SDK](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/sdk/client)
- [Node.js 命名管道与 IPC](https://nodejs.org/api/net.html)
- [Node.js 内置 SQLite API](https://nodejs.org/api/sqlite.html)

DSH 公开仓库随版本更新，实施时以本机实际发现的运行时和对应版本的协议文件为兼容性基准。

# DSH MCP Server

本工程使用 TypeScript、官方 `@deepseek-ai/dsh-sdk-client` 和官方 `@modelcontextprotocol/sdk`。当前完成 DSH SDK 控制层及标准 MCP stdio 服务。第三阶段将增加常驻任务服务和持久状态索引。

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
```

`smoke` 通过本地模拟 Messages API 驱动真实的本机 DSH 运行时，并验证 SDK 握手、任务返回、会话事件、失败握手、未知会话、工作目录和跨进程会话恢复。测试 home 和工作区在 `.smoke/` 中创建并保留，以便诊断。

`test:mcp` 经官方 MCP SDK 客户端调用 11 个工具，验证实际工作区文件写入、状态与事件分页、输入去重、非法工作区、原生会话恢复、用户问题、拒绝审批和取消。`test:codex` 启动本机 Codex app-server，使用其 `mcpServerStatus/list` 和 `mcpServer/tool/call` 接口实际连接同一个 MCP Server，完成分派、查询、文件写入、关闭和续接。默认测试使用隔离的模拟模型与真实 DSH 进程，无需外部模型请求；Codex 测试配置存于临时 CODEX_HOME。

## 通用 MCP 服务

复制 `config.example.json` 为使用者的配置文件，根据现有 DSH 设置填写模型路由、DSH_HOME、可信 patch 和授权工作区。配置中的相对路径以配置文件目录为基准，MCP 工具调用的 `workspace` 应使用项目绝对路径。

当前 NVM 默认 Node.js 下执行：

```powershell
node dist/cli.js serve --stdio --config C:/path/to/config.json
```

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

| 工具 | 用途 |
| --- | --- |
| `dsh_runtime_info` | 获取当前 Node.js、DSH、SDK 版本及可选执行配置。 |
| `dsh_start` | 提交任务，立即取得 session/run ID。 |
| `dsh_status`, `dsh_wait`, `dsh_events`, `dsh_list` | 查询进度、有限等待、分页读取通知及会话列表。 |
| `dsh_send` | 向空闲会话发送新的任务或修订消息。 |
| `dsh_respond` | 回答原生 DSH 问题或单次审批请求。 |
| `dsh_cancel` | 停止活动轮次并关闭其运行时。 |
| `dsh_close`, `dsh_resume` | 关闭空闲运行时及按 DSH 原生会话恢复。 |

`dsh_start` 和 `dsh_send` 返回业务 `session_id` 与 `run_id`，调用方可并行查询进度。`dsh_wait` 默认最多等待 5 秒，可重复调用；`awaiting_user` 表示需通过 `dsh_respond` 提交交互响应。任务的 `completed` 表示 DSH 完成执行，调用方根据实际任务验收条件继续审查。

第二阶段服务的任务索引属于当前 MCP 连接，关闭 DSH 子进程后可以在同一 MCP 连接恢复原生会话。整个 MCP 服务退出时会关闭其管理的 DSH 子进程，跨 MCP 客户端重连及服务重启后的业务索引恢复属于第三阶段。当前对重叠工作区的活动任务串行控制。

### 可选真实模型验证

以下命令使用指定 DSH home 内的凭据与已经配置的 provider。自定义 provider 可通过可信的 DSH patch 加载，`--patch` 可重复指定。执行前按需确认模型 API 的使用权限。

```powershell
npm run smoke -- --live --home <DSH_HOME> --provider <PROVIDER> --model <MODEL> --patch <OVERLAY_PATH> --workspace <WORKSPACE>
```

真实模型验证运行两轮简短提示词。第一轮生成持久会话并关闭运行时，第二轮由新的 SDK 实例恢复该会话。验证值为每次运行随机生成的字符串，两轮均须返回 `completed` 且包含同一验证值。

可选的 Codex 真实模型端到端验收使用相同参数，例如 `npm run test:codex -- --live --home <DSH_HOME> --provider <PROVIDER> --model <MODEL> --patch <OVERLAY_PATH>`。它使用临时 Codex 配置及隔离工作区，通过 Codex 原生 MCP 调用接口实测 DSH 写入文件、查询事件和会话续接。

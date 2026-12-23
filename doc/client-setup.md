# Codex 正式 MCP 接入

## 本机配置

| 项目 | 当前设置 |
| --- | --- |
| 工程目录 | `E:\code\lvfeng\dsh-mcp-server` |
| Node.js 入口 | `D:\ProgramFile\nvm\.nodejs\node.exe` |
| MCP 注册名称 | `dsh` |
| 服务配置 | `C:\Users\Adminstrator\.dsh-mcp-server\config.json` |
| 模型配置 overlay | `C:\Users\Adminstrator\.dsh-mcp-server\model.patch.yml` |
| DSH_HOME | `C:\Users\Adminstrator\.dsh` |
| 授权工作区 | `E:\code\lvfeng` 下的项目 |
| 本地持久状态 | `C:\Users\Adminstrator\.dsh-mcp-server\state\tasks.sqlite` |
| Web 工作区同步插件 | `dsh-mcp-web-workspace-sync`，配置于 `C:\Users\Adminstrator\.dsh\profiles\web\cordis.patch.yml` |
| 工作区归属请求及回执 | `C:\Users\Adminstrator\.dsh\mcp-workspace-sync` |

正式用户配置存放在用户主目录，凭据由 DSH 原有凭据机制管理。`model.patch.yml` 复用 Web profile 中的 GLM 和 ide-newapi/deepseek-v4-flash 路由及凭据引用，未复制 API key。项目自定义 MCP 和 hooks 应根据实际项目的执行需要单独配置并验证。本机 LibrarySquirrel 的 `coding` profile 在 `~/.dsh/profiles/sdk-preset/cordis.patch.yml` 中配置子代理模型选择、SQLite MCP 及 SDK hooks 桥接；兼容设置及维护入口见该项目环境仓的 AGENTS.md。

| 执行配置 | DSH profile | provider / model | 权限 |
| --- | --- | --- | --- |
| `default` | `sdk` | `zhipu-glm / glm-5.3-flash` | workspace-write |
| `coding` | `sdk-preset`（随附 standard preset） | `zhipu-glm / glm-5.3-flash` | workspace-write |

两个配置均使用当前默认 Node.js 对应的 DSH。按用户本机习惯更新 DSH 和 SDK 依赖时停稳 daemon 后再重启。

## 注册和检查

正式注册已通过 `codex mcp add` 完成。以下命令可用于复核或在需要重新注册时执行。

```powershell
codex mcp get dsh
codex mcp add dsh -- 'D:\ProgramFile\nvm\.nodejs\node.exe' 'E:\code\lvfeng\dsh-mcp-server\dist\cli.js' serve --stdio --config 'C:\Users\Adminstrator\.dsh-mcp-server\config.json'
```

常驻服务管理命令（无需发起模型调用）：

```powershell
Set-Location E:\code\lvfeng\dsh-mcp-server
node dist/cli.js daemon status --config 'C:\Users\Adminstrator\.dsh-mcp-server\config.json'
node dist/cli.js daemon stop --config 'C:\Users\Adminstrator\.dsh-mcp-server\config.json'
node dist/cli.js daemon start --config 'C:\Users\Adminstrator\.dsh-mcp-server\config.json'
```

先在独立 Windows 用户终端运行 `daemon start`。Codex 中的 MCP 接入进程仅连接已有 daemon，避免连接刷新时 Windows Job Object 清理任务进程。新建 Codex 会话后可发现 `mcp__dsh__*` 工具。不同 MCP 客户端指向相同配置文件，即可共用此 daemon 的会话与任务索引。

## 当前验收状态

在已注册的全局 Codex 配置上执行以下不调用模型的探针：

```powershell
node scripts/verify-codex-config.mjs 'E:\code\lvfeng\dsh-mcp-server'
```

本机已通过正式注册、daemon 启动、实际 Codex app-server 发现 11 个工具、`dsh_runtime_info` 检查两个执行配置、`dsh_list` 查询及 DSH profile 组合配置检查。

Web 工作区同步插件已经加入正式 Web profile，并在原运行中的 Web 主机完成热加载。`npm run test:workspace` 在独立 DSH_HOME 中验证实际 Web 工作区控制器、任务完整结束后的会话列表新增事件、离线请求恢复和工作区复用，全程使用本地模拟模型。

2026-12-23 恢复真实模型协作核验。在 LibrarySquirrel 开发环境仓的独立合成夹具上，Codex 通过 MCP 发起 coding 会话，验证项目技能加载、默认及指定模型子代理、workflow 模型路由、SQLite 只读查询、原生问答转发、连续两阶段文件实施、状态与事件查询、会话关闭和恢复、向原会话发送修订意见，并核查实际文件。真实业务方案的完整实施与验收仍需实际任务验证。

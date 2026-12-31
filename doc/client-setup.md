# Windows 上将 DSH Web 接入 Codex

使用普通用户 PowerShell，在仓库根目录执行。以下步骤用于首次安装。已有共享服务时先检查现有登录任务和端口，避免重复注册。升级前备份原配置、用户环境变量、任务定义及状态库。同版本恢复沿用原目录。显式报告新版必须另设专用空 state_dir，旧实例由操作员手动接管。

## 接入 MCP

准备 Node.js ≥ 26.13.1、可用的 DSH Web 和安装了 OpenAI.Codex 的 Windows 用户。先独立启动 Web，例如 `dsh --profile web --host 127.0.0.1 --port 3080 --no-open`。登录任务负责监听器，优先复用同用户、同会话的本机 Codex App Server。端口空闲才启动服务，暂停时只停止监听器。

```powershell
npm ci
npm run build
$node = (Get-Command node.exe).Source
$entry = (Resolve-Path dist/cli.js).Path
$scriptPath = (Resolve-Path scripts/codex-bridge.ps1).Path
$cfg = Join-Path $env:USERPROFILE '.dsh-mcp-server\config.json'
$bridge = Join-Path (Split-Path $cfg) 'codex-bridge'
```

创建配置目录和上述 JSON 文件，按实际用户和工作区替换路径。使用新版独立配置文件，保留授权目录和模型选择。需要认证时按 Web 实例设置 gateway.token_file 或 host_file。仅连接可信本机客户端，能访问 WebSocket 的进程可以操作会话。

```json
{
  "mode": "attach",
  "state_dir": "C:/Users/USER/.dsh-mcp-server/explicit-v2",
  "dsh_home": "C:/Users/USER/.dsh",
  "gateway": {"base_url": "http://127.0.0.1:3080"},
  "allowed_workspaces": ["D:/code/project"],
  "profiles": {"default": {"permission_mode": "workspace-write"}},
  "codex_wake_url": "ws://127.0.0.1:48763"
}
```

在能调用 Codex CLI 的终端注册一次。已有 dsh 条目时核对其启动参数，确保 serve 和 watch 指向同一配置、同一 attach.sqlite。预检只解析路径和地址。

```powershell
$cli = Join-Path (Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation 'app\resources\codex.exe'
& $cli mcp add dsh -- $node $entry serve --stdio --config $cfg
powershell.exe -NoProfile -File $scriptPath -NodeExe $node -ConfigPath $cfg -CheckOnly
```

## 显式报告与监听器

在隔离配置中先启动 DSH Web，选用有权限的主会话。将 **服务名 dsh** 注册到 DSH 的 MCP 客户端，使用 stdio 启动下表的 reports。由 DSH 管理该子进程，单独在终端启动一个没有客户端连接的 reports 无法提供有效服务。Codex 端按前文注册 serve。三个进程共用同一份新版配置和状态目录。

| 入口 | 命令 |
| --- | --- |
| DSH 主会话报告工具 | `node dist/cli.js reports --config PATH` |
| 监听器 | `node dist/cli.js watch --config PATH` |
| Codex 工具服务 | `node dist/cli.js serve --stdio --config PATH` |

watch 需要 codex_wake_url。请使用支持 thread/queue/add、list、start 和 thread/read 的本机 Codex App Server。脚本仍用 Codex CLI 启动 App Server。新委派检查 reports 与 watch 的 30 秒心跳。若不可用，先检查 Web 是否已加载 dsh 服务及其 report、register_wait、report_status 工具，再检查 watch 和配置。若 DSH 使用的服务名不匹配，主历史核验会失败。

提交后主会话须核对 run_id 和业务 report_id。工具返回回执仅表示暂存。report_status 可查核验。无回执的提交使用相同 report_id 和参数最多重试两次。用户审批在 Web 处理。工作区采用单独的新目录，禁止加载旧版库。切回原版时使用原配置和原库，保留新目录中的 attach.sqlite 与投递证据。

## 登录自启与桌面连接

保留同一 PowerShell，确认目录中没有 pause 文件。已有监听时先用 -CheckOnly 核对归属；仅接受当前用户当前会话的 Store 包 CLI、准确的 app-server 启动参数及唯一的 IPv4 回环监听。脚本依赖仓库相对位置，移动仓库后更新任务和 MCP 路径。

```powershell
$name = 'DSH-Codex-Bridge'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$argsText = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -NodeExe "{1}" -ConfigPath "{2}"' -f $scriptPath,$node,$cfg
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argsText
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -ErrorAction Stop
Start-ScheduledTask -TaskName $name
```

等待约十秒。live.json 中 phase=running 表示已启动监听器，source=reused 表示复用，started 表示本次脚本启动了服务。检查 live.json 中的 server PID 与监听者一致，watcher PID 存活，地址仅绑定 127.0.0.1。端口冲突时脚本会等待，查看 service.log、server.err 和 watch.err。每个状态库只启动一个 watch。

```powershell
$url = (Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json).codex_wake_url
$live = Get-Content (Join-Path $bridge 'live.json') -Raw | ConvertFrom-Json
Get-Process -Id $live.server,$live.watcher
Get-NetTCPConnection -LocalPort ([uri]$url).Port -State Listen -OwningProcess $live.server
```

确认通过后记录原用户变量值，执行以下命令，再从开始菜单打开 Codex。若桌面未继承新变量，注销后重新登录。

```powershell
[Environment]::SetEnvironmentVariable('CODEX_APP_SERVER_WS_URL',$url,'User')
Get-NetTCPConnection -LocalPort ([uri]$url).Port -State Established
```

## 验收与恢复

确认桌面接入后调用 dsh_runtime_info 核对 attach。在同工作区两个独立会话分别发起无副作用测试，检查 wake=registered。保持目标会话在后台，核对完成、失败和待决策提醒各自只到发起线程。审批在 Web 处理。回投会消耗模型额度。

重启桌面和共享服务后，按原 session_id 和 run_id 调用 dsh_status，核对工作区、状态和结果，并查历史中每个事件键仅出现一次。详见[验证记录](codex-wake-validation.md)。服务启动时若 Web 尚未就绪，先恢复 Web 并检查 watch.err。升级前暂停服务，重新构建后移除 pause 并启动任务。

## 停用与回滚

在上述 PowerShell 中创建 pause，等待 live.json 的 phase 变为 stopped，再确认任务已退出。暂停或重启只结束 watch，App Server 保留给桌面端。需要重启监听器时移除 pause 后启动原任务。彻底关闭 App Server 需另行确认所有客户端都已退出。

```powershell
New-Item -ItemType File -Path (Join-Path $bridge 'pause') -Force
```

确认停止后执行以下命令。若原用户变量有值，把 $null 换成原值。恢复原 MCP 配置及注册方式，保留 SQLite 回执，再从开始菜单打开桌面端。重新部署前移除本次创建的 pause 文件。

```powershell
Unregister-ScheduledTask -TaskName $name -Confirm:$false
[Environment]::SetEnvironmentVariable('CODEX_APP_SERVER_WS_URL',$null,'User')
```

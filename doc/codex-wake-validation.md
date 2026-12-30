# 显式报告版本的双线程验证

`npm test` 与 `npm run test:attach` 已离线覆盖回投语义；本文针对真实 Codex 桌面端的实机验证记录方式与证据边界，供验收时对照。

## 实机验证设置

- 同一工作区、两个独立持久 Codex 线程，各自固定 `thread_id`；使用隔离 state_dir 与独立测试会话，不与正式任务混库。
- 核对项：DSH Web 中会话的实际 cwd；每个事件的 `[DSH-EVENT <event_id>]` 标记在目标线程历史中恰好对应一条用户消息；该轮 turn_id 与处理结果；对侧线程零命中。
- 必测场景：停机间隔中收口的任务（重启后由监听器按队列补投）；入队成功后、本地回执写入前退出（重启后按 queue_id 与线程历史对账，绝不重发同一事件）。

## 证据边界

- `handled` 表示目标线程出现了含事件标记的用户消息且该轮已完成；它不代表项目验收通过，也不保证模型成功读取 DSH 结果，业务验收以 DSH 会话内的报告与证据为准。
- SQLite 与 Codex 之间没有分布式事务：服务重置、线程删除、历史与队列同时丢失或不保留事件标记时，无法保证严格恰好一次。全程保留 `attach.sqlite`，作为投递追溯依据。
- 投递不明（`delivery_unknown`）必须由运维者经 `dsh_resolve_delivery` 显式裁决；`turn_failed` 人工核对原因后处理，不自动重发。

## 升级后的复核要求

分别核对主会话 final 工具的匹配成功结果、对应轮次结束游标、原线程的事件标记与 clientId。普通父轮结束时检查 outbox 没有正常终态。重启后先查线程和队列；同时不可见时确认进入 delivery_unknown，超过 60 秒也不得再次入队。真实双桌面验收需另开专用线程并使用独立配置。

---

以下保留切换前的实机记录，不作为新版已通过的凭据。原有回滚、重发及部署口径以新版 README 为准。

# 同一工作区的 Codex 回投验收

2026-12-27，Windows，Codex CLI 0.180.0-alpha.5.1。使用桌面正在连接的同一台回环 App Server，真实 DSH Web attach，两个独立持久测试线程，共用环境仓，临时 MCP 启动参数和独立 state_dir。未改用户配置或设置开机启动。以下编号均为测试编号前缀，不是生产运行。

## 工作区

实测 Web workspace/create 返回 workspace.workspaceId。A、B 的 session/list.cwd 均等于授权仓库绝对路径，workspace.sessionIds 包含对应会话。另一个只读 Get-Location 探针实际输出与该目录相同。审查原有会话需另核对 cwd，修复不会迁移旧会话。

## 回投矩阵

首轮同时发起 dsh_start，后续两次从 B 调 dsh_send。发起轮次均已结束，监听器直接向原会话发送固定事件。按 thread/read 的 userMessage 首行事件编号计数，逐项核对 wake_outbox.turn_id。目标线程 A 后缀 4c4414，B 后缀 0922c2。

|事件|原线程回执|对方命中|重启窗口|
|---|---|---|---|
|B run-e15de4ab 完成|ACK-B completed × 1|0|任务已结束才启动监听|
|A run-b658f142 第 25 号事件等用户选择|ACK-A awaiting_user × 1|0|待答状态跨多次扫描及重启|
|B run-63daf641 失败|ACK-B failed × 1|0|监听完全停止期间 Web 返回模型错误，重启补发|
|B run-92374c48 完成|ACK-B completed × 1|0|CLI 成功后、SQLite 确认前强制退出测试监听进程，恢复时按原线程历史认领|
|A run-b658f142 取消|ACK-A session_missing × 1，事件正文为 cancelled|0|只取消选色探针，未代用户回答；冷加载丢失本次临时 MCP 覆盖|

两条线程各自无排队残留，5 条用户事件对应 5 条已完成回合，逐一匹配 turn_id。A 的最后一条通知投递正确，但第一次读状态失败。给原两个线程重新附加相同隔离库后，通过各线程 MCP dsh_status 核对 4 个 run 的 ID、工作区、终态（cancelled、completed、failed、completed）均匹配。正式启用时，桌面正常启动与冷恢复须使用同一 state_dir，不应依赖一次性的 thread/start 配置覆盖。

## 边界

仅用测试选色问题触发真实决策，未处理业务审批。离线测试另覆盖用户作答后终态、审批状态、断连、重复观察、同事件并发领取、异线程回执拒收、队列已有消息和发送结果不明时重启。此验收覆盖监听器重启，未模拟丢失服务器历史或清空 SQLite，不主张跨服务无条件恰好一次。

## 日常状态库冷恢复复验

重启共享 App Server 和 watch 后，目标线程初始为 notLoaded。第 18 号问题触发 awaiting_user，随后取消。回投轮调用 dsh_status，返回的会话、运行和工作区路径与原任务一致。桌面重启并重新连接后，同一 DSH 会话通过 dsh_send 完成新一轮并返回 DAILY-WS-OK。问题、取消、完成的事件标记各命中一次。此次覆盖进程和桌面重启，Windows 注销后登录自启仍待独立验证。

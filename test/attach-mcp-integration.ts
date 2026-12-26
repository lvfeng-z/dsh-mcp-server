/**
 * Attach-mode MCP integration: drives `node dist/cli.js serve --stdio` against
 * the local fake gateway (plan 阶段3 退出标准, 全部离线). The legacy
 * tasks.sqlite is written by this script and only ever read back; its hash must
 * not change across the whole run.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startGatewayFixture, type GatewayFixture } from './gateway-fixture.js';

interface ToolStatus {
  session_id: string;
  run_id: string;
  state: string;
  model?: string;
  result?: string;
  finish_reason?: string;
  start_cursor?: number;
  end_cursor?: number;
  gui_url?: string;
  hint?: string;
  answer_in?: string;
  timed_out?: boolean;
  legacy?: boolean;
  mode?: string;
}

interface ToolError {
  error: string;
  message?: string;
  hint?: string;
}

const AWAIT_HINT = 'DSH 正在等你回答。请打开 Web GUI 找到标题以 [mcp] 开头的会话作答；作答后继续调用 dsh_wait。';
const UNREACHABLE_HINT = '连不上 Web DSH（127.0.0.1:3080）。请先启动：dsh --profile web';
const LEGACY_HINT = '请在 Web GUI 中打开该会话继续';

const CATALOG = {
  default: { provider: 'zhipu-glm', model: 'glm-5.4' },
  routableProviders: ['zhipu-glm'],
  groups: [{ id: 'zhipu-glm', name: 'Zhipu', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }, { id: 'glm-5.3-flash', name: 'Flash' }] }],
  failures: [],
};

function writeLegacyDatabase(path: string, workspace: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
  CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, profile_name TEXT NOT NULL, profile TEXT NOT NULL, established INTEGER NOT NULL, pruned_cursor INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), state TEXT NOT NULL, submission_state TEXT NOT NULL, message_id TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, finish_reason TEXT, result TEXT, error TEXT, node_version TEXT NOT NULL, dsh_version TEXT NOT NULL, input_digest TEXT);
  INSERT INTO sessions (id, workspace, profile_name, profile, established) VALUES ('legacy-spawn-1', '${workspace.replace(/'/g, "''")}', 'default', '{}', 1);
  INSERT INTO runs (id, session_id, state, submission_state, started_at, updated_at, node_version, dsh_version, result) VALUES ('legacy-run-1', 'legacy-spawn-1', 'completed', 'admitted', '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z', 'v26', '0.3.0', 'spawn era answer');
  `);
  db.exec('PRAGMA user_version=2');
  db.close();
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-attach-mcp-')));
const fixture: GatewayFixture = await startGatewayFixture({ launchToken: 'tok-integration', lifecycle: true, catalog: CATALOG });
const workspace = join(root, 'workspace');
const outside = root;
mkdirSync(workspace, { recursive: true });
const stateDir = join(root, 'state');
mkdirSync(stateDir, { recursive: true });
const legacyDb = join(stateDir, 'tasks.sqlite');
const attachDb = join(stateDir, 'attach.sqlite');
writeLegacyDatabase(legacyDb, workspace);
const legacyHashBefore = createHash('sha256').update(readFileSync(legacyDb)).digest('hex');
const configPath = join(root, 'config.json');
const tokenFile = join(root, 'launch-token.txt');
writeFileSync(tokenFile, 'tok-integration\n', 'utf8');
writeFileSync(configPath, JSON.stringify({
  dsh_home: join(root, 'dsh-home'),
  state_dir: stateDir,
  mode: 'attach',
  gateway: { base_url: fixture.baseUrl, host_file: join(root, 'web-host.json'), token_file: tokenFile },
  allowed_workspaces: [workspace],
  profiles: { default: { permission_mode: 'workspace-write' } },
}), 'utf8');

const client = new Client({ name: 'dsh-mcp-attach-integration', version: '1.0.0' });
let fixtureClosed = false;
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist', 'cli.js'), 'serve', '--stdio', '--config', configPath],
    env: { ...getDefaultEnvironment() },
  }));

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const output = await client.callTool({ name, arguments: args });
    assert.ok(!output.isError, `${name} failed: ${JSON.stringify(output)}`);
    return output.structuredContent as T;
  }
  async function callError(name: string, args: Record<string, unknown>): Promise<ToolError> {
    const output = await client.callTool({ name, arguments: args });
    assert.equal(output.isError, true, `${name} should fail: ${JSON.stringify(output)}`);
    return output.structuredContent as ToolError;
  }
  async function waitRun(runId: string, timeoutMs = 20000): Promise<ToolStatus> {
    for (let i = 0; i < 30; i += 1) {
      const status = await call<ToolStatus>('dsh_wait', { run_id: runId, timeout_ms: 5000 });
      if (['completed', 'failed', 'cancelled', 'interrupted', 'awaiting_user'].includes(status.state)) return status;
    }
    throw new Error(`Timed out waiting for ${runId}`);
  }
  async function awaitPending(sessionId: string): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      const session = fixture.lifecycleSession(sessionId);
      if (session !== undefined && session.pendingInput.length > 0) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const session = fixture.lifecycleSession(sessionId);
    assert.ok(session !== undefined && session.pendingInput.length > 0, `session ${sessionId} never reached awaiting_user`);
  }
  async function answerInGui(sessionId: string): Promise<void> {
    await awaitPending(sessionId);
    assert.equal(fixture.answerQuestion(sessionId), true, 'no pending question to answer');
  }
  const sessionCreateCount = () => fixture.apiCalls.filter(entry => entry.endpoint === 'session/create').length;

  // 标准3（契约连续）: 11 个同名工具
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 11);
  const names = tools.tools.map(tool => tool.name).sort();
  assert.deepEqual(names, ['dsh_cancel', 'dsh_close', 'dsh_events', 'dsh_list', 'dsh_respond', 'dsh_resume', 'dsh_runtime_info', 'dsh_send', 'dsh_start', 'dsh_status', 'dsh_wait']);
  console.log('MCP discovery: 11 attach tools');

  // 标准9（附加）: runtime_info 报告 attach 事实
  const info = await call<{ mode: string; spawn_capable: boolean; gateway: { connected: boolean; base_url: string }; models: { default: unknown } }>('dsh_runtime_info', {});
  assert.equal(info.mode, 'attach');
  assert.equal(info.spawn_capable, false);
  assert.equal(info.gateway.connected, true);
  assert.deepEqual(info.models.default, { provider: 'zhipu-glm', model: 'glm-5.4' });

  // 标准3: 越界工作区本地拒绝（不触达网关）
  const baseline = fixture.apiCalls.length;
  const outsideError = await callError('dsh_start', { workspace: outside, task: 'outside configured workspace' });
  assert.equal(outsideError.error, 'workspace_not_allowed');
  assert.equal(fixture.apiCalls.length, baseline);
  console.log('Out-of-bounds workspace rejected locally');

  // 标准1: start → queued → running → awaiting_user → completed 全链 + 标准8 文案
  fixture.scriptTurn({ question: true, finalText: 'REPORT READY' });
  const started = await call<ToolStatus>('dsh_start', { workspace, task: 'write the integration report', request_id: 'mcp-first' });
  assert.equal(started.state, 'queued');
  assert.equal(started.mode, 'attach');
  assert.equal(started.gui_url, fixture.baseUrl);
  const earlyStatus = await call<ToolStatus>('dsh_status', { session_id: started.session_id });
  assert.equal(earlyStatus.state, 'queued');
  const awaiting = await waitRun(started.run_id);
  assert.equal(awaiting.state, 'awaiting_user');
  assert.equal(awaiting.hint, AWAIT_HINT);
  assert.equal(awaiting.answer_in, 'web-gui');
  assert.equal(awaiting.gui_url, fixture.baseUrl);
  console.log('Full chain reached awaiting_user with pinned copy');
  await answerInGui(started.session_id);
  const done = await waitRun(started.run_id);
  assert.equal(done.state, 'completed');
  assert.equal(done.result, 'REPORT READY');
  assert.ok(Number(done.end_cursor) > Number(done.start_cursor));
  // 标准7: 标题规则
  assert.equal(fixture.lifecycleSession(started.session_id)?.title, '[mcp] write the integration report');
  console.log('Turn completed; session title follows the [mcp] rule');

  // 标准2: request_id 幂等与冲突
  const replay = await call<ToolStatus>('dsh_start', { workspace, task: 'write the integration report', request_id: 'mcp-first' });
  assert.equal(replay.run_id, started.run_id);
  const conflict = await callError('dsh_start', { workspace, task: 'different input', request_id: 'mcp-first' });
  assert.equal(conflict.error, 'request_conflict');
  console.log('request_id idempotency and conflict');

  // 标准3: busy / cancel
  fixture.scriptTurn({ question: true });
  const busyTask = await call<ToolStatus>('dsh_send', { session_id: started.session_id, message: 'hold the session' });
  await awaitPending(started.session_id);
  const busyError = await callError('dsh_send', { session_id: started.session_id, message: 'overlap attempt' });
  assert.equal(busyError.error, 'busy');
  const cancelled = await call<ToolStatus>('dsh_cancel', { session_id: started.session_id, run_id: busyTask.run_id });
  assert.equal(cancelled.state, 'cancelled');
  console.log('Busy rejection and cancellation');

  // 标准3: events 游标续读
  const page1 = await call<{ events: { seq: number }[]; next_cursor: number; has_more: boolean }>('dsh_events', { session_id: started.session_id, run_id: started.run_id, cursor: 0, limit: 2 });
  assert.equal(page1.events.length, 2);
  assert.equal(page1.has_more, true);
  const page2 = await call<{ events: { seq: number }[]; next_cursor: number; has_more: boolean }>('dsh_events', { session_id: started.session_id, run_id: started.run_id, cursor: page1.next_cursor, limit: 2 });
  assert.ok(page2.events.length > 0);
  assert.ok(page2.events[0].seq > page1.events[1].seq);
  console.log('Events cursor continuation');

  // 标准6: 其余 turn/end reason.kind 的终态映射
  const reasonCases: { kind: 'error' | 'blocked' | 'max-tokens' | 'interrupted' | 'aborted'; state: string; finish?: string }[] = [
    { kind: 'error', state: 'failed' },
    { kind: 'blocked', state: 'failed' },
    { kind: 'max-tokens', state: 'completed', finish: 'max-tokens' },
    { kind: 'interrupted', state: 'interrupted' },
    { kind: 'aborted', state: 'interrupted' },
  ];
  for (const item of reasonCases) {
    fixture.scriptTurn({ reasonKind: item.kind, startDelayMs: 30, paceMs: 30 });
    const sent = await call<ToolStatus>('dsh_send', { session_id: started.session_id, message: `reason ${item.kind}` });
    const settled = await waitRun(sent.run_id);
    assert.equal(settled.state, item.state, `reason ${item.kind}`);
    if (item.finish !== undefined) assert.equal(settled.finish_reason, item.finish);
  }
  console.log('turn/end reason kinds map to terminal states');

  // 标准11: start 指定模型 → selectModel 生效 → Web 默认恢复
  fixture.scriptTurn({});
  const modelTask = await call<ToolStatus>('dsh_start', { workspace, task: 'flash task', request_id: 'mcp-model', provider: 'zhipu-glm', model: 'glm-5.3-flash' });
  assert.equal(modelTask.model, 'glm-5.3-flash');
  const modelDone = await waitRun(modelTask.run_id);
  assert.equal(modelDone.state, 'completed');
  assert.deepEqual(fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
  assert.deepEqual(fixture.namespace('agentDefaultModel')?.value, { provider: 'zhipu-glm', model: 'glm-5.4' });
  const restoreUpdates = fixture.apiCalls.filter(entry => entry.endpoint === 'settings/update');
  assert.equal(restoreUpdates.length, 1);
  assert.deepEqual((restoreUpdates[0].args as { patch: unknown }).patch, { provider: 'zhipu-glm', model: 'glm-5.4' });
  console.log('Per-task model switch with Web-default restore');

  // 标准13: 未知模型 → model_unavailable 且不建会话
  const sessionsBefore = sessionCreateCount();
  const modelError = await callError('dsh_start', { workspace, task: 'bad model', provider: 'zhipu-glm', model: 'nope' });
  assert.equal(modelError.error, 'model_unavailable');
  assert.equal(sessionCreateCount(), sessionsBefore);
  console.log('Unknown model rejected without a session');

  // 标准12: 设模型后进程被杀 → 重启后下一次调用先补恢复（恢复日志落 attach.sqlite）
  fixture.conflictAlways = true;
  const doomed = await callError('dsh_start', { workspace, task: 'doomed task', request_id: 'mcp-doomed', provider: 'zhipu-glm', model: 'glm-5.3-flash' });
  assert.equal(doomed.error, 'settings/conflict');
  fixture.conflictAlways = false;
  assert.deepEqual(fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.3-flash' });
  {
    const raw = new DatabaseSync(attachDb, { readOnly: true });
    const logRows = raw.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'restore_log:%'").get() as { n: number };
    assert.equal(logRows.n, 1, 'restore log must survive in attach.sqlite across the crash window');
    raw.close();
  }
  const callsBefore = fixture.apiCalls.length;
  fixture.scriptTurn({});
  const recovered = await call<ToolStatus>('dsh_start', { workspace, task: 'recovered task', request_id: 'mcp-recovered' });
  assert.equal(recovered.state, 'queued');
  const slice = fixture.apiCalls.slice(callsBefore);
  const restoreIdx = slice.findIndex(entry => entry.endpoint === 'settings/update');
  const workspaceIdx = slice.findIndex(entry => entry.endpoint === 'workspace/create');
  assert.ok(restoreIdx !== -1 && workspaceIdx !== -1 && restoreIdx < workspaceIdx, 'pending restore must complete before the next start proceeds');
  assert.deepEqual(fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
  {
    const raw = new DatabaseSync(attachDb, { readOnly: true });
    const logRows = raw.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'restore_log:%'").get() as { n: number };
    assert.equal(logRows.n, 0, 'restore log must be cleared after recovery');
    raw.close();
  }
  await waitRun(recovered.run_id);
  console.log('Crash-window default-model recovery before the next call');

  // 标准8: writer-held 提示
  fixture.heldSessions.add(started.session_id);
  const heldError = await callError('dsh_send', { session_id: started.session_id, message: 'held session' });
  assert.equal(heldError.error, 'second_dsh_instance');
  assert.equal(heldError.hint, '另一个 DSH 进程占用了这个会话。请停掉它（如旧的 daemon：node dist/cli.js daemon stop）后重试。');
  fixture.heldSessions.delete(started.session_id);
  console.log('writer-held surfaces second_dsh_instance with pinned hint');

  // 标准4/10: dsh_list 合并 legacy 只读会话；对 legacy 会话 dsh_send 返回 legacy_session
  const listing = await call<{ sessions: { session_id: string; mode: string; legacy?: boolean; state: string }[] }>('dsh_list', {});
  const legacyEntry = listing.sessions.find(entry => entry.session_id === 'legacy-spawn-1');
  assert.ok(legacyEntry, 'legacy session missing from dsh_list');
  assert.equal(legacyEntry.mode, 'spawn');
  assert.equal(legacyEntry.legacy, true);
  assert.equal(legacyEntry.state, 'completed');
  const legacyStatus = await call<ToolStatus>('dsh_status', { session_id: 'legacy-spawn-1' });
  assert.equal(legacyStatus.legacy, true);
  assert.equal(legacyStatus.result, 'spawn era answer');
  const legacyError = await callError('dsh_send', { session_id: 'legacy-spawn-1', message: 'hello legacy' });
  assert.equal(legacyError.error, 'legacy_session');
  assert.equal(legacyError.hint, LEGACY_HINT);
  console.log('Legacy sessions merged read-only and rejected on dsh_send');

  // 标准5: dsh_respond 退役桩
  const retire = await call<{ retired: boolean; reason: string; gui_url: string }>('dsh_respond', { session_id: started.session_id, interaction_id: 'whatever', response: { cancelled: true } });
  assert.deepEqual({ retired: retire.retired, reason: retire.reason }, { retired: true, reason: 'answer_in_web_gui' });
  assert.equal(retire.gui_url, fixture.baseUrl);
  console.log('dsh_respond returns the retired stub');

  // 标准7: 换行折叠用例
  fixture.scriptTurn({});
  const folded = await call<ToolStatus>('dsh_start', { workspace, task: 'first line\nsecond line\nthird line padded with more text to exceed forty characters' });
  assert.equal(fixture.lifecycleSession(folded.session_id)?.title, '[mcp] first line second line third line padded');
  await waitRun(folded.run_id);
  console.log('Newline folding title rule');

  // 标准10: tasks.sqlite 全程未被写
  assert.equal(createHash('sha256').update(readFileSync(legacyDb)).digest('hex'), legacyHashBefore, 'tasks.sqlite must stay byte-identical (标准10)');
  console.log('tasks.sqlite hash unchanged');

  // 标准8: Web 未启动 → gateway_unreachable + 提示文案
  await fixture.close();
  fixtureClosed = true;
  const unreachable = await callError('dsh_send', { session_id: started.session_id, message: 'after shutdown' });
  assert.equal(unreachable.error, 'gateway_unreachable');
  assert.equal(unreachable.hint, UNREACHABLE_HINT);
  console.log('gateway_unreachable carries the pinned hint');
  console.log(JSON.stringify({ passed: true }));
} finally {
  await client.close();
  if (!fixtureClosed) await fixture.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

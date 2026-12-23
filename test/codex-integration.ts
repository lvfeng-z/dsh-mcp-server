import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeFixture } from './mcp-fixture.js';

type RpcResult = Record<string, unknown>;
type Status = { session_id: string; run_id: string; state: string; result?: string; error?: string; runtime_open: boolean };
const { values } = parseArgs({ options: { live: { type: 'boolean' }, home: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, patch: { type: 'string', multiple: true } } });
if (values.live && (!values.home || !values.provider || !values.model)) throw new Error('Live test requires --home, --provider and --model');
const fixture = await makeFixture({ idle_runtime_timeout_ms: 1200 });
const codexHome = join(fixture.root, 'codex-home');
if (values.live) {
  await writeFile(fixture.configPath, JSON.stringify({ dsh_home: resolve(values.home!), state_dir: fixture.stateDir, mode: 'spawn', allowed_workspaces: [fixture.workspace], profiles: { default: { provider: values.provider, model: values.model, patches: values.patch?.map(p => resolve(p)) ?? [], permission_mode: 'workspace-write' } } }));
}
await mkdir(codexHome, { recursive: true });
const toml = JSON.stringify;
await writeFile(join(codexHome, 'config.toml'), [
  '[mcp_servers.dsh]',
  `command = ${toml(process.execPath)}`,
  `args = ${toml([resolve('dist/cli.js'), 'serve', '--stdio', '--config', fixture.configPath])}`,
  'startup_timeout_sec = 60', 'tool_timeout_sec = 90', 'required = true',
  '[mcp_servers.dsh.env]',
  ...Object.entries(values.live ? {} : fixture.env).map(([key, value]) => `${key} = ${toml(value)}`),
  `[projects.${toml(fixture.workspace)}]`, 'trust_level = "trusted"',
  '',
].join('\n'));

async function independentClient(name: string) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'serve', '--stdio', '--config', fixture.configPath], env: { ...getDefaultEnvironment(), ...(values.live ? {} : fixture.env) } }));
  return client;
}
fixture.startDaemon(values.live ? {} : fixture.env);
const preflight = await independentClient('phase3-daemon-preflight');
await preflight.close();

const child = spawn(process.env.CODEX_EXE ?? 'codex', ['app-server', '--listen', 'stdio://'], {
  cwd: fixture.workspace, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
});
let stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8000); });
const pending = new Map<number, { resolve: (value: RpcResult) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
let sequence = 0;
const lines = createInterface({ input: child.stdout });
lines.on('line', line => {
  let message: { id?: number; result?: RpcResult; error?: unknown; method?: string };
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  if (message.method) {
    // This probe makes explicit local MCP calls and does not approve unexpected requests.
    child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Unexpected server request in integration probe' } }) + '\n');
    return;
  }
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result ?? {});
});
child.on('error', error => {
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
  pending.clear();
});
child.on('exit', code => {
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(`Codex exited ${code}: ${stderr}`)); }
  pending.clear();
});

function rpc(method: string, params: Record<string, unknown> = {}): Promise<RpcResult> {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Codex ${method} timed out: ${stderr}`)); }, 90_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

try {
  await rpc('initialize', { clientInfo: { name: 'dsh-mcp-server-test', version: '1.0.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  const start = await rpc('thread/start', { cwd: fixture.workspace, ephemeral: true, approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  const threadId = (start.thread as { id: string }).id;
  const inventory = await rpc('mcpServerStatus/list', { threadId, serverName: 'dsh', detail: 'toolsAndAuthOnly' });
  assert(JSON.stringify(inventory).includes('dsh_start'), JSON.stringify(inventory));
  console.log('Codex MCP tool discovery: passed');

  async function tool<T>(name: string, args: Record<string, unknown>) {
    const result = await rpc('mcpServer/tool/call', { threadId, server: 'dsh', tool: name, arguments: args });
    assert(!result.isError, `${name}: ${JSON.stringify(result)}`);
    return (result.structuredContent ?? JSON.parse((result.content as { text: string }[])[0].text)) as T;
  }
  async function wait(runId: string) {
    for (let i = 0; i < 35; i++) {
      const status = await tool<Status>('dsh_wait', { run_id: runId, timeout_ms: 2500 });
      if (['completed', 'failed', 'cancelled', 'interrupted', 'awaiting_user'].includes(status.state)) return status;
    }
    throw new Error(`Codex timed out waiting for ${runId}`);
  }
  const firstTask = values.live
    ? `Create the file phase2.txt in the current workspace containing exactly this value: ${fixture.marker}. Use the write tool, do not modify any other files, remember the value for a follow-up task, and reply with it.`
    : `PHASE2_WRITE ${fixture.marker} using write`;
  const first = await tool<Status>('dsh_start', { workspace: fixture.workspace, task: firstTask, request_id: 'codex-dispatch' });
  console.log('Codex dispatched', first.session_id, first.run_id, first.state);
  const progress = await tool<Status>('dsh_status', { session_id: first.session_id, run_id: first.run_id });
  console.log('Codex queried status:', progress.state);
  const completed = await wait(first.run_id);
  assert.equal(completed.state, 'completed', JSON.stringify(completed));
  assert.equal((await readFile(fixture.file, 'utf8')).trimEnd(), fixture.marker);
  const events = await tool<{ events: unknown[] }>('dsh_events', { session_id: first.session_id, run_id: first.run_id });
  assert(events.events.length > 2);
  await tool('dsh_close', { session_id: first.session_id });
  const resumed = await tool<Status>('dsh_resume', { session_id: first.session_id });
  assert(resumed.runtime_open);
  const followup = await tool<Status>('dsh_send', { session_id: first.session_id, message: values.live ? 'Reply with exactly the value you were asked to remember in the previous turn. Do not use tools.' : 'PHASE2_RECALL the original value' });
  const second = await wait(followup.run_id);
  assert.equal(second.state, 'completed', JSON.stringify(second));
  assert.equal(second.session_id, first.session_id);
  assert.equal(second.result?.trim(), fixture.marker);
  if (!values.live) assert(fixture.restoredHistory);
  await tool('dsh_close', { session_id: first.session_id });
  if (!values.live) {
    const initialDaemon = JSON.parse(await readFile(join(fixture.stateDir, 'daemon.json'), 'utf8')) as { pid: number; instance_id: string };
    const held = await tool<Status>('dsh_start', { workspace: fixture.workspace, task: 'PHASE4_DELEGATE', execution_profile: 'coding' });
    let rootIdle = false;
    let cursor = 0;
    for (let i = 0; i < 120 && !(rootIdle && fixture.pendingChild); i++) {
      const events = await tool<{ events: { type: string; data: { sessionId?: string; status?: string } }[]; next_cursor: number }>('dsh_events', { session_id: held.session_id, run_id: held.run_id, cursor, limit: 50 });
      cursor = events.next_cursor;
      rootIdle ||= events.events.some(event => event.type === 'session.status' && event.data.sessionId === held.session_id && event.data.status === 'idle');
      if (!(rootIdle && fixture.pendingChild)) await delay(200);
    }
    assert(rootIdle && fixture.pendingChild, 'root must become idle while the child is held');
    const waiting = await tool<Status>('dsh_wait', { run_id: held.run_id, timeout_ms: 1000 });
    assert.equal(waiting.state, 'running');
    const rejected = await rpc('mcpServer/tool/call', { threadId, server: 'dsh', tool: 'dsh_send', arguments: { session_id: held.session_id, message: 'must reject concurrent task' } });
    assert(rejected.isError);
    await rpc('config/value/write', { keyPath: 'mcp_servers.dsh.enabled', value: false, mergeStrategy: 'replace' });
    await rpc('config/mcpServer/reload');
    await rpc('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
    await delay(1500);
    const during = JSON.parse(await readFile(join(fixture.stateDir, 'daemon.json'), 'utf8')) as { pid: number; instance_id: string };
    assert.equal(during.instance_id, initialDaemon.instance_id);
    process.kill(during.pid, 0);
    await rpc('config/value/write', { keyPath: 'mcp_servers.dsh.enabled', value: true, mergeStrategy: 'replace' });
    await rpc('config/mcpServer/reload');
    await rpc('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
    assert.equal((await tool<Status>('dsh_status', { session_id: held.session_id })).state, 'running');
    fixture.releaseChild();
    const final = await wait(held.run_id);
    assert.equal(final.state, 'completed', JSON.stringify(final));
    assert.equal(final.result, `PARENT_FINAL ${fixture.marker}`);
    const after = JSON.parse(await readFile(join(fixture.stateDir, 'daemon.json'), 'utf8')) as { pid: number; instance_id: string };
    assert.equal(after.instance_id, initialDaemon.instance_id);
    console.log('Codex MCP refresh: same daemon PID and original held child run completed with final parent response', after.pid);
    await tool('dsh_close', { session_id: held.session_id });
    const toCancel = await tool<Status>('dsh_start', { workspace: fixture.workspace, task: 'PHASE4_DELEGATE_CANCEL', execution_profile: 'coding' });
    let cancelIdle = false;
    let cancelCursor = 0;
    for (let i = 0; i < 120 && !(cancelIdle && fixture.pendingCancelChild); i++) {
      const events = await tool<{ events: { type: string; data: { sessionId?: string; status?: string } }[]; next_cursor: number }>('dsh_events', { session_id: toCancel.session_id, run_id: toCancel.run_id, cursor: cancelCursor, limit: 50 });
      cancelCursor = events.next_cursor;
      cancelIdle ||= events.events.some(event => event.type === 'session.status' && event.data.sessionId === toCancel.session_id && event.data.status === 'idle');
      if (!(cancelIdle && fixture.pendingCancelChild)) await delay(200);
    }
    assert(cancelIdle && fixture.pendingCancelChild, 'root must become idle while cancellation child is held');
    assert.equal((await tool<Status>('dsh_status', { session_id: toCancel.session_id })).state, 'running');
    const cancelled = await tool<Status>('dsh_cancel', { session_id: toCancel.session_id, run_id: toCancel.run_id });
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.runtime_open, false);
    console.log('Async child cancellation after root became idle: passed');
  }
  const independent = await independentClient('phase3-standalone-client');
  try {
    const restored = await independent.callTool({ name: 'dsh_status', arguments: { session_id: first.session_id, run_id: followup.run_id } });
    assert(!restored.isError);
    assert.equal((restored.structuredContent as Status).state, 'completed');
    const resume = await independent.callTool({ name: 'dsh_resume', arguments: { session_id: first.session_id } });
    assert(!resume.isError, JSON.stringify(resume));
    assert.equal((resume.structuredContent as Status).session_id, first.session_id);
    const close = await independent.callTool({ name: 'dsh_close', arguments: { session_id: first.session_id } });
    assert(!close.isError);
    console.log('Standalone MCP client resumed the Codex-owned native DSH session');
  } finally { await independent.close(); }
  console.log(JSON.stringify({ passed: true, model: values.live ? `${values.provider}/${values.model}` : 'local-fixture', codex_thread_id: threadId, dsh_session_id: first.session_id, first_run_id: first.run_id, second_run_id: followup.run_id, fixture_requests: fixture.requests }));
} finally {
  child.stdin.end();
  await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(3000)]);
  if (child.exitCode === null) child.kill();
  lines.close();
  await fixture.close();
}

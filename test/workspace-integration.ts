import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inspectRuntime } from '../src/runtime.js';
import { makeFixture } from './mcp-fixture.js';

type Status = { session_id: string; run_id: string; state: string; web_workspace: { status: string; workspace_id?: string } };
type Workspace = { workspaceId: string; path: string; title: string; sessionIds: string[] };
const fixture = await makeFixture();
const home = join(fixture.root, 'dsh-home');
const output = join(fixture.root, 'web-projection.json');
const patch = join(fixture.root, 'web-patch.json');
const runtime = inspectRuntime();
const client = new Client({ name: 'web-workspace-test', version: '1.0.0' });
let web: ChildProcess | undefined;
let webLog = '';

async function call<T>(name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  assert(!response.isError, JSON.stringify(response));
  return response.structuredContent as T;
}
async function until<T>(fn: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 180; i++) {
    const value = await fn();
    if (value) return value;
    if (web && web.exitCode !== null) throw new Error(`Web exited ${web.exitCode}: ${webLog.replace(/https?:\/\/[^\s]+/g, '[url]').slice(-1800)}`);
    await delay(250);
  }
  throw new Error(`Timed out: ${label}; ${webLog.replace(/https?:\/\/[^\s]+/g, '[url]').slice(-1800)}`);
}
async function projection() {
  try { return (JSON.parse(await readFile(output, 'utf8')) as { frame: { value: { items: Workspace[] } } }).frame.value.items; }
  catch { return []; }
}
async function startWeb() {
  await rm(output, { force: true });
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => listener.close(() => resolve()));
  webLog = '';
  web = spawn(runtime.nodePath, [runtime.dshBin, '--profile', 'web', '--patch', patch, '--no-open', '--port', String(address.port)], { cwd: fixture.root, env: { ...process.env, ...fixture.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  web.stdout?.on('data', data => { webLog += String(data); });
  web.stderr?.on('data', data => { webLog += String(data); });
  return until(async () => (await projection()).find(item => item.title === 'Existing Fixture Workspace'), 'Web baseline');
}
async function stopWeb() {
  if (!web) return;
  const process = web;
  web = undefined;
  if (process.exitCode !== null) return;
  await new Promise<void>(resolve => { process.once('exit', () => resolve()); process.kill(); });
}
async function completed(run: Status) {
  for (;;) {
    const result = await call<Status>('dsh_wait', { run_id: run.run_id, timeout_ms: 2_000 });
    if (result.state === 'completed') return result;
    assert(['queued', 'starting', 'running'].includes(result.state), JSON.stringify(result));
  }
}
async function attached(session: Status, path: string) {
  const group = await until(async () => (await projection()).find(item => item.path === path && item.sessionIds.includes(session.session_id)), 'Web session membership');
  const status = await until(async () => {
    const current = await call<Status>('dsh_status', { session_id: session.session_id });
    return current.web_workspace.status === 'attached' ? current : undefined;
  }, 'MCP attachment receipt');
  assert.equal(status.web_workspace.workspace_id, group.workspaceId);
  return group;
}
async function announced(session: Status) {
  await until(async () => {
    try { return (JSON.parse(await readFile(output, 'utf8')) as { announced: string[] }).announced.includes(session.session_id) || undefined; }
    catch { return undefined; }
  }, 'Web session-list event');
}

try {
  await writeFile(patch, JSON.stringify([{ insert: [
    { id: 'dsh-mcp-web-workspace-sync', name: resolve('dist/web-workspace-sync.js'), config: { queueDir: join(home, 'mcp-workspace-sync'), allowedRoots: [fixture.workspace, fixture.otherWorkspace] } },
    { id: 'workspace-probe', name: resolve('.test-dist/test/web-workspace-probe.js'), config: { path: fixture.workspace, output } },
  ] }]));
  const existing = await startWeb();
  fixture.startDaemon();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'serve', '--stdio', '--config', fixture.configPath], env: { ...getDefaultEnvironment(), ...fixture.env } }));
  const first = await call<Status>('dsh_start', { workspace: fixture.workspace, task: `PHASE3_WRITE_HOLD ${fixture.marker}` });
  await until(async () => fixture.pendingHold || undefined, 'model fixture holding the first task');
  const running = await call<Status>('dsh_status', { session_id: first.session_id });
  assert.equal(running.state, 'running');
  assert.equal(running.web_workspace.status, 'not_queued');
  assert(!(await projection()).some(item => item.sessionIds.includes(first.session_id)));
  fixture.releaseHold();
  await completed(first);
  assert.equal(await readFile(fixture.file, 'utf8'), fixture.marker);
  assert.equal((await attached(first, fixture.workspace)).workspaceId, existing.workspaceId);
  await announced(first);
  console.log('Live Web: existing workspace reused only after the MCP task completes.');

  const delegated = await call<Status>('dsh_start', { workspace: fixture.workspace, execution_profile: 'coding', task: 'PHASE4_DELEGATE' });
  await until(async () => fixture.pendingChild || undefined, 'asynchronous child held by fixture');
  await until(async () => {
    const page = await call<{ events: { type: string; data: { sessionId?: string; status?: string } }[] }>('dsh_events', { session_id: delegated.session_id, limit: 50 });
    return page.events.some(event => event.type === 'session.status' && event.data.sessionId === delegated.session_id && event.data.status === 'idle') || undefined;
  }, 'root idle while child remains active');
  const withChild = await call<Status>('dsh_status', { session_id: delegated.session_id });
  assert.equal(withChild.state, 'running');
  assert.equal(withChild.web_workspace.status, 'not_queued');
  assert(!(await projection()).some(item => item.sessionIds.includes(delegated.session_id)));
  fixture.releaseChild();
  await completed(delegated);
  assert.equal((await attached(delegated, fixture.workspace)).workspaceId, existing.workspaceId);
  await announced(delegated);
  console.log('Asynchronous child: root idle does not publish the session before the entire tree completes.');
  await stopWeb();
  fixture.releaseOther();
  const second = await call<Status>('dsh_start', { workspace: fixture.otherWorkspace, task: 'PHASE3_OTHER_HOLD' });
  assert.equal((await completed(second)).web_workspace.status, 'pending');
  assert.equal((await startWeb()).workspaceId, existing.workspaceId);
  const newGroup = await attached(second, fixture.otherWorkspace);
  await announced(second);
  assert.notEqual(newGroup.workspaceId, existing.workspaceId);
  assert.equal((await attached(first, fixture.workspace)).workspaceId, existing.workspaceId);
  assert.equal((await projection()).filter(item => item.sessionIds.includes(second.session_id)).length, 1);
  assert(fixture.requests > 0);
  console.log('Offline Web: pending session automatically attached to new workspace after restart; existing membership preserved.');
} finally {
  await client.close();
  await fixture.close();
  await stopWeb();
}

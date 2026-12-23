import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inspectRuntime } from '../src/runtime.js';
import { pidAlive, readWebHostInfo, type WebHostInfo } from '../src/gateway/token-file.js';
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
const hostFile = join(home, 'mcp-workspace-sync', 'web-host.json');
const webPids: number[] = [];
let webPort = 0;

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
function readHost(): WebHostInfo | undefined {
  return readWebHostInfo(hostFile);
}
async function hostTicket(): Promise<WebHostInfo & { pid: number; url: string; token: string }> {
  return until(async () => {
    const info = readHost();
    return info !== undefined && typeof info.url === 'string' && typeof info.token === 'string' && info.pid !== undefined && info.pid === web?.pid
      ? info as WebHostInfo & { pid: number; url: string; token: string }
      : undefined;
  }, 'web-host.json launch ticket (url + token) for the running web pid');
}
async function probeEntryUrl(): Promise<{ labels: string[]; token: boolean } | undefined> {
  try {
    const data = JSON.parse(await readFile(output, 'utf8')) as { entry_url?: { labels: string[]; token: boolean } };
    return data.entry_url;
  } catch { return undefined; }
}
/** Phase-2 exit criterion 2: the ticket file grants Full control to exactly the current user, SYSTEM, and Administrators. */
function assertHostAcl(path: string) {
  // Drop the caller's PSModulePath: a PowerShell 7 parent would otherwise leave Windows PowerShell 5.1
  // unable to load its own Microsoft.PowerShell.Security module (Get-Acl).
  const environment = { ...process.env } as Record<string, string | undefined>;
  delete environment.PSModulePath;
  const listing = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Acl -LiteralPath '${path.replaceAll("'", "''")}').Access | ForEach-Object { '{0}|{1}' -f $_.IdentityReference, $_.FileSystemRights }`], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: environment });
  const self = `${process.env.USERDOMAIN ?? ''}\\${process.env.USERNAME ?? ''}`.toLowerCase();
  assert.deepEqual(listing.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(line => line.length > 0).sort(), [
    `${self}|fullcontrol`, 'nt authority\\system|fullcontrol', 'builtin\\administrators|fullcontrol',
  ].sort());
}
/** Phase-2 exit criteria 3-4: the ticket token mints a session cookie at `/connect`; a wrong one is rejected. */
async function probeConnect(url: string, token: string) {
  const target = new URL('/connect', url);
  target.searchParams.set('token', token);
  target.searchParams.set('interactions', 'none');
  const accepted = await fetch(target, { redirect: 'manual' });
  assert.equal(accepted.status, 302, 'a valid launch token must redirect through /connect');
  assert.equal(accepted.headers.get('location'), './api/remote.mux');
  assert(accepted.headers.getSetCookie().length > 0, '/connect must mint the session cookie');
  const wrong = new URL(target); wrong.searchParams.set('token', `${token}-wrong`);
  assert.equal((await fetch(wrong, { redirect: 'manual' })).status, 401, 'a wrong launch token must be rejected');
}
async function startWeb() {
  await rm(output, { force: true });
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => listener.close(() => resolve()));
  webPort = address.port;
  webLog = '';
  const child = spawn(runtime.nodePath, [runtime.dshBin, '--profile', 'web', '--patch', patch, '--no-open', '--port', String(address.port)], { cwd: fixture.root, env: { ...process.env, ...fixture.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  web = child;
  if (child.pid !== undefined) webPids.push(child.pid);
  child.stdout?.on('data', data => { webLog += String(data); });
  child.stderr?.on('data', data => { webLog += String(data); });
  return until(async () => (await projection()).find(item => item.title === 'Existing Fixture Workspace'), 'Web baseline');
}
async function stopWeb() {
  if (!web) return;
  const child = web;
  web = undefined;
  if (child.exitCode !== null) return;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (child.pid === undefined) return;
  // The fixture owns this tree: graceful kill, then a forced tree kill, and only resolve once the pid
  // is really gone (OS teardown can lag the exit event), so no orphan DSH process outlives the test.
  child.kill();
  const grace = Date.now() + 2_000;
  while (alive(child.pid) && Date.now() < grace) await delay(100);
  if (alive(child.pid)) {
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 }); } catch { /* already gone */ }
    const deadline = Date.now() + 15_000;
    while (alive(child.pid) && Date.now() < deadline) await delay(200);
  }
  assert(!alive(child.pid), `fixture web process ${child.pid} refused to die`);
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
  const insertRows = [
    { id: 'dsh-mcp-web-workspace-sync', name: resolve('dist/web-workspace-sync.js'), config: { queueDir: join(home, 'mcp-workspace-sync'), allowedRoots: [fixture.workspace, fixture.otherWorkspace] } },
    { id: 'workspace-probe', name: resolve('.test-dist/test/web-workspace-probe.js'), config: { path: fixture.workspace, output } },
  ];
  await writeFile(patch, JSON.stringify([{ insert: insertRows }]));
  const existing = await startWeb();
  const host = await hostTicket();
  assert.equal(new URL(host.url).origin, `http://127.0.0.1:${webPort}`);
  assert(pidAlive(host.pid), 'web-host.json pid must be the live fixture web process');
  assertHostAcl(hostFile);
  await until(async () => {
    const seen = await probeEntryUrl();
    return seen?.token === true ? seen : undefined;
  }, 'probe observed the tokenized entry-url in-process');
  await probeConnect(host.url, host.token);
  console.log('Launch ticket: tokenized entry URL published with a current-user-only ACL; /connect mints a cookie and rejects wrong tokens.');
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
  // Phase-2 exit criterion 5: with printUrl off and no browser handoff, `webserver/entry-url` never
  // fires, so the mount rewrite leaves the ticket file in its pid-only shape (risk 1 trigger).
  await writeFile(patch, JSON.stringify([{ insert: insertRows }, { id: 'web-runtime', name: '@deepseek-ai/dsh-web-app', config: { openBrowser: false, printUrl: false, surfaceContext: true } }]));
  await stopWeb();
  await startWeb();
  const quiet = await until(async () => {
    const info = readHost();
    return info !== undefined && info.pid === web?.pid && info.token === undefined && info.url === undefined ? info : undefined;
  }, 'printUrl:false restart rewrote web-host.json without a token');
  assert.equal(quiet.pid, web?.pid);
  assert.deepEqual(await probeEntryUrl(), { labels: [], token: false });
  console.log('printUrl:false Web: no entry-url emission; the ticket file falls back to pid-only.');
} finally {
  await client.close();
  await fixture.close();
  await stopWeb();
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const pid of webPids) {
    const deadline = Date.now() + 10_000;
    while (alive(pid) && Date.now() < deadline) await delay(100);
    assert(!alive(pid), `orphan fixture web process survived: pid ${pid}`);
  }
}

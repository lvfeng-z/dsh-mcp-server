import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadConfig } from '../src/config.js';
import { daemonControl, locate, readDescriptor, readHandshake, protocol } from '../src/ipc/connection.js';
import { makeFixture } from './mcp-fixture.js';

type Status = { session_id: string; run_id: string; state: string; result?: string; error?: string; submission_state: string; message_id?: string; recovery_required: boolean; runtime_open: boolean; interactions: { interaction_id: string; kind: string }[] };
const fixture = await makeFixture({ idle_runtime_timeout_ms: 1_800 });
const config = loadConfig(fixture.configPath);
const cli = resolve('dist/cli.js');
const clients = new Set<Client>();

async function connect(name: string) {
  const client = new Client({ name, version: '1.0.0' });
  clients.add(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'serve', '--stdio', '--config', fixture.configPath], env: { ...getDefaultEnvironment(), ...fixture.env } }));
  return client;
}
async function disconnect(client: Client) { await client.close(); clients.delete(client); }
async function call<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args });
  assert(!response.isError, `${name}: ${JSON.stringify(response)}`);
  return response.structuredContent as T;
}
async function until(predicate: () => boolean, label: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`); await delay(100); }
}
async function wait(client: Client, runId: string) {
  for (let i = 0; i < 45; i++) {
    const status = await call<Status>(client, 'dsh_wait', { run_id: runId, timeout_ms: 2_500 });
    if (['completed', 'failed', 'cancelled', 'interrupted', 'awaiting_user'].includes(status.state)) return status;
  }
  throw new Error(`Timed out waiting for ${runId}`);
}
async function ensureCompleted(client: Client, runId: string) {
  const result = await wait(client, runId); assert.equal(result.state, 'completed', JSON.stringify(result)); return result;
}
async function daemonPid() { return Number((await daemonControl(config, 'status')).pid); }
async function assertSingleton() {
  const extra = spawn(process.execPath, [cli, 'daemon', '--config', fixture.configPath], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...fixture.env }, windowsHide: true });
  let error = ''; extra.stderr.on('data', chunk => error += String(chunk));
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { extra.kill(); reject(new Error('Second daemon did not reject singleton ownership')); }, 10_000);
    extra.once('error', err => { clearTimeout(timer); reject(err); });
    extra.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  assert.notEqual(exit, 0); assert.match(error, /Another daemon owns this state directory/);
}

try {
  const missing = spawnSync(process.execPath, [cli, 'serve', '--stdio', '--config', fixture.configPath], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /independent Windows terminal/);
  assert.equal(readDescriptor(config, locate(config)), undefined);
  console.log('MCP bridge does not launch a daemon inside its process tree');
  fixture.startDaemon();
  const a = await connect('phase3-client-a');
  const originalPid = await daemonPid();
  await assertSingleton();
  const descriptor = readDescriptor(config, locate(config))!;
  const unauthorized = createConnection(descriptor.pipe);
  try {
    const response = readHandshake(unauthorized);
    unauthorized.write(JSON.stringify({ protocol, token: '0'.repeat(64), action: 'attach' }) + '\n');
    assert.equal((await response).ok, false);
  } finally { unauthorized.destroy(); }
  console.log('Singleton daemon:', originalPid);
  const input = { workspace: fixture.workspace, task: `PHASE3_WRITE_HOLD ${fixture.marker}`, request_id: 'durable-first' };
  const first = await call<Status>(a, 'dsh_start', input);
  await until(() => fixture.pendingHold, 'first owned DSH request');
  const before = await call<Status>(a, 'dsh_status', { session_id: first.session_id });
  assert.equal(before.state, 'running'); assert.equal(before.submission_state, 'admitted'); assert(before.message_id);
  const page = await call<{ next_cursor: number }>(a, 'dsh_events', { session_id: first.session_id, limit: 2 });
  await disconnect(a);
  assert.equal(await daemonPid(), originalPid);
  const b = await connect('phase3-client-b');
  const duplicate = await call<Status>(b, 'dsh_start', input);
  assert.equal(duplicate.run_id, first.run_id); assert.equal(duplicate.state, 'running');
  fixture.releaseHold();
  await ensureCompleted(b, first.run_id);
  assert.equal(await readFile(fixture.file, 'utf8'), fixture.marker);
  assert.equal(fixture.requests, 2);
  const events = await call<{ events: { cursor: number }[] }>(b, 'dsh_events', { session_id: first.session_id, cursor: page.next_cursor });
  assert(events.events.some(event => event.cursor > page.next_cursor));
  console.log('Client A disconnected; B recovered running task, actual file write, cursor, and same request ID');

  let idleClosed = false;
  for (let i = 0; i < 40; i++) {
    if (!(await call<Status>(b, 'dsh_status', { session_id: first.session_id })).runtime_open) { idleClosed = true; break; }
    await delay(200);
  }
  assert(idleClosed, 'idle runtime did not close');
  console.log('Idle runtime released, session retained');

  const followup = await call<Status>(b, 'dsh_send', { session_id: first.session_id, message: 'PHASE2_RECALL original value' });
  assert.equal((await ensureCompleted(b, followup.run_id)).result, fixture.marker);
  await disconnect(b);
  await daemonControl(config, 'stop');
  fixture.startDaemon();
  const c = await connect('phase3-client-c');
  const restartedPid = await daemonPid();
  assert.notEqual(restartedPid, originalPid);
  const restored = await call<Status>(c, 'dsh_status', { session_id: first.session_id, run_id: followup.run_id });
  assert.equal(restored.state, 'completed'); assert.equal(restored.result, fixture.marker);
  assert.equal((await call<Status>(c, 'dsh_start', input)).run_id, first.run_id);
  assert((await c.callTool({ name: 'dsh_start', arguments: { ...input, task: 'different' } })).isError);
  assert.equal((await call<Status>(c, 'dsh_resume', { session_id: first.session_id })).state, 'completed');
  const third = await call<Status>(c, 'dsh_send', { session_id: first.session_id, message: 'PHASE2_RECALL original value after restart' });
  assert.equal((await ensureCompleted(c, third.run_id)).result, fixture.marker);
  console.log('Graceful daemon restart: persisted sessions, results, requests, native history');

  const slow = await call<Status>(c, 'dsh_send', { session_id: first.session_id, message: 'PHASE2_SLOW cancellation target' });
  await until(() => fixture.pendingSlow, 'slow target');
  const other = await call<Status>(c, 'dsh_start', { workspace: fixture.otherWorkspace, task: 'PHASE3_OTHER_HOLD independent task' });
  await until(() => fixture.pendingOther, 'second workspace task');
  const cancelled = await call<Status>(c, 'dsh_cancel', { session_id: first.session_id, run_id: slow.run_id });
  assert.equal(cancelled.state, 'cancelled', JSON.stringify(cancelled));
  assert.equal((await call<Status>(c, 'dsh_status', { session_id: other.session_id })).state, 'running');
  fixture.releaseOther();
  assert.equal((await ensureCompleted(c, other.run_id)).result, 'OTHER_COMPLETED');
  console.log('Cancellation stopped target DSH only; independent workspace completed');

  const questionInput = { session_id: first.session_id, message: 'PHASE2_QUESTION pending during crash', request_id: 'crash-question' };
  const question = await call<Status>(c, 'dsh_send', questionInput);
  const asking = await wait(c, question.run_id);
  assert.equal(asking.state, 'awaiting_user', JSON.stringify(asking));
  const interaction = asking.interactions[0]; assert(interaction);
  const callsBeforeCrash = fixture.requests;
  // Kill only the daemon created for this unique test configuration. Its old pipe is OS-owned.
  assert.equal(await daemonPid(), restartedPid);
  process.kill(restartedPid, 'SIGKILL');
  await disconnect(c);
  await delay(600);
  fixture.startDaemon();
  const d = await connect('phase3-client-d');
  const interrupted = await call<Status>(d, 'dsh_status', { session_id: question.session_id, run_id: question.run_id });
  assert.equal(interrupted.state, 'interrupted', JSON.stringify(interrupted));
  assert.equal(interrupted.submission_state, 'admitted'); assert(interrupted.recovery_required);
  assert.equal((await call<Status>(d, 'dsh_send', questionInput)).run_id, question.run_id);
  assert.equal(fixture.requests, callsBeforeCrash);
  assert((await d.callTool({ name: 'dsh_respond', arguments: { session_id: first.session_id, interaction_id: interaction.interaction_id, response: { cancelled: true } } })).isError);
  assert((await d.callTool({ name: 'dsh_send', arguments: { session_id: first.session_id, message: 'PHASE2_RECALL before explicit recovery' } })).isError);
  const recoveredEvents = await call<{ events: { type: string }[] }>(d, 'dsh_events', { session_id: first.session_id, run_id: question.run_id, limit: 50 });
  assert(recoveredEvents.events.some(event => event.type === 'interaction.invalidated'));
  // A crashing owner's SDK child receives EOF. If native session cleanup is still
  // settling, the official SDK rejects resume until the old owner actually exits.
  let resumed = false;
  for (let attempt = 0; attempt < 15; attempt++) {
    const response = await d.callTool({ name: 'dsh_resume', arguments: { session_id: first.session_id } });
    if (!response.isError) { resumed = true; break; }
    await delay(500);
  }
  assert(resumed, 'native DSH session could not be resumed after daemon crash');
  const afterCrash = await call<Status>(d, 'dsh_send', { session_id: first.session_id, message: 'PHASE2_RECALL original value after daemon crash' });
  assert.equal((await ensureCompleted(d, afterCrash.run_id)).result, fixture.marker);
  console.log('Forced daemon crash: interrupted state, stale interaction invalidation, no replay, original native session recovered');

  const priorSlowCount = fixture.slowRequests;
  const active = await call<Status>(d, 'dsh_send', { session_id: first.session_id, message: 'PHASE2_SLOW graceful shutdown target' });
  await until(() => fixture.slowRequests > priorSlowCount, 'graceful shutdown target');
  await daemonControl(config, 'stop');
  await disconnect(d);
  fixture.startDaemon();
  const e = await connect('phase3-client-e');
  const stopped = await call<Status>(e, 'dsh_status', { session_id: first.session_id, run_id: active.run_id });
  assert.equal(stopped.state, 'interrupted'); assert(stopped.recovery_required);
  console.log(JSON.stringify({ passed: true, session_id: first.session_id, first_run_id: first.run_id, crash_run_id: question.run_id, graceful_run_id: active.run_id, actual_model_requests: fixture.requests }));
} finally {
  await Promise.allSettled([...clients].map(disconnect));
  await fixture.close();
}

const db = new DatabaseSync(join(fixture.stateDir, 'tasks.sqlite'), { readOnly: true });
try {
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.equal(db.prepare('SELECT count(*) AS count FROM runs WHERE input_digest IS NULL').get()?.count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM interactions WHERE state = 'pending'").get()?.count, 0);
  console.log('SQLite integrity, input digests, and interaction reconciliation: passed');
} finally { db.close(); }

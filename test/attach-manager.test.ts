/**
 * Attach task-manager unit tests against the local fake gateway (plan 阶段3
 * 退出标准). Everything runs offline on ephemeral ports and temp directories;
 * the legacy tasks.sqlite fixtures are written by the test itself and are only
 * ever read back through the read-only reader.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WakeStore, type Delivery } from '../src/store/wake-store.js';
import { notice } from '../src/codex-delivery.js';
import { observe, deliver } from '../src/watch.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { GatewayClient } from '../src/gateway/client.js';
import { GatewayError, isGatewayError } from '../src/gateway/errors.js';
import { pidAlive } from '../src/gateway/token-file.js';
import { loadConfig } from '../src/config.js';
import { AttachStore, LegacyTaskReader } from '../src/store/attach-store.js';
import { AttachTaskManager, ANSWER_IN, AWAIT_USER_HINT, hintForCode, sessionTitle, terminalFromReason } from '../src/task/attach-manager.js';
import { startGatewayFixture, type GatewayFixture } from './gateway-fixture.js';

const CATALOG = {
  default: { provider: 'zhipu-glm', model: 'glm-5.4' },
  routableProviders: ['zhipu-glm'],
  groups: [{ id: 'zhipu-glm', name: 'Zhipu', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }, { id: 'glm-5.3-flash', name: 'Flash' }] }],
  failures: [],
};

interface Harness {
  root: string;
  fixture: GatewayFixture;
  workspace: string;
  configPath: string;
  stateDir: string;
  attachDb: string;
  legacyDb: string;
  client: GatewayClient;
  manager: AttachTaskManager;
  store: AttachStore;
  store2: AttachStore;
  manager2: AttachTaskManager;
  apiCallsBaseline: number;
  close(): Promise<void>;
}

async function makeHarness(options: { withLegacy?: boolean } = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-attach-')));
  const fixture = await startGatewayFixture({ launchToken: 'tok', lifecycle: true, catalog: CATALOG });
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    dsh_home: join(root, 'dsh-home'),
    state_dir: stateDir,
    mode: 'attach',
    gateway: { base_url: fixture.baseUrl },
    allowed_workspaces: [workspace],
    profiles: { default: { permission_mode: 'workspace-write' } },
  }), 'utf8');
  const config = loadConfig(configPath);
  const client = new GatewayClient({ baseUrl: fixture.baseUrl, tokenProvider: async () => 'tok' });
  const attachDb = join(stateDir, 'attach.sqlite');
  const legacyDb = join(stateDir, 'tasks.sqlite');
  if (options.withLegacy === true) writeLegacyDatabase(legacyDb, workspace);
  const store = new AttachStore(attachDb);
  const manager = new AttachTaskManager(config, client, store);
  const store2 = new AttachStore(attachDb);
  const manager2 = new AttachTaskManager(config, client, store2);
  return {
    root, fixture, workspace, configPath, stateDir, attachDb, legacyDb, client, manager, store, store2, manager2,
    apiCallsBaseline: fixture.apiCalls.length,
    async close() {
      manager.closeResources();
      manager2.closeResources();
      store.close();
      store2.close();
      await fixture.close();
      rmRf(root);
    },
  };
}

/** Old-format spawn bookkeeping exactly as schema version 2 left it. */
function writeLegacyDatabase(path: string, workspace: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
  CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, profile_name TEXT NOT NULL, profile TEXT NOT NULL, established INTEGER NOT NULL, pruned_cursor INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), state TEXT NOT NULL, submission_state TEXT NOT NULL, message_id TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, finish_reason TEXT, result TEXT, error TEXT, node_version TEXT NOT NULL, dsh_version TEXT NOT NULL, input_digest TEXT);
  INSERT INTO sessions (id, workspace, profile_name, profile, established) VALUES ('legacy-1', '${workspace.replace(/'/g, "''")}', 'default', '{}', 1);
  INSERT INTO runs (id, session_id, state, submission_state, started_at, updated_at, node_version, dsh_version, result) VALUES ('legacy-run-1', 'legacy-1', 'completed', 'admitted', '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z', 'v26', '0.3.0', 'legacy answer');
  `);
  db.exec('PRAGMA user_version=2');
  db.close();
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** rmSync that tolerates transient Windows AV/indexer locks on temp directories. */
function rmRf(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<GatewayError> {
  let observed: unknown;
  await assert.rejects(promise, (error: unknown) => {
    observed = error;
    return isGatewayError(error) && error.code === code;
  }, `expected GatewayError ${code}`);
  return observed as GatewayError;
}

/** Wait until the fixture session reports a pending question. */
async function awaitQuestion(fixture: GatewayFixture, sessionId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const session = fixture.lifecycleSession(sessionId);
    if (session !== undefined && session.pendingInput.length > 0) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`session ${sessionId} never reached awaiting_user`);
}

test('workspace without workspaceId must never start in the host fallback directory', async () => {
  const h = await makeHarness();
  try {
    h.client.createWorkspace = async ({path}) => ({ workspace: { workspaceId: '', path }, created: false });
    await rejectsCode(h.manager.start(h.workspace, 'invalid workspace'), 'workspace_id_missing');
    assert.equal(h.fixture.lifecycleSessions.size, 0);
  } finally { await h.close(); }
});

test('session titles follow the [mcp] + first-40 rule with newline folding (标准7)', () => {
  assert.equal(sessionTitle('Fix the bug'), '[mcp] Fix the bug');
  assert.equal(sessionTitle('实现功能A\n\n第二行\n第三行'), '[mcp] 实现功能A 第二行 第三行');
  const long = 'x'.repeat(60);
  assert.equal(sessionTitle(`a\r\nb\tc\u0007${long}`), `[mcp] a bc${'x'.repeat(36)}`);
  assert.equal(sessionTitle(''), '[mcp] ');
});

test('turn/end reason kinds map to run terminal states (标准6)', () => {
  assert.deepEqual(terminalFromReason('completed', false), { state: 'completed', finish_reason: 'completed' });
  assert.deepEqual(terminalFromReason('max-tokens', false), { state: 'completed', finish_reason: 'max-tokens' });
  assert.deepEqual(terminalFromReason('error', false), { state: 'failed', finish_reason: 'error' });
  assert.deepEqual(terminalFromReason('blocked', false), { state: 'failed', finish_reason: 'blocked' });
  assert.deepEqual(terminalFromReason('aborted', true), { state: 'cancelled', finish_reason: 'aborted' });
  assert.equal(terminalFromReason('aborted', false).state, 'interrupted');
  assert.equal(terminalFromReason('interrupted', false).state, 'interrupted');
});

test('pinned user-facing copy appears verbatim (标准8)', () => {
  assert.equal(AWAIT_USER_HINT, 'DSH 正在等你回答。请打开 Web GUI 找到标题以 [mcp] 开头的会话作答；作答后继续调用 dsh_wait。');
  assert.equal(hintForCode('gateway_unreachable'), '连不上 Web DSH（127.0.0.1:3080）。请先启动：dsh --profile web');
  assert.equal(hintForCode('token_unavailable'), 'Web DSH 没有发布连接凭据。请用 dsh --profile web 正常启动，或在配置 gateway.token_file 指向的文件里写入启动网址中的 token。');
  assert.equal(hintForCode('second_dsh_instance'), '另一个 DSH 进程占用了这个会话。请停掉它（如旧的 daemon：node dist/cli.js daemon stop）后重试。');
  assert.equal(hintForCode('legacy_session'), '请在 Web GUI 中打开该会话继续');
  assert.equal(ANSWER_IN, 'web-gui');
});

test('full chain: start → queued → running → awaiting_user → completed with pinned hint (标准1/8)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({ question: true, finalText: 'TASK DONE' });
    const started = await h.manager.start(h.workspace, 'write the report');
    const expected = h.fixture.workspaces.get(String(started.workspace));
    assert.ok(expected);
    assert.equal(h.fixture.lifecycleSessions.get(String(started.session_id))?.workspaceId, expected);
    assert.equal(started.state, 'queued');
    assert.equal(started.mode, 'attach');
    assert.equal(started.gui_url, h.fixture.baseUrl);
    const sessionId = String(started.session_id);
    const queuedStatus = await h.manager.status(sessionId);
    assert.equal(queuedStatus.state, 'queued'); // turn start is scripted to lag
    const awaiting = await h.manager.wait(String(started.run_id), 8000);
    assert.equal(awaiting.state, 'awaiting_user');
    assert.equal(awaiting.hint, AWAIT_USER_HINT);
    assert.equal(awaiting.answer_in, ANSWER_IN);
    assert.equal(awaiting.gui_url, h.fixture.baseUrl);
    assert.equal(awaiting.timed_out, false);
    assert.equal(h.fixture.lifecycleSession(sessionId)?.title, '[mcp] write the report');
    assert.equal(h.fixture.answerQuestion(sessionId), true);
    const done = await h.manager.wait(String(started.run_id), 8000);
    assert.equal(done.state, 'completed');
    assert.equal(done.result, 'TASK DONE');
    assert.equal(done.finish_reason, 'completed');
    assert.ok(Number(done.end_cursor) > Number(done.start_cursor));
  } finally { await h.close(); }
});

test('request_id idempotency and conflict (标准2)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const first = await h.manager.start(h.workspace, 'task one', 'default', 'req-1');
    const replay = await h.manager.start(h.workspace, 'task one', 'default', 'req-1');
    assert.equal(replay.run_id, first.run_id);
    await rejectsCode(h.manager.start(h.workspace, 'different input', 'default', 'req-1'), 'request_conflict');
    // Cross-connection idempotency: a fresh manager over the same attach.sqlite
    const other = new AttachTaskManager(h.manager.config, h.client, h.store2);
    const replayed = await other.start(h.workspace, 'task one', 'default', 'req-1');
    assert.equal(replayed.run_id, first.run_id);
  } finally { await h.close(); }
});

test('out-of-bounds workspace is rejected locally without touching the gateway (标准3)', async () => {
  const h = await makeHarness();
  try {
    const outside = h.root; // parent of the allowed workspace
    const error = await rejectsCode(h.manager.start(outside, 'task'), 'workspace_not_allowed');
    assert.equal(error.details.workspace, outside);
    assert.equal(h.fixture.apiCalls.length, h.apiCallsBaseline);
  } finally { await h.close(); }
});

test('busy on a running session, cancel maps aborted to cancelled (标准3)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({ question: true });
    const started = await h.manager.start(h.workspace, 'long task');
    await awaitQuestion(h.fixture, String(started.session_id));
    await rejectsCode(h.manager.send(String(started.session_id), 'overlap'), 'busy');
    const cancelled = await h.manager.cancel(String(started.session_id));
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.finish_reason, 'aborted');
    // idempotent afterwards
    const again = await h.manager.cancel(String(started.session_id));
    assert.equal(again.state, 'cancelled');
  } finally { await h.close(); }
});

test('events cursor continues across pages (标准3)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({ question: true });
    const started = await h.manager.start(h.workspace, 'paged task');
    await awaitQuestion(h.fixture, String(started.session_id));
    h.fixture.answerQuestion(String(started.session_id));
    await h.manager.wait(String(started.run_id), 8000);
    const sessionId = String(started.session_id);
    const page1 = await h.manager.events(sessionId, undefined, 0, 2) as { events: { seq: number; type: string }[]; next_cursor: number; has_more: boolean };
    assert.equal(page1.events.length, 2);
    assert.equal(page1.has_more, true);
    const page2 = await h.manager.events(sessionId, undefined, page1.next_cursor, 2) as { events: { seq: number; type: string }[]; next_cursor: number; has_more: boolean };
    assert.equal(page2.events.length, 2);
    assert.ok(page2.events[0].seq > page1.events[1].seq);
    const last = await h.manager.events(sessionId, undefined, page2.next_cursor, 50) as { events: { seq: number; type: string }[]; next_cursor: number; has_more: boolean };
    assert.equal(last.has_more, false);
    const types = last.events.map(event => event.type);
    assert.ok(types.includes('turn/end'));
  } finally { await h.close(); }
});

test('legacy sessions merge into dsh_list read-only and reject dsh_send (标准4/10)', async () => {
  const h = await makeHarness({ withLegacy: true });
  try {
    const before = fileHash(h.legacyDb);
    assert.equal(existsSync(`${h.legacyDb}-wal`), false);
    const listing = await h.manager.list();
    const sessions = listing.sessions as { session_id: string; mode: string; state: string }[];
    const legacy = sessions.find(entry => entry.session_id === 'legacy-1');
    assert.ok(legacy, 'legacy session missing from dsh_list');
    assert.equal(legacy.mode, 'spawn');
    assert.equal(legacy.state, 'completed');
    const error = await rejectsCode(h.manager.send('legacy-1', 'hello'), 'legacy_session');
    assert.match(String(error.message), /spawn mode/);
    const status = await h.manager.status('legacy-1');
    assert.equal(status.legacy, true);
    assert.equal(status.mode, 'spawn');
    assert.equal(status.result, 'legacy answer');
    assert.equal(fileHash(h.legacyDb), before, 'tasks.sqlite must stay byte-identical (标准10)');
  } finally { await h.close(); }
});

test('legacy task database with an unsupported user_version is refused (声明15)', async () => {
  const h = await makeHarness({ withLegacy: true });
  try {
    const db = new DatabaseSync(h.legacyDb);
    db.exec('PRAGMA user_version=3');
    db.close();
    assert.throws(() => new LegacyTaskReader(h.legacyDb), /Unsupported task database schema: 3/);
    await rejectsCode(h.manager.status('legacy-1'), 'session_missing'); // legacy reader refused → unknown session
  } finally { await h.close(); }
});

test('dsh_respond is the retired stub and never calls the gateway (标准5)', async () => {
  const h = await makeHarness();
  try {
    const before = h.fixture.apiCalls.length;
    const notice = h.manager.respond();
    assert.deepEqual(notice, {
      retired: true,
      reason: 'answer_in_web_gui',
      answer_in: ANSWER_IN,
      gui_url: h.fixture.baseUrl,
      hint: AWAIT_USER_HINT,
    });
    assert.equal(h.fixture.apiCalls.length, before);
  } finally { await h.close(); }
});

test('per-task provider/model switches and the Web default is restored (标准11)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const started = await h.manager.start(h.workspace, 'flash task', 'default', undefined, { provider: 'zhipu-glm', model: 'glm-5.3-flash' });
    assert.equal(started.model, 'glm-5.3-flash');
    await h.manager.wait(String(started.run_id), 8000);
    assert.deepEqual(h.fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
    assert.deepEqual(h.fixture.namespace('agentDefaultModel')?.value, { provider: 'zhipu-glm', model: 'glm-5.4' });
    const select = h.fixture.apiCalls.find(call => call.endpoint === 'session/selectModel');
    assert.deepEqual(select?.args, { request: { sessionId: started.session_id, provider: 'zhipu-glm', model: 'glm-5.3-flash' } });
    const restore = h.fixture.apiCalls.filter(call => call.endpoint === 'settings/update');
    assert.equal(restore.length, 1);
    assert.deepEqual((restore[0].args as { patch: unknown }).patch, { provider: 'zhipu-glm', model: 'glm-5.4' });
    assert.equal(h.store.loadRestoreLog().length, 0);
  } finally { await h.close(); }
});

test('per-task model on dsh_send switches and restores as well (标准11)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const first = await h.manager.start(h.workspace, 'base task');
    await h.manager.wait(String(first.run_id), 8000);
    h.fixture.scriptTurn({});
    const follow = await h.manager.send(String(first.session_id), 'follow-up task', undefined, { provider: 'zhipu-glm', model: 'glm-5.3-flash' });
    assert.equal(follow.model, 'glm-5.3-flash');
    await h.manager.wait(String(follow.run_id), 8000);
    assert.deepEqual(h.fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
  } finally { await h.close(); }
});

test('unknown model returns model_unavailable and creates no session (标准13)', async () => {
  const h = await makeHarness();
  try {
    const before = h.fixture.apiCalls.length;
    const error = await rejectsCode(h.manager.start(h.workspace, 'task', 'default', undefined, { provider: 'zhipu-glm', model: 'nope' }), 'model_unavailable');
    assert.equal(error.details.model, 'nope');
    // only the catalog read is allowed: no workspace, no session, no task
    assert.equal(h.fixture.apiCalls.filter(call => call.endpoint !== 'models/catalog').length, before, 'an unknown model must not create a session or submit a task');
    assert.equal(h.store.loadSessions().length, 0);
  } finally { await h.close(); }
});

test('a process death between selectModel and restore is healed before the next call (标准12)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    h.fixture.conflictAlways = true; // the restore write keeps failing
    await rejectsCode(h.manager.start(h.workspace, 'doomed task', 'default', undefined, { provider: 'zhipu-glm', model: 'glm-5.3-flash' }), 'settings/conflict');
    // the crashed window: default moved to the task model, restore log remains
    assert.deepEqual(h.fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.3-flash' });
    const probe = new AttachStore(h.attachDb);
    const logOnDisk = probe.loadRestoreLog();
    probe.close();
    assert.equal(logOnDisk.length, 1);
    assert.deepEqual(logOnDisk[0].target, { provider: 'zhipu-glm', model: 'glm-5.3-flash' });
    h.fixture.conflictAlways = false;
    const callsBefore = h.fixture.apiCalls.length;
    h.fixture.scriptTurn({});
    const next = await h.manager2.start(h.workspace, 'recovery task'); // manager2 = fresh process simulation
    const restore = h.fixture.apiCalls.slice(callsBefore).findIndex(call => call.endpoint === 'settings/update');
    const newSession = h.fixture.apiCalls.slice(callsBefore).findIndex(call => call.endpoint === 'workspace/create');
    assert.ok(restore !== -1 && newSession !== -1 && restore < newSession, 'the pending restore must complete before the next start proceeds');
    assert.deepEqual(h.fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
    const probe2 = new AttachStore(h.attachDb);
    assert.equal(probe2.loadRestoreLog().length, 0);
    probe2.close();
    assert.equal(next.state, 'queued');
  } finally { await h.close(); }
});

test('two parallel processes switching models still restore the original default (标准14)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    h.fixture.scriptTurn({});
    const [first, second] = await Promise.all([
      h.manager.start(h.workspace, 'switch A', 'default', 'pa', { provider: 'zhipu-glm', model: 'glm-5.3-flash' }),
      h.manager2.start(h.workspace, 'switch B', 'default', 'pb', { provider: 'zhipu-glm', model: 'glm-5.4' }),
    ]);
    assert.equal(first.model, 'glm-5.3-flash');
    assert.equal(second.model, 'glm-5.4');
    // Both restores happened; the last committed default is the original one.
    assert.deepEqual(h.fixture.catalogSnapshot().default, { provider: 'zhipu-glm', model: 'glm-5.4' });
    assert.deepEqual(h.fixture.namespace('agentDefaultModel')?.value, { provider: 'zhipu-glm', model: 'glm-5.4' });
    assert.equal(h.store.loadRestoreLog().length, 0);
    assert.equal(h.store2.loadRestoreLog().length, 0);
  } finally { await h.close(); }
});

test('runtime_info reports attach facts and gateway connectivity', async () => {
  const h = await makeHarness();
  try {
    const info = await h.manager.runtimeInfo();
    assert.equal(info.mode, 'attach');
    assert.equal(info.spawn_capable, false);
    assert.equal((info.gateway as { connected?: boolean }).connected, true);
    assert.equal((info.gateway as { base_url?: string }).base_url, h.fixture.baseUrl);
    assert.ok(Array.isArray((info.models as { available?: unknown[] }).available));
    assert.deepEqual((info.models as { default?: unknown }).default, { provider: 'zhipu-glm', model: 'glm-5.4' });
  } finally { await h.close(); }
});

test('close/resume behave as local markers/status aliases', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const started = await h.manager.start(h.workspace, 'closable task');
    const closed = h.manager.close(String(started.session_id));
    assert.equal(closed.closed, true);
    const closedAgain = h.manager.close(String(started.session_id));
    assert.equal(closedAgain.closed, true);
    const resumed = await h.manager.resume(String(started.session_id));
    assert.equal(resumed.closed, true);
    await h.manager.wait(String(started.run_id), 8000);
    const finished = await h.manager.status(String(started.session_id));
    assert.equal(finished.state, 'completed');
  } finally { await h.close(); }
});

test('gateway failures surface tool-level codes with hints (标准8)', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const started = await h.manager.start(h.workspace, 'victim task');
    await h.fixture.close();
    const error = await rejectsCode(h.manager.status(String(started.session_id)), 'gateway_unreachable');
    assert.equal(error.code, 'gateway_unreachable');
    assert.match(String(error.message), /gateway/);
  } finally { await h.manager.closeResources(); h.store.close(); h.store2.close(); rmRf(h.root); }
});

test('a token-less host file yields token_unavailable through the manager', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-attach-tok-')));
  const fixture = await startGatewayFixture({ launchToken: 'tok', lifecycle: true, catalog: CATALOG });
  try {
    const workspace = join(root, 'workspace');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(workspace, { recursive: true });
    const hostFile = join(root, 'web-host.json');
    writeFileSync(hostFile, JSON.stringify({ pid: process.pid }), 'utf8');
    const configPath = join(root, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      dsh_home: join(root, 'home'), state_dir: join(root, 'state'), mode: 'attach',
      gateway: { base_url: fixture.baseUrl }, allowed_workspaces: [workspace],
      profiles: { default: { permission_mode: 'workspace-write' } },
    }), 'utf8');
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const store = new AttachStore(join(root, 'state', 'attach.sqlite'));
    const manager = new AttachTaskManager(loadConfig(configPath), client, store);
    try {
      const error = await rejectsCode(manager.start(workspace, 'some task'), 'token_unavailable');
      assert.match(String(error.message), /token_file/);
    } finally { manager.closeResources(); store.close(); }
  } finally { await fixture.close(); rmRf(root); }
});

test('attach store refuses unsupported schema versions and persists the restore log', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-attach-db-')));
  let store: AttachStore | undefined;
  try {
    const path = join(root, 'attach.sqlite');
    store = new AttachStore(path);
    const key = store.addRestoreLog({ previous: { provider: 'a', model: 'x' }, target: { provider: 'b', model: 'y' }, taken_at: 'now' });
    assert.match(key.key, /^restore_log:/);
    assert.equal(store.loadRestoreLog().length, 1);
    store.releaseLease('nobody'); // foreign lease is left alone
    assert.equal(store.readLease(), undefined);
    assert.equal(store.tryAcquireLease('me', () => true, 60_000), true);
    assert.equal(store.tryAcquireLease('other', () => true, 60_000), false); // same live process, other instance
    store.releaseLease('me');
    assert.equal(store.readLease(), undefined);
    store.removeRestoreLog(key.key);
    assert.equal(store.loadRestoreLog().length, 0);
    store.close();
    store = undefined;
    // Seed a lease held by a dead process; a fresh store must steal it.
    const raw = new DatabaseSync(path);
    raw.prepare("INSERT OR REPLACE INTO metadata (key,value) VALUES ('model_switch', ?)")
      .run(JSON.stringify({ pid: 999_999_999, instance: 'dead-process', taken_at: new Date().toISOString() }));
    raw.close();
    const revived = new AttachStore(path);
    try {
      assert.equal(revived.tryAcquireLease('revived', pidAlive, 60_000), true); // dead pid → steal
      assert.equal(revived.tryAcquireLease('another', pidAlive, 60_000), false);
      revived.releaseLease('revived');
      assert.equal(revived.readLease(), undefined);
    } finally { revived.close(); }
    const gated = new DatabaseSync(path);
    gated.exec('PRAGMA user_version=2');
    gated.close();
    assert.throws(() => new AttachStore(path), /Unsupported attach database schema: 2/);
  } finally {
    try { store?.close(); } catch { /* closing twice must not mask the real failure */ }
    rmRf(root);
  }
});

test('reason-kind scripts map every turn/end kind (标准6, end-to-end)', async () => {
  const h = await makeHarness();
  try {
    const cases: { script: 'error' | 'blocked' | 'max-tokens' | 'interrupted' | 'aborted'; expected: string; finish?: string }[] = [
      { script: 'error', expected: 'failed' },
      { script: 'blocked', expected: 'failed' },
      { script: 'max-tokens', expected: 'completed', finish: 'max-tokens' },
      { script: 'interrupted', expected: 'interrupted' },
      { script: 'aborted', expected: 'interrupted' }, // aborted without our cancel
    ];
    let sessionId: string | undefined;
    let lastRun: string | undefined;
    for (const [index, item] of cases.entries()) {
      h.fixture.scriptTurn({ reasonKind: item.script, startDelayMs: 30, paceMs: 30 });
      if (index === 0) {
        const started = await h.manager.start(h.workspace, `task ${item.script}`);
        sessionId = String(started.session_id);
        lastRun = String(started.run_id);
      } else {
        const sent = await h.manager.send(sessionId!, `task ${item.script}`);
        lastRun = String(sent.run_id);
      }
      const done = await h.manager.wait(lastRun!, 8000);
      assert.equal(done.state, item.expected, `${item.script} should map to ${item.expected}`);
      if (item.finish !== undefined) assert.equal(done.finish_reason, item.finish);
    }
  } finally { await h.close(); }
});

test('attach modules carry no child_process usage or spawn-path imports (标准9)', async () => {
  const { readFile } = await import('node:fs/promises');
  const files = [
    'src/task/attach-manager.ts',
    'src/task/model-switch.ts',
    'src/store/attach-store.ts',
    'src/gateway/client.ts',
    'src/gateway/token-file.ts',
    'src/gateway/models.ts',
    'src/gateway/errors.ts',
  ];
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    assert.ok(!source.includes('child_process'), `${file} must not reference child_process`);
    assert.ok(!/from ['"].*(runtime|dsh-client|task\/manager|run-session-tree)\.js['"]/.test(source), `${file} must not import spawn-path modules`);
    if (file.endsWith('attach-store.ts')) {
      assert.ok(source.includes('readOnly: true'), 'legacy reader must open tasks.sqlite read-only');
    }
  }
});

test('watch binds two same-workspace threads, records decision and failure once, and reconciles a restart', async () => {
  const h = await makeHarness();
  const a = '11111111-1111-7111-8111-111111111111';
  const b = '22222222-2222-7222-8222-222222222222';
  let box = new WakeStore(h.attachDb);
  try {
    h.fixture.scriptTurn({question:true, finalText:'done A'});
    const first = await h.manager.start(h.workspace, 'probe A','default','probe-a',undefined,a);
    const sid = String(first.session_id);
    await rejectsCode(h.manager.start(h.workspace,'probe A','default','probe-a',undefined,b),'request_conflict');
    h.fixture.scriptTurn({reasonKind:'error'});
    const second = await h.manager.start(h.workspace,'probe B','default','probe-b',undefined,b);
    await h.manager.wait(String(first.run_id),8000);
    await h.manager.wait(String(second.run_id),8000);
    for (let i=0; i<2; i++) {
      for (const id of box.active()) await observe(h.store,box,h.client,h.manager,id);
    }
    const [decision,failure] = box.pending();
    assert.equal(box.pending().length,2);
    assert.equal(decision.thread_id,a);
    assert.equal(decision.kind,'awaiting_user');
    assert.equal(failure.thread_id,b);
    assert.equal(failure.kind,'failed');
    const messages: string[] = [];
    const target = {
      read: async (id:string) => ({
        id,status:{type:'idle'},turns:messages.map(t=>({id:'turn-1',status:'completed',items:[
          {type:'userMessage',content:[{type:'text',text:t}]}
        ]}))
      }),
      queue: async (event: Delivery) => { messages.push(notice(event)); },
      queued: async () => undefined,
      startQueued: async () => { throw Error('unexpected restart'); },
    };
    assert.ok(box.move(failure,'sending'));
    messages.push(notice(failure)); // server accepted it, watcher died before local ack
    box.close();
    box = new WakeStore(h.attachDb);
    await deliver(box,target,box.pending().find(x=>x.event_id===failure.event_id)!);
    assert.equal(messages.length,1);
    assert.deepEqual(box.pending().map(x=>x.event_id),[decision.event_id]);
    await Promise.all([deliver(box,target,decision),deliver(box,target,decision)]);
    assert.equal(messages.length,2);
    assert.equal(box.pending()[0].phase,'accepted');
    await deliver(box,target,box.pending()[0]);
    assert.equal(box.pending().length,0);
    assert.equal(h.fixture.answerQuestion(sid),true);
    await h.manager.wait(String(first.run_id),8000);
    await observe(h.store,box,h.client,h.manager,String(first.run_id));
    const last = box.pending()[0];
    assert.equal(last.thread_id,a);
    assert.equal(last.kind,'completed');
    assert.deepEqual(box.active(),[]);
    assert.ok(box.move(last,'sending'));
    await deliver(box,target,box.pending()[0],Date.now()+61000);
    assert.equal(messages.length,3);
    await deliver(box,target,box.pending()[0]);
    assert.equal(box.pending().length,0);
    assert.equal(messages.length,3);
  } finally {box.close();await h.close();}
});

test('watch skips absent origins, keeps offline deliveries, and restarts queued messages by id', async () => {
  const h = await makeHarness();
  const box = new WakeStore(h.attachDb);
  try {
    h.fixture.scriptTurn({finalText:'no callback'});
    const first = await h.manager.start(h.workspace, 'ordinary');
    await h.manager.wait(String(first.run_id),8000);
    assert.deepEqual(box.active(),[]);
    const id = '33333333-3333-7333-8333-333333333333';
    h.fixture.scriptTurn({finalText:'sent from a different thread'});
    const next = await h.manager.send(String(first.session_id),'followup',undefined,undefined,id);
    await h.manager.wait(String(next.run_id),8000);
    await observe(h.store,box,h.client,h.manager,String(next.run_id));
    const event = box.pending()[0];
    assert.equal(event.thread_id,id);
    assert.equal(event.run_id,next.run_id);
    const starts: string[] = [];
    const target = {
      read: async (thread:string) => ({id:thread,status:{type:'idle'},turns:[]}),
      queued: async () => 'queued-1',
      queue: async () => { throw Error('must not enqueue a second copy'); },
      startQueued: async (_:Delivery,item:string) => {starts.push(item);},
    };
    await assert.rejects(deliver(box,{...target,read:async()=>{throw Error('offline');}},event),/offline/);
    assert.equal(box.pending()[0].phase,'pending');
    await assert.rejects(deliver(box,{...target,read:async()=>target.read('wrong')},event),/wrong_thread/);
    await deliver(box,{...target,read:async()=>({id,status:{type:'active'},turns:[]})},event);
    assert.equal(box.pending()[0].phase,'pending');
    await deliver(box,target,event);
    await deliver(box,target,box.pending()[0]);
    assert.deepEqual(starts,['queued-1']);
    assert.equal(box.pending()[0].phase,'accepted');
    const echo = {id,status:{type:'idle'},turns:[{id:'echo',status:'completed',items:[
      {type:'agentMessage',content:[{type:'text',text:notice(event)}]}
    ]}]};
    await deliver(box,{...target,read:async()=>echo},box.pending()[0]);
    assert.equal(box.pending().length,1);
  } finally {box.close();await h.close();}
});

test('pending approval is deduplicated and an unanswered, undelivered reminder expires on cancellation', async () => {
  const h = await makeHarness();
  const box = new WakeStore(h.attachDb);
  try {
    h.fixture.scriptTurn({question:true});
    const session = await h.manager.start(h.workspace,'pending approval','default',undefined,undefined,
      '44444444-4444-7444-8444-444444444444');
    const id=String(session.run_id);
    await h.manager.wait(id,8000);
    const state=h.client.state.bind(h.client);
    h.client.state=async args=>({...await state(args),pendingInput:['approval']});
    await observe(h.store,box,h.client,h.manager,id);
    await observe(h.store,box,h.client,h.manager,id);
    assert.deepEqual(box.pending().map(e=>e.kind),['awaiting_user']);
    h.client.state=state;
    await h.manager.cancel(String(session.session_id),id);
    await observe(h.store,box,h.client,h.manager,id);
    assert.deepEqual(box.pending().map(e=>e.kind),['cancelled']);
  } finally {box.close();await h.close();}
});

test('workspace creation refuses a returned directory other than the requested workspace', async () => {
  const h = await makeHarness();
  try {
    h.client.createWorkspace = async () => ({ workspace: { workspaceId:'foreign', path:h.root }, created:false });
    await rejectsCode(h.manager.start(h.workspace,'foreign workspace'), 'workspace_path_mismatch');
    assert.equal(h.fixture.lifecycleSessions.size,0);
  } finally { await h.close(); }
});

test('offline restart distinguishes stale approvals from new ones and never forwards a DSH payload', async () => {
  const h = await makeHarness();
  const box = new WakeStore(h.attachDb);
  try {
    h.fixture.scriptTurn({question:true});
    const started = await h.manager.start(h.workspace, 'probe','default',undefined,undefined,
      '55555555-5555-7555-8555-555555555555');
    const id = String(started.run_id);
    const run = h.store.getRun(id)!;
    const user = {...run,state:'awaiting_user' as const,result:'UNTRUSTED-TEXT'};
    box.observe(user,9);
    const stale = box.pending()[0];
    box.observe(user,14);
    assert.equal(box.pending().length,1);
    const d = box.pending()[0];
    assert.notEqual(d.event_id,stale.event_id);
    assert.ok(!notice(d).includes('UNTRUSTED-TEXT'));
    assert.equal(box.move(stale,'sending'),false);
    const other = new WakeStore(h.attachDb);
    try {
      assert.ok(other.move(d,'sending'));
      assert.ok(!box.move(d,'sending'));
      const inflight = box.pending()[0];
      assert.ok(other.move(inflight,'sending'));
      assert.ok(!box.move(inflight,'sending'));
    } finally { other.close(); }
    await h.manager.cancel(String(started.session_id),id);
  } finally {box.close();await h.close();}
});

for (const stopReason of ['completed', 'error', 'aborted']) {
  test(`delegated attach run survives parent idle and collects the ${stopReason} settlement once`, async () => {
    const h = await makeHarness();
    const box = new WakeStore(h.attachDb);
    let replay: AttachTaskManager | undefined;
    try {
      h.fixture.scriptTurn({ question: true });
      const run = await h.manager.start(h.workspace, 'delegate a task', 'default', undefined, undefined,
        '44444444-4444-7444-8444-444444444444');
      replay = new AttachTaskManager(loadConfig(h.configPath), h.client, h.store2, true);
      const sessionId = String(run.session_id);
      const runId = String(run.run_id);
      const parent = h.fixture.lifecycleSession(sessionId)!;
      await awaitQuestion(h.fixture, sessionId);
      assert.equal((await h.manager.wait(runId, 300)).answer_in, 'web-gui');
      assert.equal((await h.manager.status(sessionId, runId)).state, 'awaiting_user');
      await observe(h.store, box, h.client, h.manager, runId);
      assert.equal(box.pending()[0].kind, 'awaiting_user');

      const append = (type: string, data: unknown) =>
        parent.events.push({ seq: ++parent.cursor, type, data });
      const childId = 'owned-child';
      append('subagent/catalog', { version: 3, childId, mode: 'continuable' });
      append('assistant/message', { text: 'Partial parent output' });
      append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      parent.running = false;
      parent.pendingInput = [];

      const opened = Promise.withResolvers<void>();
      const advanced = Promise.withResolvers<boolean>();
      h.client.waitForEvent = async (id, cursor) => {
        assert.equal(id, sessionId);
        assert.equal(cursor, parent.cursor);
        opened.resolve();
        return advanced.promise;
      };
      h.client.wait = async () => ({
        kind: 'value', value: {
          reason: 'idle', state: await h.client.state({sessionId}),
          output: { records: [], truncated: false },
        },
      });
      const interim = h.manager.wait(runId, 3500);
      await Promise.race([opened.promise, interim.then(() => assert.fail('Wait returned before following pending work'))]);
      advanced.resolve(false);
      const waiting = await interim;
      assert.equal(waiting.state, 'running');
      assert.equal(waiting.end_cursor, undefined);
      assert.equal((await replay.status(sessionId, runId)).state, 'running');
      await rejectsCode(h.manager.send(sessionId, 'follow-up while the child works'), 'busy');
      // A live session outside the parent's catalog is irrelevant to this run.
      const unrelated = await h.client.createSession({ cwd: h.workspace });
      h.fixture.lifecycleSession(unrelated.sessionId)!.running = true;
      await observe(h.store2, box, h.client, replay, runId);
      assert.deepEqual(box.pending(), []);

      const settlement = { id: 'child-settlement',
        source: { kind: 'subagent-settled', senderSessionId: childId, stopReason },
      };
      append('agent/inbox/spliced', { target: 'next-turn', inserted: [settlement] });
      assert.equal((await replay.status(sessionId, runId)).state, 'running');
      append('turn/start', { turn: 2 });
      append('user/message', settlement);
      append('assistant/message', { text: 'Final result after collecting child outcome' });
      append('turn/end', { turn: 2, reason: { kind: 'completed' } });
      const final = await h.manager.wait(runId, 300);
      assert.equal(final.state, 'completed');
      assert.equal(final.result, 'Final result after collecting child outcome');
      assert.equal(final.end_cursor, parent.cursor);
      await observe(h.store2, box, h.client, replay, runId);
      await replay.events(sessionId, runId, 0);
      await observe(h.store2, box, h.client, replay, runId);
      assert.deepEqual(box.pending().map(event => event.event_id), [runId + ':end']);
    } finally { replay?.closeResources(); box.close(); await h.close(); }
  });
}

for (const legacy of [false, true]) {
  test(legacy ? 'recover a legacy premature completion without reusing its handled wake' :
    'four parent turns retain the original run and deliver one final wake to its Codex thread', async () => {
    const h = await makeHarness();
    const box = new WakeStore(h.attachDb);
    let replay: AttachTaskManager | undefined;
    try {
      const origin = '55555555-5555-7555-8555-555555555555';
      h.fixture.scriptTurn({ question: true });
      const start = await h.manager.start(h.workspace, 'delegate across four turns', 'default', 'four-turns', undefined, origin);
      const sessionId = String(start.session_id);
      const runId = String(start.run_id);
      await awaitQuestion(h.fixture, sessionId);
      const parent = h.fixture.lifecycleSession(sessionId)!;
      parent.pendingInput = [];
      parent.running = false;
      const append = (type: string, data: unknown) => {
        parent.events.push({seq: ++parent.cursor, type, data});
      };
      const delivered: string[] = [];
      const target = {
        read: async (id: string) => {
          assert.equal(id, origin);
          return {
            id, status: {type: 'idle'}, turns: delivered.map((message, i) => ({
              id: 'codex-turn-' + i, status: 'completed',
              items: [{type: 'userMessage', content: [{type: 'text', text: message}]}],
            })),
          };
        },
        queue: async (event: Delivery) => { delivered.push(notice(event)); },
        queued: async () => undefined,
        startQueued: async () => assert.fail('unexpected wake retry'),
      };
      const drain = async () => {
        for (const event of box.pending()) {
          await deliver(box, target, event);
          for (const pending of box.pending()) await deliver(box, target, pending);
        }
      };
      for (let turn = 1; turn <= 3; turn++) {
        const child = 'owned-' + turn;
        append('subagent/catalog', {version: 3, childId: child, mode: 'continuable'});
        append('assistant/message', {text: 'interim ' + turn});
        append('turn/end', {turn, reason: {kind: 'completed'}});
        if (legacy && turn === 1) {
          const row = h.store.getRun(runId)!;
          h.store.updateRun({...row, state: 'completed', end_cursor: parent.cursor, finish_reason: 'completed', result: 'interim 1'});
          box.observe(h.store.getRun(runId)!);
          await drain();
          assert.equal(delivered.length, 1);
          assert.deepEqual(box.active(), []);
          assert.equal((await h.manager.status(sessionId, runId)).result, 'interim 1');
        } else if (!legacy) {
          assert.equal((await h.manager.status(sessionId, runId)).state, 'running');
          assert.deepEqual(box.active(), [runId]);
          await observe(h.store, box, h.client, h.manager, runId);
        }
        assert.deepEqual(box.pending(), []);
        const settlement = {id: 'settlement-' + turn, source: {kind: 'subagent-settled', senderSessionId: child}};
        append('agent/inbox/spliced', {target: 'next-turn', inserted: [settlement]});
        append('turn/start', {turn: turn + 1});
        append('user/message', settlement);
      }
      const report = 'Final acceptance report from turn 4';
      append('assistant/message', {text: report});
      append('workspace/changes', {});
      append('turn/end', {turn: 4, reason: {kind: 'completed'}});
      if (!legacy) await observe(h.store, box, h.client, h.manager, runId);
      replay = new AttachTaskManager(loadConfig(h.configPath), h.client, h.store2);
      const status = await replay.status(sessionId, runId);
      assert.equal(status.run_id, runId);
      assert.equal(status.state, 'completed');
      assert.equal(status.result, report);
      assert.equal(status.end_cursor, parent.cursor);
      assert.equal((await replay.status(sessionId)).result, report);
      assert.equal(h.store.getRun(runId)?.result, report);
      await drain();
      await replay.events(sessionId, runId, 0);
      await observe(h.store, box, h.client, replay, runId);
      await drain();
      assert.deepEqual(box.active(), []);
      assert.deepEqual(box.pending(), []);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0].startsWith('[DSH-EVENT ' + runId + ':end]'));
    } finally { replay?.closeResources(); box.close(); await h.close(); }
  });
}

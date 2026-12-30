import {stage} from '../src/reports.js';
import {bind,proof} from './report-fixture.js';
/**
 * Attach task-manager unit tests against the local fake gateway (plan 阶段3
 * 退出标准). Everything runs offline on ephemeral ports and temp directories;
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WakeStore, type Delivery } from '../src/store/wake-store.js';
import { notice } from '../src/codex-delivery.js';
import { observe, deliver } from '../src/watch.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GatewayClient } from '../src/gateway/client.js';
import { GatewayError, isGatewayError } from '../src/gateway/errors.js';
import { pidAlive } from '../src/gateway/token-file.js';
import { loadConfig } from '../src/config.js';
import { AttachStore } from '../src/store/attach-store.js';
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

  client: GatewayClient;
  manager: AttachTaskManager;
  store: AttachStore;
  store2: AttachStore;
  manager2: AttachTaskManager;
  apiCallsBaseline: number;
  close(): Promise<void>;
}

async function makeHarness(): Promise<Harness> {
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

  const store = new AttachStore(attachDb);
  bind(store,fixture);
  const manager = new AttachTaskManager(config, client, store);
  const store2 = new AttachStore(attachDb);
  const manager2 = new AttachTaskManager(config, client, store2);
  return {
    root, fixture, workspace, configPath, stateDir, attachDb, client, manager, store, store2, manager2,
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
  assert.deepEqual(terminalFromReason('completed', false), { state: 'running' });
  assert.deepEqual(terminalFromReason('max-tokens', false), { state: 'interrupted', finish_reason: 'max-tokens' });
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
    bind(store,fixture);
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
    gated.exec('PRAGMA user_version=1');
    gated.close();
    assert.throws(() => new AttachStore(path), /Unsupported attach database schema: 1/);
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
      { script: 'max-tokens', expected: 'interrupted', finish: 'max-tokens' },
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
    const [decision,failure] = box.pending().sort((a,b)=>a.thread_id.localeCompare(b.thread_id));
    assert.equal(box.pending().length,2);
    assert.equal(decision.thread_id,a);
    assert.equal(decision.kind,'awaiting_user');
    assert.equal(failure.thread_id,b);
    assert.equal(failure.kind,'failed');
    const clients=new Map<string,string>();
    const messages: string[] = [];
    const target = {
      read: async (id:string) => ({
        id,status:{type:'idle'},turns:messages.map(t=>({id:'turn-1',status:'completed',items:[
          {type:'userMessage',clientId:clients.get(t),content:[{type:'text',text:t}]}
        ]}))
      }),
      queue: async (event: Delivery) => { clients.set(notice(event),event.client_id!);messages.push(notice(event)); return 'queued'; },
      queued: async () => undefined,
      startQueued: async () => { throw Error('unexpected restart'); },
    };
    assert.ok(box.move(failure,'sending'));
    clients.set(notice(failure),failure.client_id!);messages.push(notice(failure)); // server accepted it, watcher died before local ack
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
    assert.equal(messages.length,2);
    assert.equal(box.pending()[0].phase,'delivery_unknown');
    await deliver(box,target,box.pending()[0],Date.now()+120000);
    assert.equal(messages.length,2);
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
      queued: async () => starts.length?undefined:'queued-1',
      queue: async () => { throw Error('must not enqueue a second copy'); },
      startQueued: async (_:Delivery,item:string) => {starts.push(item);},
    };
    await assert.rejects(deliver(box,{...target,read:async()=>{throw Error('offline');}},event),/offline/);
    assert.equal(box.pending()[0].phase,'pending');
    await assert.rejects(deliver(box,{...target,read:async()=>target.read('wrong')},event),/wrong_thread/);
    await deliver(box,{...target,queued:async()=>undefined,read:async()=>({id,status:{type:'active'},turns:[]})},event);
    assert.equal(box.pending()[0].phase,'pending');
    assert.ok(box.move(event,'sending',undefined,Date.now()-60000));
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
    h.fixture.rootReport=undefined;
    const session = await h.manager.start(h.workspace,'pending approval','default',undefined,undefined,
      '44444444-4444-7444-8444-444444444444');
    const id=String(session.run_id);
    await awaitQuestion(h.fixture,String(session.session_id));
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
      proof(h.store,runId,'Final result after collecting child outcome',append);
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

{
  test(
    'five parent turns retain the original run and deliver one final wake to its Codex thread', async () => {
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
      const eventClient=()=>box.pending()[0]?.client_id;
      const target = {
        read: async (id: string) => {
          assert.equal(id, origin);
          return {
            id, status: {type: 'idle'}, turns: delivered.map((message, i) => ({
              id: 'codex-turn-' + i, status: 'completed',
              items: [{type: 'userMessage', clientId: eventClient(), content: [{type: 'text', text: message}]}],
            })),
          };
        },
        queue: async (event: Delivery) => { delivered.push(notice(event)); return 'queued'; },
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
        const child = turn === 2 ? 'owned-1' : 'owned-' + turn;
        if (turn === 2) {
          append('tool/call', {name: 'send_message', callId: 'retry', arguments: JSON.stringify({agent: 'worker1'})});
          append('tool/result', {message: {toolCallId: 'retry', isError: false}});
        } else {
          append('subagent/catalog', {version: 3, childId: child, name: 'worker' + turn, mode: 'continuable'});
        }
        append('assistant/message', {text: 'interim ' + turn});
        append('turn/end', {turn, reason: {kind: 'completed'}});
        {
          assert.throws(()=>h.store.updateRun({...h.store.getRun(runId)!,state:'completed',end_cursor:parent.cursor}),/final report required/);
          const status = await h.manager.status(sessionId, runId);
          assert.equal(status.state, 'running');
          if (turn === 2) {
            assert.deepEqual(status.tracking, {
              terminal: false, parent_turn: 'idle', unsettled_children: [child],
              delivered_start_unknown: [child], pending_settlements: [],
            });
            assert.deepEqual((await h.manager.events(sessionId, runId, parent.cursor)).tracking, status.tracking);
            const sessions = (await h.manager.list()).sessions as {tracking: unknown}[];
            assert.deepEqual(sessions[0].tracking, status.tracking);
          }
          assert.deepEqual(box.active(), [runId]);
          await observe(h.store, box, h.client, h.manager, runId);
        }
        assert.deepEqual(box.pending(), []);
        const settlement = {id: 'settlement-' + turn, source: {kind: 'subagent-settled', senderSessionId: child}};
        append('agent/inbox/spliced', {target: 'next-turn', inserted: [settlement]});
        append('turn/start', {turn: turn + 1});
        append('user/message', settlement);
      }
      const extra = {id: 'extra', source: {kind: 'subagent-settled', senderSessionId: 'extra-child'}};
      append('subagent/catalog', {childId: 'extra-child'});
      append('subagent/catalog', {childId: 'sibling'});
      append('agent/inbox/spliced', {inserted: [extra]});
      append('user/message', extra);
      const sibling = {id: 'sibling-result', source: {kind: 'subagent-settled', senderSessionId: 'sibling'}};
      append('agent/inbox/spliced', {inserted: [sibling]});
      append('turn/end', {turn: 4, reason: {kind: 'completed'}});
      {
        await observe(h.store, box, h.client, h.manager, runId);
        assert.deepEqual(box.pending(), []);
        const waiting = await h.manager.wait(runId, 500);
        assert.equal(waiting.state, 'running');
        assert.deepEqual((waiting.tracking as {pending_settlements: string[]}).pending_settlements, [sibling.id]);
      }
      append('turn/start', {turn: 5});
      append('user/message', sibling);
      append('tool/call', {name: 'send_message', callId: 'failed', arguments: '{"agent":"worker1"}'});
      append('tool/result', {message: {toolCallId: 'failed', isError: true}});
      const report = 'Final acceptance report from turn 5';
      append('assistant/message', {text: report});
      append('workspace/changes', {});
      append('turn/end',{turn:5,reason:{kind:'completed'}});
      await observe(h.store,box,h.client,h.manager,runId);
      assert.deepEqual(box.pending(),[]);
      append('turn/start',{turn:6});
      proof(h.store,runId,report,append);
      append('turn/end', {turn: 6, reason: {kind: 'completed'}});
      await observe(h.store, box, h.client, h.manager, runId);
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

// Admission is intentionally independent from the session id claimed by a tool.
test('main history only: spoof, timeout, wrong receipt, identical retries, re-read',async()=>{
  const h=await makeHarness();
  const box=new WakeStore(h.attachDb);
  const replay=new AttachTaskManager(h.manager.config,h.client,h.store2);
  try{
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const task=await h.manager.start(h.workspace,'explicit','default',undefined,undefined,'44444444-4444-7444-8444-444444444444');
    const sid=String(task.session_id),run_id=String(task.run_id);
    await awaitQuestion(h.fixture,sid);
    const parent=h.fixture.lifecycleSession(sid)!;
    const append=(type:string,data:unknown)=>parent.events.push({seq:++parent.cursor,type,data});
    parent.pendingInput=[];
    parent.running=false;
    const args={kind:'final' as const,report_id:'R',run_id,summary:'checked'};
    const child=stage(h.store,args);
    const call=(callId:string)=>append('tool/call',{callId,arguments:JSON.stringify(args),name:'mcp__dsh__report'});
    const result=(toolCallId:string,receipt:string,isError=false)=>append('tool/result',{message:{
      toolCallId,isError,content:[{type:'text',text:JSON.stringify({receipt,status:'pending_verification'})}]
    }});
    const end=()=>append('turn/end',{reason:{kind:'completed'}});
    const open=async()=>{
      assert.equal((await h.manager.status(sid)).state,'running');
      assert.equal(h.store.getRun(run_id)?.end_cursor,undefined);
      assert.equal(box.pending().filter(x=>x.event_id.endsWith(':end')).length,0);
      assert.deepEqual(box.active(),[run_id]);
    };
    append('assistant/message',{text:'all done, waiting for phase B'});
    end();
    await open();
    append('turn/start',{});
    call('timeout');
    result('timeout',child.receipt,true);
    end();
    await open();
    append('turn/start',{});
    call('root');
    result('other',child.receipt);
    end();
    await open();
    append('turn/start',{});
    call('retry');
    result('retry',stage(h.store,args).receipt);
    call('retry2');
    result('retry2',stage(h.store,args).receipt);
    assert.equal((await h.manager.status(sid)).report_state,'verified');
    await open();
    end();
    const accepted=parent.cursor;
    append('turn/start',{});
    end();
    const snapshot=await replay.status(sid);
    assert.equal(snapshot.end_cursor,accepted);
    assert.equal(snapshot.result,'checked');
    assert.equal((await h.manager.status(sid)).end_cursor,accepted);
    assert.equal(box.pending().length,1);
    assert.deepEqual(box.active(),[]);
    assert.equal(h.store.db.prepare('select count(*) as n from verified').get()?.n,1);
  }finally{box.close();await h.close()}
});

test('idle self-check: double observation, new input race, bounded review and one notice',async()=>{
  const h=await makeHarness();
  const box=new WakeStore(h.attachDb);
  const replay=new AttachTaskManager(h.manager.config,h.client,h.store2);
  try{
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const task=await h.manager.start(h.workspace,'review','default',undefined,undefined,'44444444-4444-7444-8444-444444444444');
    const sid=String(task.session_id),id=String(task.run_id);
    await awaitQuestion(h.fixture,sid);
    const parent=h.fixture.lifecycleSession(sid)!;
    const append=(type:string,data:unknown)=>parent.events.push({seq:++parent.cursor,type,data});
    parent.pendingInput=[];
    parent.running=false;
    append('turn/end',{reason:{kind:'completed'}});
    const prompts:string[]=[];
    h.client.prompt=async p=>{prompts.push(p.requestId);return {accepted:true}};
    await h.manager.status(sid);
    await Promise.all([h.manager.checkIdle(id),replay.status(sid).then(()=>replay.checkIdle(id))]);
    assert.equal(prompts.length,1);
    append('turn/start',{});
    append('user/message',{source:{kind:'user',rpcId:prompts[0]}});
    append('turn/end',{reason:{kind:'completed'}});
    await h.manager.status(sid);
    await h.manager.checkIdle(id);
    await replay.status(sid);
    assert.equal(prompts.length,1);
    assert.deepEqual(box.pending().map(e=>e.kind),['review_unresolved']);
    assert.equal(h.store.getRun(id)?.state,'running');
    append('user/message',{source:{kind:'user',rpcId:'foreign'}});
    const unassigned=await h.manager.status(sid);
    assert.equal(unassigned.unassigned,parent.cursor);
    await h.manager.checkIdle(id);
    assert.equal(prompts.length,1);
    await assert.rejects(h.manager.continueRun(id,'claim','go','wrong'));
    const thread=h.store.originFor(id)!;
    await h.manager.continueRun(id,'claim','go',thread);
    await h.manager.continueRun(id,'claim','go',thread);
    assert.equal(prompts.length,2);
    append('user/message',{source:{kind:'user',rpcId:'claim'}});
    assert.equal((await h.manager.status(sid)).unassigned,undefined);
    assert.equal(h.store.loadRuns().length,1);
  }finally{box.close();await h.close()}
});

test('callback, schedule, handoff and final stay on original run',async()=>{
  const h=await makeHarness();
  const box=new WakeStore(h.attachDb);
  const replay=new AttachTaskManager(h.manager.config,h.client,h.store2);
  try{
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const thread='44444444-4444-7444-8444-444444444444';
    const task=await h.manager.start(h.workspace,'wait','default',undefined,undefined,thread);
    const sid=String(task.session_id),run_id=String(task.run_id);
    await awaitQuestion(h.fixture,sid);
    const parent=h.fixture.lifecycleSession(sid)!;
    parent.pendingInput=[];
    parent.running=false;
    const append=(type:string,data:unknown)=>parent.events.push({seq:++parent.cursor,type,data});
    const submit=(args:Parameters<typeof stage>[1])=>{
      const proof=stage(h.store,args);
      append('tool/call',{callId:proof.receipt,name:'kind' in args?'mcp__dsh__report':'mcp__dsh__register_wait',arguments:args});
      append('tool/result',{message:{isError:false,toolCallId:proof.receipt,content:[{type:'text',text:JSON.stringify(proof)}]}});
      append('turn/end',{reason:{kind:'completed'}});
    };
    submit({run_id,report_id:'w1',source:'callback',external_id:'job1',condition:'worker exit'});
    const calls:string[]=[];
    h.client.prompt=async p=>{calls.push(p.requestId);return {accepted:true}};
    await h.manager.status(sid);
    await h.manager.checkIdle(run_id);
    assert.deepEqual(calls,[]);
    await h.manager.continueRun(run_id,'rpc1','finished',thread,'job1');
    await h.manager.continueRun(run_id,'rpc1','finished',thread,'job1');
    await assert.rejects(h.manager.continueRun(run_id,'rpc2','finished',thread,'job1'));
    assert.deepEqual(calls,['rpc1']);
    append('turn/start',{});
    append('user/message',{source:{kind:'user',rpcId:'rpc1'}});
    submit({run_id,report_id:'w2',source:'schedule',external_id:'job2',condition:'timer'});
    append('turn/start',{});
    append('user/message',{source:{kind:'schedule'},content:[{text:'reminders_json: [{"schedule_id":"job2"}]'}]});
    submit({run_id,kind:'handoff',report_id:'help',summary:'decision'});
    assert.equal((await h.manager.status(sid)).report_state,'handoff');
    assert.equal((await replay.status(sid)).report_state,'handoff');
    assert.deepEqual(box.pending().map(d=>d.kind),['handoff']);
    await h.manager.continueRun(run_id,'answer','approved',thread);
    append('turn/start',{});
    append('user/message',{source:{kind:'user',rpcId:'answer'}});
    submit({run_id,kind:'final',summary:'done',report_id:'finished'});
    assert.equal((await replay.status(sid)).state,'completed');
    assert.deepEqual(box.pending().map(d=>d.kind),['handoff','completed']);
  }finally{box.close();await h.close()}
});

test('147, 238, 263 cannot create end, even with lost reactivation and an empty catalog', async()=>{
  const h=await makeHarness();
  const box=new WakeStore(h.attachDb);
  try {
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const start=await h.manager.start(h.workspace,'missing reactivation','default',undefined,undefined,'44444444-4444-7444-8444-444444444444');
    const id=String(start.run_id),sid=String(start.session_id);
    await awaitQuestion(h.fixture,sid);
    const parent=h.fixture.lifecycleSession(sid)!;
    parent.pendingInput=[];
    parent.running=false;
    const emit=(type:string,data:unknown)=>parent.events.push({type,seq:++parent.cursor,data});
    for (const seq of [147,238,263]){
      emit('turn/start',{});
      while(parent.cursor<seq-2)emit('step/end',{});
      emit('assistant/message',{text:'Everything is done.'});
      emit('turn/end',{reason:{kind:'completed'}});
      for(const db of [h.store,h.store2]){
        const reader=new AttachTaskManager(h.manager.config,h.client,db,true);
        try {
          const status=await reader.status(sid,id);
          assert.equal(status.observed_cursor,seq);
          assert.equal(status.state,'running');
          assert.equal(status.report_state,'unreported');
          assert.equal(status.end_cursor,undefined);
          assert.deepEqual(box.pending(),[]);
          assert.deepEqual(box.active(),[id]);
        } finally {reader.closeResources()}
      }
    }
    assert.throws(()=>box.observe({...h.store.getRun(id)!,state:'completed',end_cursor:parent.cursor}),/terminal/);
    emit('turn/start',{});
    proof(h.store,id,'real handback',emit);
    emit('turn/end',{reason:{kind:'completed'}});
    const saved=await h.manager.status(sid);
    assert.equal(saved.end_cursor,parent.cursor);
    assert.equal(saved.result,'real handback');
    const original=box.pending()[0];
    let sends=0;
    const target={
      read:async(thread:string)=>({id:thread,status:{type:'idle'},turns:[]}),
      queued:async()=>undefined,
      queue:async()=>{sends++;throw Error('lost reply')},
      startQueued:async()=>{throw Error('no item')},
    };
    await assert.rejects(deliver(box,target,original),/queue_unconfirmed/);
    const reopened=new WakeStore(h.attachDb);
    try{
      const lost=reopened.pending()[0];
      await deliver(reopened,target,lost,Date.now()+125000);
      assert.equal(sends,1);
      assert.equal(lost.phase,'delivery_unknown');
      assert.equal(lost.client_id,original.client_id);
      const item={type:'userMessage',clientId:original.client_id,content:[{type:'text',text:notice(original)}]};
      await deliver(reopened,{...target,read:async thread=>({id:thread,status:{type:'idle'},turns:[
        {id:'codex',status:'completed',items:[item]}]})},lost);
      assert.deepEqual(reopened.pending(),[]);
      assert.equal(sends,1);
    }finally{reopened.close()}
  }finally{box.close();await h.close()}
});

test('closed schema, missing report services and history gaps fail closed',async()=>{
  const h=await makeHarness();
  try{
    const db=h.store.db;
    db.exec("delete from services");
    await assert.rejects(h.manager.start(h.workspace,'missing reports'),/report server/);
    assert.equal(h.fixture.lifecycleSessions.size,0);
    bind(h.store,h.fixture);
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const a=await h.manager.start(h.workspace,'gap');
    const sid=String(a.session_id),id=String(a.run_id);
    await awaitQuestion(h.fixture,sid);
    const p=h.fixture.lifecycleSession(sid)!;
    p.running=false;p.pendingInput=[];
    const append=(type:string,data:unknown)=>p.events.push({type,data,seq:++p.cursor});
    proof(h.store,id,'verified',append);
    append('turn/end',{reason:{kind:'completed'}});
    const missing=p.events.splice(-3,1)[0];
    await assert.rejects(h.manager.status(sid),/history_gap/);
    assert.equal(h.store.getRun(id)?.end_cursor,undefined);
    assert.equal(db.prepare('SELECT count(*) n FROM verified').get()?.n,0);
    p.events.splice(-2,0,missing);
    assert.equal((await h.manager.status(sid)).state,'completed');
  }finally{await h.close()}
});

test('report accepted but the same turn fails, error wins and one end survives restart',async()=>{
  const h=await makeHarness();
  const box=new WakeStore(h.attachDb);
  try{
    h.fixture.rootReport=undefined;
    h.fixture.scriptTurn({question:true});
    const start=await h.manager.start(h.workspace,'failed boundary','default',undefined,undefined,'44444444-4444-7444-8444-444444444444');
    const sid=String(start.session_id),id=String(start.run_id);
    await awaitQuestion(h.fixture,sid);
    const p=h.fixture.lifecycleSession(sid)!;
    p.running=false;p.pendingInput=[];
    const append=(type:string,data:unknown)=>p.events.push({type,data,seq:++p.cursor});
    proof(h.store,id,'premature',append);
    append('turn/end',{reason:{kind:'error'}});
    assert.equal((await h.manager.status(sid)).state,'failed');
    assert.deepEqual(box.pending().map(d=>d.kind),['failed']);
    assert.equal((await h.manager.wait(id,10)).state,'failed');
    const d=box.pending()[0];
    assert.ok(box.move(d,'sending'));
    await deliver(box,{read:async thread=>({id:thread,status:{type:'idle'},turns:[]}),
      queued:async()=>undefined,queue:async()=>assert.fail('resubmit'),startQueued:async()=>assert.fail('unexpected start')},box.pending()[0],Date.now()+64000);
    await assert.rejects(h.manager.resolveDelivery(d.event_id,'confirm','no such thread','not-the-sender'));
    assert.equal(box.pending()[0].phase,'delivery_unknown');
    await h.manager.resolveDelivery(d.event_id,'confirm','confirmed by operator',d.thread_id);
    assert.equal(box.pending().length,0);
    assert.equal(h.store.db.prepare('SELECT count(*) n FROM decisions').get()?.n,1);
  }finally{box.close();await h.close()}
});

test('new protocol refuses legacy and forged state and pairs both stores on v2', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-oldstate-')));
  try {
    const state = join(root, 'state');
    mkdirSync(state, { recursive: true });
    // spawn-era store in the same directory: refuse instead of mixing ledgers
    writeFileSync(join(state, 'tasks.sqlite'), 'legacy spawn-store bytes', 'utf8');
    assert.throws(() => new AttachStore(join(state, 'attach.sqlite')), /dedicated state_dir without old tasks/);
    const unversioned = new DatabaseSync(join(root, 'unversioned.sqlite'));
    unversioned.exec('CREATE TABLE leftover(x TEXT)');
    unversioned.close();
    assert.throws(() => new AttachStore(join(root, 'unversioned.sqlite')), /Refusing unversioned state/);
    const forged = new DatabaseSync(join(root, 'forged.sqlite'));
    forged.exec('PRAGMA user_version=2; CREATE TABLE unrelated(x TEXT)');
    forged.close();
    assert.throws(() => new AttachStore(join(root, 'forged.sqlite')), /Unrecognized v2 state/);
    const gate = new DatabaseSync(join(root, 'wake.sqlite'));
    gate.exec('PRAGMA user_version=1');
    gate.close();
    assert.throws(() => new WakeStore(join(root, 'wake.sqlite')), /Explicit schema required/);
    const store = new AttachStore(join(root, 'fresh', 'attach.sqlite'));
    const box = new WakeStore(join(root, 'fresh', 'attach.sqlite'));
    box.close();
    store.close();
  } finally { rmRf(root); }
});

test('wake outbox ignores runs without a Codex origin thread', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-unbound-')));
  try {
    const db = join(root, 'attach.sqlite');
    const store = new AttachStore(db);
    store.insertSession({ session_id: 'sess-u', workspace: root, profile_name: 'default', permission_mode: 'workspace-write', created_at: 'now' });
    const base = { run_id: 'run-u', session_id: 'sess-u', state: 'running' as const, start_cursor: 1, started_at: 'now', updated_at: 'now' };
    store.recordRun({ ...base, run_id: 'run-f' });
    const box = new WakeStore(db);
    box.observe({ ...base, run_id: 'run-f', state: 'awaiting_user' as const }, 5);
    store.updateRun({ ...base, run_id: 'run-f', state: 'failed' as const, finish_reason: 'error', end_cursor: 9 });
    box.observe({ ...base, run_id: 'run-f', state: 'failed' as const, finish_reason: 'error', end_cursor: 9 });
    store.recordRun({ ...base, run_id: 'run-c' }); // one open run per session
    store.updateRun({ ...base, run_id: 'run-c', state: 'cancelled' as const, finish_reason: 'aborted', end_cursor: 9 });
    box.observe({ ...base, run_id: 'run-c', state: 'cancelled' as const, finish_reason: 'aborted', end_cursor: 9 });
    assert.deepEqual(box.pending(), []);
    box.close();
    store.close();
  } finally { rmRf(root); }
});

test('same request after a lost submission resumes the initial turn exactly once', async () => {
  const h = await makeHarness();
  try {
    h.fixture.scriptTurn({});
    const prompt = h.client.prompt.bind(h.client);
    h.client.prompt = async () => { throw new Error('connection lost'); };
    await assert.rejects(h.manager.start(h.workspace, 'interrupted submission', 'default', 'req-lost'), /connection lost/);
    assert.equal(h.store.db.prepare("SELECT phase FROM prompts WHERE request='req-lost'").get()?.phase, 'sending');
    assert.equal(h.fixture.apiCalls.filter(item => item.endpoint === 'session/prompt').length, 0);
    h.client.prompt = prompt;
    // the offline gap outlives the 15 s re-claim window stamped by the first attempt
    h.store.db.prepare("UPDATE prompts SET stamp=? WHERE request='req-lost'").run(Date.now() - 20000);
    const replay = await h.manager.start(h.workspace, 'interrupted submission', 'default', 'req-lost');
    assert.equal(h.store.db.prepare("SELECT phase FROM prompts WHERE request='req-lost'").get()?.phase, 'queued');
    const replay2 = await h.manager.start(h.workspace, 'interrupted submission', 'default', 'req-lost');
    assert.equal(replay2.run_id, replay.run_id);
    const prompts = h.fixture.apiCalls.filter(item => item.endpoint === 'session/prompt');
    assert.equal(prompts.length, 1);
    assert.equal((prompts[0].args as { request: { requestId: string } }).request.requestId, 'req-lost');
  } finally { await h.close(); }
});

test('schedule callbacks bind by reminder id and a foreign reminder stays unassigned', async () => {
  const h = await makeHarness();
  try {
    h.fixture.rootReport = undefined;
    h.fixture.scriptTurn({ question: true });
    const task = await h.manager.start(h.workspace, 'timer', 'default', undefined, undefined, '66666666-6666-7666-8666-666666666666');
    const sid = String(task.session_id), id = String(task.run_id);
    await awaitQuestion(h.fixture, sid);
    const parent = h.fixture.lifecycleSession(sid)!;
    parent.pendingInput = [];
    parent.running = false;
    const append = (type: string, data: unknown) => parent.events.push({ seq: ++parent.cursor, type, data });
    const wait = { run_id: id, report_id: 'w9', source: 'schedule' as const, external_id: 'job9', condition: 'tick' };
    const receipt = stage(h.store, wait);
    append('tool/call', { callId: receipt.receipt, name: 'mcp__dsh__register_wait', arguments: wait });
    append('tool/result', { message: { isError: false, toolCallId: receipt.receipt, content: [{ type: 'text', text: JSON.stringify(receipt) }] } });
    append('turn/end', { reason: { kind: 'completed' } });
    append('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'reminders_json: [{"schedule_id":"other"}]' }] });
    assert.equal((await h.manager.status(sid)).unassigned, parent.cursor);
    append('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'reminders_json: [{"schedule_id":"job9"}]' }] });
    assert.equal((await h.manager.status(sid)).unassigned, undefined);
  } finally { await h.close(); }
});

for (const mode of ['ack','history','lost','blank'] as const) {
  test('active cancellation delivery: '+mode, async () => {
    const h = await makeHarness();
    const box = new WakeStore(h.attachDb);
    try {
      const thread = '44444444-4444-7444-8444-444444444444';
      h.fixture.scriptTurn({question:true});
      const run = await h.manager.start(h.workspace,'cancel probe','default',undefined,undefined,thread);
      const sid = String(run.session_id), rid = String(run.run_id);
      await awaitQuestion(h.fixture,sid);
      const reply = await h.manager.cancel(sid,rid,thread);
      assert.equal(reply.state,'cancelled');
      assert.equal(typeof reply.cancel_receipt,'string');
      const token = String(reply.cancel_receipt);
      assert.equal((await h.manager.cancel(sid,rid,thread)).cancel_receipt,token);
      await assert.rejects(h.manager.cancel(sid,undefined,thread,token));
      await assert.rejects(h.manager.cancel(sid,rid,'different',token));
      await assert.rejects(h.manager.cancel(sid,rid,thread,'wrong'));
      if(mode==='ack')await h.manager.cancel(sid,rid,thread,token);
      box.observe(h.store.getRun(rid)!);
      const event = box.pending()[0];
      let writes = 0;
      let missing = mode==='blank';
      const target = {
        read: async (id:string) => {
          if(missing)throw Error('desktop_rpc:thread/read:-32600');
          return {id,status:{type:'idle'},turns:[{id:'turn',status:'completed',items:[
            {type:'mcpToolCall',tool:'dsh_cancel',status:'completed',result:{content:[{type:'text',text:JSON.stringify({
              ...reply,cancel_receipt:mode==='history'?token:'unrelated'
            })}]}}
          ]}]};
        },
        queued:async()=>undefined,
        queue:async()=>{writes++;return 'queued'},
        startQueued:async()=>{throw Error('unexpected')},
      };
      if(event)await deliver(box,target,event);
      assert.equal(writes,0);
      const later = Date.now()+60000;
      if(mode==='blank'){
        await deliver(box,target,event,later);
        assert.equal(h.store.db.prepare('SELECT phase FROM wake_outbox WHERE run_id=?').get(rid)?.phase,'thread_unavailable');
        assert.equal(box.pending().length,0);
        h.store.db.prepare('UPDATE wake_outbox SET updated_at=0 WHERE run_id=?').run(rid);
        missing=false;
      }
      const retry=box.pending()[0];
      if(retry)await Promise.all([deliver(box,target,retry,later),deliver(box,target,retry,later)]);
      const suppressed=mode==='ack'||mode==='history';
      assert.equal(writes,suppressed?0:1);
      assert.equal(h.store.db.prepare('SELECT phase FROM wake_outbox WHERE run_id=?').get(rid)?.phase,suppressed?'acknowledged':'accepted');
      if(mode==='ack')assert.equal((await h.manager.cancel(sid,rid,thread,token)).cancel_acknowledged,true);
    } finally {box.close();await h.close()}
  });
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore, type RunRecord, type SessionRecord } from '../src/store/task-store.js';
import { TaskManager } from '../src/task/manager.js';
import type { ServiceConfig } from '../src/config.js';

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-store-')));
  const config: ServiceConfig = { config_path: join(root, 'config.json'), state_dir: root, dsh_home: join(root, 'home'), mode: 'spawn', allowed_workspaces: [root], profiles: { default: { dsh_profile: 'sdk', provider: 'deepseek-official', model: 'deepseek-v4-flash', permission_mode: 'workspace-write', patches: [] } }, attach_profiles: {}, max_events_per_session: 20, event_retention_days: 30, interaction_timeout_ms: 1000, idle_runtime_timeout_ms: 0 };
  const session: SessionRecord = { id: 'session-test', workspace: root, profileName: 'default', profile: config.profiles.default, established: true };
  const timestamp = new Date().toISOString();
  const run: RunRecord = { id: 'run-test', session_id: session.id, state: 'queued', submission_state: 'not_submitted', input_digest: createHash('sha256').update('test input').digest('hex'), started_at: timestamp, updated_at: timestamp, node_version: 'v26.13.1', dsh_version: '0.3.0-rc.4' };
  return { root, config, session, run, database: join(root, 'tasks.sqlite'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('unconfirmed submission is durable, interrupted on restart and never replayed on identical request', () => {
  const { root, config, session, run, database, cleanup } = setup();
  const signature = createHash('sha256').update(JSON.stringify(['start', root, 'test input', 'default'])).digest('hex');
  run.input_digest = signature;
  let store = new TaskStore(database, config.dsh_home, config);
  try {
    store.enqueue(session, run, { request_id: 'same-request', signature, run_id: run.id });
    run.state = 'running'; run.submission_state = 'unconfirmed';
    store.record(run, { type: 'run.state', data: { state: run.state } });
    store.close();
    store = new TaskStore(database, config.dsh_home, config);
    const manager = new TaskManager(config, store, { nodePath: 'fixture', nodeVersion: process.version, globalRoot: 'fixture', dshBin: 'fixture', dshVersion: '0.3.0-rc.4', sdkVersion: '0.3.0-rc.4' });
    const status = manager.status(session.id, run.id);
    assert.equal(status.state, 'interrupted'); assert.equal(status.submission_state, 'unconfirmed'); assert(status.recovery_required); assert.equal(status.input_digest, signature);
    assert.equal(manager.start(root, 'test input', 'default', 'same-request').run_id, run.id);
    assert.throws(() => manager.start(root, 'other input', 'default', 'same-request'), /already used/);
    assert.throws(() => manager.send(session.id, 'new instruction'), /requires dsh_resume/);
    assert.equal(store.loadRuns().length, 1);
    assert.equal(store.loadRuns()[0].input_digest, run.input_digest);
  } finally { store.close(); cleanup(); }
});

test('event retention preserves cursor order and task index while omitting secret fields', () => {
  const { config, session, run, database, cleanup } = setup();
  const store = new TaskStore(database, config.dsh_home, { max_events_per_session: 2, event_retention_days: 30 });
  try {
    store.enqueue(session, run);
    store.record(run, { type: 'first', data: { password: 'hidden' } });
    store.record(run, { type: 'second', data: { apiKey: 'hidden' } });
    const events = store.events(session.id, run.id, 0, 10);
    assert(events.history_truncated); assert.equal(events.events.length, 2); assert.equal(events.pruned_through, 1);
    assert.deepEqual(events.events.map(event => event.cursor), [2, 3]);
    assert(!JSON.stringify(events).includes('hidden'));
    assert.equal(store.loadRuns().length, 1);
  } finally { store.close(); cleanup(); }
});

test('existing task database is migrated without inventing a legacy input digest', () => {
  const { config, session, run, database, cleanup } = setup();
  let store = new TaskStore(database, config.dsh_home, config);
  try {
    store.enqueue(session, run);
    store.close();
    const old = new DatabaseSync(database);
    try { old.exec('ALTER TABLE runs DROP COLUMN input_digest; PRAGMA user_version=1;'); }
    finally { old.close(); }
    store = new TaskStore(database, config.dsh_home, config);
    assert.equal(store.loadRuns()[0].id, run.id);
    assert.equal(store.loadRuns()[0].input_digest, undefined);
    const next = { ...run, id: 'run-new' };
    store.enqueue(session, next);
    assert.equal(store.loadRuns()[1].input_digest, next.input_digest);
  } finally { store.close(); cleanup(); }
});

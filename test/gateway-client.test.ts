/**
 * Offline contract tests for the HTTP gateway client against the local fake
 * gateway (plan 阶段1 退出标准). Every scenario runs on an ephemeral in-process
 * port; no real Web instance and no production `.dsh*` path is touched.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayClient } from '../src/gateway/client.js';
import { GatewayError, isGatewayError } from '../src/gateway/errors.js';
import { locateDefaultModelNamespace, readModelCatalog, restoreDefaultModel, type ModelCatalog } from '../src/gateway/models.js';
import { defaultHostFile, pidAlive, readWebHostInfo, resolveLaunchToken, tokenFromLaunchUrl } from '../src/gateway/token-file.js';
import { GatewayFixture, startGatewayFixture } from './gateway-fixture.js';

function tempRoot() {
  return realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-gateway-')));
}

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, JSON.stringify(value), 'utf8');
  return path;
}

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<GatewayError> {
  let observed: unknown;
  await assert.rejects(promise, (error: unknown) => {
    observed = error;
    return isGatewayError(error) && error.code === code;
  }, `expected GatewayError ${code}`);
  return observed as GatewayError;
}

test('/connect carries interactions=none and the host-file token; session/create keeps the descriptor wrapper', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok-web' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok-web', url: 'http://127.0.0.1:3080/?token=tok-web' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const created = await client.createSession({ cwd: root });
    assert.match(created.sessionId, /^sess-fix-/);
    assert.equal(fixture.connectCalls.length, 1);
    assert.deepEqual(fixture.connectCalls[0].interactions, ['none']);
    assert.equal(fixture.connectCalls[0].token, 'tok-web');
    assert.equal(fixture.apiCalls.length, 1);
    assert.deepEqual(fixture.apiCalls[0].args, { request: { cwd: root } });
    assert.equal(fixture.apiCalls[0].endpoint, 'session/create');
    assert.equal(fixture.apiCalls[0].method, 'session/create');
    assert.equal(fixture.apiCalls[0].cookie, 'dsh_session_test=fixture-signature-1');
    assert.equal(typeof fixture.apiCalls[0].rpcId, 'string');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('session/selectModel, prompt, state parse the verified value shapes', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const selected = await client.selectModel({ sessionId: 'sess-fix-0001', provider: 'deepseek-official', model: 'glm-5.3-flash', reasoningEffort: 'high' });
    assert.deepEqual(selected.selected, { provider: 'deepseek-official', model: 'glm-5.3-flash', reasoningEffort: 'high' });
    const prompt = await client.prompt({ requestId: 'req-1', sessionId: 'sess-fix-0001', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
    assert.deepEqual(prompt, { accepted: true });
    const state = await client.state({ sessionId: 'sess-fix-0001' });
    assert.deepEqual(state, { cursor: 12, active: true, running: true, queue: [], pendingInput: [] });
    assert.deepEqual(fixture.apiCalls[0].args, { request: { sessionId: 'sess-fix-0001', provider: 'deepseek-official', model: 'glm-5.3-flash', reasoningEffort: 'high' } });
    assert.deepEqual(fixture.apiCalls[1].args, { request: { requestId: 'req-1', sessionId: 'sess-fix-0001', mode: 'queue', content: [{ type: 'text', text: 'hi' }] } });
    assert.deepEqual(fixture.apiCalls[2].args, { request: { sessionId: 'sess-fix-0001' } });
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('session/wait resolves values and treats session/wait-timeout as a non-error outcome', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const idle = await client.wait({ sessionId: 's', timeoutMs: 25000, afterSeq: 12 });
    assert.equal(idle.kind, 'value');
    assert.equal(idle.kind === 'value' ? idle.value.reason : '', 'idle');
    fixture.waitTimeoutNext = true;
    const timedOut = await client.wait({ sessionId: 's' });
    assert.deepEqual(timedOut, { kind: 'wire-timeout' });
    assert.deepEqual(fixture.apiCalls[0].args, { request: { sessionId: 's', timeoutMs: 25000, afterSeq: 12 } });
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('session/events pages records and workspace/create + cancel keep the request wrappers', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const page = await client.events({ address: { kind: 'session', sessionId: 's1' }, beforeSeq: 5, maxMessages: 200 });
    assert.equal(page.cursor, 13);
    assert.equal(page.hasMore, false);
    assert.equal(page.records.length, 1);
    assert.equal((page.records[0] as { seq: number }).seq, 13);
    const workspace = await client.createWorkspace({ path: root });
    assert.equal(workspace.created, true);
    assert.deepEqual(workspace.workspace.path, root);
    const again = await client.createWorkspace({ path: root });
    assert.equal(again.created, false);
    assert.deepEqual(fixture.apiCalls[1].args, { request: { path: root } });
    const cancel = await client.cancel({ sessionId: 's1' });
    assert.deepEqual(cancel, { accepted: true });
    const renamed = await client.renameSession({ sessionId: 's1', title: '[mcp] demo' });
    assert.deepEqual(renamed, { title: '[mcp] demo', seq: 7 });
    const presets = await client.setPermissionPreset({ sessionId: 's1', preset: 'standard' });
    assert.deepEqual(presets, { currentValue: 'standard' });
    const list = await client.listSessions();
    assert.equal(list.items.length, 1);
    assert.deepEqual(fixture.apiCalls[6].args, { _request: {} });
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('session/writer-held maps to second_dsh_instance and never retries', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    fixture.heldSessions.add('s-held');
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const error = await rejectsCode(client.cancel({ sessionId: 's-held' }), 'second_dsh_instance');
    assert.equal(error.details.sessionId, 's-held');
    assert.equal(fixture.apiCalls.filter(call => call.endpoint === 'session/cancel').length, 1);
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('HTTP 401 re-reads the token, reconnects and retries exactly once', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    await client.listSessions();
    fixture.staleCookieUntilReconnect = true;
    const list = await client.listSessions();
    assert.equal(list.items.length, 1);
    assert.equal(fixture.connectCalls.length, 2);
    const calls = fixture.apiCalls.filter(call => call.endpoint === 'session/list');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cookie, 'dsh_session_test=fixture-signature-1');
    assert.equal(calls[1].cookie, 'dsh_session_test=fixture-signature-2');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a second consecutive 401 surfaces gateway_unauthorized', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    fixture.rejectAllUnauthorized = true;
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    await rejectsCode(client.listSessions(), 'gateway_unauthorized');
    assert.equal(fixture.connectCalls.length, 2);
    assert.equal(fixture.apiCalls.length, 0);
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('HTTP 403 maps to gateway_forbidden without a retry', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    fixture.forbiddenNext = true;
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const error = await rejectsCode(client.listSessions(), 'gateway_forbidden');
    assert.equal(error.details.status, 403);
    assert.equal(fixture.connectCalls.length, 1);
    assert.equal(fixture.apiCalls.length, 0);
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('ECONNREFUSED maps to gateway_unreachable', async () => {
  const root = tempRoot();
  const port = await GatewayFixture.deadPort();
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: `http://127.0.0.1:${port}`, hostFile });
    const error = await rejectsCode(client.listSessions(), 'gateway_unreachable');
    assert.equal(error.details.cause_code, 'ECONNREFUSED');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('web-host.json without a token and without token_file yields token_unavailable', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const error = await rejectsCode(client.listSessions(), 'token_unavailable');
    assert.match(error.message, /token_file/);
    assert.equal(fixture.connectCalls.length, 0);
    const missing = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile: join(root, 'absent.json') });
    await rejectsCode(missing.connect(), 'token_unavailable');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('token_file fallback is used when web-host.json carries no token', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({ launchToken: 'tok-from-file' });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid });
    const tokenFile = join(root, 'launch-url.txt');
    writeFileSync(tokenFile, 'http://127.0.0.1:3080/?token=tok-from-file\n', 'utf8');
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile, tokenFile });
    await client.connect();
    assert.equal(fixture.connectCalls[0].token, 'tok-from-file');
    const resolution = resolveLaunchToken({ hostFile, tokenFile });
    assert.equal(resolution.source, 'token_file');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('token-file helpers parse web-host.json, probe pid liveness and extract URL tokens', () => {
  const root = tempRoot();
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok', loaded_at: 'now' });
    const info = readWebHostInfo(hostFile);
    assert.equal(info?.pid, process.pid);
    assert.equal(info?.token, 'tok');
    assert.equal(readWebHostInfo(join(root, 'missing.json')), undefined);
    writeFileSync(join(root, 'broken.json'), '{not json', 'utf8');
    assert.equal(readWebHostInfo(join(root, 'broken.json')), undefined);
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(99999999), false);
    assert.equal(pidAlive(0), false);
    assert.equal(tokenFromLaunchUrl('http://127.0.0.1:3080/?token=a%2Bb&x=1'), 'a+b');
    assert.equal(tokenFromLaunchUrl('plain-token'), undefined);
    assert.match(defaultHostFile(), /[\\/]\.dsh[\\/]mcp-workspace-sync[\\/]web-host\.json$/);
    const resolution = resolveLaunchToken({ hostFile });
    assert.deepEqual({ token: resolution.token, source: resolution.source, hostAlive: resolution.hostAlive }, { token: 'tok', source: 'web-host', hostAlive: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('models/catalog exposes the default selection and the routable groups', async () => {
  const root = tempRoot();
  const catalog: ModelCatalog = {
    default: { provider: 'zhipu-glm', model: 'glm-5.4', reasoningEffort: 'medium' },
    routableProviders: ['zhipu-glm', 'deepseek-official'],
    groups: [
      { id: 'zhipu-glm', name: 'Zhipu', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }] },
      { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'glm-5.3-flash', name: 'Flash', reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }] },
    ],
    failures: [{ id: 'broken', name: 'Broken', message: 'no key' }],
  };
  const fixture = await startGatewayFixture({ launchToken: 'tok', catalog });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const read = await readModelCatalog(client);
    assert.deepEqual(read.default, catalog.default);
    assert.deepEqual(read.routableProviders, catalog.routableProviders);
    assert.equal(read.groups.length, 2);
    assert.deepEqual(read.groups[1].models[0].reasoning?.efforts, [{ id: 'low', name: 'Low' }]);
    assert.equal(read.failures[0].id, 'broken');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('settings/update restores the default model with expectedRevision after selectModel moved it', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({
    launchToken: 'tok',
    namespaces: [
      { ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 3 },
      { ns: 'llm-deepseek', value: { apiKeyEnv: 'ref-1' }, revision: 0 },
    ],
  });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const original = (await readModelCatalog(client)).default;
    assert.deepEqual(original, { provider: 'zhipu-glm', model: 'glm-5.4' });
    const handle = await locateDefaultModelNamespace(client, original);
    assert.equal(handle.ns, 'agentDefaultModel');
    assert.equal(handle.revisionAtRead, 3);
    await client.selectModel({ sessionId: 's1', provider: 'deepseek-official', model: 'glm-5.3-flash' });
    assert.equal(fixture.namespace('agentDefaultModel')?.revision, 4);
    const outcome = await restoreDefaultModel(client, handle, original);
    assert.equal(outcome.conflictedOnce, false);
    assert.equal(outcome.revisionAfterWrite, 5);
    const update = fixture.apiCalls.find(call => call.endpoint === 'settings/update');
    assert.deepEqual(update?.args, { ns: 'agentDefaultModel', patch: { provider: 'zhipu-glm', model: 'glm-5.4' }, expectedRevision: 4 });
    assert.deepEqual(fixture.namespace('agentDefaultModel')?.value, { provider: 'zhipu-glm', model: 'glm-5.4' });
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('restore writes reasoningEffort when the original selection carried one', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({
    launchToken: 'tok',
    namespaces: [{ ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4', reasoningEffort: 'high' }, revision: 0 }],
  });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const original = { provider: 'zhipu-glm', model: 'glm-5.4', reasoningEffort: 'high' };
    const handle = await locateDefaultModelNamespace(client, original);
    await restoreDefaultModel(client, handle, original);
    const update = fixture.apiCalls.find(call => call.endpoint === 'settings/update');
    assert.deepEqual(update?.args, { ns: 'agentDefaultModel', patch: { provider: 'zhipu-glm', model: 'glm-5.4', reasoningEffort: 'high' }, expectedRevision: 0 });
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a settings revision conflict re-reads and retries exactly once', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({
    launchToken: 'tok',
    namespaces: [{ ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 0 }],
  });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const handle = await locateDefaultModelNamespace(client, { provider: 'zhipu-glm', model: 'glm-5.4' });
    fixture.conflictOnNextUpdate = true;
    const outcome = await restoreDefaultModel(client, handle, { provider: 'zhipu-glm', model: 'glm-5.4' });
    assert.equal(outcome.conflictedOnce, true);
    const updates = fixture.apiCalls.filter(call => call.endpoint === 'settings/update');
    assert.equal(updates.length, 2);
    assert.equal((updates[0].args as { expectedRevision?: number }).expectedRevision, 0);
    assert.equal((updates[1].args as { expectedRevision?: number }).expectedRevision, 1);
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a persistent settings conflict surfaces settings/conflict to the caller', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({
    launchToken: 'tok',
    namespaces: [{ ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 0 }],
  });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    const handle = await locateDefaultModelNamespace(client, { provider: 'zhipu-glm', model: 'glm-5.4' });
    fixture.conflictAlways = true;
    const error = await rejectsCode(restoreDefaultModel(client, handle, { provider: 'zhipu-glm', model: 'glm-5.4' }), 'settings/conflict');
    assert.equal(error.details.ns, 'agentDefaultModel');
    assert.equal(typeof error.details.expected, 'number');
    assert.equal(typeof error.details.actual, 'number');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

test('locate refuses when no or several namespaces carry the default selection', async () => {
  const root = tempRoot();
  const fixture = await startGatewayFixture({
    launchToken: 'tok',
    namespaces: [
      { ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 0 },
      { ns: 'agentDefaultModelCopy', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 0 },
    ],
  });
  try {
    const hostFile = writeJson(join(root, 'web-host.json'), { pid: process.pid, token: 'tok' });
    const client = new GatewayClient({ baseUrl: fixture.baseUrl, hostFile });
    await rejectsCode(locateDefaultModelNamespace(client, { provider: 'zhipu-glm', model: 'glm-5.4' }), 'default_model_namespace_ambiguous');
    await rejectsCode(locateDefaultModelNamespace(client, { provider: 'other', model: 'm' }), 'default_model_namespace_unfound');
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});

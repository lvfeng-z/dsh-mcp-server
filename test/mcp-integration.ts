import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeFixture } from './mcp-fixture.js';

type Status = { session_id: string; run_id: string; state: string; result?: string; error?: string; interactions: { interaction_id: string; kind: string }[]; runtime_open: boolean };
const fixture = await makeFixture();
const client = new Client({ name: 'dsh-mcp-server-integration', version: '1.0.0' });
try {
  fixture.startDaemon();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'serve', '--stdio', '--config', fixture.configPath], env: { ...getDefaultEnvironment(), ...fixture.env } }));
  async function call<T>(name: string, args: Record<string, unknown> = {}) {
    const output = await client.callTool({ name, arguments: args });
    assert(!output.isError, `${name}: ${JSON.stringify(output)}`);
    return output.structuredContent as T;
  }
  async function wait(runId: string) {
    for (let i = 0; i < 35; i++) {
      const status = await call<Status>('dsh_wait', { run_id: runId, timeout_ms: 2500 });
      if (['completed', 'failed', 'cancelled', 'interrupted', 'awaiting_user'].includes(status.state)) return status;
    }
    throw new Error(`Timed out waiting for ${runId}`);
  }

  const tools = await client.listTools();
  assert.equal(tools.tools.length, 11);
  console.log('MCP discovery: 11 tools');
  assert((await client.callTool({ name: 'dsh_start', arguments: { workspace: fixture.root, task: 'outside configured workspace' } })).isError);
  assert((await client.callTool({ name: 'dsh_status', arguments: { session_id: 'missing' } })).isError);
  const args = { workspace: fixture.workspace, task: `PHASE2_WRITE ${fixture.marker} using write`, request_id: 'first-run' };
  const first = await call<Status>('dsh_start', args);
  assert.equal(first.state, 'queued');
  const duplicate = await call<Status>('dsh_start', args);
  assert.equal(first.run_id, duplicate.run_id);
  assert.equal((await client.callTool({ name: 'dsh_start', arguments: { ...args, task: 'different input' } })).isError, true);
  console.log('Dispatch and duplicate protection:', first.session_id, first.run_id);
  const progress = await call<Status>('dsh_status', { session_id: first.session_id });
  console.log('Progress:', progress.state);
  const completion = await wait(first.run_id);
  assert.equal(completion.state, 'completed', JSON.stringify(completion));
  assert.equal(await readFile(fixture.file, 'utf8'), fixture.marker);
  const listing = await call<{ sessions: Status[] }>('dsh_list', { workspace: fixture.workspace, status: 'completed' });
  assert(listing.sessions.some(session => session.session_id === first.session_id));
  const page = await call<{ events: unknown[]; next_cursor: number; has_more: boolean }>('dsh_events', { session_id: first.session_id, run_id: first.run_id, limit: 2 });
  assert.equal(page.events.length, 2); assert(page.has_more);
  const next = await call<{ events: unknown[] }>('dsh_events', { session_id: first.session_id, run_id: first.run_id, cursor: page.next_cursor });
  assert(next.events.length > 0);
  console.log('Actual DSH file write and paged notifications: passed');

  await call('dsh_close', { session_id: first.session_id });
  const resumed = await call<Status>('dsh_resume', { session_id: first.session_id });
  assert(resumed.runtime_open);
  const followup = await call<Status>('dsh_send', { session_id: first.session_id, message: 'PHASE2_RECALL the original value', request_id: 'follow-up' });
  const continued = await wait(followup.run_id);
  assert.equal(continued.session_id, first.session_id);
  assert.equal(continued.state, 'completed', JSON.stringify(continued));
  assert.equal(continued.result, fixture.marker);
  assert(fixture.restoredHistory);
  console.log('Close, native resume, follow-up: passed');

  const question = await call<Status>('dsh_send', { session_id: first.session_id, message: 'PHASE2_QUESTION ask me for a color' });
  const pending = await wait(question.run_id);
  assert.equal(pending.state, 'awaiting_user', JSON.stringify(pending));
  const interaction = pending.interactions.find(item => item.kind === 'question')!;
  assert(interaction);
  const invalid = await client.callTool({ name: 'dsh_respond', arguments: { session_id: first.session_id, interaction_id: interaction.interaction_id, response: { answers: [{ id: 'invalid', selected: ['blue'] }] } } });
  assert(invalid.isError);
  await call('dsh_respond', { session_id: first.session_id, interaction_id: interaction.interaction_id, response: { answers: [{ id: 'color', selected: ['blue'] }] } });
  const answered = await wait(question.run_id);
  assert.equal(answered.state, 'completed', JSON.stringify(answered));
  assert.equal(answered.result, 'ANSWERED_BLUE');
  console.log('DSH question forwarding and answer validation: passed');

  const approval = await call<Status>('dsh_send', { session_id: first.session_id, message: 'PHASE2_APPROVAL request the test-only elevation' });
  const awaitingApproval = await wait(approval.run_id);
  assert.equal(awaitingApproval.state, 'awaiting_user', JSON.stringify(awaitingApproval));
  const approvalInteraction = awaitingApproval.interactions.find(item => item.kind === 'approval')!;
  assert(approvalInteraction);
  await call('dsh_respond', { session_id: first.session_id, interaction_id: approvalInteraction.interaction_id, response: { outcome: 'rejected' } });
  const rejected = await wait(approval.run_id);
  assert.equal(rejected.state, 'completed', JSON.stringify(rejected));
  await assert.rejects(stat(fixture.blockedFile), { code: 'ENOENT' });
  console.log('DSH approval forwarding and denial: passed');

  const slow = await call<Status>('dsh_send', { session_id: first.session_id, message: 'PHASE2_SLOW wait for model output' });
  assert.equal((await client.callTool({ name: 'dsh_send', arguments: { session_id: first.session_id, message: 'overlapping task' } })).isError, true);
  for (let count = 0; count < 100 && !fixture.pendingSlow; count++) await new Promise(resolve => setTimeout(resolve, 100));
  assert(fixture.pendingSlow);
  const cancelled = await call<Status>('dsh_cancel', { session_id: first.session_id, run_id: slow.run_id });
  assert.equal(cancelled.state, 'cancelled', JSON.stringify(cancelled));
  console.log('Busy session rejection and cancellation: passed');
  console.log(JSON.stringify({ passed: true, session_id: first.session_id, requests: fixture.requests }));
} finally { await client.close(); await fixture.close(); }

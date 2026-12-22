import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const workspace = resolve(process.argv[2] ?? '.');
const child = spawn(process.env.CODEX_EXE ?? 'codex', ['app-server', '--listen', 'stdio://'], {
  cwd: workspace, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
});
let stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
const pending = new Map();
let sequence = 0;
const lines = createInterface({ input: child.stdout });
lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  if (message.method) {
    child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Unexpected request in no-model configuration probe' } }) + '\n');
    return;
  }
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result ?? {});
});
const rejectPending = error => {
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
  pending.clear();
};
child.on('error', rejectPending);
child.on('exit', code => rejectPending(new Error(`Codex exited ${code}: ${stderr}`)));

function rpc(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Codex ${method} timed out: ${stderr}`)); }, 60_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

try {
  await rpc('initialize', { clientInfo: { name: 'dsh-formal-config-probe', version: '1.0.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  const { thread } = await rpc('thread/start', { cwd: workspace, ephemeral: true, approvalPolicy: 'on-request', sandbox: 'read-only' });
  const threadId = thread.id;
  const inventory = await rpc('mcpServerStatus/list', { threadId, serverName: 'dsh', detail: 'toolsAndAuthOnly' });
  const expected = ['dsh_runtime_info', 'dsh_start', 'dsh_send', 'dsh_status', 'dsh_events', 'dsh_list', 'dsh_wait', 'dsh_respond', 'dsh_cancel', 'dsh_close', 'dsh_resume'];
  for (const name of expected) assert(JSON.stringify(inventory).includes(name), `Codex did not discover ${name}`);
  async function readOnlyTool(tool, args) {
    const result = await rpc('mcpServer/tool/call', { threadId, server: 'dsh', tool, arguments: args });
    assert(!result.isError, `${tool}: ${JSON.stringify(result)}`);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const plain = await readOnlyTool('dsh_runtime_info', { workspace, execution_profile: 'default' });
  const coding = await readOnlyTool('dsh_runtime_info', { workspace, execution_profile: 'coding' });
  assert.equal(plain.profile, 'sdk');
  assert.equal(coding.profile, 'sdk-preset');
  const sessions = await readOnlyTool('dsh_list', { workspace });
  assert(Array.isArray(sessions.sessions));
  console.log(JSON.stringify({ passed: true, model_requests: 0, discovered_tools: expected.length, codex_thread_id: threadId,
    node_version: plain.nodeVersion, dsh_version: plain.dshVersion, sdk_version: plain.sdkVersion,
    profiles: [plain.execution_profile, coding.execution_profile], sessions_in_workspace: sessions.sessions.length }, null, 2));
} finally {
  child.stdin.end();
  if (child.exitCode === null) await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)]);
  if (child.exitCode === null) child.kill();
  lines.close();
}

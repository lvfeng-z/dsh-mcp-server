import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { daemonControl } from '../src/ipc/connection.js';
import { loadConfig } from '../src/config.js';

type Block = { type: string; text?: string; content?: unknown; name?: string; is_error?: boolean };
type Message = { role: string; content: string | Block[] };
type RequestBody = { model: string; messages: Message[]; tools?: { name: string }[] };

export async function makeFixture(options: { idle_runtime_timeout_ms?: number } = {}) {
  await mkdir(resolve('.smoke'), { recursive: true });
  const root = await mkdtemp(resolve('.smoke/mcp-'));
  const workspace = join(root, '中文 工作区');
  const otherWorkspace = join(root, '另一个 工作区');
  const home = join(root, 'dsh-home');
  const configPath = join(root, 'config.json');
  const stateDir = join(root, 'state');
  const marker = `DSH-MCP-${randomUUID()}`;
  const file = join(workspace, 'phase2.txt');
  const blockedFile = join(workspace, 'blocked.txt');
  await mkdir(workspace, { recursive: true });
  await mkdir(otherWorkspace, { recursive: true });
        await writeFile(configPath, JSON.stringify({ dsh_home: home, state_dir: stateDir, mode: 'spawn', allowed_workspaces: [workspace, otherWorkspace], profiles: { default: { provider: 'deepseek-official', model: 'deepseek-v4-flash', permission_mode: 'workspace-write' }, coding: { dsh_profile: 'sdk-preset', provider: 'deepseek-official', model: 'deepseek-v4-flash', permission_mode: 'workspace-write' } }, interaction_timeout_ms: 20_000, ...options }));
  let requests = 0;
  let restoredHistory = false;
  let pendingSlow = false;
  let pendingHold = false;
  let pendingOther = false;
  let pendingChild = false;
  const childHold = Promise.withResolvers<void>();
  let pendingCancelChild = false;
  const cancelChildHold = Promise.withResolvers<void>();
  let slowRequests = 0;
  const hold = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/v1/messages')) { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as RequestBody;
    requests++;
    const history = JSON.stringify(body.messages);
    const stages = ['PHASE2_WRITE', 'PHASE2_RECALL', 'PHASE2_QUESTION', 'PHASE2_APPROVAL', 'PHASE2_SLOW', 'PHASE3_WRITE_HOLD', 'PHASE3_OTHER_HOLD'];
    const stage = stages.sort((a, b) => history.lastIndexOf(b) - history.lastIndexOf(a))[0];
    const recent = history.slice(history.lastIndexOf(stage));
    const hasResult = recent.includes('tool_result');
    const toolNames = body.tools?.map(tool => tool.name) ?? [];
    let action: { name: string; args: Record<string, unknown> } | undefined;
    let text = '';
    if (history.includes('PHASE4_DELEGATE')) {
      if (history.includes('CHILD_RESULT')) text = `PARENT_FINAL ${marker}`;
      else if (history.includes('tool_result')) text = 'WAITING_FOR_CHILD';
      else if (toolNames.includes('subagent')) action = { name: 'subagent', args: { description: 'isolated child', name: 'held-child', prompt: history.includes('PHASE4_DELEGATE_CANCEL') ? 'PHASE4_CHILD_CANCEL' : 'PHASE4_CHILD' } };
      else text = 'SUBAGENT_TOOL_MISSING';
    } else if (history.includes('PHASE4_CHILD_CANCEL')) {
      pendingCancelChild = true; await cancelChildHold.promise; text = 'UNEXPECTED_CANCEL_CHILD_COMPLETION';
    } else if (history.includes('PHASE4_CHILD')) {
      pendingChild = true; await childHold.promise; text = `CHILD_RESULT ${marker}`;
    } else if (stage === 'PHASE2_WRITE' || stage === 'PHASE3_WRITE_HOLD') {
      if (stage === 'PHASE3_WRITE_HOLD' && !hasResult) { pendingHold = true; await hold.promise; }
      if (!hasResult && toolNames.includes('write')) action = { name: 'write', args: { file_path: file, content: marker } };
      else text = hasResult ? `WRITTEN ${marker}` : 'WRITE TOOL MISSING';
    } else if (stage === 'PHASE2_RECALL') {
      restoredHistory = history.includes(marker) && (history.includes('PHASE2_WRITE') || history.includes('PHASE3_WRITE_HOLD'));
      text = restoredHistory ? marker : 'MISSING_HISTORY';
    } else if (stage === 'PHASE2_QUESTION') {
      if (!hasResult && toolNames.includes('ask_user_question')) action = { name: 'ask_user_question', args: { questions: [{ id: 'color', question: 'Choose a color', options: [{ label: 'blue' }, { label: 'green' }] }] } };
      else text = hasResult && recent.includes('blue') ? 'ANSWERED_BLUE' : 'QUESTION_NOT_ANSWERED';
    } else if (stage === 'PHASE2_APPROVAL') {
      if (!hasResult && toolNames.includes('write')) action = { name: 'write', args: { file_path: blockedFile, content: 'must not be written', sandbox_permissions: 'danger-full-access', justification: 'Exercise a denied approval using an isolated test file.' } };
      else text = 'APPROVAL_RETURNED';
    } else if (stage === 'PHASE2_SLOW') {
      pendingSlow = true;
      slowRequests += 1;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 20_000);
        response.once('close', () => { clearTimeout(timer); resolve(); });
      });
      if (response.destroyed) return;
      text = 'SLOW_COMPLETED';
    } else if (stage === 'PHASE3_OTHER_HOLD') {
      pendingOther = true; await other.promise; text = 'OTHER_COMPLETED';
    } else text = 'UNEXPECTED_STAGE';

    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const emit = (type: string, fields: Record<string, unknown> = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    emit('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    if (action) {
      emit('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: action.name, input: {} } });
      emit('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(action.args) } });
    } else {
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    }
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: action ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 15 } });
    emit('message_stop');
    response.end();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind a TCP port');
  const env = { DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`, DEEPSEEK_API_KEY: 'sk-mcp-fixture', NO_PROXY: '127.0.0.1,localhost' };
  return { root, workspace, otherWorkspace, file, blockedFile, configPath, stateDir, marker, env,
    startDaemon: (environment: Record<string, string> = env) => { execFileSync(process.execPath, [resolve('dist/cli.js'), 'daemon', 'start', '--config', configPath], { env: { ...process.env, ...environment }, stdio: 'pipe', timeout: 45_000, windowsHide: true }); }, get requests() { return requests; }, get restoredHistory() { return restoredHistory; }, get pendingSlow() { return pendingSlow; }, get slowRequests() { return slowRequests; }, get pendingHold() { return pendingHold; }, get pendingOther() { return pendingOther; }, releaseHold: hold.resolve, releaseOther: other.resolve, get pendingChild() { return pendingChild; }, releaseChild: childHold.resolve, get pendingCancelChild() { return pendingCancelChild; },
    close: async () => {
      try {
        const descriptor = await stat(join(stateDir, 'daemon.json')).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
        if (descriptor) await daemonControl(loadConfig(configPath), 'stop');
      } finally {
        hold.resolve(); other.resolve(); childHold.resolve(); cancelChildHold.resolve();
        await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
      }
    } };
}

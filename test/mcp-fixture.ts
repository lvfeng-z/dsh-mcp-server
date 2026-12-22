import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

type Block = { type: string; text?: string; content?: unknown; name?: string; is_error?: boolean };
type Message = { role: string; content: string | Block[] };
type RequestBody = { model: string; messages: Message[]; tools?: { name: string }[] };

export async function makeFixture() {
  await mkdir(resolve('.smoke'), { recursive: true });
  const root = await mkdtemp(resolve('.smoke/mcp-'));
  const workspace = join(root, '中文 工作区');
  const home = join(root, 'dsh-home');
  const configPath = join(root, 'config.json');
  const marker = `DSH-MCP-${randomUUID()}`;
  const file = join(workspace, 'phase2.txt');
  const blockedFile = join(workspace, 'blocked.txt');
  await mkdir(workspace, { recursive: true });
  await writeFile(configPath, JSON.stringify({ dsh_home: home, allowed_workspaces: [workspace], profiles: { default: { provider: 'deepseek-official', model: 'deepseek-v4-flash', permission_mode: 'workspace-write' } }, interaction_timeout_ms: 20_000 }));
  let requests = 0;
  let restoredHistory = false;
  let pendingSlow = false;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/v1/messages')) { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as RequestBody;
    requests++;
    const history = JSON.stringify(body.messages);
    const stages = ['PHASE2_WRITE', 'PHASE2_RECALL', 'PHASE2_QUESTION', 'PHASE2_APPROVAL', 'PHASE2_SLOW'];
    const stage = stages.sort((a, b) => history.lastIndexOf(b) - history.lastIndexOf(a))[0];
    const recent = history.slice(history.lastIndexOf(stage));
    const hasResult = recent.includes('tool_result');
    const toolNames = body.tools?.map(tool => tool.name) ?? [];
    let action: { name: string; args: Record<string, unknown> } | undefined;
    let text = '';
    if (stage === 'PHASE2_WRITE') {
      if (!hasResult && toolNames.includes('write')) action = { name: 'write', args: { file_path: file, content: marker } };
      else text = hasResult ? `WRITTEN ${marker}` : 'WRITE TOOL MISSING';
    } else if (stage === 'PHASE2_RECALL') {
      restoredHistory = history.includes(marker) && history.includes('PHASE2_WRITE');
      text = restoredHistory ? marker : 'MISSING_HISTORY';
    } else if (stage === 'PHASE2_QUESTION') {
      if (!hasResult && toolNames.includes('ask_user_question')) action = { name: 'ask_user_question', args: { questions: [{ id: 'color', question: 'Choose a color', options: [{ label: 'blue' }, { label: 'green' }] }] } };
      else text = hasResult && recent.includes('blue') ? 'ANSWERED_BLUE' : 'QUESTION_NOT_ANSWERED';
    } else if (stage === 'PHASE2_APPROVAL') {
      if (!hasResult && toolNames.includes('write')) action = { name: 'write', args: { file_path: blockedFile, content: 'must not be written', sandbox_permissions: 'danger-full-access', justification: 'Exercise a denied approval using an isolated test file.' } };
      else text = 'APPROVAL_RETURNED';
    } else if (stage === 'PHASE2_SLOW') {
      pendingSlow = true;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 20_000);
        response.once('close', () => { clearTimeout(timer); resolve(); });
      });
      if (response.destroyed) return;
      text = 'SLOW_COMPLETED';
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
  return { root, workspace, file, blockedFile, configPath, marker, env, get requests() { return requests; }, get restoredHistory() { return restoredHistory; }, get pendingSlow() { return pendingSlow; },
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}

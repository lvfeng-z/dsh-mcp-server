import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { DeepSeekHarnessOptions } from '@deepseek-ai/dsh-sdk-client';
import { createHarness } from './dsh-client.js';

/** Exercise the real runtime against a deterministic local Messages endpoint. */
export async function runSmoke(options: Omit<DeepSeekHarnessOptions, 'dshBin'>) {
  const token = `DSH-SDK-${randomUUID()}`;
  let inferenceCalls = 0;
  let resumedHistoryObserved = false;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/v1/messages')) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string; messages: unknown[] };
    const messages = JSON.stringify(body.messages);
    inferenceCalls += 1;
    if (messages.includes('Recall the exact value')) resumedHistoryObserved = messages.includes(token);
    const text = messages.includes(token) ? token : 'MISSING_HISTORY';
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const send = (type: string, fields: Record<string, unknown> = {}) => {
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    };
    send('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } });
    send('message_stop');
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const localOptions = {
    ...options,
    env: { ...process.env, DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`, DEEPSEEK_API_KEY: 'sk-sdk-smoke-fixture', NO_PROXY: '127.0.0.1,localhost' },
  };
  try {
    const invalid = createHarness({ ...localOptions, provider: 'nonexistent-smoke-provider' });
    try {
      await assert.rejects(invalid.start());
      console.log(JSON.stringify({ phase: 'invalid-provider-handshake', passed: true }));
    } finally { await invalid.close(); }

    const first = createHarness(localOptions);
    let sessionId: string;
    try {
      await first.start();
      console.log(JSON.stringify({ phase: 'handshake', passed: true }));
      const result = await first.run(`Remember this exact value and reply with it: ${token}. Do not use tools.`);
      assert.equal(result.finishReason, 'completed');
      assert.equal(result.finalResponse, token);
      assert(result.events.length > 0);
      assert(result.notifications.some(event => event.method === 'session.status'));
      sessionId = result.sessionId;
      assert.equal(await first.session(sessionId).getWorkingDirectory(), options.cwd);
      console.log(JSON.stringify({ phase: 'first', sessionId, finishReason: result.finishReason, events: result.events.length, notifications: result.notifications.length }));
    } finally { await first.close(); }

    const second = createHarness(localOptions);
    try {
      await assert.rejects(second.resumeSession(`missing-${randomUUID()}`));
      console.log(JSON.stringify({ phase: 'missing-session', passed: true }));
      const session = await second.resumeSession(sessionId);
      assert.equal(session.id, sessionId);
      assert.equal(await session.getWorkingDirectory(), options.cwd);
      const result = await session.run('Recall the exact value from the previous turn. Do not use tools.');
      assert.equal(result.finishReason, 'completed');
      assert.equal(result.finalResponse, token);
      assert(resumedHistoryObserved);
      assert(inferenceCalls >= 2);
      console.log(JSON.stringify({ phase: 'resumed', sessionId, finishReason: result.finishReason, events: result.events.length, inferenceCalls, resumedHistoryObserved, passed: true }));
    } finally { await second.close(); }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

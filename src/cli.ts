import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { inspectRuntime } from './runtime.js';
import { createHarness } from './dsh-client.js';
import { runSmoke } from './smoke.js';
import { loadConfig } from './config.js';
import { bridgeStdio, daemonControl } from './ipc/connection.js';
import { runDaemon } from './ipc/daemon.js';

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  workspace: { type: 'string' }, home: { type: 'string' },
  provider: { type: 'string' }, model: { type: 'string' },
  profile: { type: 'string' }, patch: { type: 'string', multiple: true },
  'live': { type: 'boolean' },
  config: { type: 'string' }, stdio: { type: 'boolean' },
}});

async function main() {
  const [command] = positionals;
  if (command === 'serve') {
    if (!values.config) throw new Error('Usage: serve --stdio --config PATH');
    await bridgeStdio(loadConfig(values.config));
    return;
  }
  if (command === 'daemon') {
    if (!values.config) throw new Error('Usage: daemon [start|status|stop] --config PATH');
    const config = loadConfig(values.config);
    const action = positionals[1];
    if (action === 'start' || action === 'status' || action === 'stop') console.log(JSON.stringify(await daemonControl(config, action), null, 2));
    else if (action === undefined) await runDaemon(config);
    else throw new Error(`Unknown daemon action: ${action}`);
    return;
  }
  const runtime = inspectRuntime();
  const workspace = resolve(values.workspace ?? '.smoke/中文 工作区');
  if (command === 'doctor') {
    console.log(JSON.stringify({ ...runtime, workspace }, null, 2));
    return;
  }
  if (command !== 'smoke') throw new Error('Usage: doctor | smoke [--workspace PATH] [--live --home PATH --provider ID --model ID --patch PATH]');
  await mkdir(workspace, { recursive: true });
  await mkdir(resolve('.smoke'), { recursive: true });
  const home = values.home ? resolve(values.home) : await mkdtemp(resolve('.smoke/dsh-home-'));
  const options = {
    dshHome: home, cwd: workspace, processCwd: workspace,
    profile: values.profile ?? 'sdk',
    provider: values.provider ?? 'deepseek-official',
    model: values.model ?? 'deepseek-v4-flash',
    patches: values.patch?.map(p => resolve(p)),
  };
  if (!values.live) {
    if (values.home || values.patch) throw new Error('The isolated fixture smoke creates its own home and does not accept --home or --patch.');
    await runSmoke(options);
    return;
  }
  const token = `DSH-SDK-${randomUUID()}`;
  let sessionId: string;
  const first = createHarness(options);
  try {
    await first.start();
    const result = await first.run(`Reply with exactly ${token}. Remember this value for the next message. Do not use any tools.`);
    if (result.finishReason !== 'completed' || !result.finalResponse.includes(token) || !result.events.length) {
      throw new Error(`Live first turn failed: ${result.finishReason}, ${result.finalResponse}`);
    }
    sessionId = result.sessionId;
    console.log(JSON.stringify({ phase: 'first', sessionId, finishReason: result.finishReason, events: result.events.length }));
  } finally { await first.close(); }
  const second = createHarness(options);
  try {
    const session = await second.resumeSession(sessionId);
    const result = await session.run('Reply with the exact value you were asked to remember. Do not use tools.');
    if (result.finishReason !== 'completed' || !result.finalResponse.includes(token)) throw new Error(`Live resumed turn failed: ${result.finishReason}, ${result.finalResponse}`);
    console.log(JSON.stringify({ phase: 'resumed', sessionId, finishReason: result.finishReason, events: result.events.length, passed: true }));
  } finally { await second.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

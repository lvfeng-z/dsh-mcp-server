import { reportServer, heartbeat } from './reports.js';
/**
 * CLI entry (plan §5.7). Top-level static imports cover the attach chain
 * only; every spawn-only branch (doctor, smoke, the spawn serve bridge and
 * the daemon subcommand) loads its module lazily via a dynamic import so the
 * attach entry's static module graph stays free of the spawn-capable modules
 * pinned by test/no-spawn.test.ts. Behavior is unchanged: each lazy module is
 * imported exactly in the branch that uses it.
 */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { GatewayClient } from './gateway/client.js';
import { AttachStore } from './store/attach-store.js';
import { AttachTaskManager } from './task/attach-manager.js';
import { createAttachMcpServer } from './mcp-server.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  workspace: { type: 'string' }, home: { type: 'string' },
  provider: { type: 'string' }, model: { type: 'string' },
  profile: { type: 'string' }, patch: { type: 'string', multiple: true },
  'live': { type: 'boolean' }, once: { type: 'boolean' },
  config: { type: 'string' }, stdio: { type: 'boolean' },
}});

async function main() {
  const [command] = positionals;
  if(command==='reports'){
    if(!values.config)throw Error('reports --config PATH');
    const cfg=loadConfig(values.config);
    if(cfg.mode!=='attach')throw Error('attach required');
    const store=new AttachStore(resolve(cfg.state_dir,'attach.sqlite'));
    const server=reportServer(store);
    await server.connect(new StdioServerTransport());
    const pulse=()=>{if(server.server.getClientVersion())heartbeat(store.db,'reports')};
    server.server.oninitialized=pulse;
    pulse();
    const timer=setInterval(pulse,5000);
    timer.unref();
    server.server.onclose=()=>{clearInterval(timer);store.close()};
    return;
  }
  if (command === 'watch') {
    if (!values.config || positionals.length!==1) throw new Error('Usage: watch --config PATH [--once]');
    const { watch } = await import('./watch.js');
    await watch(values.config, values.once);
    return;
  }
  if (command === 'serve') {
    if (!values.config) throw new Error('Usage: serve --stdio --config PATH');
    const config = loadConfig(values.config);
    if (config.mode === 'attach') await serveAttach(config);
    else await (await import('./ipc/connection.js')).bridgeStdio(config);
    return;
  }
  if (command === 'daemon') {
    if (!values.config) throw new Error('Usage: daemon [start|status|stop] --config PATH');
    const config = loadConfig(values.config);
    const action = positionals[1];
    if (action === 'start' || action === 'status' || action === 'stop') console.log(JSON.stringify(await (await import('./ipc/connection.js')).daemonControl(config, action), null, 2));
    else if (action === undefined) await (await import('./ipc/daemon.js')).runDaemon(config);
    else throw new Error(`Unknown daemon action: ${action}`);
    return;
  }
  const workspace = resolve(values.workspace ?? '.smoke/中文 工作区');
  if (command === 'doctor') {
    const { inspectRuntime } = await import('./runtime.js');
    console.log(JSON.stringify({ ...inspectRuntime(), workspace }, null, 2));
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
    const { runSmoke } = await import('./smoke.js');
    await runSmoke(options);
    return;
  }
  const token = `DSH-SDK-${randomUUID()}`;
  let sessionId: string;
  const { createHarness } = await import('./dsh-client.js');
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

/**
 * Attach serve: no daemon, no runtime spawn — this process talks to the Web
 * instance over HTTP directly and owns the thin attach.sqlite (plan §5.6/§5.7).
 */
async function serveAttach(config: ReturnType<typeof loadConfig>) {
  if (config.mode !== 'attach' || config.gateway === undefined) throw new Error('serve requires mode "attach" with a gateway section');
  const client = new GatewayClient({
    baseUrl: config.gateway.base_url,
    ...(config.gateway.host_file !== undefined ? { hostFile: config.gateway.host_file } : {}),
    ...(config.gateway.token_file !== undefined ? { tokenFile: config.gateway.token_file } : {}),
  });
  const store = new AttachStore(resolve(config.state_dir, 'attach.sqlite'));
  const tasks = new AttachTaskManager(config, client, store);
  try {
    await tasks.recoverPendingModelSwitches();
  } catch (error) {
    console.error('Startup default-model recovery could not reach the gateway:', error instanceof Error ? error.message : error);
  }
  const server = createAttachMcpServer(tasks);
  server.server.onclose = () => tasks.closeResources();
  process.once('SIGINT', () => tasks.closeResources());
  process.once('SIGTERM', () => tasks.closeResources());
  await server.connect(new StdioServerTransport());
}

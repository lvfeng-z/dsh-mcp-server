import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ServiceConfig } from '../config.js';
import { createMcpServer } from '../mcp-server.js';
import { TaskManager } from '../task/manager.js';
import { TaskStore } from '../store/task-store.js';
import { locate, protocol, readHandshake, tokenMatches, type Descriptor } from './connection.js';

function listen(server: Server, path: string) {
  return new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', fail); resolve(); };
    server.once('error', fail); server.once('listening', ready); server.listen({ path, exclusive: true, readableAll: false, writableAll: false });
  });
}

function closeServer(server: Server) {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export async function runDaemon(config: ServiceConfig) {
  const location = locate(config);
  // The deterministic named pipe is an OS-owned singleton lock. It is released
  // automatically when the owner dies, even after an ungraceful exit.
  const guard = createServer(socket => socket.destroy());
  try { await listen(guard, location.guard); }
  catch (error) { throw new Error(`Another daemon owns this state directory: ${location.directory}`, { cause: error }); }

  let store: TaskStore | undefined;
  let tasks: TaskManager | undefined;
  let published = false;
  const instance_id = randomBytes(16).toString('hex');
  const descriptor: Descriptor = { protocol, config_path: config.config_path, pid: process.pid, instance_id, pipe: `${location.pipePrefix}-${instance_id}`, token: randomBytes(32).toString('hex') };
  const sockets = new Set<Socket>();
  const stopped = Promise.withResolvers<void>();
  let stopping = false;
  const requestStop = () => { if (!stopping) { stopping = true; stopped.resolve(); } };
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    void (async () => {
      const request = await readHandshake(socket);
      if (request.protocol !== protocol || !tokenMatches(descriptor.token, request.token)) {
        socket.end(JSON.stringify({ ok: false, error: 'Local IPC authentication failed' }) + '\n'); return;
      }
      if (stopping) { socket.end(JSON.stringify({ ok: false, error: 'Daemon is stopping' }) + '\n'); return; }
      if (request.action === 'status') {
        socket.end(JSON.stringify({ ok: true, pid: process.pid, instance_id, database: location.database, state_dir: location.directory }) + '\n'); return;
      }
      if (request.action === 'stop') {
        socket.end(JSON.stringify({ ok: true, stopping: true }) + '\n', requestStop); return;
      }
      if (request.action !== 'attach') { socket.end(JSON.stringify({ ok: false, error: 'Unsupported IPC action' }) + '\n'); return; }
      const mcp = createMcpServer(tasks!);
      socket.once('close', () => { void mcp.close().catch(error => console.error('MCP connection cleanup:', error)); });
      mcp.server.onclose = () => socket.destroy();
      socket.write(JSON.stringify({ ok: true }) + '\n');
      await mcp.connect(new StdioServerTransport(socket, socket));
      socket.resume();
    })().catch(error => { console.error('DSH MCP local connection:', error instanceof Error ? error.message : String(error)); socket.destroy(); });
  });
  const onError = (error: Error) => { console.error(error); process.exitCode = 1; requestStop(); };
  const onSignal = () => requestStop();
  guard.on('error', onError);
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  try {
    store = new TaskStore(location.database, config.dsh_home, config);
    tasks = new TaskManager(config, store);
    await listen(server, descriptor.pipe);
    server.on('error', onError);
    // Keep the randomly named authenticated endpoint private in the configured state directory.
    const temporary = join(location.directory, `daemon-${instance_id}.tmp`);
    writeFileSync(temporary, JSON.stringify(descriptor), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, location.descriptor);
    published = true;
    console.log(JSON.stringify({ ready: true, pid: process.pid, state_dir: location.directory, instance_id }));
    await stopped.promise;
  } finally {
    stopping = true;
    const stopListening = closeServer(server);
    try { await tasks?.shutdown(); }
    finally {
      for (const socket of sockets) socket.destroy();
      await stopListening;
      store?.close();
      if (published) {
        try {
          const current = JSON.parse(readFileSync(location.descriptor, 'utf8')) as Descriptor;
          if (current.instance_id === instance_id) unlinkSync(location.descriptor);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Remove daemon descriptor:', error); }
      }
      await closeServer(guard);
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    }
  }
}

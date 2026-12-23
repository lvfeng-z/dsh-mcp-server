import { createHash, timingSafeEqual } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServiceConfig } from '../config.js';

export const protocol = 1;
export type Descriptor = { protocol: number; config_path: string; pid: number; instance_id: string; pipe: string; token: string };
export type StateLocation = { directory: string; descriptor: string; database: string; guard: string; pipePrefix: string; log: string };
type Action = 'attach' | 'status' | 'stop';

export function locate(config: ServiceConfig): StateLocation {
  if (process.platform !== 'win32') throw new Error('Local daemon named-pipe transport currently supports Windows');
  mkdirSync(config.state_dir, { recursive: true, mode: 0o700 });
  const directory = realpathSync(config.state_dir);
  const hash = createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 24);
  const pipePrefix = `\\\\.\\pipe\\dsh-mcp-server-${hash}`;
  return { directory, descriptor: join(directory, 'daemon.json'), database: join(directory, 'tasks.sqlite'), guard: `${pipePrefix}-lock`, pipePrefix, log: join(directory, 'daemon.log') };
}

export function readDescriptor(config: ServiceConfig, location: StateLocation): Descriptor | undefined {
  let value: Descriptor;
  try { value = JSON.parse(readFileSync(location.descriptor, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!value || value.protocol !== protocol || typeof value.config_path !== 'string' || value.config_path.toLowerCase() !== config.config_path.toLowerCase() ||
      typeof value.instance_id !== 'string' || !/^[0-9a-f]{32}$/.test(value.instance_id) || value.pipe !== `${location.pipePrefix}-${value.instance_id}` || typeof value.token !== 'string' || !/^[0-9a-f]{64}$/.test(value.token)) {
    throw new Error('Invalid or incompatible daemon descriptor in configured state_dir');
  }
  return value;
}

export function tokenMatches(expected: string, supplied: unknown): boolean {
  return typeof supplied === 'string' && /^[0-9a-f]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'));
}

/** Read exactly one small private handshake frame. Preserve any following MCP bytes. */
export function readHandshake(socket: Socket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error('Local IPC handshake timed out')), 5_000);
    const cleanup = () => { clearTimeout(timer); socket.off('data', receive); socket.off('error', fail); socket.off('close', closed); };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const closed = () => fail(new Error('Local IPC closed before handshake'));
    const receive = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const newline = data.indexOf(10);
      if (newline > 4096 || (newline === -1 && data.length > 4096)) { fail(new Error('Local IPC handshake too large')); return; }
      if (newline === -1) return;
      socket.pause(); cleanup();
      const remainder = data.subarray(newline + 1);
      if (remainder.length) socket.unshift(remainder);
      try {
        const value: unknown = JSON.parse(data.subarray(0, newline).toString('utf8'));
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid local IPC handshake');
        resolve(value as Record<string, unknown>);
      } catch (error) { reject(error); }
    };
    socket.on('data', receive); socket.once('error', fail); socket.once('close', closed); socket.resume();
  });
}

async function connect(descriptor: Descriptor, action: Action) {
  const socket = createConnection(descriptor.pipe);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { socket.off('connect', connected); reject(error); };
      const connected = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError); socket.once('connect', connected);
    });
    const response = readHandshake(socket);
    socket.write(JSON.stringify({ protocol, token: descriptor.token, action }) + '\n');
    const reply = await response;
    if (reply.ok !== true) throw new Error(`Daemon rejected IPC request: ${String(reply.error ?? 'unknown error')}`);
    return { socket, reply, descriptor };
  } catch (error) { socket.destroy(); throw error; }
}

function startDetached(config: ServiceConfig, location: StateLocation) {
  const cli = process.argv[1];
  if (!cli) throw new Error('Cannot determine daemon CLI entry');
  const log = openSync(location.log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [cli, 'daemon', '--config', config.config_path], {
      cwd: dirname(config.config_path), env: process.env, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    });
    child.once('error', error => console.error('Cannot launch DSH MCP daemon:', error.message));
    child.unref();
  } finally { closeSync(log); }
}

async function findDaemon(config: ServiceConfig, action: Action, autoStart: boolean) {
  const location = locate(config);
  const deadline = Date.now() + (autoStart ? 35_000 : 2_000);
  let started = false;
  do {
    const descriptor = readDescriptor(config, location);
    if (descriptor) {
      try { return await connect(descriptor, action); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!['ENOENT', 'ECONNREFUSED', 'EPIPE', 'ECONNRESET'].includes(code ?? '')) throw error;
      }
    }
    if (!autoStart) break;
    if (!started) { startDetached(config, location); started = true; }
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error(`DSH MCP daemon unavailable; start it from an independent Windows terminal with daemon start --config ${config.config_path}. Log: ${location.log}`);
}

export async function bridgeStdio(config: ServiceConfig) {
  // The bridge can be owned by a client's Windows Job Object. The daemon must
  // already have been started independently of that client.
  const { socket } = await findDaemon(config, 'attach', false);
  const close = () => { process.stdin.unpipe(socket); process.stdin.pause(); socket.destroy(); };
  socket.on('error', error => { console.error('DSH MCP IPC disconnected:', error.message); close(); });
  socket.once('close', close);
  process.once('SIGINT', close); process.once('SIGTERM', close);
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
}

export async function daemonControl(config: ServiceConfig, action: 'start' | 'status' | 'stop') {
  const { socket, descriptor, reply } = await findDaemon(config, action === 'start' ? 'status' : action, action === 'start');
  socket.destroy();
  if (action === 'stop') {
    const location = locate(config);
    const deadline = Date.now() + 90_000;
    do {
      const current = readDescriptor(config, location);
      if (!current || current.instance_id !== descriptor.instance_id) return { stopped: true, instance_id: descriptor.instance_id };
      await delay(150);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for daemon shutdown');
  }
  return reply;
}

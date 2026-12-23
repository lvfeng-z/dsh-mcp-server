/** Launch-ticket resolution: `web-host.json`, pid liveness, and the `token_file` fallback. */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GatewayError } from './errors.js';

/** What the Web-side bridge plugin currently publishes about its host process. */
export interface WebHostInfo {
  readonly pid?: number;
  readonly url?: string;
  readonly token?: string;
  readonly loaded_at?: string;
}

/** Where a resolved launch token came from, plus the host facts seen while resolving. */
export interface LaunchTokenResolution {
  readonly token: string;
  readonly source: 'web-host' | 'token_file';
  readonly pid?: number;
  readonly hostAlive?: boolean;
}

export interface ResolveTokenOptions {
  readonly hostFile?: string;
  readonly tokenFile?: string;
}

/** Default location of the bridge plugin's host file. */
export function defaultHostFile(): string {
  return join(homedir(), '.dsh', 'mcp-workspace-sync', 'web-host.json');
}

/** Parse a `web-host.json`; missing or unparsable file reads as `undefined`. */
export function readWebHostInfo(path: string): WebHostInfo | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      pid: typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : undefined,
      url: typeof parsed.url === 'string' ? parsed.url : undefined,
      token: typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : undefined,
      loaded_at: typeof parsed.loaded_at === 'string' ? parsed.loaded_at : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Zero-effect liveness probe; `EPERM` means the process exists but is not ours. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Extract the `token` query value when the file holds a whole launch URL. */
export function tokenFromLaunchUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const token = new URL(trimmed).searchParams.get('token');
    return token !== null && token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the launch token for the Web instance: `web-host.json` first, then the
 * manual `token_file` fallback. Throws `token_unavailable` with remediation text
 * when neither yields a token; never logs or returns the host file verbatim.
 */
export function resolveLaunchToken(options: ResolveTokenOptions = {}): LaunchTokenResolution {
  const hostFile = options.hostFile ?? defaultHostFile();
  const info = readWebHostInfo(hostFile);
  const hostAlive = info?.pid !== undefined ? pidAlive(info.pid) : undefined;
  if (info?.token !== undefined) return { token: info.token, source: 'web-host', pid: info.pid, hostAlive };
  if (options.tokenFile !== undefined) {
    let content: string | undefined;
    try {
      content = readFileSync(options.tokenFile, 'utf8');
    } catch {
      content = undefined;
    }
    if (content !== undefined) {
      const token = tokenFromLaunchUrl(content) ?? (content.trim().length > 0 ? content.trim() : undefined);
      if (token !== undefined) return { token, source: 'token_file', pid: info?.pid, hostAlive };
    }
  }
  const pidNote = info?.pid === undefined
    ? `no host pid recorded in ${hostFile}`
    : `host pid ${info.pid} recorded and ${hostAlive ? 'alive' : 'not running'}`;
  throw new GatewayError(
    'token_unavailable',
    `no launch token is available: ${pidNote}; start the Web instance with "dsh --profile web" (url printed on stdout), or write the launch token into the gateway.token_file`,
    { host_file: hostFile, host_pid: info?.pid, host_alive: hostAlive },
  );
}

import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export const sessionPattern = /^session-[a-f0-9]{32}$/;
export type AttachmentRequest = { session_id: string; workspace: string };
export type AttachmentReceipt = { status: 'attached'; workspace_id: string; workspace: string; title: string } | { status: 'rejected'; error: string };

export function queueDirectory(dshHome: string) { return join(dshHome, 'mcp-workspace-sync'); }

export type AtomicJsonOptions = { restrictAcl?: boolean };

export function atomicJson(path: string, value: unknown, options: AtomicJsonOptions = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', flush: true, mode: 0o600 });
    // Tighten before the rename: neither the first creation nor an overwrite ever exposes a looser file,
    // because rename carries the temporary file's ACL onto the final path.
    if (options.restrictAcl) restrictToCurrentUser(temporary);
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

const WINDOWS_SYSTEM = '*S-1-5-18';
const WINDOWS_ADMINISTRATORS = '*S-1-5-32-544';

/** The invoking account in the `domain\user` form `icacls` resolves without locale-dependent aliases. */
function currentUserAccount(): string {
  const user = process.env.USERNAME;
  if (user === undefined || user.length === 0) return userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain === undefined || domain.length === 0 ? user : `${domain}\\${user}`;
}

/**
 * Windows ACL guard for files the current user creates: drop inherited ACEs and grant Full control
 * to exactly the current user, SYSTEM, and Administrators. Non-Windows keeps the 0o600 mode set at
 * creation. Throws when the guard cannot be applied, so callers never publish secrets past it.
 */
export function restrictToCurrentUser(path: string): void {
  if (process.platform !== 'win32') return;
  execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${currentUserAccount()}:F`, '/grant:r', `${WINDOWS_SYSTEM}:F`, '/grant:r', `${WINDOWS_ADMINISTRATORS}:F`], { windowsHide: true, timeout: 15_000 });
}

export function enqueueAttachment(queue: string, request: AttachmentRequest) {
  if (!sessionPattern.test(request.session_id)) throw new Error('Invalid DSH session ID');
  const requests = join(queue, 'requests');
  mkdirSync(requests, { recursive: true });
  const path = join(requests, `${request.session_id}.json`);
  if (!existsSync(join(queue, 'receipts', `${request.session_id}.json`)) && !existsSync(path)) atomicJson(path, request);
}

export function attachmentStatus(queue: string, sessionId: string) {
  try {
    return JSON.parse(readFileSync(join(queue, 'receipts', `${sessionId}.json`), 'utf8')) as AttachmentReceipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unavailable', error: String(error) };
  }
  return { status: existsSync(join(queue, 'requests', `${sessionId}.json`)) ? 'pending' : 'not_queued' };
}

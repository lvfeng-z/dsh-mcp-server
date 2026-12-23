import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sessionPattern = /^session-[a-f0-9]{32}$/;
export type AttachmentRequest = { session_id: string; workspace: string };
export type AttachmentReceipt = { status: 'attached'; workspace_id: string; workspace: string; title: string } | { status: 'rejected'; error: string };

export function queueDirectory(dshHome: string) { return join(dshHome, 'mcp-workspace-sync'); }

export function atomicJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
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

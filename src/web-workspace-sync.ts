import { mkdirSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { directory, containsPath } from './config.js';
import { atomicJson, sessionPattern, type AttachmentRequest, type AttachmentReceipt } from './workspace-sync.js';
import { tokenFromLaunchUrl } from './gateway/token-file.js';

type Workspace = { id: string; path: string; title: string; sessionIds: readonly string[]; attachSession(id: string): Promise<void> };
type SessionSummary = { sessionId: string; blank: boolean };
type WebEntryUrl = { label: string; url: string; open?: boolean };
type Context = {
  workspaceRegistry: { resolveByPath(path: string): Promise<Workspace | undefined>; create(path: string): Promise<Workspace> };
  sessionPersistence: { list(): Promise<readonly { header: { id: string; cwd?: string } }[]> };
  sessionController: { list(request: Record<string, never>, signal: AbortSignal): Promise<{ items: SessionSummary[] }> };
  on(event: 'webserver/entry-url', callback: (baseUrl: string, entries: WebEntryUrl[]) => void): void;
  emit(event: 'api-session/added', summary: SessionSummary): void;
  effect(callback: () => () => void): void;
};
type Config = { queueDir: string; allowedRoots: string[] };

export const inject = ['workspaceRegistry', 'sessionPersistence', 'sessionController'];

export function apply(ctx: Context, config: Config) {
  const roots = config.allowedRoots.map(directory);
  const requests = join(config.queueDir, 'requests');
  const receipts = join(config.queueDir, 'receipts');
  const hostFile = join(config.queueDir, 'web-host.json');
  mkdirSync(requests, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  // The launch ticket is rewritten by every mount so a dead instance's token never survives it.
  try {
    atomicJson(hostFile, { pid: process.pid, loaded_at: new Date().toISOString() }, { restrictAcl: true });
  } catch (error) { console.error('DSH MCP workspace synchronization:', error); }
  // `webserver/entry-url` fires once after every plugin has loaded and only when the Web publishes its
  // URL (printUrl or browser handoff; without one, the file keeps its pid-only shape and the gateway
  // falls back to the manual token_file). Listeners run synchronously, so the tokenized entry pushed by
  // the built-in authentication plugin is read one microtask after the emit completes.
  ctx.on('webserver/entry-url', (_baseUrl, entries) => {
    queueMicrotask(() => {
      const published = entries.map(entry => ({ entry, token: tokenFromLaunchUrl(entry.url) })).find(item => item.token !== undefined);
      if (published?.token === undefined) return;
      try {
        atomicJson(hostFile, { pid: process.pid, url: published.entry.url, token: published.token, loaded_at: new Date().toISOString() }, { restrictAcl: true });
      } catch (error) { console.error('DSH MCP workspace synchronization:', error); }
    });
  });
  let running = false;
  let stopped = false;

  async function scan() {
    if (running || stopped) return;
    running = true;
    try {
      for (const file of readdirSync(requests)) {
        if (stopped) break;
        if (!file.endsWith('.json') || !sessionPattern.test(file.slice(0, -5))) continue;
        const requestPath = join(requests, file);
        const receiptPath = join(receipts, file);
        if (existsSync(receiptPath)) { rmSync(requestPath, { force: true }); continue; }
        let result: AttachmentReceipt | undefined;
        try {
          const request = JSON.parse(readFileSync(requestPath, 'utf8')) as AttachmentRequest;
          if (request.session_id !== file.slice(0, -5) || typeof request.workspace !== 'string') throw new Error('Invalid attachment request');
          const path = directory(request.workspace);
          if (!roots.some(root => containsPath(root, path))) throw new Error('Workspace outside configured roots');
          const sessions = await ctx.sessionPersistence.list();
          const header = sessions.find(session => session.header.id === request.session_id)?.header;
          if (!header) continue; // The SDK may still be persisting its session header.
          if (!header.cwd || directory(header.cwd) !== path) throw new Error('Native session working directory differs from requested workspace');
          let workspace = await ctx.workspaceRegistry.resolveByPath(path);
          workspace ??= await ctx.workspaceRegistry.create(path);
          await workspace.attachSession(request.session_id);
          if (!workspace.sessionIds.includes(request.session_id)) continue;
          // Existing Web clients also cache session summaries independently of the workspace feed.
          const summaries = await ctx.sessionController.list({}, AbortSignal.timeout(10_000));
          const summary = summaries.items.find(item => item.sessionId === request.session_id);
          if (!summary || summary.blank) continue;
          ctx.emit('api-session/added', summary);
          result = { status: 'attached', workspace_id: workspace.id, workspace: workspace.path, title: workspace.title };
        } catch (error) {
          // Registry and persistence failures are retryable. Invalid requests must never create a group.
          if (error instanceof Error && /^(Invalid attachment request|Workspace outside configured roots|Native session working directory differs)/.test(error.message)) result = { status: 'rejected', error: error.message };
          else continue;
        }
        if (result) {
          atomicJson(receiptPath, result);
          rmSync(requestPath, { force: true });
        }
      }
    } finally { running = false; }
  }

  const tick = () => { void scan().catch(error => console.error('DSH MCP workspace synchronization:', error)); };
  ctx.effect(() => {
    const timer = setInterval(tick, 1_000);
    tick();
    return () => { stopped = true; clearInterval(timer); };
  });
}

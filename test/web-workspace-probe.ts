import { writeFileSync } from 'node:fs';

type WebEntryUrl = { label: string; url: string; open?: boolean };
type Context = {
  workspaceRegistry: { create(path: string, title: string): Promise<unknown> };
  workspaceController: { follow(signal: AbortSignal): AsyncIterable<unknown> };
  on(event: 'api-session/added', callback: (summary: { sessionId: string; blank: boolean }) => void): void;
  on(event: 'webserver/entry-url', callback: (baseUrl: string, entries: WebEntryUrl[]) => void): void;
  effect(callback: () => () => void): void;
};
export const inject = ['workspaceRegistry', 'workspaceController'];
export async function apply(ctx: Context, config: { path: string; output: string }) {
  const visible = new Set<string>();
  ctx.on('api-session/added', summary => { if (!summary.blank) visible.add(summary.sessionId); });
  // Mirrors the bridge plugin: whether this process published a tokenized entry URL. The raw token
  // stays out of the projection file; only the labels and its presence are recorded.
  const entryUrl: { labels: string[]; token: boolean } = { labels: [], token: false };
  ctx.on('webserver/entry-url', (_baseUrl, entries) => {
    queueMicrotask(() => {
      entryUrl.labels = entries.map(entry => entry.label);
      entryUrl.token = entries.some(entry => /[?&]token=/.test(entry.url));
    });
  });
  await ctx.workspaceRegistry.create(config.path, 'Existing Fixture Workspace');
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    const iterator = ctx.workspaceController.follow(AbortSignal.timeout(2_000))[Symbol.asyncIterator]();
    try { writeFileSync(config.output, JSON.stringify({ frame: (await iterator.next()).value, announced: [...visible], entry_url: entryUrl })); }
    finally { await iterator.return?.(); busy = false; }
  };
  ctx.effect(() => {
    const timer = setInterval(() => { void tick(); }, 250);
    return () => clearInterval(timer);
  });
}

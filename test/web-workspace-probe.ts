import { writeFileSync } from 'node:fs';

type Context = {
  workspaceRegistry: { create(path: string, title: string): Promise<unknown> };
  workspaceController: { follow(signal: AbortSignal): AsyncIterable<unknown> };
  on(event: 'api-session/added', callback: (summary: { sessionId: string; blank: boolean }) => void): void;
  effect(callback: () => () => void): void;
};
export const inject = ['workspaceRegistry', 'workspaceController'];
export async function apply(ctx: Context, config: { path: string; output: string }) {
  const visible = new Set<string>();
  ctx.on('api-session/added', summary => { if (!summary.blank) visible.add(summary.sessionId); });
  await ctx.workspaceRegistry.create(config.path, 'Existing Fixture Workspace');
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    const iterator = ctx.workspaceController.follow(AbortSignal.timeout(2_000))[Symbol.asyncIterator]();
    try { writeFileSync(config.output, JSON.stringify({ frame: (await iterator.next()).value, announced: [...visible] })); }
    finally { await iterator.return?.(); busy = false; }
  };
  ctx.effect(() => {
    const timer = setInterval(() => { void tick(); }, 250);
    return () => clearInterval(timer);
  });
}

import { resolve, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { GatewayClient } from './gateway/client.js';
import { AttachStore, isTerminalState } from './store/attach-store.js';
import { WakeStore, type Delivery } from './store/wake-store.js';
import { AttachTaskManager } from './task/attach-manager.js';
import { Desktop, receipt } from './codex-delivery.js';

export async function deliver(store: WakeStore, target: Pick<Desktop,'read'|'queue'|'queued'|'startQueued'>, d: Delivery, now = Date.now()) {
  const thread = await target.read(d.thread_id);
  const seen = receipt(thread,d);
  if (seen) {
    const done = seen.status === 'completed';
    const next = done ? 'handled' : seen.status === 'inProgress' ? 'accepted' : 'turn_failed';
    if ((d.phase !== next || !d.turn_id) && store.move(d,next,seen.id)) {
      console.error('Codex turn receipt',d.event_id,next,seen.id);
    }
    return;
  }
  if (!['idle','notLoaded'].includes(thread.status.type)) return;
  // CLI may warn and return 0 with an unread queue item. Retry starting that exact item.
  // Wait longer than the CLI deadline before recovering a send with unknown outcome.
  if (d.phase !== 'pending' && (d.turn_id || now - d.updated_at < 60000)) return;
  const queued = await target.queued(d);
  if (queued) {
    if (!store.move(d,'accepted')) return;
    await target.startQueued(d,queued);
    return;
  }
  // The item could have left the queue between the two reads.
  if (d.phase !== 'pending') {
    const fresh = await target.read(d.thread_id);
    if (receipt(fresh,d) || !['idle','notLoaded'].includes(fresh.status.type)) return;
  }
  const sentAt = Math.max(Date.now(), d.updated_at + 1);
  if (!store.move(d,'sending',undefined,sentAt)) return;
  const claimed = { ...d, phase: 'sending' as const, updated_at: sentAt };
  try {
    await target.queue(d);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES') store.move(claimed,'pending');
    throw Error('queue_unconfirmed');
  }
  store.move(claimed,'accepted');
}

export async function observe(store: AttachStore, box: WakeStore, gateway: GatewayClient,
    tasks: AttachTaskManager, id: string) {
  const run = store.getRun(id);
  if (!run) throw Error('missing run');
  if (!isTerminalState(run.state)) {
    const state = await gateway.state({sessionId:run.session_id});
    // Read ordered history for turn/end even if MCP is disconnected.
    if (!state.running || state.pendingInput.length || store.lastRun(run.session_id)?.run_id !== run.run_id) {
      await tasks.events(run.session_id,id,run.start_cursor);
    }
    const current = store.getRun(id)!;
    if (!isTerminalState(current.state)) {
      if (!state.pendingInput.length) {
        box.clearQuestions(id);
        return;
      }
      const page = await gateway.events({address:{kind:'session',sessionId:run.session_id},maxMessages:200});
      const request = page.records.findLast(e => {
        if (e.seq <= run.start_cursor) return false;
        const name = (e.data as {name?:string} | undefined)?.name;
        return /\/(question|approval|permission|request)(\/start)?$/.test(String(e.type)) ||
          (e.type === 'tool/call' && name === 'ask_user_question');
      });
      box.observe({...current,state:'awaiting_user'},request?.seq ?? state.cursor);
      return;
    }
  }
  box.observe(store.getRun(id)!);
}

export async function watch(configFile: string, cli: string, once = false) {
  const config = loadConfig(configFile);
  const url = config.codex_wake_url;
  if (!url || !config.gateway || config.mode !== 'attach' || !isAbsolute(cli)) {
    throw Error('watch requires attach mode, codex_wake_url and an absolute Codex CLI path');
  }
  const gateway = new GatewayClient({baseUrl:config.gateway.base_url,hostFile:config.gateway.host_file,tokenFile:config.gateway.token_file});
  const db = resolve(config.state_dir,'attach.sqlite');
  const store = new AttachStore(db);
  const box = new WakeStore(db);
  const target = new Desktop(url,cli);
  const abort = new AbortController();
  const outages = new Set<string>();
  const stop = () => abort.abort();
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  try {
    do {
      const ids = box.active();
      if (ids.length) {
        const tasks = new AttachTaskManager(config,gateway,store,true);
        try {
          for(const id of ids) {
            try {
              await observe(store,box,gateway,tasks,id);
              outages.delete(id);
            } catch {
              if (!outages.has(id)) console.error('DSH observation unavailable; retrying',id);
              outages.add(id);
            }
          }
        } finally { tasks.closeResources(); }
      }
      const seen = new Set<string>();
      for(const d of box.pending()){
        if(seen.has(d.thread_id)) continue;
        seen.add(d.thread_id);
        try {
          await deliver(box,target,d);
          outages.delete(d.event_id);
        }
        catch {
          if (!outages.has(d.event_id)) console.error('Codex delivery unresolved',d.event_id);
          outages.add(d.event_id);
        }
      }
      if(once || abort.signal.aborted) break;
      await delay(3000,undefined,{signal:abort.signal}).catch(()=>{});
    } while(!abort.signal.aborted);
  } finally {
    process.off('SIGTERM',stop);
    process.off('SIGINT',stop);
    box.close();
    store.close();
  }
}

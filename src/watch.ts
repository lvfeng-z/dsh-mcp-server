import { details, heartbeat, fault } from './reports.js';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { GatewayClient } from './gateway/client.js';
import { AttachStore, isTerminalState } from './store/attach-store.js';
import { WakeStore, type Delivery } from './store/wake-store.js';
import { AttachTaskManager } from './task/attach-manager.js';
import { Desktop, receipt, confirmedCancellation } from './codex-delivery.js';

export async function deliver(store: WakeStore, target: Pick<Desktop,'read'|'queued'|'startQueued'> & Partial<Pick<Desktop,'inspectEmpty'>> & {queue:(item:Delivery)=>Promise<string|void>}, d: Delivery, now = Date.now()) {
  try {
    const unsent=d.phase==='pending'||d.phase==='thread_unavailable';
    const replies=unsent&&d.kind==='cancelled'?store.cancellation(d):[];
    if(replies.some(r=>r.confirmed!=null)){
      store.move(d,'acknowledged');
      return;
    }
    const waiting=replies.some(r=>Number(r.expires)>now);
    const thread = await target.read(d.thread_id).catch(async error=>{
      if(!unsent||(error as Error)?.message!=='desktop_rpc:thread/read:-32600')throw error;
      // A disconnected blank thread can lose its rollout. Never assume an empty
      // history for a submission that might already have reached the desktop.
      try {
        const meta=await target.inspectEmpty?.(d.thread_id);
        if(meta?.status.type==='idle'&&!replies.length)return {...meta,turns:[]};
      }catch(e){
        if((e as Error)?.message!=='desktop_rpc:thread/read:-32600')throw e;
      }
      // Park even when the metadata lookup cannot recover the rollout.
      store.move(d,'thread_unavailable');
      return undefined;
    });
    if(!thread)return;
    if(replies.length){
      const turn=confirmedCancellation(thread,d,new Set(replies.map(r=>String(r.token))));
      if(turn){store.move(d,'acknowledged',turn);return;}
    }
    if(waiting)return;
    const seen = receipt(thread,d);
    if(seen){
      const phase=seen.status==='completed'?'handled':seen.status==='inProgress'?'accepted':'turn_failed';
      if(d.phase!==phase||!d.turn_id)store.move(d,phase,seen.id);
      return;
    }
    if(d.phase==='sending'&&now-d.updated_at<30000)return;
    if(unsent&&!['idle','notLoaded'].includes(thread.status.type))return;
    if(d.turn_id)return;
    const queued=await target.queued(d);
    if(queued){
      if(d.queue_id && d.queue_id!==queued)throw Error('duplicate_receipt');
      if(['idle','notLoaded'].includes(thread.status.type)&&store.move(d,'accepted')){
        await target.startQueued(d,queued);
      }else if(d.phase!=='accepted')store.move(d,'accepted');
      return;
    }
    if(!unsent){
      const fresh=await target.read(d.thread_id);
      if(!receipt(fresh,d)&&!d.turn_id&&d.phase!=='delivery_unknown')store.move(d,'delivery_unknown');
      return;
    }
    const stamp=Math.max(Date.now(),d.updated_at+1);
    if(!store.move(d,'sending',undefined,stamp))return;
    const claimed={...d,phase:'sending' as const,updated_at:stamp};
    try{
      const key=await target.queue(d);
      if(typeof key==='string')store.queuedId(claimed,key);
      store.move(claimed,'accepted');
    }catch{
      store.move(claimed,'delivery_unknown');
      throw Error('queue_unconfirmed');
    }
  }catch(e){
    if((e as Error).message==='duplicate_receipt')store.move(d,'duplicate_delivery');
    throw e;
  }
}

export async function observe(store: AttachStore, box: WakeStore, gateway: GatewayClient,
    tasks: AttachTaskManager, id: string) {
  const run = store.getRun(id);
  if (!run) throw Error('missing run');

  if (!isTerminalState(run.state)) {
    const state = await gateway.state({sessionId:run.session_id});
    // Use the same ordered task projection as MCP even if stdio is disconnected.
    await tasks.status(run.session_id,id);
    const current = store.getRun(id)!;
    if (!isTerminalState(current.state)) {
      if (!state.pendingInput.length) {
        box.clearQuestions(id);
        try{await tasks.checkIdle(id)}
        catch(err){
          if((err as Error).message==='unconsumed settlement'){
            fault(store.db,id,'unconsumed_settlement');
            return;
          }
          throw err;
        }
        if(!details(store.db,id).unassigned)store.db.prepare('UPDATE progress SET fault_since=NULL,fault_key=NULL WHERE run_id=?').run(id);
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

export async function watch(configFile: string, once = false) {
  const config = loadConfig(configFile);
  const url = config.codex_wake_url;
  if (!url || !config.gateway || config.mode !== 'attach') {
    throw Error('watch requires attach mode, codex_wake_url');
  }
  const gateway = new GatewayClient({baseUrl:config.gateway.base_url,hostFile:config.gateway.host_file,tokenFile:config.gateway.token_file});
  const db = resolve(config.state_dir,'attach.sqlite');
  const store = new AttachStore(db);
  const box = new WakeStore(db);
  const target = new Desktop(url);
  const abort = new AbortController();
  const outages = new Set<string>();
  const stop = () => abort.abort();
  const timer=setInterval(()=>heartbeat(store.db,'watch'),5000);
  timer.unref();
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  try {
    do {
      heartbeat(store.db,'watch');
      const ids = box.active();
      if (ids.length) {
        const tasks = new AttachTaskManager(config,gateway,store,true);
        try {
          for(const id of ids) {
            try {
              await observe(store,box,gateway,tasks,id);
              outages.delete(id);
            } catch {
              fault(store.db,id,'observation_unavailable');
              if (!outages.has(id)) console.error('DSH observation unavailable; retrying',id);
              outages.add(id);
            }
          }
        } finally { tasks.closeResources(); }
      }
      const seen = new Set<string>();
      for(const d of box.pending()){
        if(d.phase==='delivery_unknown'&&!box.due(d))continue;
        if(seen.has(d.thread_id)) continue;
        if(d.phase!=='delivery_unknown'&&d.phase!=='thread_unavailable')seen.add(d.thread_id);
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
    clearInterval(timer);
    box.close();
    store.close();
  }
}

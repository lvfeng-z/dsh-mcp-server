import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AttachStore, isTerminalState, type AttachRunRecord } from './store/attach-store.js';
import type { SessionHistoryRecord, GatewayClient, SessionState } from './gateway/client.js';

const key = z.string().regex(/^[\w.-]{1,128}$/);
const identity = {run_id:key,report_id:key};
const report = z.object({...identity,kind:z.enum(['final','handoff']),summary:z.string().trim().min(1).max(16000),
  evidence:z.string().max(6000).optional(),remaining:z.string().max(4000).optional(),outcome:z.string().max(150).optional()}).strict();
const waiting = z.object({...identity,source:z.enum(['callback','rpc','schedule']),external_id:key,
  condition:z.string().min(1).max(2000),review_at:z.string().datetime().optional()}).strict();
type Input = z.infer<typeof report> | z.infer<typeof waiting>;
type Verified = {report:string;kind:string;seq:number;payload:string};
const sha = (s:string)=>createHash('sha256').update(s).digest('hex');
export function instructions(id:string, message:string) {
  return message+'\n\n[DSH delegation '+id+'] Only the root agent may report. Use mcp__dsh__report with run_id='+id+
    ', stable report_id, kind final, summary, evidence, remaining and outcome when ready for acceptance. Use kind handoff for a Codex decision. Register external triggers with mcp__dsh__register_wait before waiting. After timeout check mcp__dsh__report_status and retry the identical report up to twice. Never delegate reporting.';
}

export function reportServer(store:AttachStore) {
  const server=new McpServer({name:'dsh-reports',version:'2.0.0'});
  const reply=(value:object)=>({content:[{type:'text' as const,text:JSON.stringify(value)}]});
  server.registerTool('report',{description:'Stage a root report. Verification follows the tool result.',inputSchema:report.shape},
    args=>reply(stage(store,report.parse(args))));
  server.registerTool('register_wait',{description:'Register a return to this session',inputSchema:waiting.shape},
    args=>reply(stage(store,waiting.parse(args))));
  server.registerTool('report_status',{description:'Check report confirmation',inputSchema:identity},
    ({run_id,report_id})=>{
      const found=store.db.prepare('SELECT kind FROM verified WHERE run_id=? AND report=?').get(run_id,report_id);
      const run=store.getRun(run_id);
      return reply({status:found?'verified':'unverified',closed:run?.end_cursor!==undefined,delivery:details(store.db,run_id).delivery_state});
    });
  return server;
}

export function stage(store:AttachStore,input:Input) {
  const data='kind' in input?report.parse(input):waiting.parse(input);
  const receipt=randomUUID();
  const tool='kind' in data?'mcp__dsh__report':'mcp__dsh__register_wait';
  const result=store.db.prepare(`INSERT INTO attempts SELECT ?,run_id,?,?,?,? FROM runs
    WHERE run_id=? AND end_cursor IS NULL`).run(receipt,data.report_id,tool,JSON.stringify(data),Date.now(),data.run_id);
  if(!result.changes) throw Error('run closed or missing');
  return {status:'pending_verification',receipt};
}

export function notify(db:DatabaseSync,id:string,key:string,kind:string) {
  db.prepare(`INSERT OR IGNORE INTO wake_outbox(event_id,run_id,kind,created_at,updated_at,client_id)
    SELECT ?,run_id,?,?,?,? FROM wake_routes WHERE run_id=? AND done=0`)
    .run(id+':'+key,kind,Date.now(),Date.now(),randomUUID(),id);
}

export function complete(db:DatabaseSync,run:AttachRunRecord) {
  const id=run.run_id;
  if(!isTerminalState(run.state))return;
  db.prepare("UPDATE wake_outbox SET phase='obsolete' WHERE run_id=? AND phase IN ('pending','thread_unavailable') AND kind<>'handoff'").run(id);
  // Every terminal state wakes the origin thread; the require_terminal trigger
  // refuses the insert unless runs already holds the durable evidence.
  notify(db,id,'end',run.state);
  db.prepare('UPDATE wake_routes SET done=1 WHERE run_id=?').run(id);
}

function parse(raw:unknown) {
  try {return typeof raw==='string'?JSON.parse(raw):raw} catch {return undefined}
}
type RootCall = {callId:string;name:string;arguments:unknown};
type RootResult = {toolCallId:string;isError:boolean;content?:Array<{text?:string}>};

function isRootCall(raw: unknown): raw is RootCall {
  if(!raw||typeof raw!=='object')return false;
  const call=raw as RootCall;
  return typeof call.callId==='string'&&['mcp__dsh__report','mcp__dsh__register_wait'].includes(call.name);
}
export function verify(db:DatabaseSync,id:string,call:RootCall,result:RootResult,seq:number) {
  if(typeof call?.callId!=='string'||!call.callId|| call.callId!==result?.toolCallId || result.isError!==false)return;
  const acknowledgement=parse(result.content?.[0]?.text);
  if(acknowledgement?.status!=='pending_verification')return;
  const receipt=acknowledgement.receipt;
  if(typeof receipt!=='string')return;
  const row=db.prepare('SELECT * FROM attempts WHERE run_id=? AND receipt=? AND tool=?').get(id,receipt,call.name);
  if(!row)return;
  const data=JSON.parse(String(row.payload));
  const parsed=(data.kind?report:waiting).safeParse(parse(call.arguments));
  if(!parsed.success||!isDeepStrictEqual(parsed.data,data))return;
  const prior=db.prepare('SELECT payload FROM verified WHERE run_id=? AND report=?').get(id,data.report_id);
  if(prior)return isDeepStrictEqual(JSON.parse(String(prior.payload)),data)?undefined:'conflict';
  if(db.prepare("SELECT 1 FROM verified WHERE run_id=? AND kind='final'").get(id))return 'conflict';
  db.prepare('INSERT INTO verified VALUES(?,?,?,?,?,?,?)').run(id,data.report_id,receipt,call.callId,seq,data.kind??'wait',row.payload);
  if(data.kind==='handoff')notify(db,id,'handoff:'+data.report_id,'handoff');
}

export function details(db:DatabaseSync,id:string) {
  const row=db.prepare('SELECT details,fault_key FROM progress WHERE run_id=?').get(id);
  const delivery=db.prepare('SELECT event_id,phase,turn_id,queue_id,updated_at FROM wake_outbox WHERE run_id=? ORDER BY rowid DESC LIMIT 20').all(id);
  const pending=db.prepare("SELECT phase FROM wake_outbox WHERE run_id=? AND phase IN ('delivery_unknown','duplicate_delivery') LIMIT 1").get(id);
  return {report_state:'unreported',review_state:'idle',...JSON.parse(String(row?.details??'{}')),
    tracking_fault:row?.fault_key,delivery_state:pending?.phase??delivery[0]?.phase??'none',deliveries:delivery};
}

export function fault(db:DatabaseSync,id:string,reason:string) {
  const now=Date.now();
  db.prepare(`INSERT INTO progress VALUES(?,0,'{}',?,?) ON CONFLICT(run_id) DO UPDATE SET
    fault_since=coalesce(fault_since,excluded.fault_since),fault_key=excluded.fault_key`).run(id,now,reason);
  const first=Number(db.prepare('SELECT fault_since FROM progress WHERE run_id=?').get(id)?.fault_since);
  if(now-first>=60000)notify(db,id,'tracking:'+first,'tracking_unknown');
}

export function project(store:AttachStore,run:AttachRunRecord,records:readonly SessionHistoryRecord[],end:(event:SessionHistoryRecord)=>string|undefined) {
  const db=store.db,id=run.run_id;
  const calls=new Map<string,RootCall>();
  const known=db.prepare('SELECT request_id FROM requests WHERE run_id=?').get(id)?.request_id;
  const inputs=new Map(db.prepare('SELECT * FROM prompts WHERE run_id=?').all(id).map(row=>[String(row.request),row]));

  let last=run.start_cursor,turn=last,ended=0,unknown=0,resumed=0,review=0,activity=0;
  let retry=false,conflict=false,missing=false;

  for(const e of records){
    if(e.seq<=run.start_cursor)continue;
    if(e.seq!==last+1)throw Error('history_gap');
    last=e.seq;
    const d=(e.data??{}) as any;
    if(e.type==='turn/start'){turn=e.seq;calls.clear();}
    if(e.type==='turn/end'){ended=e.seq;missing ||= calls.size>0;calls.clear();}
    if(e.type==='tool/call'&&d.name==='send_message')activity=e.seq;
    if(e.type==='subagent/catalog'||e.type==='agent/inbox/spliced'&&d.inserted?.some((x:any)=>x.source?.kind==='subagent-settled'))activity=e.seq;
    if(e.type==='tool/call' && isRootCall(d))calls.set(d.callId,d);
    if(e.type==='tool/result'&&calls.has(d.message?.toolCallId)){
      const call=calls.get(d.message.toolCallId)!;
      calls.delete(d.message.toolCallId);
      if(unknown>resumed){conflict=true;continue;}
      if(verify(db,id,call,d.message,e.seq)==='conflict')conflict=true;
      retry=!!d.message.isError||!db.prepare('SELECT 1 FROM verified WHERE run_id=? AND report=?').get(id,String(parse(call.arguments)?.report_id??''));
      missing=false;
    }
    if(e.type==='user/message'){
      const source=d.source;
      const req=typeof source?.rpcId==='string'?inputs.get(source.rpcId):undefined;
      const wait=db.prepare('SELECT * FROM verified WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT 1').get(id,e.seq);
      const binding=wait?.kind==='wait'?JSON.parse(String(wait.payload)):undefined;
      if(req && e.seq>Number(req.base)){
        if(req.phase!=='consumed')db.prepare("UPDATE prompts SET phase='consumed' WHERE request=?").run(req.request);
        if(req.reason==='review')review=e.seq;
        else if(req.reason!=='initial')resumed=e.seq;
      }else if(source?.kind==='user'&&(!known||source.rpcId!==known)){
        if(binding?.source==='rpc'&&binding.external_id===source.rpcId&&Number(wait?.seq)>resumed)resumed=e.seq;
        else unknown=e.seq;
      }else if(source?.kind==='schedule'){
        const list=parse(d.content?.[0]?.text?.match(/^reminders_json: (.+)$/m)?.[1]);
        if(Array.isArray(list)&&list.length&&Number(wait?.seq)>resumed&&binding?.source==='schedule'&&list.every(item=>item?.schedule_id===binding.external_id)){
          resumed=e.seq;
        }else unknown=e.seq;
      }
    }
  }
  const proofs=db.prepare('SELECT * FROM verified WHERE run_id=? ORDER BY seq').all(id) as unknown as Verified[];
  const final=proofs.find(p=>p.kind==='final');
  const latest=proofs.at(-1);
  const payload=latest&&JSON.parse(latest.payload);
  const due=latest?.kind==='wait'&&payload.review_at&&Date.parse(payload.review_at)<=Date.now();
  const waiting=latest&&latest.seq>resumed&&!due;
  const cycle=Math.max(activity,resumed,unknown,latest?.seq??0);
  const self=[...inputs.values()].find(x=>x.reason==='review'&&Number(x.base)>=cycle);
  const unresolved=review>cycle&&ended>review;
  const sent=db.prepare("SELECT request,phase,stamp FROM prompts WHERE run_id=? AND phase<>'consumed' ORDER BY stamp DESC LIMIT 1").get(id);
  const summary={
    continuation:sent,
    final_cursor:final?.seq,
    report_state:final?'verified':conflict?'conflict':retry||missing?'retry_required':calls.size?'pending':
      waiting&&latest?.kind==='handoff'?'handoff':'unreported',
    review_state:unresolved?'review_unresolved':self?.phase??'idle',
    waiting_external:waiting&&latest?.kind==='wait'?payload:undefined,
    unassigned:unknown>resumed?unknown:undefined,
    handoff:waiting&&latest?.kind==='handoff'?payload:undefined, outcome:final?JSON.parse(final.payload):undefined,observed_cursor:last,turn_start:turn,last_end:ended,review_due:due,
    sampled_at:Date.now()
  };
  db.prepare(`INSERT INTO progress(run_id,seq,details) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE
    SET seq=excluded.seq, details=excluded.details WHERE progress.seq<=excluded.seq`).run(id,last,JSON.stringify(summary));
  if(unknown>resumed)fault(db,id,'unassigned_input');
  if(resumed)db.prepare("UPDATE wake_outbox SET phase='obsolete' WHERE run_id=? AND phase IN ('pending','thread_unavailable') AND kind IN ('review_unresolved','tracking_unknown')").run(id);
  // A handoff reminder expires only when a newer handoff supersedes it;
  // continuations never retire an undelivered notice by themselves.
  db.prepare(`UPDATE wake_outbox SET phase='obsolete' WHERE run_id=? AND kind='handoff' AND phase IN ('pending','thread_unavailable')
    AND event_id<>COALESCE((SELECT ?||':handoff:'||report FROM verified WHERE run_id=? AND kind='handoff' ORDER BY seq DESC LIMIT 1),'')`)
    .run(id,id,id);
  if(unresolved&&!run.end_cursor&&!final&&!waiting)notify(db,id,'review:'+review,'review_unresolved');
  if(!final||run.state==='cancelling'||run.state==='cancelled')return;
  const boundary=records.find(x=>x.seq>final.seq&&(x.type==='turn/start'||x.type==='turn/end'));
  if(boundary?.type==='turn/end'&&end(boundary)==='completed'&&(!run.end_cursor||boundary.seq<=run.end_cursor)){
    run.state='completed';
    run.end_cursor=boundary.seq;
    run.finish_reason='completed';
    run.result=JSON.parse(final.payload).summary;
    run.error=undefined;
  }
}

export function heartbeat(db:DatabaseSync,name:string) {
  db.prepare('INSERT OR REPLACE INTO services VALUES(?,?)').run(name,Date.now());
}
export function requireServices(store:AttachStore){
  if(store.db.prepare('SELECT name FROM services WHERE stamp>?').all(Date.now()-30000).length!==2)
    throw Error('Active watcher and dsh report server required');
}

export async function resumeRun(store:AttachStore,client:GatewayClient,run:AttachRunRecord,request:string,body:string,
  reason:string,base:number) {
  if(!body.trim()||/^\s*\//.test(body))throw Error('empty or command continuation');
  const db=store.db;
  const claim=store.transaction(()=>{
    const current=store.getRun(run.run_id);
    if(!current||isTerminalState(current.state)||current.state==='cancelling')throw Error('closed run');
    const old=db.prepare('SELECT * FROM prompts WHERE request=?').get(request);
    if(!old&&reason!=='initial'&&reason!=='review'&&Number(details(db,run.run_id).observed_cursor??run.start_cursor)!==base)throw Error('stale continuation');
    if(!old&&reason!=='initial'&&db.prepare("SELECT 1 FROM prompts WHERE run_id=? AND phase IN ('sending','queued') AND reason<>'initial'").get(run.run_id))
      throw Error('another continuation pending');
    if(!old&&reason!=='initial'&&db.prepare("SELECT 1 FROM verified WHERE run_id=? AND kind='final'").get(run.run_id))throw Error('final already verified');
    if(!old && reason.startsWith('callback:')&&db.prepare("SELECT 1 FROM prompts WHERE run_id=? AND reason=? AND phase<>'consumed'").get(run.run_id,reason))throw Error('callback already claimed');
    if(!old && reason==='review'){
      const p=details(db,run.run_id);
      if(p.observed_cursor!==base||p.review_state!=='idle'||p.waiting_external||p.report_state==='handoff')return false;
    }
    if(old){
      if(old.run_id!==run.run_id||old.body!==body||old.reason!==reason)throw Error('request_conflict');
      if(old.phase!=='sending'||Date.now()-Number(old.stamp)<15000)return false;
      db.prepare('UPDATE prompts SET stamp=? WHERE request=?').run(Date.now(),request);
    }else{
      if(reason.startsWith('callback:')){
        const external=details(db,run.run_id).waiting_external;
        if(!external||'callback:'+external.external_id!==reason)throw Error('expired callback');
        db.prepare("INSERT INTO wait_claims VALUES(?,?,?,?)").run(run.run_id,external.report_id,request,base);
      }
      db.prepare("INSERT INTO prompts VALUES(?,?,?,?,?,'sending',?)").run(request,run.run_id,reason,body,base,Date.now());
    }
    return true;
  });
  if(claim){
    await client.prompt({requestId:request,sessionId:run.session_id,mode:'queue',content:[{type:'text',text:body}]});
    db.prepare("UPDATE prompts SET phase='queued' WHERE request=? AND phase='sending'").run(request);
  }
  return {run_id:run.run_id,session_id:run.session_id,request_id:request};
}

function idleAfterVerification(state: SessionState, p: Record<string,unknown>) {
  return !state.running&&!state.pendingInput.length&&Number(p.last_end)<Number(p.turn_start);
}

export async function review(store:AttachStore,client:GatewayClient,run:AttachRunRecord,state:SessionState,
  tracking:{parent_turn:string;unsettled_children:string[];pending_settlements:string[]},cursor:number) {
  const db=store.db,id=run.run_id;
  const p=details(db,id);
  if(isTerminalState(run.state)||run.state==='cancelling')return;
  if(p.report_state==='verified'){
    if(idleAfterVerification(state,p))throw Error('missing report boundary');
    return;
  }
  const retry=db.prepare("SELECT * FROM prompts WHERE run_id=? AND phase='sending' AND stamp<?").get(id,Date.now()-15000);
  if(retry){
    await resumeRun(store,client,run,String(retry.request),String(retry.body),String(retry.reason),Number(retry.base));
    return;
  }
  const idle=(s:SessionState)=>!s.running&&s.queue?.length===0&&!s.pendingInput.length;
  const queued=db.prepare("SELECT request,stamp FROM prompts WHERE run_id=? AND phase='queued'").get(id);
  if(queued){
    if(Date.now()-Number(queued.stamp)>60000&&idle(state))throw Error('undelivered continuation');
    return;
  }
  if(tracking.unsettled_children.length){
    for (const sessionId of tracking.unsettled_children) {
      const child=await client.state({sessionId});
      if(child.running || child.pendingInput.length || child.queue?.length) continue;
      // Read with the durable parent address. An idle sample alone cannot retire a child.
      const history=await client.events({address:{kind:'subagent',parentSessionId:run.session_id,childSessionId:sessionId,mode:'unknown'},maxMessages:20});
      const last=history.records.findLast(item=>item.type==='turn/start'||item.type==='turn/end');
      throw Error(last?.type==='turn/end'?'missing settlement':'unknown child activation');
    }
    return;
  }
  if(tracking.pending_settlements.length&&idle(state))throw Error('unconsumed settlement');
  if(state.queue===null&&!state.running)throw Error('unobservable queue');
  if(p.review_state==='queued'&&Date.now()-Number(db.prepare("SELECT max(stamp) AS stamp FROM prompts WHERE run_id=? AND reason='review'").get(id)?.stamp)>60000)throw Error('review not consumed');
  if(!idle(state)||tracking.pending_settlements.length||tracking.parent_turn!=='idle'||p.waiting_external||
    p.unassigned||p.report_state==='handoff'||p.review_state!=='idle'||cursor!==state.cursor)return;
  const fresh=await client.state({sessionId:run.session_id});
  if(!idle(fresh)||fresh.cursor!==cursor)return;
  await resumeRun(store,client,run,'review-'+sha(id+':'+cursor), 'System review for '+id+
    ': process new inputs first. Continue unfinished work, register a wait, request handoff, or submit final with the report tool. Retry unverified reports with their original IDs. Ignore if already resolved.', 'review',cursor);
}

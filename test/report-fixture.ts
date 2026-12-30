import { heartbeat, stage } from '../src/reports.js';
import type {AttachStore} from '../src/store/attach-store.js';
import type {GatewayFixture} from './gateway-fixture.js';
export function bind(store:AttachStore,fixture:GatewayFixture) {
  heartbeat(store.db,'reports');
  heartbeat(store.db,'watch');
  fixture.rootReport=(sid,summary,append)=>proof(store,store.lastRun(sid)!.run_id,summary,append);
}
export function proof(store:AttachStore,run_id:string,summary:string,append:(name:string,data:unknown)=>void) {
  const args={run_id,report_id:'acceptance',kind:'final' as const,summary};
  const response=stage(store,args);
  const callId=response.receipt;
  append('tool/call',{name:'mcp__dsh__report',callId,arguments:JSON.stringify(args)});
  append('tool/result',{message:{toolCallId:callId,isError:false,content:[{type:'text',text:JSON.stringify(response)}]}});
}

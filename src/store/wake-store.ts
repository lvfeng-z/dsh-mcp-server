import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isTerminalState, type AttachRunRecord } from './attach-store.js';

export interface Delivery {
  event_id: string;
  thread_id: string;
  run_id: string;
  session_id: string;
  kind: string;
  phase: 'thread_unavailable' | 'pending' | 'sending' | 'accepted' | 'delivery_unknown';
  client_id?: string;
  queue_id?: string;
  attempts?: number;
  turn_id: string | null;
  updated_at: number;
}

// Keep the route and outbox in attach.sqlite. Never route a historic, unbound run.
export class WakeStore {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file, { timeout: 5000 });
    if(this.db.prepare('PRAGMA user_version').get()?.user_version!==2){this.db.close();throw Error('Explicit schema required')}
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  }
  close() { this.db.close(); }

  active() {
    return this.db.prepare('SELECT run_id FROM runs WHERE end_cursor IS NULL ORDER BY rowid').all().map(r => String(r.run_id));
  }

  observe(run: AttachRunRecord, questionSeq?: number) {
    const final = isTerminalState(run.state);
    if (!final && run.state !== 'awaiting_user') return;
    const kind = final ? run.state : 'awaiting_user';
    const stamp = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (final) {
        const saved=this.db.prepare('SELECT state,end_cursor FROM runs WHERE run_id=?').get(run.run_id);
        if(saved?.state!==kind||saved.end_cursor==null)throw Error('missing durable terminal');
        this.clearQuestions(run.run_id);
      }
      const key = run.run_id + ':' + (final ? 'end' : 'ask:' + (questionSeq ?? run.start_cursor));
      if (!final) {
        // A new question can replace a resolved question between observations.
        this.db.prepare("UPDATE wake_outbox SET phase='obsolete',updated_at=? WHERE run_id=? AND event_id<>? AND kind='awaiting_user' AND phase IN ('pending','thread_unavailable')")
          .run(stamp,run.run_id,key);
      }
      // Sourced from wake_routes so an unbound run (no Codex origin) inserts
      // nothing instead of violating the foreign key; done=1 routes are done.
      this.db.prepare(`INSERT OR IGNORE INTO wake_outbox(event_id,run_id,kind,created_at,updated_at)
        SELECT ?,run_id,?,?,? FROM wake_routes WHERE run_id=? AND done=0`)
        .run(key,kind,stamp,stamp,run.run_id);
      if(kind==='cancelled')this.db.prepare(`UPDATE wake_outbox SET phase='acknowledged'
        WHERE event_id=? AND phase='pending' AND EXISTS
        (SELECT 1 FROM cancel_receipts WHERE run_id=? AND confirmed IS NOT NULL)`).run(key,run.run_id);
      if (final) this.db.prepare('UPDATE wake_routes SET done=1 WHERE run_id=?').run(run.run_id);
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  clearQuestions(runId: string) {
    this.db.prepare("UPDATE wake_outbox SET phase='obsolete',updated_at=? WHERE run_id=? AND kind='awaiting_user' AND phase IN ('pending','thread_unavailable')")
      .run(Date.now(),runId);
  }

  cancellation(d: Delivery) {
    return this.db.prepare('SELECT token,expires,confirmed FROM cancel_receipts WHERE run_id=?').all(d.run_id);
  }

  pending(): Delivery[] {
    for(const row of this.db.prepare('SELECT event_id FROM wake_outbox WHERE client_id IS NULL').all())
      this.db.prepare('UPDATE wake_outbox SET client_id=? WHERE event_id=? AND client_id IS NULL').run(randomUUID(),row.event_id);
    return this.db.prepare(`SELECT o.*,r.thread_id,t.session_id FROM wake_outbox o
      JOIN wake_routes r USING(run_id) JOIN runs t USING(run_id)
      WHERE (o.phase IN ('pending','sending','accepted','delivery_unknown')
        OR (o.phase='thread_unavailable' AND o.updated_at<=?)) ORDER BY o.created_at,o.rowid`).all(Date.now()-30000) as unknown as Delivery[];
  }

  due(event:Delivery) {
    const now=Date.now();
    const seconds=[1,2,5,10,30,60][Math.min(event.attempts??0,5)];
    const claimed=this.db.prepare("UPDATE wake_outbox SET attempts=attempts+1,updated_at=? WHERE event_id=? AND phase='delivery_unknown' AND updated_at=? AND updated_at<=?")
      .run(now,event.event_id,event.updated_at,now-seconds*1000).changes===1;
    if(claimed)event.updated_at=now;
    return claimed;
  }

  queuedId(event:Delivery,id:string) {
    this.db.prepare("UPDATE wake_outbox SET queue_id=? WHERE event_id=? AND phase='sending' AND updated_at=?")
      .run(id,event.event_id,event.updated_at);
  }

  move(event: Delivery, phase: string, turnId?: string, stamp = Math.max(Date.now(),event.updated_at + 1)): boolean {
    // Compare-and-set before any outbound write, also across concurrent watchers.
    return this.db.prepare("UPDATE wake_outbox SET phase=?,attempts=CASE WHEN ?='sending' THEN 0 ELSE attempts END,turn_id=COALESCE(?,turn_id),updated_at=? WHERE event_id=? AND phase=? AND updated_at=?")
      .run(phase,phase,turnId ?? null,stamp,event.event_id,event.phase,event.updated_at).changes === 1;
  }
}

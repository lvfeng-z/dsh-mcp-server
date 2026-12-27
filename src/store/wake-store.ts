import { DatabaseSync } from 'node:sqlite';
import { isTerminalState, type AttachRunRecord } from './attach-store.js';

export interface Delivery {
  event_id: string;
  thread_id: string;
  run_id: string;
  session_id: string;
  kind: string;
  phase: 'pending' | 'sending' | 'accepted';
  turn_id: string | null;
  updated_at: number;
}

// Keep the route and outbox in attach.sqlite. Never route a historic, unbound run.
export class WakeStore {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file, { timeout: 5000 });
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  }
  close() { this.db.close(); }

  active() {
    return this.db.prepare('SELECT run_id FROM wake_routes WHERE done=0 ORDER BY rowid').all().map(r => String(r.run_id));
  }

  observe(run: AttachRunRecord, questionSeq?: number) {
    const final = isTerminalState(run.state);
    if (!final && run.state !== 'awaiting_user') return;
    const kind = final ? run.state : 'awaiting_user';
    const stamp = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (final) {
        this.clearQuestions(run.run_id);
        this.db.prepare('UPDATE wake_routes SET done=1 WHERE run_id=?').run(run.run_id);
      }
      const key = run.run_id + ':' + (final ? 'end' : 'ask:' + (questionSeq ?? run.start_cursor));
      if (!final) {
        // A new question can replace a resolved question between observations.
        this.db.prepare("UPDATE wake_outbox SET phase='obsolete',updated_at=? WHERE run_id=? AND event_id<>? AND kind='awaiting_user' AND phase='pending'")
          .run(stamp,run.run_id,key);
      }
      this.db.prepare('INSERT OR IGNORE INTO wake_outbox(event_id,run_id,kind,created_at,updated_at) VALUES(?,?,?,?,?)')
        .run(key,run.run_id,kind,stamp,stamp);
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  clearQuestions(runId: string) {
    this.db.prepare("UPDATE wake_outbox SET phase='obsolete',updated_at=? WHERE run_id=? AND kind='awaiting_user' AND phase='pending'")
      .run(Date.now(),runId);
  }

  pending(): Delivery[] {
    return this.db.prepare(`SELECT o.*,r.thread_id,t.session_id FROM wake_outbox o
      JOIN wake_routes r USING(run_id) JOIN runs t USING(run_id)
      WHERE o.phase IN ('pending','sending','accepted') ORDER BY o.created_at,o.rowid`).all() as unknown as Delivery[];
  }

  move(event: Delivery, phase: string, turnId?: string, stamp = Math.max(Date.now(),event.updated_at + 1)): boolean {
    // Compare-and-set before any outbound write, also across concurrent watchers.
    return this.db.prepare('UPDATE wake_outbox SET phase=?,turn_id=COALESCE(?,turn_id),updated_at=? WHERE event_id=? AND phase=? AND updated_at=?')
      .run(phase,turnId ?? null,stamp,event.event_id,event.phase,event.updated_at).changes === 1;
  }
}

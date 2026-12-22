import { DatabaseSync } from 'node:sqlite';
import type { ExecutionProfile } from '../config.js';

export type RunState = 'queued' | 'starting' | 'running' | 'awaiting_user' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type SubmissionState = 'not_submitted' | 'unconfirmed' | 'admitted';
export type SessionRecord = { id: string; workspace: string; profileName: string; profile: ExecutionProfile; established: boolean };
export type RunRecord = { id: string; session_id: string; state: RunState; submission_state: SubmissionState; message_id?: string; input_digest?: string; started_at: string; updated_at: string; finish_reason?: string; result?: string; error?: string; node_version: string; dsh_version: string };
export type RequestRecord = { request_id: string; signature: string; run_id: string };
export type TaskEvent = { cursor: number; run_id: string; at: string; type: string; data: unknown };
export type InteractionRecord = { id: string; session_id: string; run_id: string; kind: 'question' | 'approval'; details: unknown; expires_at: string };
type EventInput = Omit<TaskEvent, 'cursor' | 'run_id' | 'at'>;
type Retention = { max_events_per_session: number; event_retention_days: number };

const sensitive = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret|cookie|credentials)$/i;
function encoded(value: unknown): string {
  const json = JSON.stringify(value, (key, item) => sensitive.test(key) ? '[redacted]' : item) ?? 'null';
  if (json.length <= 24_000) return json;
  return JSON.stringify({ truncated: true, preview: json.slice(0, 24_000) });
}

const nullable = (value: string | undefined) => value ?? null;

export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(path: string, dshHome: string, private readonly retention: Retention) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version !== 0 && version !== 1 && version !== 2) throw new Error(`Unsupported task database schema: ${version}`);
      this.transaction(() => {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, workspace TEXT NOT NULL, profile_name TEXT NOT NULL,
          profile TEXT NOT NULL, established INTEGER NOT NULL, pruned_cursor INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
          state TEXT NOT NULL, submission_state TEXT NOT NULL, message_id TEXT,
          started_at TEXT NOT NULL, updated_at TEXT NOT NULL, finish_reason TEXT,
          result TEXT, error TEXT, node_version TEXT NOT NULL, dsh_version TEXT NOT NULL, input_digest TEXT
        );
        CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id, started_at);
        CREATE TABLE IF NOT EXISTS events (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
          run_id TEXT NOT NULL REFERENCES runs(id), at TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_session_cursor ON events(session_id, cursor);
        CREATE INDEX IF NOT EXISTS events_run_cursor ON events(run_id, cursor);
        CREATE INDEX IF NOT EXISTS events_session_time ON events(session_id, at);
        CREATE TABLE IF NOT EXISTS requests (
          request_id TEXT PRIMARY KEY, signature TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id)
        );
        CREATE TABLE IF NOT EXISTS interactions (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL, details TEXT NOT NULL, expires_at TEXT NOT NULL,
          state TEXT NOT NULL, resolved_at TEXT, resolution TEXT
        );
        `);
        if (!this.db.prepare('PRAGMA table_info(runs)').all().some(column => column.name === 'input_digest')) this.db.exec('ALTER TABLE runs ADD COLUMN input_digest TEXT');
        this.db.exec('PRAGMA user_version=2');
      });
      this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?, ?)').run('dsh_home', dshHome);
      const home = this.db.prepare('SELECT value FROM metadata WHERE key=?').get('dsh_home')?.value;
      if (home !== dshHome) throw new Error('Task database belongs to a different DSH_HOME; select a separate state_dir');
      this.transaction(() => {
        for (const row of this.db.prepare('SELECT id FROM sessions').all()) this.prune(String(row.id));
      });
    } catch (error) { this.db.close(); throw error; }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  loadSessions(): SessionRecord[] {
    return this.db.prepare('SELECT id, workspace, profile_name, profile, established FROM sessions ORDER BY rowid').all().map(row => ({
      id: String(row.id), workspace: String(row.workspace), profileName: String(row.profile_name), profile: JSON.parse(String(row.profile)) as ExecutionProfile, established: Boolean(row.established),
    }));
  }

  loadRuns(): RunRecord[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY rowid').all().map(row => ({
      id: String(row.id), session_id: String(row.session_id), state: row.state as RunState, submission_state: row.submission_state as SubmissionState,
      message_id: row.message_id == null ? undefined : String(row.message_id), started_at: String(row.started_at), updated_at: String(row.updated_at),
      finish_reason: row.finish_reason == null ? undefined : String(row.finish_reason), result: row.result == null ? undefined : String(row.result),
      error: row.error == null ? undefined : String(row.error), node_version: String(row.node_version), dsh_version: String(row.dsh_version),
      input_digest: row.input_digest == null ? undefined : String(row.input_digest),
    }));
  }

  loadRequests(): RequestRecord[] {
    return this.db.prepare('SELECT request_id, signature, run_id FROM requests').all().map(row => ({ request_id: String(row.request_id), signature: String(row.signature), run_id: String(row.run_id) }));
  }

  /** Accept a task, its idempotency key, and the initial event atomically. */
  enqueue(session: SessionRecord, run: RunRecord, request?: RequestRecord) {
    const inputDigest = run.input_digest;
    if (!inputDigest) throw new Error('Task input digest is required before enqueue');
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO sessions (id,workspace,profile_name,profile,established) VALUES (?,?,?,?,?)').run(session.id, session.workspace, session.profileName, JSON.stringify(session.profile), Number(session.established));
      this.db.prepare('INSERT INTO runs(id,session_id,state,submission_state,message_id,started_at,updated_at,finish_reason,result,error,node_version,dsh_version,input_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(run.id, run.session_id, run.state, run.submission_state, nullable(run.message_id), run.started_at, run.updated_at, nullable(run.finish_reason), nullable(run.result), nullable(run.error), run.node_version, run.dsh_version, inputDigest);
      if (request) this.db.prepare('INSERT INTO requests VALUES (?,?,?)').run(request.request_id, request.signature, request.run_id);
      this.insertEvent(run, { type: 'run.state', data: { state: run.state, submission_state: run.submission_state } });
      this.prune(run.session_id);
    });
  }

  established(sessionId: string) { this.db.prepare('UPDATE sessions SET established=1 WHERE id=?').run(sessionId); }

  private updateRun(run: RunRecord) {
    this.db.prepare('UPDATE runs SET state=?,submission_state=?,message_id=?,updated_at=?,finish_reason=?,result=?,error=? WHERE id=?').run(run.state, run.submission_state, nullable(run.message_id), run.updated_at, nullable(run.finish_reason), nullable(run.result), nullable(run.error), run.id);
  }

  private insertEvent(run: RunRecord, event: EventInput) {
    this.db.prepare('INSERT INTO events(session_id,run_id,at,type,data) VALUES (?,?,?,?,?)').run(run.session_id, run.id, run.updated_at, event.type, encoded(event.data));
  }

  record(run: RunRecord, event: EventInput) {
    this.transaction(() => { this.updateRun(run); this.insertEvent(run, event); this.prune(run.session_id); });
  }

  requestInteraction(run: RunRecord, interaction: InteractionRecord) {
    this.transaction(() => {
      this.updateRun(run);
      this.db.prepare('INSERT INTO interactions(id,session_id,run_id,kind,details,expires_at,state) VALUES (?,?,?,?,?,?,?)').run(interaction.id, interaction.session_id, interaction.run_id, interaction.kind, encoded(interaction.details), interaction.expires_at, 'pending');
      this.insertEvent(run, { type: 'interaction.requested', data: { interaction_id: interaction.id, kind: interaction.kind, details: interaction.details } });
      this.insertEvent(run, { type: 'run.state', data: { state: run.state } });
      this.prune(run.session_id);
    });
  }

  resolveInteraction(run: RunRecord, interactionId: string, resolution: unknown, state: 'resolved' | 'expired' | 'cancelled') {
    this.transaction(() => {
      this.updateRun(run);
      const changed = this.db.prepare('UPDATE interactions SET state=?,resolved_at=?,resolution=? WHERE id=? AND state=?').run(state, run.updated_at, encoded(resolution), interactionId, 'pending');
      if (Number(changed.changes) !== 1) throw new Error('Interaction no longer pending');
      this.insertEvent(run, { type: 'interaction.resolved', data: { interaction_id: interactionId, state, resolution } });
      this.insertEvent(run, { type: 'run.state', data: { state: run.state } });
      this.prune(run.session_id);
    });
  }

  /** A former daemon's pending calls cannot safely be answered by a new runtime. */
  recoverInterrupted(run: RunRecord) {
    this.transaction(() => {
      this.updateRun(run);
      for (const row of this.db.prepare('SELECT id FROM interactions WHERE run_id=? AND state=?').all(run.id, 'pending')) {
        this.db.prepare('UPDATE interactions SET state=?,resolved_at=?,resolution=? WHERE id=?').run('invalidated', run.updated_at, encoded({ reason: 'daemon restarted' }), String(row.id));
        this.insertEvent(run, { type: 'interaction.invalidated', data: { interaction_id: row.id, reason: 'daemon restarted' } });
      }
      this.insertEvent(run, { type: 'run.state', data: { state: run.state, reason: 'daemon restarted', submission_state: run.submission_state } });
      this.prune(run.session_id);
    });
  }

  private prune(sessionId: string) {
    const cutoff = new Date(Date.now() - this.retention.event_retention_days * 86_400_000).toISOString();
    const expired = Number(this.db.prepare('SELECT COALESCE(MAX(cursor),0) AS cursor FROM events WHERE session_id=? AND at<?').get(sessionId, cutoff)?.cursor ?? 0);
    const excess = Number(this.db.prepare('SELECT cursor FROM events WHERE session_id=? ORDER BY cursor DESC LIMIT 1 OFFSET ?').get(sessionId, this.retention.max_events_per_session)?.cursor ?? 0);
    const through = Math.max(expired, excess);
    if (through > 0) {
      this.db.prepare('DELETE FROM events WHERE session_id=? AND cursor<=?').run(sessionId, through);
      this.db.prepare('UPDATE sessions SET pruned_cursor=MAX(pruned_cursor,?) WHERE id=?').run(through, sessionId);
    }
  }

  events(sessionId: string, runId: string | undefined, cursor: number, limit: number) {
    const rows = runId === undefined
      ? this.db.prepare('SELECT * FROM events WHERE session_id=? AND cursor>? ORDER BY cursor LIMIT ?').all(sessionId, cursor, limit + 1)
      : this.db.prepare('SELECT * FROM events WHERE session_id=? AND run_id=? AND cursor>? ORDER BY cursor LIMIT ?').all(sessionId, runId, cursor, limit + 1);
    const pruned = Number(this.db.prepare('SELECT pruned_cursor FROM sessions WHERE id=?').get(sessionId)?.pruned_cursor ?? 0);
    const events: TaskEvent[] = rows.slice(0, limit).map(row => ({ cursor: Number(row.cursor), run_id: String(row.run_id), at: String(row.at), type: String(row.type), data: JSON.parse(String(row.data)) }));
    return { session_id: sessionId, events, next_cursor: events.at(-1)?.cursor ?? Math.max(cursor, pruned), has_more: rows.length > limit, history_truncated: cursor < pruned, pruned_through: pruned };
  }

  close() { this.db.close(); }
}

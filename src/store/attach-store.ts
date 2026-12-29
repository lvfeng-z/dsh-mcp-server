/**
 * Thin bookkeeping for attach mode on the new `attach.sqlite` database
 * (plan §5.6: 新账另起，旧账不动).
 *
 * Only what DSH does not natively track is recorded here:
 * - `requests`: request_id → run idempotency across sessions and processes.
 * - `sessions`: MCP-managed sessions (native DSH session ids, workspace, config).
 * - `runs`: run_id → (sessionId, requestId, start_cursor, end_cursor, state,
 *   finish_reason, actual model); DSH only knows numeric turns.
 * - `metadata`: the model-switch lease plus the default-model restore log.
 *
 * `tasks.sqlite` is never opened for writing; `LegacyTaskReader` opens it
 * read-only and keeps the old {0,1,2} user_version gate (声明15).
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModelSelection } from '../gateway/models.js';

export type AttachRunState =
  | 'queued' | 'starting' | 'running' | 'awaiting_user' | 'cancelling'
  | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface AttachSessionRecord {
  readonly session_id: string;
  readonly workspace: string;
  readonly profile_name: string;
  readonly permission_mode: string;
  readonly agent_preset?: string;
  readonly created_at: string;
  closed?: boolean;
}

export interface AttachRunRecord {
  readonly run_id: string;
  readonly session_id: string;
  readonly start_cursor: number;
  readonly origin_thread?: string;
  state: AttachRunState;
  end_cursor?: number;
  finish_reason?: string;
  model?: string;
  result?: string;
  error?: string;
  started_at: string;
  updated_at: string;
}

export interface AttachRequestRecord {
  readonly request_id: string;
  readonly signature: string;
  readonly run_id: string;
}

export interface RestoreLogEntry {
  readonly key: string;
  readonly previous: ModelSelection;
  readonly target: ModelSelection;
  readonly taken_at: string;
}

export interface SwitchLease {
  readonly pid: number;
  readonly instance: string;
  readonly taken_at: string;
}

const nullable = (value: string | undefined) => value ?? null;
const now = () => new Date().toISOString();

const TERMINAL: ReadonlySet<AttachRunState> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export function isTerminalState(state: AttachRunState): boolean {
  return TERMINAL.has(state);
}

export class AttachStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version !== 0 && version !== 1) throw new Error(`Unsupported attach database schema: ${version}`);
      this.transaction(() => {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, profile_name TEXT NOT NULL,
          permission_mode TEXT NOT NULL, agent_preset TEXT, closed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(session_id),
          request_id TEXT, state TEXT NOT NULL, start_cursor INTEGER NOT NULL, end_cursor INTEGER,
          finish_reason TEXT, model TEXT, result TEXT, error TEXT,
          started_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id, started_at);
        CREATE TABLE IF NOT EXISTS requests (
          request_id TEXT PRIMARY KEY, signature TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(run_id)
        );
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wake_routes (
          run_id TEXT PRIMARY KEY REFERENCES runs(run_id), thread_id TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS wake_outbox (
          event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES wake_routes(run_id),
          kind TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'pending',
          turn_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS wake_pending ON wake_outbox(phase,created_at);
        `);
        this.db.exec('PRAGMA user_version=1');
      });
    } catch (error) { this.db.close(); throw error; }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  loadSessions(watching = false): AttachSessionRecord[] {
    const query = watching
      ? 'SELECT * FROM sessions WHERE session_id IN (SELECT session_id FROM runs JOIN wake_routes USING(run_id) WHERE done=0)'
      : 'SELECT * FROM sessions ORDER BY rowid';
    return this.db.prepare(query).all().map(row => ({
      session_id: String(row.session_id), workspace: String(row.workspace), profile_name: String(row.profile_name),
      permission_mode: String(row.permission_mode), agent_preset: row.agent_preset == null ? undefined : String(row.agent_preset),
      created_at: String(row.created_at), closed: Boolean(row.closed),
    }));
  }

  originFor(runId: string): string | undefined {
    return this.db.prepare('SELECT thread_id FROM wake_routes WHERE run_id=?').get(runId)?.thread_id as string | undefined;
  }

  loadRuns(watching = false): AttachRunRecord[] {
    const query = watching
      ? 'SELECT runs.* FROM runs JOIN wake_routes USING(run_id) WHERE done=0 ORDER BY runs.rowid'
      : 'SELECT * FROM runs ORDER BY rowid';
    return this.db.prepare(query).all().map(row => this.runFromRow(row));
  }

  private runFromRow(row: Record<string, unknown>): AttachRunRecord {
    return {
      run_id: String(row.run_id), session_id: String(row.session_id), state: row.state as AttachRunState,
      start_cursor: Number(row.start_cursor), end_cursor: row.end_cursor == null ? undefined : Number(row.end_cursor),
      finish_reason: row.finish_reason == null ? undefined : String(row.finish_reason),
      model: row.model == null ? undefined : String(row.model),
      result: row.result == null ? undefined : String(row.result),
      error: row.error == null ? undefined : String(row.error),
      started_at: String(row.started_at), updated_at: String(row.updated_at),
    };
  }

  getRequest(requestId: string): AttachRequestRecord | undefined {
    const row = this.db.prepare('SELECT * FROM requests WHERE request_id=?').get(requestId);
    return row === undefined ? undefined : { request_id: String(row.request_id), signature: String(row.signature), run_id: String(row.run_id) };
  }

  getRun(runId: string): AttachRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
    return row === undefined ? undefined : this.runFromRow(row);
  }

  loadRequests(): AttachRequestRecord[] {
    return this.db.prepare('SELECT * FROM requests ORDER BY rowid').all().map(row => ({
      request_id: String(row.request_id), signature: String(row.signature), run_id: String(row.run_id),
    }));
  }

  lastRun(sessionId: string): AttachRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE session_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(sessionId);
    return row === undefined ? undefined : this.runFromRow(row);
  }

  nextRunStart(run: AttachRunRecord): number | undefined {
    const row = this.db.prepare(`SELECT MIN(start_cursor) AS cursor FROM runs
      WHERE session_id=? AND run_id<>? AND start_cursor>=?`)
      .get(run.session_id, run.run_id, run.start_cursor);
    return row?.cursor == null ? undefined : Number(row.cursor);
  }

  /** Compare-and-set a legacy result without changing its route or delivery receipts. */
  recoverCompletion(run: AttachRunRecord, oldEnd: number): void {
    const end = run.end_cursor;
    if (end === undefined || end <= oldEnd || !isTerminalState(run.state)) return;
    this.transaction(() => {
      const nextStart = this.nextRunStart(run);
      if (nextStart !== undefined && nextStart < end) return;
      this.db.prepare(`UPDATE runs SET state=?,end_cursor=?,finish_reason=?,result=?,error=?,updated_at=?
        WHERE run_id=? AND state='completed' AND end_cursor=?`)
        .run(run.state, end, nullable(run.finish_reason), nullable(run.result), nullable(run.error), now(), run.run_id, oldEnd);
    });
  }

  insertSession(session: AttachSessionRecord): void {
    this.db.prepare('INSERT OR IGNORE INTO sessions (session_id,workspace,profile_name,permission_mode,agent_preset,closed,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(session.session_id, session.workspace, session.profile_name, session.permission_mode, nullable(session.agent_preset), Number(session.closed ?? false), session.created_at);
  }

  /** Persist one accepted run plus its idempotency mapping atomically. */
  recordRun(run: AttachRunRecord, request?: AttachRequestRecord): void {
    this.transaction(() => {
      this.db.prepare('INSERT INTO runs (run_id,session_id,request_id,state,start_cursor,end_cursor,finish_reason,model,result,error,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(run.run_id, run.session_id, nullable(request?.request_id), run.state, run.start_cursor, run.end_cursor == null ? null : run.end_cursor,
          nullable(run.finish_reason), nullable(run.model), nullable(run.result), nullable(run.error), run.started_at, run.updated_at);
      if (run.origin_thread) this.db.prepare('INSERT INTO wake_routes(run_id,thread_id) VALUES (?,?)').run(run.run_id, run.origin_thread);
      if (request) this.db.prepare('INSERT INTO requests (request_id,signature,run_id) VALUES (?,?,?)').run(request.request_id, request.signature, request.run_id);
    });
  }

  updateRun(run: AttachRunRecord): void {
    this.transaction(() => {
      this.db.prepare('UPDATE runs SET state=?,end_cursor=?,finish_reason=?,model=?,result=?,error=?,updated_at=? WHERE run_id=? AND end_cursor IS NULL')
        .run(run.state, run.end_cursor == null ? null : run.end_cursor, nullable(run.finish_reason), nullable(run.model), nullable(run.result), nullable(run.error), run.updated_at, run.run_id);
    });
  }

  markClosed(sessionId: string): void {
    this.db.prepare('UPDATE sessions SET closed=1 WHERE session_id=?').run(sessionId);
  }

  // --- default-model restore log (plan §5.4 step 3) ---

  addRestoreLog(entry: Omit<RestoreLogEntry, 'key'>): RestoreLogEntry {
    const key = `restore_log:${Date.now().toString(16).padStart(12, '0')}:${randomUUID().replaceAll('-', '')}`;
    const full: RestoreLogEntry = { key, ...entry };
    this.transaction(() => {
      this.db.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(key, JSON.stringify({ previous: full.previous, target: full.target, taken_at: full.taken_at }));
    });
    return full;
  }

  loadRestoreLog(): RestoreLogEntry[] {
    return this.db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'restore_log:%' ORDER BY key").all().map(row => {
      const parsed = JSON.parse(String(row.value)) as { previous: ModelSelection; target: ModelSelection; taken_at: string };
      return { key: String(row.key), previous: parsed.previous, target: parsed.target, taken_at: parsed.taken_at };
    });
  }

  removeRestoreLog(key: string): void {
    this.db.prepare('DELETE FROM metadata WHERE key=?').run(key);
  }

  // --- model-switch lease (plan §5.4 step 6: 本地库事务串行化) ---

  readLease(): SwitchLease | undefined {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key='model_switch'").get();
    if (row === undefined) return undefined;
    try {
      const parsed = JSON.parse(String(row.value)) as SwitchLease;
      if (typeof parsed.pid !== 'number' || typeof parsed.instance !== 'string' || typeof parsed.taken_at !== 'string') return undefined;
      return parsed;
    } catch { return undefined; }
  }

  /** Take the lease unless a live foreign holder keeps it; returns false when busy. */
  tryAcquireLease(instance: string, pidAlive: (pid: number) => boolean, staleAfterMs: number): boolean {
    return this.transaction(() => {
      const current = this.readLease();
      if (current !== undefined && current.instance !== instance) {
        const stale = Date.now() - Date.parse(current.taken_at) > staleAfterMs;
        const foreignAlive = current.pid === process.pid ? true : pidAlive(current.pid);
        if (!stale && foreignAlive) return false;
      }
      this.db.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run('model_switch', JSON.stringify({ pid: process.pid, instance, taken_at: now() }));
      return true;
    });
  }

  releaseLease(instance: string): void {
    this.transaction(() => {
      const current = this.readLease();
      if (current === undefined || current.instance === instance) {
        this.db.prepare("DELETE FROM metadata WHERE key='model_switch'").run();
      }
    });
  }

  close(): void { this.db.close(); }
}

/** What `dsh_list` needs from the legacy spawn database, read-only. */
export interface LegacySessionSummary {
  readonly session_id: string;
  readonly workspace: string;
  readonly profile_name: string;
  readonly state: AttachRunState | 'unknown';
  readonly updated_at: string;
  readonly last_error?: string;
  readonly last_result?: string;
}

/** Read-only window into the untouched spawn bookkeeping (`tasks.sqlite`). */
export class LegacyTaskReader {
  private readonly db: DatabaseSync;
  private readonly hasTables: boolean;

  constructor(path: string) {
    // readOnly: the legacy database must never gain a write connection (plan §5.6).
    this.db = new DatabaseSync(path, { readOnly: true });
    try {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version !== 0 && version !== 1 && version !== 2) throw new Error(`Unsupported task database schema: ${version}`);
      const names = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions','runs')").all()
        .map(row => String(row.name));
      this.hasTables = names.includes('sessions') && names.includes('runs');
    } catch (error) { this.db.close(); throw error; }
  }

  listSessions(): LegacySessionSummary[] {
    if (!this.hasTables) return [];
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY rowid').all();
    const lastRun = this.db.prepare('SELECT * FROM runs WHERE session_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1');
    return rows.map(row => {
      const run = lastRun.get(String(row.id)) as Record<string, unknown> | undefined;
      return {
        session_id: String(row.id),
        workspace: String(row.workspace),
        profile_name: String(row.profile_name),
        state: run === undefined ? 'unknown' : String(run.state) as AttachRunState,
        updated_at: run === undefined ? '' : String(run.updated_at),
        last_error: run?.error == null ? undefined : String(run.error),
        last_result: run?.result == null ? undefined : String(run.result),
      };
    });
  }

  isLegacySession(sessionId: string): boolean {
    if (!this.hasTables) return false;
    return this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId) !== undefined;
  }

  close(): void { this.db.close(); }
}

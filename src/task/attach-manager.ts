/**
 * Attach-mode task management: every tool call maps onto the Web DSH gateway
 * (plan §5.3/§6). No runtime process is ever spawned; the only write-capable
 * database is the new thin `attach.sqlite`, while the legacy `tasks.sqlite`
 * stays read-only (§5.6).
 *
 * A run starts after the pre-prompt cursor. Parent turn endings are terminal
 * only after the run's delegated work has reported back and its continuation
 * has reached a turn ending.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionHistoryRecord, SessionState } from '../gateway/client.js';
import type { GatewayClient } from '../gateway/client.js';
import { GatewayError, isGatewayError } from '../gateway/errors.js';
import { readModelCatalog } from '../gateway/models.js';
import { defaultHostFile, pidAlive, readWebHostInfo } from '../gateway/token-file.js';
import { containsPath, directory, type AttachProfile, type ServiceConfig } from '../config.js';
import { AttachStore, LegacyTaskReader, isTerminalState, type AttachRunRecord, type AttachRunState, type AttachSessionRecord } from '../store/attach-store.js';
import { ModelSwitchCoordinator, resolveTargetModel } from './model-switch.js';

/** Pinned user-facing copy (plan §5.3 定稿文案, 逐字). */
export const ANSWER_IN = 'web-gui';
export const AWAIT_USER_HINT = 'DSH 正在等你回答。请打开 Web GUI 找到标题以 [mcp] 开头的会话作答；作答后继续调用 dsh_wait。';
const HINT_BY_CODE: Record<string, string> = {
  gateway_unreachable: '连不上 Web DSH（127.0.0.1:3080）。请先启动：dsh --profile web',
  token_unavailable: 'Web DSH 没有发布连接凭据。请用 dsh --profile web 正常启动，或在配置 gateway.token_file 指向的文件里写入启动网址中的 token。',
  second_dsh_instance: '另一个 DSH 进程占用了这个会话。请停掉它（如旧的 daemon：node dist/cli.js daemon stop）后重试。',
  legacy_session: '请在 Web GUI 中打开该会话继续',
};
export function hintForCode(code: string): string | undefined {
  return HINT_BY_CODE[code];
}

/** `[mcp] ` + first 40 characters after folding newlines to spaces and stripping control characters (§5.3). */
export function sessionTitle(task: string): string {
  const folded = task.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').replace(/[\u0000-\u000C\u000E-\u001F\u007F]/g, '');
  return `[mcp] ${folded.slice(0, 40)}`;
}

/** `turn/end.reason.kind` → run terminal state (§6, 风险4 薄层口径). */
export function terminalFromReason(kind: string, cancelledByUs: boolean): { state: AttachRunState; finish_reason?: string; error?: string } {
  switch (kind) {
    case 'completed': return { state: 'completed', finish_reason: 'completed' };
    case 'max-tokens': return { state: 'completed', finish_reason: 'max-tokens' };
    case 'error': return { state: 'failed', finish_reason: 'error' };
    case 'blocked': return { state: 'failed', finish_reason: 'blocked' };
    case 'aborted': return cancelledByUs
      ? { state: 'cancelled', finish_reason: 'aborted' }
      : { state: 'interrupted', finish_reason: 'aborted', error: 'turn aborted by another writer' };
    case 'interrupted': return { state: 'interrupted', finish_reason: 'interrupted', error: 'turn was interrupted' };
    default: return { state: 'failed', error: `unknown turn/end reason: ${String(kind)}` };
  }
}

type Run = AttachRunRecord & { session: AttachSessionRecord };
interface DelegationProgress {
  readonly children: Set<string>;
  readonly pendingSettlements: Set<string>;
}

interface InboxMessage {
  readonly id: string;
  readonly source?: { readonly kind: string; readonly senderSessionId?: string };
}

const now = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}-${randomUUID().replaceAll('-', '')}`;
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

function extractReasonKind(record: SessionHistoryRecord): string | undefined {
  const data = record.data as { reason?: { kind?: unknown } } | undefined;
  const direct = (record as { reason?: { kind?: unknown } }).reason;
  const kind = data?.reason?.kind ?? direct?.kind;
  return typeof kind === 'string' ? kind : undefined;
}

function extractMessageText(record: SessionHistoryRecord): string | undefined {
  const data = record.data as { text?: unknown; content?: unknown } | undefined;
  const blocks = (record.data as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (Array.isArray(blocks)) {
    const texts = blocks.filter(block => block.type === 'text' && typeof block.text === 'string');
    if (texts.length) return texts.map(block => block.text).join('');
  }
  if (typeof data?.text === 'string') return data.text;
  if (typeof data?.content === 'string') return data.content;
  return undefined;
}

interface ListEntry {
  session_id: string;
  mode: 'attach' | 'spawn';
  legacy?: boolean;
  state: AttachRunState | 'unknown';
  workspace: string;
  updated_at?: string;
  model?: string;
  finish_reason?: string;
  running?: boolean;
  closed?: boolean;
  execution_profile?: string;
}

export class AttachTaskManager {
  readonly switcher: ModelSwitchCoordinator;
  private readonly sessions = new Map<string, AttachSessionRecord>();
  private readonly runsBySession = new Map<string, Run[]>();
  private readonly runs = new Map<string, Run>();
  private readonly requests = new Map<string, { signature: string; run: Run }>();
  private readonly requestByRun = new Map<string, string>();
  private readonly cancelRequested = new Set<string>();
  private readonly absorbedSeq = new Map<string, number>();
  private readonly delegated = new Map<string, DelegationProgress>();
  private readonly checkedCompletion = new Set<string>();
  private legacy?: LegacyTaskReader;
  private legacyFailed = false;

  constructor(readonly config: ServiceConfig, private readonly client: GatewayClient, private readonly store: AttachStore, watching = false) {
    this.switcher = new ModelSwitchCoordinator(client, store);
    for (const record of store.loadSessions(watching)) this.sessions.set(record.session_id, record);
    for (const record of store.loadRuns(watching)) this.registerRun(record);
    if (!watching) for (const request of store.loadRequests()) this.requestByRun.set(request.run_id, request.request_id);
  }

  private registerRun(record: AttachRunRecord): Run {
    const session = this.sessions.get(record.session_id);
    if (session === undefined) throw new Error(`Attach session row missing for run ${record.run_id}`);
    const run: Run = { ...record, session };
    this.runs.set(run.run_id, run);
    const list = this.runsBySession.get(run.session_id) ?? [];
    list.push(run);
    this.runsBySession.set(run.session_id, list);
    return run;
  }

  private guiUrl(): string {
    return this.config.gateway?.base_url.replace(/\/+$/, '') ?? '';
  }

  private authorize(workspace: string): void {
    if (!this.config.allowed_workspaces.some(root => containsPath(root, workspace))) {
      throw new GatewayError('workspace_not_allowed', `Workspace outside configured roots: ${workspace}`, { workspace });
    }
  }

  private workspace(path: string): string {
    const physical = directory(path);
    this.authorize(physical);
    return physical;
  }

  private profile(name: string): AttachProfile {
    if (!Object.hasOwn(this.config.attach_profiles, name)) throw new Error(`Unknown execution profile: ${name}`);
    return this.config.attach_profiles[name];
  }

  private getLegacy(): LegacyTaskReader | undefined {
    if (this.legacy !== undefined || this.legacyFailed) return this.legacy;
    const path = join(this.config.state_dir, 'tasks.sqlite');
    if (!existsSync(path)) { this.legacyFailed = true; return undefined; }
    try { this.legacy = new LegacyTaskReader(path); }
    catch (error) { this.legacyFailed = true; console.error('Legacy task database is not readable:', error instanceof Error ? error.message : error); }
    return this.legacy;
  }

  closeResources(): void { this.legacy?.close(); }

  private requireSession(sessionId: string): AttachSessionRecord {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      if (this.getLegacy()?.isLegacySession(sessionId)) {
        throw new GatewayError('legacy_session', `Session ${sessionId} belongs to the retired spawn mode and is read-only`, { session_id: sessionId });
      }
      throw new GatewayError('session_missing', `Unknown session: ${sessionId}`, { session_id: sessionId });
    }
    this.authorize(session.workspace);
    return session;
  }

  private requireRun(runId: string, sessionId?: string): Run {
    const run = this.runs.get(runId);
    if (run === undefined) throw new GatewayError('run_missing', `Unknown run: ${runId}`, { run_id: runId });
    this.authorize(run.session.workspace);
    if (sessionId !== undefined && run.session_id !== sessionId) throw new GatewayError('run_missing', `Run ${runId} does not belong to session ${sessionId}`, { run_id: runId, session_id: sessionId });
    return this.refreshTerminal(run);
  }

  // A watcher or a second stdio client can have observed turn/end in the meantime.
  private refreshTerminal(run: Run): Run {
    if (!isTerminalState(run.state)) {
      const persisted = this.store.getRun(run.run_id);
      if (persisted && isTerminalState(persisted.state)) Object.assign(run, persisted);
    }
    return run;
  }

  private activeRun(sessionId: string): Run | undefined {
    return this.runsBySession.get(sessionId)?.find(run => !isTerminalState(this.refreshTerminal(run).state) && run.state !== 'cancelling');
  }

  private lastRun(sessionId: string): Run | undefined {
    const list = this.runsBySession.get(sessionId);
    const last = list?.at(-1);
    return last && this.refreshTerminal(last);
  }

  private findDuplicate(requestId: string | undefined, signature: string, lookup: (runId: string) => Run | undefined): Run | undefined {
    if (requestId === undefined) return undefined;
    const inFlight = this.requests.get(requestId);
    if (inFlight !== undefined) {
      if (inFlight.signature !== signature) throw new GatewayError('request_conflict', `Request ID already used for different input: ${requestId}`, { request_id: requestId });
      return inFlight.run;
    }
    const stored = this.store.getRequest(requestId);
    if (stored === undefined) return undefined;
    if (stored.signature !== signature) throw new GatewayError('request_conflict', `Request ID already used for different input: ${requestId}`, { request_id: requestId });
    const run = lookup(stored.run_id);
    if (run === undefined) throw new GatewayError('request_conflict', `Request ID ${requestId} maps to a missing run`, { request_id: requestId });
    return run;
  }

  private snapshot(run: Run): Record<string, unknown> {
    const awaiting = run.state === 'awaiting_user';
    return {
      session_id: run.session_id,
      run_id: run.run_id,
      mode: 'attach',
      ...(this.config.codex_wake_url ? { wake: this.store.originFor(run.run_id) ? 'registered' : 'missing_thread_id' } : {}),
      state: run.state,
      workspace: run.session.workspace,
      execution_profile: run.session.profile_name,
      gui_url: this.guiUrl(),
      ...(this.requestByRun.get(run.run_id) !== undefined ? { request_id: this.requestByRun.get(run.run_id) } : {}),
      model: run.model,
      started_at: run.started_at,
      updated_at: run.updated_at,
      start_cursor: run.start_cursor,
      ...(run.end_cursor !== undefined ? { end_cursor: run.end_cursor } : {}),
      ...(run.finish_reason !== undefined ? { finish_reason: run.finish_reason } : {}),
      ...(run.result !== undefined ? { result: run.result } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(awaiting ? { answer_in: ANSWER_IN, gui_url: this.guiUrl(), hint: AWAIT_USER_HINT } : {}),
      ...(run.session.closed ? { closed: true } : {}),
    };
  }

  /** 补恢复 before every start/send (§5.4 step 5). */
  async recoverPendingModelSwitches(): Promise<number> {
    return this.switcher.recoverPending();
  }

  async runtimeInfo(workspace?: string, profileName?: string): Promise<Record<string, unknown>> {
    let recovered: number | undefined;
    try { recovered = await this.recoverPendingModelSwitches(); }
    catch { // runtime info stays informative when the gateway is down
    }
    const path = workspace === undefined ? undefined : this.workspace(workspace);
    const gateway = this.config.gateway;
    const host = readWebHostInfo(gateway?.host_file ?? defaultHostFile());
    let connected = false;
    let errorCode: string | undefined;
    let liveSessions: number | undefined;
    try {
      const list = await this.client.listSessions();
      connected = true;
      liveSessions = list.items.length;
    } catch (error) {
      errorCode = isGatewayError(error) ? error.code : 'unknown';
    }
    let models: Record<string, unknown> | undefined;
    if (connected) {
      try {
        const catalog = await readModelCatalog(this.client);
        models = {
          default: catalog.default,
          available: catalog.groups.flatMap(group => group.models.map(model => ({ provider: group.id, id: model.id, name: model.name }))),
        };
      } catch { /* models stay absent when the catalog read fails */ }
    }
    const profile = profileName === undefined ? undefined : this.profile(profileName);
    return {
      mode: 'attach',
      spawn_capable: false,
      gateway: {
        base_url: gateway?.base_url,
        connected,
        ...(errorCode !== undefined ? { error: errorCode } : {}),
        host_pid: host?.pid,
        ...(host?.pid !== undefined ? { host_alive: pidAlive(host.pid) } : {}),
      },
      execution_profiles: Object.keys(this.config.attach_profiles),
      ...(profile !== undefined ? { execution_profile: profileName, profile: { provider: profile.provider, model: profile.model, permission_mode: profile.permission_mode, ...(profile.agent_preset !== undefined ? { agent_preset: profile.agent_preset } : {}) } } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(recovered !== undefined && recovered > 0 ? { recovered_model_switches: recovered } : {}),
      ...(liveSessions !== undefined ? { sessions_live: liveSessions } : {}),
      ...(path !== undefined ? { workspace: path } : {}),
    };
  }

  async start(
    workspacePath: string,
    task: string,
    profileName = 'default',
    requestId?: string,
    model?: { provider?: string; model?: string },
    originThread?: string,
  ): Promise<Record<string, unknown>> {
    const workspace = this.workspace(workspacePath);
    const profile = this.profile(profileName);
    const signature = digest(['start', workspace, task, profileName, model?.provider ?? '', model?.model ?? '', ...(originThread ? [originThread] : [])]);
    const duplicate = this.findDuplicate(requestId, signature, runId => this.runs.get(runId));
    if (duplicate !== undefined) return this.snapshot(duplicate);
    if (/^\s*\//.test(task)) throw new GatewayError('task_rejected', 'Submit task text; native slash commands are managed by the server', {});
    const target = resolveTargetModel(profile, model?.provider, model?.model);
    await this.recoverPendingModelSwitches();
    if (target !== undefined) await this.switcher.checkTarget(target);
    const registered = await this.client.createWorkspace({ path: workspace });
    const workspaceId = registered.workspace?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw new GatewayError('workspace_id_missing', 'workspace/create did not return workspace.workspaceId; refusing to use the host default directory', {});
    }
    if (typeof registered.workspace.path !== 'string' || directory(registered.workspace.path) !== workspace) {
      throw new GatewayError('workspace_path_mismatch', 'Registered workspace does not match the authorized directory', {});
    }
    const created = await this.client.createSession({
      workspaceId,
      ...(profile.agent_preset !== undefined ? { agentPreset: profile.agent_preset } : {}),
    });
    const sessionId = created.sessionId;
    const sessionRecord: AttachSessionRecord = {
      session_id: sessionId, workspace, profile_name: profileName, permission_mode: profile.permission_mode,
      agent_preset: profile.agent_preset, created_at: now(),
    };
    this.store.insertSession(sessionRecord);
    this.sessions.set(sessionId, sessionRecord);
    if (target !== undefined) {
      await this.switcher.switchForTask(target, async () => {
        await this.client.selectModel({ sessionId, provider: target.provider, model: target.model });
      });
    }
    await this.client.setPermissionPreset({ sessionId, preset: profile.permission_mode });
    const stateBefore = await this.client.state({ sessionId });
    const runId = id('run');
    const run: Run = {
      run_id: runId, session: sessionRecord, session_id: sessionId, state: 'queued',
      start_cursor: stateBefore.cursor, model: target?.model, started_at: now(), updated_at: now(),
    };
    const finalRequestId = requestId ?? id('req');
    await this.client.prompt({ requestId: finalRequestId, sessionId, mode: 'queue', content: [{ type: 'text', text: task }] });
    const stored: AttachRunRecord = { ...run, origin_thread: originThread, updated_at: now() };
    const requestRecord = { request_id: finalRequestId, signature, run_id: runId };
    this.store.recordRun(stored, requestRecord);
    try { await this.client.renameSession({ sessionId, title: sessionTitle(task) }); }
    catch { // the title is cosmetic; a failed rename must not fail the submission
    }
    this.requests.set(finalRequestId, { signature, run });
    this.requestByRun.set(runId, finalRequestId);
    this.runs.set(runId, run);
    this.runsBySession.set(sessionId, [...(this.runsBySession.get(sessionId) ?? []), run]);
    this.absorbedSeq.set(runId, run.start_cursor);
    return this.snapshot(run);
  }

  async send(sessionId: string, message: string, requestId?: string, model?: { provider?: string; model?: string }, originThread?: string): Promise<Record<string, unknown>> {
    const session = this.requireSession(sessionId);
    const profile = this.profile(session.profile_name);
    const signature = digest(['send', sessionId, message, model?.provider ?? '', model?.model ?? '', ...(originThread ? [originThread] : [])]);
    const duplicate = this.findDuplicate(requestId, signature, runId => this.runs.get(runId));
    if (duplicate !== undefined) return this.snapshot(duplicate);
    if (/^\s*\//.test(message)) throw new GatewayError('task_rejected', 'Submit task text; native slash commands are managed by the server', {});
    const target = resolveTargetModel(profile, model?.provider, model?.model);
    await this.recoverPendingModelSwitches();
    if (target !== undefined) await this.switcher.checkTarget(target);
    const previous = this.store.lastRun(sessionId);
    if (previous && !isTerminalState(previous.state)) {
      await this.status(sessionId, previous.run_id);
      const current = this.store.getRun(previous.run_id);
      if (!current || !isTerminalState(current.state)) {
        throw new GatewayError('busy', `Session busy: ${sessionId}`, { session_id: sessionId });
      }
    }
    const state = await this.client.state({ sessionId });
    if (state.running || (state.queue?.length ?? 0) > 0 || state.pendingInput.length > 0) {
      throw new GatewayError('busy', `Session busy: ${sessionId}`, { session_id: sessionId });
    }
    const runId = id('run');
    const run: Run = {
      run_id: runId, session, session_id: sessionId, state: 'queued',
      start_cursor: state.cursor, model: target?.model, started_at: now(), updated_at: now(),
    };
    if (target !== undefined) {
      await this.switcher.switchForTask(target, async () => {
        await this.client.selectModel({ sessionId, provider: target.provider, model: target.model });
      });
    }
    const finalRequestId = requestId ?? id('req');
    await this.client.prompt({ requestId: finalRequestId, sessionId, mode: 'queue', content: [{ type: 'text', text: message }] });
    const stored: AttachRunRecord = { ...run, origin_thread: originThread, updated_at: now() };
    const requestRecord = { request_id: finalRequestId, signature, run_id: runId };
    this.store.recordRun(stored, requestRecord);
    this.requests.set(finalRequestId, { signature, run });
    this.requestByRun.set(runId, finalRequestId);
    this.runs.set(runId, run);
    this.runsBySession.set(sessionId, [...(this.runsBySession.get(sessionId) ?? []), run]);
    this.absorbedSeq.set(runId, run.start_cursor);
    return this.snapshot(run);
  }

  async status(sessionId: string, runId?: string): Promise<Record<string, unknown>> {
    const legacySummary = this.legacySummary(sessionId);
    if (legacySummary !== undefined) return legacySummary;
    const session = this.requireSession(sessionId);
    const run = runId === undefined ? this.lastRun(sessionId) : this.requireRun(runId, sessionId);
    if (run === undefined) throw new GatewayError('run_missing', `Session ${sessionId} has no run yet`, { session_id: sessionId });
    await this.recoverCompleted(run);
    let pending: string[] = [];
    if (!isTerminalState(run.state)) {
      const state = await this.client.state({ sessionId });
      await this.events(sessionId, run.run_id, this.absorbedSeq.get(run.run_id) ?? run.start_cursor, 1);
      this.absorbState(run, state);
      if (!isTerminalState(run.state)) pending = [...state.pendingInput];
    }
    return {
      ...this.snapshot(run),
      pending,
      ...(run.session.closed ? { closed: true } : {}),
    };
  }

  async events(sessionId: string, runId?: string, cursor = 0, limit = 30): Promise<Record<string, unknown>> {
    const session = this.requireSession(sessionId);
    const run = runId === undefined ? this.lastRun(sessionId) : this.requireRun(runId, sessionId);
    if (run === undefined) throw new GatewayError('run_missing', `Session ${sessionId} has no run yet`, { session_id: sessionId });
    void session;
    const taskCursor = isTerminalState(run.state) ? undefined : this.absorbedSeq.get(run.run_id) ?? run.start_cursor;
    const { collected, exhausted } = await this.readHistory(sessionId, cursor, taskCursor);
    this.absorbRecords(run, collected);
    const afterCursor = collected.filter(record => record.seq > cursor);
    const page = afterCursor.slice(0, limit);
    return {
      session_id: sessionId,
      ...(runId !== undefined ? { run_id: runId } : {}),
      ...this.snapshot(run),
      events: page.map(record => ({ seq: record.seq, type: record.type, data: record.data })),
      next_cursor: page.length > 0 ? page[page.length - 1].seq : cursor,
      has_more: afterCursor.length > limit,
      truncated: !exhausted,
    };
  }

  private async readHistory(sessionId: string, cursor: number, taskCursor?: number) {
    const collected: SessionHistoryRecord[] = [];
    let exhausted = false;
    let before: number | undefined;
    for (let page = 0; page < 12 || (taskCursor !== undefined && before !== undefined && before > taskCursor + 1); page += 1) {
      const result = await this.client.events({
        address: { kind: 'session', sessionId },
        ...(before === undefined ? {} : { beforeSeq: before }),
        maxMessages: 200,
      });
      collected.unshift(...result.records);
      if (!result.hasMore || result.records.length === 0) { exhausted = true; break; }
      const oldest = (result.records[0] as { seq: number }).seq;
      if (before !== undefined && oldest >= before) throw new Error('Session history cursor did not advance');
      before = oldest;
      if (oldest <= Math.min(cursor, taskCursor ?? cursor) + 1) { exhausted = true; break; }
    }
    return { collected, exhausted };
  }

  /** Repair a legacy completion only when the same delegated task has since closed. */
  private async recoverCompleted(run: Run): Promise<void> {
    const oldEnd = run.end_cursor;
    if (run.state !== 'completed' || oldEnd === undefined || this.checkedCompletion.has(run.run_id)) return;
    let records: SessionHistoryRecord[];
    try {
      ({ collected: records } = await this.readHistory(run.session_id, run.start_cursor, run.start_cursor));
    } catch (error) {
      if (isGatewayError(error)) return; // A stored completion remains readable offline.
      throw error;
    }
    const nextStart = this.store.nextRunStart(run);
    const replay = records.filter(record => record.seq > run.start_cursor && (nextStart === undefined || record.seq <= nextStart));
    if (replay[0]?.seq !== run.start_cursor + 1 || !replay.some(record => record.seq === oldEnd && record.type === 'turn/end')) return;

    const candidate = this.projectRecords(
      { ...run, state: 'running', end_cursor: undefined, finish_reason: undefined, result: undefined, error: undefined },
      replay,
      run.start_cursor,
      { children: new Set(), pendingSettlements: new Set() },
      oldEnd,
    ).run;
    const end = candidate.end_cursor;
    if (end === undefined) return;
    if (end > oldEnd) this.store.recoverCompletion(candidate, oldEnd);
    const stored = this.store.getRun(run.run_id);
    if (stored) Object.assign(run, stored);
    this.checkedCompletion.add(run.run_id);
  }

  async wait(runId: string, timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const run = this.requireRun(runId);
    await this.recoverCompleted(run);
    const deadline = Date.now() + Math.min(timeoutMs, 25_000);
    // A call that observes awaiting_user for the first time returns promptly so
    // the caller can present the question; a repeated call after the user
    // answered in the Web GUI keeps waiting for the terminal state.
    const startedAwaiting = run.state === 'awaiting_user';
    while (!isTerminalState(this.refreshTerminal(run).state) && Date.now() < deadline) {
      const budget = Math.max(1, deadline - Date.now());
      const outcome = await this.client.wait({ sessionId: run.session_id, timeoutMs: budget, afterSeq: this.absorbedSeq.get(run.run_id) ?? run.start_cursor });
      const status = await this.status(run.session_id, runId);
      if (isTerminalState(run.state) || (!startedAwaiting && status.state === 'awaiting_user')) break;
      if (outcome.kind === 'wire-timeout') break;
      // Parent idle can be stable while children run. Follow the parent journal
      // for settlement and continuation instead of repeatedly waiting for idle.
      if (!this.delegated.has(runId)) continue;
      if (outcome.value.reason !== 'idle') continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !await this.client.waitForEvent(run.session_id, this.absorbedSeq.get(runId) ?? run.start_cursor, remaining)) break;
    }
    return {
      ...this.snapshot(run),
      timed_out: !isTerminalState(run.state) && run.state !== 'awaiting_user',
    };
  }

  async cancel(sessionId: string, runId?: string): Promise<Record<string, unknown>> {
    const session = this.requireSession(sessionId);
    const run = runId === undefined
      ? (this.activeRun(sessionId) ?? this.lastRun(sessionId))
      : this.requireRun(runId, sessionId);
    if (run === undefined) throw new GatewayError('no_active_run', `No matching active run on session ${sessionId}`, { session_id: sessionId });
    if (isTerminalState(run.state)) return this.snapshot(run);
    const priorState = run.state;
    this.cancelRequested.add(run.run_id);
    run.state = 'cancelling';
    run.updated_at = now();
    this.store.updateRun(run);
    let sessionMissing = false;
    try {
      await this.client.cancel({ sessionId });
    } catch (error) {
      if (isGatewayError(error) && error.code === 'session_missing') sessionMissing = true;
      else {
        run.state = priorState;
        run.updated_at = now();
        this.store.updateRun(run);
        throw error;
      }
    }
    if (sessionMissing) {
      // session/not-found 视为已结束 (§6 dsh_cancel)
      run.state = 'interrupted';
      run.error = 'session not found on the gateway; treated as ended';
      run.updated_at = now();
      this.store.updateRun(run);
      return this.snapshot(run);
    }
    const deadline = Date.now() + 2_000;
    while (!isTerminalState(run.state) && Date.now() < deadline) {
      const outcome = await this.client.wait({ sessionId, timeoutMs: 1_000, afterSeq: this.absorbedSeq.get(run.run_id) ?? run.start_cursor });
      if (outcome.kind === 'wire-timeout') continue;
      // Web wait omits turn/end. Read the ordered history before advancing the cursor.
      await this.events(run.session_id, run.run_id, run.start_cursor);
      this.absorbState(run, outcome.value.state);
    }
    if (!isTerminalState(run.state)) {
      const state = await this.client.state({ sessionId });
      await this.events(sessionId, run.run_id, this.absorbedSeq.get(run.run_id) ?? run.start_cursor, 1);
      if (!isTerminalState(run.state) && !this.delegated.has(run.run_id) && !state.running && (state.queue === null || state.queue.length === 0) && state.pendingInput.length === 0) {
        run.state = 'cancelled';
        run.finish_reason = 'aborted';
        run.updated_at = now();
        this.store.updateRun(run);
      }
    }
    return this.snapshot(run);
  }

  close(sessionId: string): Record<string, unknown> {
    const session = this.requireSession(sessionId);
    this.store.markClosed(sessionId);
    session.closed = true;
    return { session_id: sessionId, mode: 'attach', closed: true, runtime_open: false };
  }

  async resume(sessionId: string): Promise<Record<string, unknown>> {
    // Recovery is implicit in DSH; resume is a compatible alias of status (§6).
    return this.status(sessionId);
  }

  async list(workspace?: string, state?: AttachRunState, cursor = 0): Promise<Record<string, unknown>> {
    const path = workspace === undefined ? undefined : this.workspace(workspace);
    const allowed = (candidate: string) => this.config.allowed_workspaces.some(root => containsPath(root, candidate));
    const entries: ListEntry[] = [];
    for (const session of this.sessions.values()) {
      if (!allowed(session.workspace)) continue;
      const run = this.lastRun(session.session_id);
      if (run === undefined) continue;
      entries.push({
        session_id: session.session_id, mode: 'attach', state: run.state, workspace: session.workspace,
        updated_at: run.updated_at, model: run.model, finish_reason: run.finish_reason,
        closed: session.closed, execution_profile: session.profile_name,
      });
    }
    for (const row of this.getLegacy()?.listSessions() ?? []) {
      if (!allowed(row.workspace)) continue;
      entries.push({
        session_id: row.session_id, mode: 'spawn', legacy: true, state: row.state,
        workspace: row.workspace, updated_at: row.updated_at === '' ? undefined : row.updated_at,
        execution_profile: row.profile_name,
      });
    }
    try {
      const items = (await this.client.listSessions()).items;
      const byId = new Map(items.map(item => [item.sessionId, item]));
      for (const entry of entries) {
        const item = byId.get(entry.session_id);
        if (item === undefined) continue;
        entry.running = item.running;
        if (Number.isFinite(item.updatedAt) && item.updatedAt > 0) entry.updated_at = new Date(item.updatedAt).toISOString();
      }
    } catch { // enrichment is optional; the merged local view still answers
    }
    const filtered = entries
      .filter(entry => (path === undefined || entry.workspace === path) && (state === undefined || entry.state === state))
      .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
    const page = filtered.slice(cursor, cursor + 50);
    return { sessions: page, next_cursor: filtered.length > cursor + 50 ? cursor + 50 : null };
  }

  respond(): Record<string, unknown> {
    // Retired stub (§5.3): the Web GUI answers questions and approvals directly.
    return { retired: true, reason: 'answer_in_web_gui', answer_in: ANSWER_IN, gui_url: this.guiUrl(), hint: AWAIT_USER_HINT };
  }

  /** Project a recorded (non-)terminal run against fresh gateway state. */
  private absorbState(run: Run, state: SessionState): void {
    const selection = (state as { modelSelection?: { provider?: string; model?: string } }).modelSelection;
    if (selection?.model !== undefined && selection.model !== run.model) run.model = selection.model;
    let next = run.state;
    if (isTerminalState(run.state) || run.state === 'cancelling') {
      // terminal states are final; cancelling resolves only through turn/end
    } else if (state.pendingInput.length > 0) next = 'awaiting_user';
    else if (state.running || this.delegated.has(run.run_id) || run.state === 'awaiting_user') next = 'running';
    if (next !== run.state) {
      run.state = next;
      run.updated_at = now();
      this.store.updateRun(run);
    }
  }

  /** Fold the parent's ordered, durable delegation and continuation records. */
  private absorbRecords(run: Run, records: readonly SessionHistoryRecord[]): void {
    if (isTerminalState(this.refreshTerminal(run).state)) return;
    const progress = this.delegated.get(run.run_id) ?? {
      children: new Set<string>(), pendingSettlements: new Set<string>(),
    };
    const { changed, maxSeq } = this.projectRecords(run, records, this.absorbedSeq.get(run.run_id) ?? run.start_cursor, progress);
    this.absorbedSeq.set(run.run_id, maxSeq);
    if (!progress.children.size && !progress.pendingSettlements.size) this.delegated.delete(run.run_id);
    else this.delegated.set(run.run_id, progress);
    if (changed) {
      run.updated_at = now();
      this.store.updateRun(run);
      if (run.end_cursor !== undefined) this.checkedCompletion.add(run.run_id);
    }
  }

  private projectRecords(run: Run, records: readonly SessionHistoryRecord[], maxSeq: number,
    progress: DelegationProgress, oldEnd?: number) {
    const { children, pendingSettlements } = progress;
    let changed = false;

    for (const record of records) {
      if (run.end_cursor !== undefined && record.seq > run.end_cursor) break;
      if (record.seq <= maxSeq) continue;
      if (oldEnd !== undefined && record.seq !== maxSeq + 1) break;
      maxSeq = record.seq;
      if (record.seq <= run.start_cursor) continue;
      const type = String(record.type ?? '');
      if (oldEnd !== undefined && record.seq > oldEnd && !this.isContinuationRecord(record, progress)) break;
      if (type === 'subagent/catalog') {
        const childId = (record.data as { childId?: unknown })?.childId;
        if (typeof childId === 'string') children.add(childId);
      } else if (type === 'agent/inbox/spliced') {
        const data = record.data as { inserted?: InboxMessage[] };
        for (const item of data.inserted ?? []) {
          const source = item.source;
          if (source?.kind === 'subagent-settled' && source.senderSessionId && children.delete(source.senderSessionId)) {
            pendingSettlements.add(item.id);
          }
        }
      } else if (type === 'user/message') {
        // The same message id is appended when the parent consumes the notice.
        const message = record.data as InboxMessage;
        if (message.source?.kind === 'subagent-settled') pendingSettlements.delete(message.id);
      } else if (type === 'turn/start' && run.result !== undefined) {
        run.result = undefined;
        changed = true;
      } else if (type === 'assistant/message') {
        const text = extractMessageText(record);
        if (text !== undefined && run.result !== text) { run.result = text.slice(0, 24_000); changed = true; }
      } else if (type === 'turn/end' && !children.size && !pendingSettlements.size) {
        const mapped = terminalFromReason(extractReasonKind(record) ?? 'unknown', this.cancelRequested.has(run.run_id));
        run.state = mapped.state;
        run.finish_reason = mapped.finish_reason;
        run.error = mapped.error;
        run.end_cursor = record.seq;
        changed = true;
      }
    }
    return { run, changed, maxSeq };
  }

  private isContinuationRecord(record: SessionHistoryRecord, { children, pendingSettlements }: DelegationProgress): boolean {
    if (record.type !== 'agent/inbox/spliced' && record.type !== 'user/message') return true;
    const messages = record.type === 'user/message' ? [record.data as InboxMessage]
      : (record.data as { inserted?: InboxMessage[] }).inserted ?? [];
    return messages.every(({ id, source }) => {
      if (source?.kind === 'time-context') return true;
      if (source?.kind === 'subagent-settled') {
        return record.type === 'user/message' ? pendingSettlements.has(id)
          : source.senderSessionId !== undefined && children.has(source.senderSessionId);
      }
      return source?.kind === 'agent-message' && source.senderSessionId !== undefined && children.has(source.senderSessionId);
    });
  }

  private legacySummary(sessionId: string): Record<string, unknown> | undefined {
    const legacy = this.getLegacy();
    if (legacy === undefined || !legacy.isLegacySession(sessionId)) return undefined;
    const row = legacy.listSessions().find(entry => entry.session_id === sessionId);
    return {
      session_id: sessionId,
      mode: 'spawn',
      legacy: true,
      state: row?.state ?? 'unknown',
      workspace: row?.workspace,
      execution_profile: row?.profile_name,
      updated_at: row?.updated_at === '' ? undefined : row?.updated_at,
      ...(row?.last_result !== undefined ? { result: row.last_result } : {}),
      ...(row?.last_error !== undefined ? { error: row.last_error } : {}),
      gui_url: this.guiUrl(),
    };
  }
}

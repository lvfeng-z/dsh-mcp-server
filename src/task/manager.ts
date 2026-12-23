import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeepSeekHarness, HarnessNotification, SdkUserQuestionRequest, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import { createHarness } from '../dsh-client.js';
import { runSessionTree } from './run-session-tree.js';
import { inspectRuntime } from '../runtime.js';
import { containsPath, directory, type ServiceConfig } from '../config.js';
import { TaskStore, type RunState, type RunRecord, type SessionRecord } from '../store/task-store.js';
import { z } from 'zod';
import { attachmentStatus, enqueueAttachment, queueDirectory } from '../workspace-sync.js';

type ApprovalResult = { outcome: 'allowed-once' | 'rejected' | 'cancelled' };
type InteractionResult = ApprovalResult | SdkUserQuestionResult;
type Interaction = { id: string; kind: 'question' | 'approval'; details: unknown; expires_at: string; settle: (result: InteractionResult, state?: 'resolved' | 'expired' | 'cancelled') => void };
type Run = RunRecord & { session: Session; cancel?: boolean; done?: Promise<void>; stopping?: Promise<void> };
type Session = SessionRecord & { runs: Run[]; interactions: Map<string, Interaction>; harness?: DeepSeekHarness; transitioning: boolean; transition?: Promise<unknown>; idleTimer?: NodeJS.Timeout; recoveryRequired: boolean; cleanupUncertain?: boolean };

const terminal = new Set<RunState>(['completed', 'failed', 'cancelled', 'interrupted']);
const approvalSchema = z.object({ outcome: z.enum(['allowed-once', 'rejected', 'cancelled']) }).strict();
const questionSchema = z.union([z.object({ cancelled: z.literal(true) }).strict(), z.object({ answers: z.array(z.object({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() }).strict()) }).strict()]);
const now = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}-${randomUUID().replaceAll('-', '')}`;
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export class TaskManager {
  private readonly sessions = new Map<string, Session>();
  private readonly runs = new Map<string, Run>();
  private readonly requests = new Map<string, { signature: string; run: Run }>();
  private closing = false;

  constructor(readonly config: ServiceConfig, private readonly store: TaskStore, readonly runtime = inspectRuntime()) {
    for (const record of store.loadSessions()) {
      this.sessions.set(record.id, { ...record, runs: [], interactions: new Map(), transitioning: false, recoveryRequired: false });
    }
    for (const record of store.loadRuns()) {
      const session = this.sessions.get(record.session_id)!;
      const run: Run = { ...record, session };
      session.runs.push(run);
      this.runs.set(run.id, run);
      if (!terminal.has(run.state)) {
        run.error = `Daemon stopped before completion (previous state: ${run.state}; submission: ${run.submission_state}). Review the session before issuing another task.`;
        run.state = 'interrupted';
        run.updated_at = now();
        store.recoverInterrupted(run);
      }
    }
    for (const session of this.sessions.values()) {
      const last = session.runs.at(-1);
      session.recoveryRequired = last?.state === 'interrupted' && last.submission_state !== 'not_submitted';
      this.enqueueSettledAttachment(session);
    }
    for (const request of store.loadRequests()) this.requests.set(request.request_id, { signature: request.signature, run: this.runs.get(request.run_id)! });
  }

  private getSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    this.authorize(session.workspace);
    return session;
  }

  private getRun(runId: string) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    this.authorize(run.session.workspace);
    return run;
  }

  private profile(name: string) {
    if (!Object.hasOwn(this.config.profiles, name)) throw new Error(`Unknown execution profile: ${name}`);
    return this.config.profiles[name];
  }

  private workspace(path: string) {
    const workspace = directory(path);
    this.authorize(workspace);
    return workspace;
  }

  private authorize(workspace: string) {
    if (!this.config.allowed_workspaces.some(root => containsPath(root, workspace))) throw new Error(`Workspace outside configured roots: ${workspace}`);
  }

  runtimeInfo(workspace?: string, profileName?: string) {
    return { ...this.runtime, execution_profiles: Object.keys(this.config.profiles), ...(workspace ? { workspace: this.workspace(workspace) } : {}), ...(profileName ? { execution_profile: profileName, profile: this.profile(profileName).dsh_profile } : {}) };
  }

  private active(session: Session) { return session.runs.find(run => !terminal.has(run.state)); }

  private checkAvailable(session: Session, allowUncertain = false) {
    if (this.closing) throw new Error('MCP service is shutting down');
    if (session.transitioning) throw new Error('Session runtime is being opened or closed');
    if (session.cleanupUncertain && !allowUncertain) throw new Error('Previous DSH runtime shutdown was not verified; close the runtime or restart the daemon before continuing');
    const active = this.active(session);
    if (active) throw new Error(`Session busy: ${active.id}`);
    for (const other of this.sessions.values()) {
      if (other !== session && (this.active(other) || other.transitioning || other.cleanupUncertain) &&
          (containsPath(other.workspace, session.workspace) || containsPath(session.workspace, other.workspace))) {
        throw new Error(`Overlapping workspace busy: ${other.id}`);
      }
    }
  }

  private record(run: Run, type: string, data: unknown) {
    run.updated_at = now();
    this.store.record(run, { type, data });
  }

  private change(run: Run, state: RunState) {
    run.state = state;
    this.record(run, 'run.state', { state, submission_state: run.submission_state });
    if (terminal.has(state)) this.enqueueSettledAttachment(run.session);
  }

  /** Web reads another process's active turn as interrupted; publish only settled history. */
  private enqueueSettledAttachment(session: Session) {
    if (!session.established || this.active(session) || session.recoveryRequired || session.cleanupUncertain) return;
    try {
      enqueueAttachment(queueDirectory(this.config.dsh_home), { session_id: session.id, workspace: session.workspace });
    } catch (error) {
      // Workspace association is ancillary. A later resume or daemon restart can retry it.
      console.error(`Could not queue Web workspace attachment for ${session.id}:`, error);
    }
  }

  private snapshot(run: Run) {
    return { session_id: run.session.id, run_id: run.id, state: run.state, workspace: run.session.workspace, execution_profile: run.session.profileName,
      started_at: run.started_at, updated_at: run.updated_at, submission_state: run.submission_state, message_id: run.message_id, input_digest: run.input_digest, finish_reason: run.finish_reason, result: run.result, error: run.error,
      interactions: [...run.session.interactions.values()].map(({ id, kind, details, expires_at }) => ({ interaction_id: id, kind, details, expires_at })), runtime_open: Boolean(run.session.harness),
      recovery_required: run.session.recoveryRequired, runtime_cleanup_uncertain: Boolean(run.session.cleanupUncertain), node_version: run.node_version, dsh_version: run.dsh_version,
      web_workspace: attachmentStatus(queueDirectory(this.config.dsh_home), run.session.id) };
  }

  private duplicate(requestId: string | undefined, signature: string) {
    const prior = requestId && this.requests.get(requestId);
    if (!prior) return undefined;
    if (prior.signature !== signature) throw new Error(`Request ID already used for different input: ${requestId}`);
    this.authorize(prior.run.session.workspace);
    return this.snapshot(prior.run);
  }

  start(workspacePath: string, task: string, profileName = 'default', requestId?: string) {
    const workspace = this.workspace(workspacePath);
    const signature = digest(['start', workspace, task, profileName]);
    const duplicate = this.duplicate(requestId, signature);
    if (duplicate) return duplicate;
    this.checkTask(task);
    const session: Session = { id: id('session'), workspace, profileName, profile: this.profile(profileName), runs: [], interactions: new Map(), established: false, transitioning: false, recoveryRequired: false };
    this.checkAvailable(session);
    return this.enqueue(session, task, requestId, signature);
  }

  send(sessionId: string, message: string, requestId?: string) {
    const session = this.getSession(sessionId);
    const signature = digest(['send', sessionId, message]);
    const duplicate = this.duplicate(requestId, signature);
    if (duplicate) return duplicate;
    this.checkAvailable(session);
    if (session.recoveryRequired) throw new Error('Interrupted DSH session requires dsh_resume and review before submitting another task');
    return this.enqueue(session, message, requestId, signature);
  }

  private enqueue(session: Session, text: string, requestId: string | undefined, signature: string) {
    this.checkTask(text);
    const run: Run = { id: id('run'), session, session_id: session.id, state: 'queued', submission_state: 'not_submitted', input_digest: signature, started_at: now(), updated_at: now(), node_version: this.runtime.nodeVersion, dsh_version: this.runtime.dshVersion };
    this.store.enqueue(session, run, requestId ? { request_id: requestId, signature, run_id: run.id } : undefined);
    this.clearIdleTimer(session);
    this.sessions.set(session.id, session);
    session.runs.push(run);
    this.runs.set(run.id, run);
    if (requestId) this.requests.set(requestId, { signature, run });
    run.done = delay(0).then(() => this.execute(run, text)).catch(async error => {
      // A failed persistence operation leaves the last durable state available for restart recovery.
      run.state = 'interrupted'; run.error = String(error); session.recoveryRequired = run.submission_state !== 'not_submitted';
      console.error(`Run ${run.id} could not persist its state:`, error);
      try { await this.closeHarness(session); } catch (cleanup) { console.error('DSH runtime cleanup:', cleanup); }
    });
    return this.snapshot(run);
  }

  private checkTask(text: string) {
    if (/^\s*\//.test(text)) throw new Error('Submit task text; native slash commands are managed by the server');
  }

  private notify(run: Run, notification: HarnessNotification) {
    // The SDK observes only events at or after the correlated durable input receipt.
    if (run.submission_state === 'unconfirmed' && notification.method === 'session.event' && notification.params.sessionId === run.session_id) {
      const event = notification.params.event as { type?: string; data?: { inserted?: { id?: string }[] } } | undefined;
      if (event?.type === 'agent/inbox/spliced') {
        run.submission_state = 'admitted';
        if (event.data?.inserted?.length === 1) run.message_id = event.data.inserted[0].id;
      }
    }
    this.record(run, notification.method, notification.params);
  }

  private interaction(session: Session, kind: Interaction['kind'], details: unknown, signal?: AbortSignal): Promise<InteractionResult> {
    const run = this.active(session);
    const cancelled = kind === 'approval' ? { outcome: 'cancelled' } as const : { cancelled: true } as const;
    if (!run || run.cancel || signal?.aborted) return Promise.resolve(cancelled);
    const interactionId = id('interaction');
    return new Promise((resolve, reject) => {
      const expires_at = new Date(Date.now() + this.config.interaction_timeout_ms).toISOString();
      const settle = (response: InteractionResult, state: 'resolved' | 'expired' | 'cancelled' = 'resolved') => {
        if (!session.interactions.has(interactionId)) return;
        const previous = run.state;
        if (session.interactions.size === 1 && run.state === 'awaiting_user') run.state = 'running';
        run.updated_at = now();
        try { this.store.resolveInteraction(run, interactionId, response, state); }
        catch (error) { run.state = previous; reject(error); throw error; }
        finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          session.interactions.delete(interactionId);
        }
        resolve(response);
      };
      const abort = () => { try { settle(cancelled, 'cancelled'); } catch (error) { console.error(error); } };
      const timer = setTimeout(() => { try { settle(cancelled, 'expired'); } catch (error) { console.error(error); } }, this.config.interaction_timeout_ms);
      run.state = 'awaiting_user';
      run.updated_at = now();
      try { this.store.requestInteraction(run, { id: interactionId, session_id: session.id, run_id: run.id, kind, details, expires_at }); }
      catch (error) { clearTimeout(timer); reject(error); return; }
      session.interactions.set(interactionId, { id: interactionId, kind, details, expires_at, settle });
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private cancelInteractions(session: Session) {
    for (const interaction of session.interactions.values()) interaction.settle(interaction.kind === 'approval' ? { outcome: 'cancelled' } : { cancelled: true }, 'cancelled');
  }

  private async open(session: Session, nativeResume = false) {
    if (this.workspace(session.workspace) !== session.workspace) throw new Error('Workspace physical path changed since session creation');
    if (JSON.stringify(this.profile(session.profileName)) !== JSON.stringify(session.profile)) throw new Error('Execution profile changed since session creation; restore its compatible configuration before resuming');
    if (session.harness) return session.harness;
    const profile = session.profile;
    const harness = createHarness({ dshHome: this.config.dsh_home, cwd: session.workspace, processCwd: session.workspace,
      profile: profile.dsh_profile, provider: profile.provider, model: profile.model, patches: profile.patches, maxTokens: profile.max_tokens,
      requestTimeoutMs: undefined, approvalRequests: true,
      onUserQuestion: (request, { signal }) => this.interaction(session, 'question', request, signal) as Promise<SdkUserQuestionResult>,
    }, this.runtime);
    session.harness = harness;
    try {
      harness.client.start();
      harness.client.onRequest((method, params) => {
        if (method !== 'approval/request') throw new Error(`Unsupported DSH request: ${method}`);
        return this.interaction(session, 'approval', { toolName: params.toolName, callId: params.callId, reason: params.reason });
      });
      await harness.start();
      if (session.established || nativeResume) await harness.resumeSession(session.id, { permissionMode: profile.permission_mode });
      else {
        const permission = await harness.session(session.id).run(`/permission ${profile.permission_mode}`);
        if (permission.finishReason !== 'completed') throw new Error(`Permission setup did not complete: ${permission.finalResponse}`);
      }
      if (!session.established) { this.store.established(session.id); session.established = true; }
      const actual = directory(await harness.session(session.id).getWorkingDirectory());
      if (actual !== session.workspace) throw new Error(`DSH workspace mismatch: ${actual}`);
      return harness;
    } catch (error) {
      await this.closeHarness(session);
      throw error;
    }
  }

  private async execute(run: Run, text: string) {
    const session = run.session;
    if (run.cancel) return;
    try {
      this.change(run, 'starting');
      const harness = await this.open(session);
      if (run.cancel) return;
      // Persist the uncertainty before sending any task content across the SDK connection.
      run.submission_state = 'unconfirmed';
      this.change(run, 'running');
      const result = await runSessionTree(harness, session.id, text, notification => this.notify(run, notification));
      if (run.cancel) return;
      run.submission_state = 'admitted';
      run.finish_reason = result.finishReason ?? undefined;
      run.result = result.finalResponse.slice(0, 24_000);
      this.change(run, result.finishReason === 'completed' ? 'completed' : 'failed');
    } catch (error) {
      if (!run.cancel) {
        run.error = error instanceof Error ? error.message : String(error);
        try {
          await this.closeHarness(session);
          if (!run.cancel) {
            session.recoveryRequired = run.submission_state !== 'not_submitted';
            this.change(run, session.recoveryRequired ? 'interrupted' : 'failed');
          }
        }
        catch (closeError) { run.error += `; cleanup: ${String(closeError)}`; if (!run.cancel) { session.recoveryRequired = run.submission_state !== 'not_submitted'; this.change(run, 'interrupted'); } }
      }
    } finally { this.cancelInteractions(session); this.scheduleIdleClose(session); }
  }

  status(sessionId: string, runId?: string) {
    const session = this.getSession(sessionId);
    const run = runId ? this.getRun(runId) : session.runs.at(-1)!;
    if (run.session !== session) throw new Error('Run does not belong to session');
    return this.snapshot(run);
  }

  events(sessionId: string, runId?: string, cursor = 0, limit = 30) {
    const session = this.getSession(sessionId);
    if (runId) this.status(sessionId, runId);
    return this.store.events(session.id, runId, cursor, limit);
  }

  list(workspace?: string, state?: RunState, cursor = 0) {
    const path = workspace ? this.workspace(workspace) : undefined;
    const sessions = [...this.sessions.values()].filter(s => this.config.allowed_workspaces.some(root => containsPath(root, s.workspace)) && s.runs.length > 0 && (!path || s.workspace === path) && (!state || s.runs.at(-1)?.state === state));
    return { sessions: sessions.slice(cursor, cursor + 50).map(s => this.snapshot(s.runs.at(-1)!)), next_cursor: sessions.length > cursor + 50 ? cursor + 50 : null };
  }

  async wait(runId: string, timeoutMs = 5_000) {
    const run = this.getRun(runId);
    const deadline = Date.now() + timeoutMs;
    while (!terminal.has(run.state) && run.state !== 'awaiting_user' && Date.now() < deadline) await delay(Math.min(100, Math.max(1, deadline - Date.now())));
    return { ...this.snapshot(run), timed_out: !terminal.has(run.state) && run.state !== 'awaiting_user' };
  }

  respond(sessionId: string, interactionId: string, response: unknown) {
    const interaction = this.getSession(sessionId).interactions.get(interactionId);
    if (!interaction) throw new Error('Unknown or expired interaction');
    if (interaction.kind === 'approval') interaction.settle(approvalSchema.parse(response));
    else {
      const parsed = questionSchema.parse(response);
      if ('answers' in parsed) {
        const questions = (interaction.details as SdkUserQuestionRequest).questions;
        const ids = parsed.answers.map(answer => answer.id);
        if (ids.length !== questions.length || new Set(ids).size !== ids.length || questions.some(question => !ids.includes(question.id))) throw new Error('Answer each question exactly once');
        for (const answer of parsed.answers) {
          const question = questions.find(q => q.id === answer.id)!;
          if (answer.selected.some(label => !question.options?.some(option => option.label === label)) || (!question.multiSelect && answer.selected.length > 1)) throw new Error(`Invalid choices for question: ${answer.id}`);
        }
      }
      interaction.settle(parsed);
    }
    return { session_id: sessionId, interaction_id: interactionId, accepted: true };
  }

  private async closeHarness(session: Session) {
    this.clearIdleTimer(session);
    if (!session.harness) return;
    try { await session.harness.close(); session.harness = undefined; session.cleanupUncertain = false; }
    catch (error) { session.cleanupUncertain = true; throw error; }
  }

  private clearIdleTimer(session: Session) {
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
  }

  private scheduleIdleClose(session: Session) {
    this.clearIdleTimer(session);
    const timeout = this.config.idle_runtime_timeout_ms;
    if (!timeout || this.closing || !session.harness || this.active(session) || session.transitioning || session.cleanupUncertain) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined;
      if (this.closing || this.active(session) || session.transitioning) return;
      session.transitioning = true;
      const transition = this.closeHarness(session);
      session.transition = transition;
      void transition.then(() => {
        const last = session.runs.at(-1);
        if (last) this.record(last, 'runtime.closed', { reason: 'idle timeout' });
      }).catch(error => console.error(`Idle DSH runtime cleanup failed for ${session.id}:`, error)).finally(() => { session.transitioning = false; session.transition = undefined; });
    }, timeout).unref();
  }

  async cancel(sessionId: string, runId?: string) {
    const session = this.getSession(sessionId);
    const run = runId ? this.getRun(runId) : this.active(session);
    if (!run || run.session !== session) throw new Error('No matching active run');
    if (!terminal.has(run.state)) await this.stopRun(run, 'cancelled');
    return this.snapshot(run);
  }

  private stopRun(run: Run, state: 'cancelled' | 'interrupted') {
    if (run.stopping) return run.stopping;
    run.cancel = true;
    this.change(run, 'cancelling');
    this.cancelInteractions(run.session);
    run.stopping = (async () => {
      try {
        await this.closeHarness(run.session);
        await run.done;
        if (state === 'interrupted') run.error = 'Daemon stopped before this round completed; no automatic resubmission';
        run.session.recoveryRequired = state === 'interrupted' && run.submission_state !== 'not_submitted';
        this.change(run, state);
      } catch (error) {
        run.error = String(error);
        run.session.recoveryRequired = run.submission_state !== 'not_submitted';
        this.change(run, 'interrupted');
      }
    })();
    return run.stopping;
  }

  async close(sessionId: string) {
    const session = this.getSession(sessionId);
    this.checkAvailable(session, true);
    session.transitioning = true;
    const transition = this.closeHarness(session);
    session.transition = transition;
    try { await transition; return { session_id: sessionId, runtime_open: false }; }
    finally { session.transitioning = false; session.transition = undefined; }
  }

  async resume(sessionId: string) {
    const session = this.getSession(sessionId);
    this.checkAvailable(session);
    this.clearIdleTimer(session);
    session.transitioning = true;
    const transition = this.open(session, true);
    session.transition = transition;
    try {
      await transition;
      session.recoveryRequired = false;
      this.enqueueSettledAttachment(session);
      return this.status(sessionId);
    }
    finally { session.transitioning = false; session.transition = undefined; this.scheduleIdleClose(session); }
  }

  async shutdown() {
    this.closing = true;
    const results = await Promise.allSettled([...this.sessions.values()].map(async session => {
      this.clearIdleTimer(session);
      const active = this.active(session);
      if (active) await this.stopRun(active, 'interrupted');
      else { await session.transition?.catch(() => undefined); await this.closeHarness(session); }
    }));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to shut down DSH runtimes');
  }
}

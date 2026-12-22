import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeepSeekHarness, HarnessNotification, SdkUserQuestionRequest, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import { createHarness } from '../dsh-client.js';
import { inspectRuntime } from '../runtime.js';
import { containsPath, directory, type ExecutionProfile, type ServiceConfig } from '../config.js';
import { z } from 'zod';

type RunState = 'queued' | 'starting' | 'running' | 'awaiting_user' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
type ApprovalResult = { outcome: 'allowed-once' | 'rejected' | 'cancelled' };
type InteractionResult = ApprovalResult | SdkUserQuestionResult;
type Event = { cursor: number; run_id: string; at: string; type: string; data: unknown };
type Interaction = { id: string; kind: 'question' | 'approval'; details: unknown; expires_at: string; settle: (result: InteractionResult) => void };
type Run = { id: string; session: Session; state: RunState; started_at: string; updated_at: string; finish_reason?: string; result?: string; error?: string; cancel?: boolean; done?: Promise<void> };
type Session = { id: string; workspace: string; profileName: string; profile: ExecutionProfile; runs: Run[]; events: Event[]; interactions: Map<string, Interaction>; harness?: DeepSeekHarness; established: boolean; transitioning: boolean };

const terminal = new Set<RunState>(['completed', 'failed', 'cancelled', 'interrupted']);
const approvalSchema = z.object({ outcome: z.enum(['allowed-once', 'rejected', 'cancelled']) }).strict();
const questionSchema = z.union([z.object({ cancelled: z.literal(true) }).strict(), z.object({ answers: z.array(z.object({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() }).strict()) }).strict()]);
const now = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}-${randomUUID().replaceAll('-', '')}`;

function boundedData(data: unknown) {
  const json = JSON.stringify(data);
  if (json && json.length > 24_000) return { truncated: true, preview: json.slice(0, 24_000) };
  return data;
}

export class TaskManager {
  private readonly sessions = new Map<string, Session>();
  private readonly runs = new Map<string, Run>();
  private readonly requests = new Map<string, { signature: string; run: Run }>();
  private closing = false;

  constructor(readonly config: ServiceConfig, readonly runtime = inspectRuntime()) {}

  private getSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    return session;
  }

  private getRun(runId: string) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    return run;
  }

  private profile(name: string) {
    if (!Object.hasOwn(this.config.profiles, name)) throw new Error(`Unknown execution profile: ${name}`);
    return this.config.profiles[name];
  }

  private workspace(path: string) {
    const workspace = directory(path);
    if (!this.config.allowed_workspaces.some(root => containsPath(root, workspace))) throw new Error(`Workspace outside configured roots: ${workspace}`);
    return workspace;
  }

  runtimeInfo(workspace?: string, profileName?: string) {
    return { ...this.runtime, execution_profiles: Object.keys(this.config.profiles), ...(workspace ? { workspace: this.workspace(workspace) } : {}), ...(profileName ? { execution_profile: profileName, profile: this.profile(profileName).dsh_profile } : {}) };
  }

  private active(session: Session) { return session.runs.find(run => !terminal.has(run.state)); }

  private checkAvailable(session: Session) {
    if (this.closing) throw new Error('MCP service is shutting down');
    if (session.transitioning) throw new Error('Session runtime is being opened or closed');
    const active = this.active(session);
    if (active) throw new Error(`Session busy: ${active.id}`);
    for (const other of this.sessions.values()) {
      if (other !== session && (this.active(other) || other.transitioning) &&
          (containsPath(other.workspace, session.workspace) || containsPath(session.workspace, other.workspace))) {
        throw new Error(`Overlapping workspace busy: ${other.id}`);
      }
    }
  }

  private record(run: Run, type: string, data: unknown) {
    run.updated_at = now();
    run.session.events.push({ cursor: run.session.events.length + 1, run_id: run.id, at: run.updated_at, type, data: boundedData(data) });
  }

  private change(run: Run, state: RunState) { run.state = state; this.record(run, 'run.state', { state }); }

  private snapshot(run: Run) {
    return { session_id: run.session.id, run_id: run.id, state: run.state, workspace: run.session.workspace, execution_profile: run.session.profileName,
      started_at: run.started_at, updated_at: run.updated_at, finish_reason: run.finish_reason, result: run.result === undefined ? undefined : run.result.slice(0, 24_000), error: run.error,
      interactions: [...run.session.interactions.values()].map(({ id, kind, details, expires_at }) => ({ interaction_id: id, kind, details, expires_at })), runtime_open: Boolean(run.session.harness),
      node_version: this.runtime.nodeVersion, dsh_version: this.runtime.dshVersion };
  }

  private duplicate(requestId: string | undefined, signature: string) {
    const prior = requestId && this.requests.get(requestId);
    if (!prior) return undefined;
    if (prior.signature !== signature) throw new Error(`Request ID already used for different input: ${requestId}`);
    return this.snapshot(prior.run);
  }

  start(workspacePath: string, task: string, profileName = 'default', requestId?: string) {
    const workspace = this.workspace(workspacePath);
    const signature = JSON.stringify(['start', workspace, task, profileName]);
    const duplicate = this.duplicate(requestId, signature);
    if (duplicate) return duplicate;
    this.checkTask(task);
    const session: Session = { id: id('session'), workspace, profileName, profile: this.profile(profileName), runs: [], events: [], interactions: new Map(), established: false, transitioning: false };
    this.checkAvailable(session);
    this.sessions.set(session.id, session);
    return this.enqueue(session, task, requestId, signature);
  }

  send(sessionId: string, message: string, requestId?: string) {
    const session = this.getSession(sessionId);
    const signature = JSON.stringify(['send', sessionId, message]);
    const duplicate = this.duplicate(requestId, signature);
    if (duplicate) return duplicate;
    this.checkAvailable(session);
    return this.enqueue(session, message, requestId, signature);
  }

  private enqueue(session: Session, text: string, requestId: string | undefined, signature: string) {
    this.checkTask(text);
    const run: Run = { id: id('run'), session, state: 'queued', started_at: now(), updated_at: now() };
    session.runs.push(run);
    this.runs.set(run.id, run);
    if (requestId) this.requests.set(requestId, { signature, run });
    this.change(run, 'queued');
    run.done = delay(0).then(() => this.execute(run, text));
    return this.snapshot(run);
  }

  private checkTask(text: string) {
    if (/^\s*\//.test(text)) throw new Error('Submit task text; native slash commands are managed by the server');
  }

  private notify(run: Run, notification: HarnessNotification) { this.record(run, notification.method, notification.params); }

  private interaction(session: Session, kind: Interaction['kind'], details: unknown, signal?: AbortSignal): Promise<InteractionResult> {
    const run = this.active(session);
    const cancelled = kind === 'approval' ? { outcome: 'cancelled' } as const : { cancelled: true } as const;
    if (!run || run.cancel || signal?.aborted) return Promise.resolve(cancelled);
    const interactionId = id('interaction');
    return new Promise(resolve => {
      const settle = (response: InteractionResult) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!session.interactions.delete(interactionId)) return;
        this.record(run, 'interaction.resolved', { interaction_id: interactionId });
        if (session.interactions.size === 0 && run.state === 'awaiting_user') this.change(run, 'running');
        resolve(response);
      };
      const abort = () => settle(cancelled);
      const timer = setTimeout(abort, this.config.interaction_timeout_ms);
      session.interactions.set(interactionId, { id: interactionId, kind, details, expires_at: new Date(Date.now() + this.config.interaction_timeout_ms).toISOString(), settle });
      signal?.addEventListener('abort', abort, { once: true });
      this.record(run, 'interaction.requested', { interaction_id: interactionId, kind, details });
      this.change(run, 'awaiting_user');
    });
  }

  private cancelInteractions(session: Session) {
    for (const interaction of session.interactions.values()) interaction.settle(interaction.kind === 'approval' ? { outcome: 'cancelled' } : { cancelled: true });
  }

  private async open(session: Session) {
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
      if (session.established) await harness.resumeSession(session.id, { permissionMode: profile.permission_mode });
      else {
        const permission = await harness.session(session.id).run(`/permission ${profile.permission_mode}`);
        if (permission.finishReason !== 'completed') throw new Error(`Permission setup did not complete: ${permission.finalResponse}`);
        session.established = true;
      }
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
    if (run.cancel) { this.change(run, 'cancelled'); return; }
    try {
      this.change(run, 'starting');
      const harness = await this.open(session);
      if (run.cancel) return;
      this.change(run, 'running');
      const result = await harness.run(text, { sessionId: session.id, onNotification: notification => this.notify(run, notification) });
      if (run.cancel) return;
      run.finish_reason = result.finishReason ?? undefined;
      run.result = result.finalResponse;
      this.change(run, result.finishReason === 'completed' ? 'completed' : 'failed');
    } catch (error) {
      if (!run.cancel) {
        run.error = error instanceof Error ? error.message : String(error);
        try { await this.closeHarness(session); if (!run.cancel) this.change(run, 'failed'); }
        catch (closeError) { run.error += `; cleanup: ${String(closeError)}`; if (!run.cancel) this.change(run, 'interrupted'); }
      }
    } finally { this.cancelInteractions(session); }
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
    const matching = session.events.filter(event => event.cursor > cursor && (!runId || event.run_id === runId));
    const events = matching.slice(0, limit);
    return { session_id: sessionId, events, next_cursor: events.at(-1)?.cursor ?? cursor, has_more: matching.length > events.length };
  }

  list(workspace?: string, state?: RunState, cursor = 0) {
    const path = workspace ? this.workspace(workspace) : undefined;
    const sessions = [...this.sessions.values()].filter(s => (!path || s.workspace === path) && (!state || s.runs.at(-1)?.state === state));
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
    if (!session.harness) return;
    await session.harness.close();
    session.harness = undefined;
  }

  async cancel(sessionId: string, runId?: string) {
    const session = this.getSession(sessionId);
    const run = runId ? this.getRun(runId) : this.active(session);
    if (!run || run.session !== session) throw new Error('No matching active run');
    if (terminal.has(run.state)) return this.snapshot(run);
    if (run.cancel) { await run.done; return this.snapshot(run); }
    run.cancel = true;
    this.change(run, 'cancelling');
    this.cancelInteractions(session);
    try {
      await this.closeHarness(session);
      await run.done;
      this.change(run, 'cancelled');
    } catch (error) {
      run.error = String(error);
      this.change(run, 'interrupted');
    }
    return this.snapshot(run);
  }

  async close(sessionId: string) {
    const session = this.getSession(sessionId);
    this.checkAvailable(session);
    session.transitioning = true;
    try { await this.closeHarness(session); return { session_id: sessionId, runtime_open: false }; }
    finally { session.transitioning = false; }
  }

  async resume(sessionId: string) {
    const session = this.getSession(sessionId);
    this.checkAvailable(session);
    if (!session.established) throw new Error('Session was never established in DSH');
    session.transitioning = true;
    try { await this.open(session); return this.status(sessionId); }
    finally { session.transitioning = false; }
  }

  async shutdown() {
    this.closing = true;
    await Promise.allSettled([...this.sessions.values()].map(async session => {
      if (this.active(session)) await this.cancel(session.id);
      else await this.closeHarness(session);
    }));
  }
}

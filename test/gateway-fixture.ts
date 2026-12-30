/**
 * Local fake gateway pinning the DSH API wire contract offline (plan §5.9).
 *
 * Mirrors the verified host behavior: `/connect` token exchange with
 * `interactions=none` → 302 + Set-Cookie; unary `POST /api/<ns>/<method>` with
 * the Connection RPC envelope; `{request: …}` arg wrappers; in-envelope
 * failures at HTTP 200; scriptable 401/403, writer-held, wait-timeout and
 * settings-revision conflicts. Never touches a real Web instance.
 */

import { createServer, type Server } from 'node:http';
import { AddressInfo, createConnection } from 'node:net';
import type { ModelCatalog, SettingsNamespaceView } from '../src/gateway/models.js';

export interface FixtureConnectCall {
  readonly url: string;
  readonly token: string | null;
  readonly interactions: readonly string[];
}

export interface FixtureApiCall {
  readonly endpoint: string;
  readonly method: string;
  readonly rpcId: string;
  readonly args: Record<string, unknown>;
  readonly cookie: string | undefined;
  readonly host: string | undefined;
}

interface FixtureNamespace {
  ns: string;
  value: Record<string, unknown>;
  revision: number;
}

export interface FixtureOptions {
  readonly launchToken: string;
  readonly catalog?: ModelCatalog;
  readonly namespaces?: readonly FixtureNamespace[];
  /** Track session state machines with scripted turns (attach integration). */
  readonly lifecycle?: boolean;
}

/** Script for the next `session/prompt` accepted in lifecycle mode. */
export interface FixtureTurnScript {
  /** Pause mid-turn with a pending question until `answerQuestion`. */
  readonly question?: boolean;
  /** `turn/end` reason.kind emitted at the end of the turn. */
  readonly reasonKind?: 'completed' | 'aborted' | 'error' | 'blocked' | 'max-tokens' | 'interrupted';
  /** Text of the final `assistant/message` record. */
  readonly finalText?: string;
  /** Delay before the queued turn starts (default 250ms). */
  readonly startDelayMs?: number;
  /** Delay between turn milestones (default 100ms). */
  readonly paceMs?: number;
}

interface FixtureLifecycleSession {
  id: string;
  workspaceId?: string;
  cwd?: string;
  title?: string;
  permissionPreset?: string;
  cursor: number;
  running: boolean;
  queue: { id: string; placement: string; content: unknown[] }[];
  pendingInput: string[];
  events: { seq: number; type: string; data: unknown }[];
  modelSelection?: { provider: string; model: string; reasoningEffort?: string };
  changeCounter: number;
  promptIds: Set<string>;
  answer?: PromiseWithResolvers<void>;
  abortedByCancel: boolean;
}

interface EnvelopeFailure {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string; readonly details: Record<string, unknown> };
}

function failure(code: string, message: string, details: Record<string, unknown> = {}): EnvelopeFailure {
  return { ok: false, error: { code, message, details } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrow one dispatch result to an envelope success with an object value. */
function isSuccessValue(result: unknown): result is { ok: true; value: Record<string, unknown> } {
  return isPlainObject(result) && result.ok === true && isPlainObject(result.value);
}

export class GatewayFixture {
  readonly connectCalls: FixtureConnectCall[] = [];
  readonly apiCalls: FixtureApiCall[] = [];
  readonly workspaces = new Map<string, string>();

  /** Every subsequent API call answers 401 until the next successful /connect. */
  staleCookieUntilReconnect = false;
  /** Every API call answers 401 regardless of the cookie (retry exhausts). */
  rejectAllUnauthorized = false;
  /** Next API call answers 403 (simulates the Host origin fence). */
  forbiddenNext = false;
  /** Next `session/wait` answers the `session/wait-timeout` failure. */
  waitTimeoutNext = false;
  /** Session ids for which `session/cancel` answers `session/writer-held`. */
  readonly heldSessions = new Set<string>();
  /** Next `settings/update` bumps the revision before comparing (one conflict, then success). */
  conflictOnNextUpdate = false;
  /** Every `settings/update` conflicts (retry gives up). */
  conflictAlways = false;
  /** Selection `session/selectModel` last saved as the Web default. */
  defaultSelection: Record<string, unknown> | undefined;

  readonly lifecycle: boolean;
  /** Sessions registered via `session/create` in lifecycle mode. */
  readonly lifecycleSessions = new Map<string, FixtureLifecycleSession>();
  private readonly turnScripts: FixtureTurnScript[] = [];

  private readonly namespaces: FixtureNamespace[];
  private catalog: ModelCatalog;
  private readonly launchToken: string;
  private readonly server: Server;
  private readonly sockets = new Set<import('node:net').Socket>();
  private cookie = `dsh_session_test=fixture-signature`;
  private sessionCounter = 0;

  constructor(options: FixtureOptions) {
    this.lifecycle = options.lifecycle === true;
    this.launchToken = options.launchToken;
    this.catalog = options.catalog ?? {
      default: { provider: 'zhipu-glm', model: 'glm-5.4' },
      routableProviders: ['zhipu-glm'],
      groups: [{ id: 'zhipu-glm', name: 'Zhipu', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }] }],
      failures: [],
    };
    this.namespaces = options.namespaces
      ? options.namespaces.map(namespace => ({ ...namespace, value: { ...namespace.value } }))
      : [{ ns: 'agentDefaultModel', value: { provider: 'zhipu-glm', model: 'glm-5.4' }, revision: 0 }];
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(error => {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(String(error));
      });
    });
    this.server.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  async listen(): Promise<void> {
    for (;;) {
      await new Promise<void>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', () => resolve());
      });
      const port = (this.server.address() as AddressInfo).port;
      // fetch() refuses a fixed set of well-known ports outright ("bad port");
      // this host's 1024-based dynamic range can hand one out, so rebind.
      if (!BAD_PORTS.has(port)) return;
      await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
  }

  get baseUrl(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  /** Start a server, capture its port, and free it again (for ECONNREFUSED tests). */
  static async deadPort(): Promise<number> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const server = createServer();
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      await new Promise<void>(resolve => server.close(() => resolve()));
      // A concurrent socket can snatch the freed ephemeral port before the
      // caller connects, which would turn ECONNREFUSED into some other
      // transport failure; only hand out ports that are verifiably refused.
      const refused = await new Promise<boolean>(resolve => {
        const probe = createConnection(port, '127.0.0.1');
        probe.once('connect', () => { probe.destroy(); resolve(false); });
        probe.once('error', error => { resolve((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'); });
      });
      if (refused) return port;
    }
    throw new Error('Could not obtain a verifiably refused port for the ECONNREFUSED fixture');
  }

  close(): Promise<void> {
    this.rootReport=undefined;
    return new Promise<void>(resolve => {
      // Destroy pooled keep-alive sockets so close() never waits out the
      // server's keepAliveTimeout and the test process can exit promptly.
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      this.server.close(() => resolve());
    });
  }

  namespace(ns: string): FixtureNamespace | undefined {
    return this.namespaces.find(candidate => candidate.ns === ns);
  }

  catalogSnapshot(): ModelCatalog {
    return structuredClone(this.catalog);
  }

  settingsDescribe(): { writable: boolean; hasDocument: boolean; namespaces: SettingsNamespaceView[] } {
    return {
      writable: true,
      hasDocument: true,
      namespaces: this.namespaces.map(namespace => ({
        ns: namespace.ns,
        revision: namespace.revision,
        value: structuredClone(namespace.value),
        autoGenerate: true,
      })),
    };
  }

  /** Queue the script applied to the next accepted prompt (lifecycle mode). */
  scriptTurn(script: FixtureTurnScript): void {
    this.turnScripts.push(script);
  }

  lifecycleSession(sessionId: string): FixtureLifecycleSession | undefined {
    return this.lifecycleSessions.get(sessionId);
  }

  /** Answer the pending question of a lifecycle session (simulates the GUI user). */
  answerQuestion(sessionId: string): boolean {
    const session = this.lifecycleSessions.get(sessionId);
    if (session === undefined || session.answer === undefined) return false;
    session.pendingInput = [];
    this.emit(session, 'user/answer', { answers: [{ id: 'color', selected: ['blue'] }] });
    session.changeCounter += 1;
    const answer = session.answer;
    session.answer = undefined;
    answer.resolve();
    return true;
  }

  // Tests opt into a real staged receipt when their simulated root accepts the task.
  rootReport?: (sid:string,summary:string,append:(type:string,data:unknown)=>void)=>void;

  private emit(session: FixtureLifecycleSession, type: string, data: unknown): void {
    session.cursor += 1;
    session.events.push({ seq: session.cursor, type, data });
  }

  /** Keep `models/catalog.default` in sync with the default-model settings entry (声明13). */
  private syncCatalogDefault(): void {
    const entry = this.namespace('agentDefaultModel');
    if (entry === undefined) return;
    const value = entry.value as Record<string, unknown>;
    if (typeof value.provider === 'string' && typeof value.model === 'string') {
      this.catalog = {
        ...this.catalog,
        default: {
          provider: value.provider,
          model: value.model,
          ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
        },
      };
    }
  }

  private lifecycleState(session: FixtureLifecycleSession): Record<string, unknown> {
    return {
      cursor: session.cursor,
      active: true,
      running: session.running,
      queue: structuredClone(session.queue),
      pendingInput: [...session.pendingInput],
      ...(session.modelSelection !== undefined ? { modelSelection: { ...session.modelSelection } } : {}),
    };
  }

  private recordsAfter(session: FixtureLifecycleSession, afterSeq: number): { seq: number; type: string; data: unknown }[] {
    return session.events.filter(record => record.seq > afterSeq).map(record => ({ ...record }));
  }

  private lifecycleSessionOf(args: Record<string, unknown>): FixtureLifecycleSession | undefined {
    const request = this.requestOf(args);
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : undefined;
    return sessionId === undefined ? undefined : this.lifecycleSessions.get(sessionId);
  }

  private dispatchLifecycle(endpoint: string, args: Record<string, unknown>): unknown {
    switch (endpoint) {
      case 'session/create': {
        const result = this.sessionCreate(args);
        if (!isSuccessValue(result)) return result;
        const request = this.requestOf(args);
        const sessionId = String(result.value.sessionId);
        this.lifecycleSessions.set(sessionId, {
          id: sessionId,
          workspaceId: typeof request?.workspaceId === 'string' ? request.workspaceId : undefined,
          cwd: typeof request?.cwd === 'string' ? request.cwd : undefined,
          cursor: 0, running: false, queue: [], pendingInput: [], events: [], changeCounter: 0,
          promptIds: new Set(), abortedByCancel: false,
        });
        return result;
      }
      case 'session/selectModel': {
        const result = this.sessionSelectModel(args);
        if (!isSuccessValue(result)) return result;
        const session = this.lifecycleSessionOf(args);
        if (session !== undefined && isPlainObject(result.value.selected)) {
          session.modelSelection = {
            provider: String(result.value.selected.provider),
            model: String(result.value.selected.model),
            ...(typeof result.value.selected.reasoningEffort === 'string' ? { reasoningEffort: result.value.selected.reasoningEffort } : {}),
          };
        }
        return result;
      }
      case 'session/prompt': {
        const request = this.requestOf(args);
        if (request === undefined || typeof request.sessionId !== 'string' || typeof request.requestId !== 'string') {
          return this.sessionPrompt(args);
        }
        if (this.heldSessions.has(request.sessionId)) {
          return failure('session/writer-held', 'another writer holds the session', { sessionId: request.sessionId });
        }
        const session = this.lifecycleSessions.get(request.sessionId);
        if (session === undefined) return this.sessionPrompt(args);
        if (session.promptIds.has(request.requestId)) return { ok: true, value: { accepted: true } };
        session.promptIds.add(request.requestId);
        session.abortedByCancel = false; // a fresh prompt starts a fresh turn
        session.queue.push({ id: request.requestId, placement: 'queued', content: Array.isArray(request.content) ? [...request.content] : [] });
        session.changeCounter += 1;
        this.runTurn(session, this.turnScripts.shift() ?? {});
        return { ok: true, value: { accepted: true } };
      }
      case 'session/state': {
        const session = this.lifecycleSessionOf(args);
        if (session === undefined) return undefined;
        if (this.heldSessions.has(session.id)) {
          return { ok: true, value: { cursor: session.cursor, active: true, running: false, queue: [], pendingInput: [] } };
        }
        return { ok: true, value: this.lifecycleState(session) };
      }
      case 'session/wait': return this.sessionWaitLifecycle(args);
      case 'session/events': return this.sessionEventsLifecycle(args);
      case 'session/cancel': {
        const request = this.requestOf(args);
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : '';
        const session = this.lifecycleSessions.get(sessionId);
        if (session === undefined) return undefined;
        if (this.heldSessions.has(sessionId)) {
          return failure('session/writer-held', 'another writer holds the session', { sessionId });
        }
        session.abortedByCancel = true;
        session.pendingInput = [];
        session.answer?.resolve();
        session.answer = undefined;
        session.queue.length = 0;
        if (session.running) {
          this.emit(session, 'turn/end', { reason: { kind: 'aborted', origin: 'session/cancel' } });
          session.running = false;
        }
        session.changeCounter += 1;
        return { ok: true, value: { accepted: true } };
      }
      case 'session/rename': {
        const session = this.lifecycleSessionOf(args);
        const result = this.sessionRename(args);
        if (session !== undefined && isSuccessValue(result)) session.title = String(result.value.title);
        return result;
      }
      case 'session/list': {
        if (this.lifecycleSessions.size === 0) return undefined;
        return {
          ok: true,
          value: {
            items: [...this.lifecycleSessions.values()].map(session => ({
              sessionId: session.id,
              agentAvailable: true,
              running: session.running,
              blank: session.events.length === 0,
              updatedAt: Date.now(),
              ...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
            })),
          },
        };
      }
      default: return undefined;
    }
  }

  /** One scripted turn: queue → running → (question pause) → answer → turn/end. */
  private runTurn(session: FixtureLifecycleSession, script: FixtureTurnScript): void {
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const startDelay = script.startDelayMs ?? 250;
    const pace = script.paceMs ?? 100;
    void (async () => {
      await sleep(startDelay);
      if (session.abortedByCancel || session.queue.length === 0) return;
      const input=session.queue.shift()!;
      this.emit(session,'user/message',{source:{kind:'user',rpcId:input.id},content:input.content});
      session.running = true;
      session.changeCounter += 1;
      this.emit(session, 'turn/start', {});
      if (script.question === true) {
        session.answer = Promise.withResolvers<void>();
        session.pendingInput = ['question'];
        this.emit(session, 'agent/question', { questions: [{ id: 'color', question: 'Pick one', options: [{ label: 'blue' }, { label: 'green' }] }] });
        session.changeCounter += 1;
        await session.answer.promise;
        if (session.abortedByCancel) return;
      }
      await sleep(pace);
      if (session.abortedByCancel) return;
      this.emit(session, 'assistant/message', { message: { content: [{ type: 'text', text: script.finalText ?? 'DONE' }] } });
      session.changeCounter += 1;
      await sleep(pace);
      if (session.abortedByCancel) return;
      if ((script.reasonKind??'completed')==='completed')
        this.rootReport?.(session.id,script.finalText??'DONE',(type,data)=>this.emit(session,type,data));
      this.emit(session, 'turn/end', { reason: { kind: script.reasonKind ?? 'completed' } });
      session.running = false;
      session.changeCounter += 1;
    })();
  }

  private sessionWaitLifecycle(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : '';
    const session = this.lifecycleSessions.get(sessionId);
    if (session === undefined) return undefined;
    const timeoutMs = typeof request?.timeoutMs === 'number' ? request.timeoutMs : 30_000;
    const afterSeq = typeof request?.afterSeq === 'number' ? request.afterSeq : 0;
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const deadline = Date.now() + timeoutMs;
    return (async () => {
      while (Date.now() < deadline) {
        if (this.heldSessions.has(sessionId)) {
          return failure('session/writer-held', 'another writer holds the session', { sessionId });
        }
        if (session.pendingInput.length > 0) {
          return { ok: true, value: { reason: 'input-required', state: this.lifecycleState(session), output: { records: this.recordsAfter(session, afterSeq), truncated: false } } };
        }
        const records = this.recordsAfter(session, afterSeq);
        if (records.length > 0) {
          return { ok: true, value: { reason: 'idle', state: this.lifecycleState(session), output: { records: records.filter(event => event.type === 'assistant/message').reverse().map(event => ({ type: 'event', event })), truncated: false } } };
        }
        await sleep(15);
      }
      return failure('session/wait-timeout', 'No Session state arrived before the wait deadline', {});
    })();
  }

  private sessionEventsLifecycle(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    const address = request?.address as { kind?: unknown; sessionId?: unknown } | undefined;
    const sessionId = typeof address?.sessionId === 'string' ? address.sessionId : '';
    const session = this.lifecycleSessions.get(sessionId);
    if (session === undefined) return undefined;
    const lo = typeof request?.throughSeq === 'number' ? request.throughSeq : 0;
    const hi = typeof request?.beforeSeq === 'number' ? request.beforeSeq : Number.MAX_SAFE_INTEGER;
    const max = typeof request?.maxMessages === 'number' ? request.maxMessages : 50;
    const eligible = session.events.filter(record => record.seq > lo && record.seq < hi);
    const page = eligible.slice(-max).map(record => ({ ...record }));
    return {
      ok: true,
      value: {
        records: page.map(event => ({ type: 'event', event })),
        hasMore: eligible.length > page.length,
        cursor: page.length > 0 ? page[page.length - 1].seq : lo,
      },
    };
  }

  private async handle(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.baseUrl);
    if (request.method === 'GET' && url.pathname === '/connect') return this.handleConnect(url, response);
    if (request.method === 'POST' && url.pathname.startsWith('/api/')) return this.handleApi(request, response, url);
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found\n');
  }

  private handleConnect(url: URL, response: import('node:http').ServerResponse): void {
    const interactions = url.searchParams.getAll('interactions');
    const tokens = url.searchParams.getAll('token');
    this.connectCalls.push({ url: url.search, token: tokens.at(0) ?? null, interactions });
    if (interactions.length > 1 || (interactions[0] !== 'none' && interactions[0] !== 'answer')) {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('interactions must be declared once as answer or none\n');
      return;
    }
    if (tokens.length !== 1 || tokens[0] !== this.launchToken) {
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('unauthorized\n');
      return;
    }
    this.staleCookieUntilReconnect = false;
    this.cookie = `dsh_session_test=fixture-signature-${this.connectCalls.length}`;
    response.writeHead(302, {
      'cache-control': 'no-store',
      'location': './api/remote.mux',
      'set-cookie': `${this.cookie}; Path=/; HttpOnly; Max-Age=3600`,
    });
    response.end();
  }

  private async handleApi(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
    url: URL,
  ): Promise<void> {
    const reply = (body: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const endpoint = url.pathname.slice('/api/'.length);
    const unauthorized = () => {
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('unauthorized\n');
    };
    if (this.rejectAllUnauthorized) return unauthorized();
    if (this.forbiddenNext) {
      this.forbiddenNext = false;
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('forbidden origin\n');
      return;
    }
    const cookie = (request.headers.cookie ?? undefined) as string | undefined;
    if (this.staleCookieUntilReconnect || cookie !== this.cookie) return unauthorized();
    const host = (request.headers.host ?? undefined) as string | undefined;
    if (host !== undefined && !isLoopbackHost(host)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('forbidden origin\n');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    let envelope: unknown;
    try {
      envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(failure('gateway/protocol-invalid', 'body is not JSON', {}));
    }
    const record = isPlainObject(envelope) ? envelope : {};
    const rpcId = typeof record.rpcId === 'string' ? record.rpcId : '';
    const payload = record.payload;
    if (record.type !== 'client-request' || rpcId === '' || typeof record.method !== 'string'
      || !isPlainObject(payload) || Reflect.ownKeys(payload).length !== 1 || !Object.hasOwn(payload, 'args')
      || !isPlainObject(payload.args)) {
      return reply({ type: 'server-response', rpcId, result: failure('gateway/arguments-invalid', 'Remote payload must contain exactly one plain-object args field', {}) });
    }
    if (record.method !== endpoint) {
      return reply({ type: 'server-response', rpcId, result: failure('gateway/protocol-invalid', `method ${record.method} does not match URL ${endpoint}`, {}) });
    }
    const args = payload.args as Record<string, unknown>;
    this.apiCalls.push({ endpoint, method: record.method, rpcId, args, cookie, host });
    const result = await this.dispatch(endpoint, args);
    reply({ type: 'server-response', rpcId, result });
  }

  private dispatch(endpoint: string, args: Record<string, unknown>): unknown {
    if (this.lifecycle) {
      const lifecycle = this.dispatchLifecycle(endpoint, args);
      if (lifecycle !== undefined) return lifecycle;
    }
    switch (endpoint) {
      case 'session/create': return this.sessionCreate(args);
      case 'session/selectModel': return this.sessionSelectModel(args);
      case 'session/prompt': return this.sessionPrompt(args);
      case 'session/state': return this.sessionState(args);
      case 'session/wait': return this.sessionWait(args);
      case 'session/events': return this.sessionEvents(args);
      case 'session/cancel': return this.sessionCancel(args);
      case 'session/list': return this.onlyArgs(args, '_request') === undefined
        ? failure('gateway/arguments-invalid', 'session/list needs {_request}', {})
        : this.sessionList();
      case 'session/rename': return this.sessionRename(args);
      case 'workspace/create': return this.workspaceCreate(args);
      case 'permissionPresets/set': return this.permissionPresetSet(args);
      case 'models/catalog': return this.onlyArgs(args, undefined) === undefined ? failure('gateway/arguments-invalid', 'models/catalog takes no args', {}) : { ok: true, value: this.catalogSnapshot() };
      case 'settings/describe': return this.onlyArgs(args, undefined) === undefined ? failure('gateway/arguments-invalid', 'settings/describe takes no args', {}) : { ok: true, value: this.settingsDescribe() };
      case 'settings/update': return this.settingsUpdate(args);
      default: return failure('gateway/method-not-found', `no handler for ${endpoint}`, {});
    }
  }

  /** Assert the single-key arg wrappers the generated descriptors demand. */
  private onlyArgs(args: Record<string, unknown>, key: string | undefined): Record<string, unknown> | undefined {
    const keys = Object.keys(args);
    const expected = key === undefined ? [] : [key];
    if (keys.length !== expected.length || (key !== undefined && args[key] === undefined)) return undefined;
    const value = key === undefined ? {} : args[key];
    return isPlainObject(value) ? (key === undefined ? {} : value) : undefined;
  }

  private requestOf(args: Record<string, unknown>): Record<string, unknown> | undefined {
    return this.onlyArgs(args, 'request') === undefined ? undefined : args.request as Record<string, unknown>;
  }

  private sessionCreate(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined) return failure('gateway/arguments-invalid', 'session/create needs {request}', {});
    if (request.cwd !== undefined && request.workspaceId !== undefined) return failure('gateway/arguments-invalid', 'workspaceId and cwd are exclusive', {});
    this.sessionCounter += 1;
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : `sess-fix-${String(this.sessionCounter).padStart(4, '0')}`;
    return {
      ok: true,
      value: { sessionId, ...(typeof request.agentPreset === 'string' ? { agentPreset: request.agentPreset } : {}) },
    };
  }

  private sessionSelectModel(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string' || typeof request.provider !== 'string' || typeof request.model !== 'string') {
      return failure('gateway/arguments-invalid', 'session/selectModel needs {request:{sessionId,provider,model}}', {});
    }
    const selected: Record<string, unknown> = { provider: request.provider, model: request.model };
    if (typeof request.reasoningEffort === 'string') selected.reasoningEffort = request.reasoningEffort;
    this.defaultSelection = selected;
    const entry = this.namespace('agentDefaultModel');
    if (entry !== undefined) {
      entry.value = { ...selected };
      entry.revision += 1;
    }
    this.syncCatalogDefault();
    return { ok: true, value: { selected } };
  }

  private sessionPrompt(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.requestId !== 'string' || typeof request.sessionId !== 'string'
      || (request.mode !== 'queue' && request.mode !== 'steer') || !Array.isArray(request.content)) {
      return failure('gateway/arguments-invalid', 'session/prompt needs {request:{requestId,sessionId,mode,content}}', {});
    }
    return { ok: true, value: { accepted: true } };
  }

  private sessionState(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string') return failure('gateway/arguments-invalid', 'session/state needs {request:{sessionId}}', {});
    return { ok: true, value: this.stateValue() };
  }

  private stateValue() {
    return { cursor: 12, active: true, running: true, queue: [], pendingInput: [] };
  }

  private sessionWait(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string') return failure('gateway/arguments-invalid', 'session/wait needs {request:{sessionId}}', {});
    if (this.waitTimeoutNext) {
      this.waitTimeoutNext = false;
      return failure('session/wait-timeout', 'No Session state arrived before the wait deadline', {});
    }
    return { ok: true, value: { reason: 'idle', state: this.stateValue(), output: { records: [], truncated: false } } };
  }

  private sessionEvents(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || !isPlainObject(request.address) || (request.address as Record<string, unknown>).kind !== 'session') {
      return failure('gateway/arguments-invalid', 'session/events needs {request:{address}}', {});
    }
    return {
      ok: true,
      value: {
        records: [{ seq: 13, type: 'assistant/message', data: {} }],
        hasMore: false,
        cursor: 13,
      },
    };
  }

  private sessionCancel(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string') return failure('gateway/arguments-invalid', 'session/cancel needs {request:{sessionId}}', {});
    if (this.heldSessions.has(request.sessionId)) {
      return failure('session/writer-held', 'another writer holds the session', { sessionId: request.sessionId });
    }
    return { ok: true, value: { accepted: true } };
  }

  private sessionList(): unknown {
    return { ok: true, value: { items: [{ sessionId: 'sess-fix-0001', agentAvailable: true, running: false, blank: false, updatedAt: 1 }] } };
  }

  private sessionRename(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string' || typeof request.title !== 'string') {
      return failure('gateway/arguments-invalid', 'session/rename needs {request:{sessionId,title}}', {});
    }
    return { ok: true, value: { title: request.title, seq: 7 } };
  }

  private workspaceCreate(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.path !== 'string') return failure('gateway/arguments-invalid', 'workspace/create needs {request:{path}}', {});
    const created = !this.workspaces.has(request.path);
    if (created) this.workspaces.set(request.path, `ws-${this.workspaces.size + 1}`);
    return { ok: true, value: { workspace: { workspaceId: this.workspaces.get(request.path), path: request.path }, created } };
  }

  private permissionPresetSet(args: Record<string, unknown>): unknown {
    const request = this.requestOf(args);
    if (request === undefined || typeof request.sessionId !== 'string' || typeof request.preset !== 'string') {
      return failure('gateway/arguments-invalid', 'permissionPresets/set needs {request:{sessionId,preset}}', {});
    }
    return { ok: true, value: { currentValue: request.preset } };
  }

  private settingsUpdate(args: Record<string, unknown>): unknown {
    const keys = Object.keys(args).sort();
    if (!(['ns', 'patch'].every(key => keys.includes(key)) && keys.every(key => ['expectedRevision', 'ns', 'patch'].includes(key)))
      || typeof args.ns !== 'string' || !isPlainObject(args.patch)) {
      return failure('gateway/arguments-invalid', 'settings/update needs {ns, patch, expectedRevision?}', {});
    }
    const entry = this.namespace(args.ns);
    if (entry === undefined) return failure('settings/rejected', `No configurable plugin entry "${args.ns}"`, { ns: args.ns });
    if (this.conflictAlways || this.conflictOnNextUpdate) {
      this.conflictOnNextUpdate = false;
      entry.revision += 1;
    }
    const expected = args.expectedRevision;
    if (expected !== undefined && expected !== entry.revision) {
      return failure('settings/conflict', `the stored revision moved`, { ns: args.ns, expected, actual: entry.revision });
    }
    entry.value = { ...entry.value, ...args.patch };
    entry.revision += 1;
    this.syncCatalogDefault();
    return { ok: true, value: { ns: entry.ns, revision: entry.revision, value: structuredClone(entry.value), autoGenerate: true } };
  }
}

function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

/** Ports undici's fetch rejects before any connection ("bad port" blocklist). */
const BAD_PORTS = new Set([1,7,9,11,13,15,17,19,20,21,22,23,25,37,42,43,53,69,77,79,87,95,101,102,103,104,109,110,111,113,115,119,123,135,137,138,139,143,161,179,389,427,465,512,513,514,515,540,548,554,556,563,587,601,636,989,990,993,995,1719,1720,1723,2049,3659,4045,5060,5061,6000,6566,6665,6666,6667,6668,6669,6697,10080]);

/** Start a fixture with defaults suitable for one test case. */
export async function startGatewayFixture(options: FixtureOptions): Promise<GatewayFixture> {
  const fixture = new GatewayFixture(options);
  await fixture.listen();
  return fixture;
}

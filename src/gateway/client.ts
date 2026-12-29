/**
 * Gateway client for one Web DSH instance.
 *
 * Wire contract (verified against DSH 0.3.0-rc.4 sources, see plan §4.1/A.1):
 * - `GET /connect?token=<launch-token>&interactions=none`, manual redirect,
 *   302 + `Set-Cookie`; the cookie is held in memory only.
 * - Unary call: `POST /api/<ns>/<method>`, JSON body
 *   `{type:'client-request', rpcId, method, payload:{args}}`; reply envelope
 *   `{type:'server-response', rpcId, result}` with
 *   `result = {ok:true,value} | {ok:false,error:{code,message,details}}`.
 * - HTTP 401 → re-read the token, reconnect, retry once; 403 and network
 *   failures map to tool-level gateway errors without a retry.
 */

import { randomUUID } from 'node:crypto';
import { GatewayError, gatewayErrorFromCause, gatewayErrorFromRemote, gatewayErrorFromStatus, type RemoteFailure } from './errors.js';
import { resolveLaunchToken } from './token-file.js';

/** One connection RPC value, mirroring `ConnectionRpcResult`. */
export type RpcResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RemoteFailure };

export interface SessionCreateRequest {
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly agentPreset?: string;
}
export interface SessionCreateValue {
  readonly sessionId: string;
  readonly agentPreset?: string;
}

export interface SessionSelectModelRequest {
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}
export interface SessionSelectModelValue {
  readonly selected: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string };
}

export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string }
  | { readonly type: 'file'; readonly receiptId: string };

export interface SessionPromptRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode: 'queue' | 'steer';
  readonly content: readonly PromptContentPart[];
  readonly clientTimeZone?: string;
}
export interface SessionPromptValue {
  readonly accepted: true;
}

export interface SessionQueuedItem {
  readonly id: string;
  readonly placement: 'queued' | 'steering' | 'context';
  readonly rpcId?: string;
  readonly content: readonly unknown[];
}
export interface SessionState {
  readonly cursor: number;
  readonly active: boolean;
  readonly running: boolean;
  readonly queue: readonly SessionQueuedItem[] | null;
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[];
}
export interface SessionStateRequest {
  readonly sessionId: string;
}

export interface SessionWaitRequest {
  readonly sessionId: string;
  readonly timeoutMs?: number;
  readonly afterSeq?: number;
  readonly maxMessages?: number;
}
export interface SessionHistoryRecord {
  readonly seq: number;
  readonly [field: string]: unknown;
}
function historyRecords(records: readonly SessionHistoryRecord[]): SessionHistoryRecord[] {
  return records.map(record => {
    const event = record.type === 'event' ? record.event as SessionHistoryRecord : record;
    if (!Number.isSafeInteger(event?.seq)) throw new Error('Invalid session history sequence');
    return event;
  });
}

export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout';
  readonly state: SessionState;
  readonly output: { readonly records: readonly SessionHistoryRecord[]; readonly truncated: boolean };
}
/** `session/wait-timeout` (no state before the deadline) is an outcome, not a failure. */
export type WaitResult =
  | { readonly kind: 'value'; readonly value: SessionWaitValue }
  | { readonly kind: 'wire-timeout' };

export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'subagent'; readonly parentSessionId: string; readonly childSessionId: string; readonly mode: 'one-shot' | 'continuable' | 'unknown' };

export interface SessionEventsRequest {
  readonly address: SessionAddress;
  readonly throughSeq?: number;
  readonly beforeSeq?: number;
  readonly maxMessages?: number;
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number };
}
export interface SessionEventsPage {
  readonly records: readonly SessionHistoryRecord[];
  readonly hasMore: boolean;
  readonly cursor: number;
}

export interface SessionCancelRequest {
  readonly sessionId: string;
}
export interface SessionCancelValue {
  readonly accepted: true;
}

export interface SessionRenameRequest {
  readonly sessionId: string;
  readonly title: string;
}
export interface SessionRenameValue {
  readonly title: string;
  readonly seq: number;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly agentAvailable: boolean;
  readonly running: boolean;
  readonly blank: boolean;
  readonly updatedAt: number;
  readonly cwd?: string;
}
export interface SessionListValue {
  readonly items: readonly SessionSummary[];
}

export interface WorkspaceCreateRequest {
  readonly path: string;
}
export interface WorkspaceCreateValue {
  readonly workspace: { readonly workspaceId: string; readonly path: string; readonly [field: string]: unknown };
  readonly created: boolean;
}

export interface PermissionPresetSetRequest {
  readonly sessionId: string;
  readonly preset: string;
}
export interface PermissionSelection {
  readonly currentValue: string;
}

export interface GatewayClientOptions {
  /** Origin of the Web instance, e.g. `http://127.0.0.1:3080`; must stay constant (cookie name hashes the authority). */
  readonly baseUrl: string;
  /** `web-host.json` path; defaults to the bridge plugin's standard location. */
  readonly hostFile?: string;
  /** Manual launch-token file consulted when `web-host.json` carries no token. */
  readonly tokenFile?: string;
  /** Overrides file-based resolution entirely (tests). */
  readonly tokenProvider?: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
}

interface AttemptOutcome {
  readonly kind: 'result' | 'status' | 'network';
  readonly result?: RpcResult<unknown>;
  readonly status?: number;
  readonly cause?: unknown;
}

const UNARY_RETRY_AFTER_UNAUTHORIZED = 1;

/** Cookie jar of one API peer, kept in memory only. */
export class GatewayClient {
  private readonly options: GatewayClientOptions;
  private readonly fetchImpl: typeof fetch;
  private cookie?: string;
  private connected = false;
  private connectCount = 0;

  constructor(options: GatewayClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** How many `/connect` exchanges happened; exposed for tests and diagnostics. */
  get connectAttempts(): number {
    return this.connectCount;
  }

  /** Exchange the launch token for the API cookie; idempotent while connected. */
  async connect(): Promise<void> {
    if (this.connected) return;
    const token = await this.resolveToken();
    const url = `${this.origin()}/connect?token=${encodeURIComponent(token)}&interactions=none`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', redirect: 'manual' });
    } catch (cause) {
      throw gatewayErrorFromCause('/connect', cause);
    }
    this.connectCount += 1;
    if (response.status === 302) {
      const cookie = response.headers.getSetCookie().at(0);
      if (cookie === undefined) {
        throw new GatewayError('gateway_unauthorized', '/connect succeeded without a session cookie', { status: response.status });
      }
      this.cookie = cookie.split(';', 1)[0];
      this.connected = true;
      return;
    }
    if (response.status === 401) {
      throw new GatewayError('gateway_unauthorized', 'launch token was rejected by /connect (HTTP 401); the Web instance was likely restarted', { status: response.status });
    }
    throw gatewayErrorFromStatus(response.status, '/connect');
  }

  /** Drop the cookie so the next call reconnects with a freshly read token. */
  invalidate(): void {
    this.connected = false;
    this.cookie = undefined;
  }

  /**
   * One unary call. Transport and authentication layers map to tool-level
   * `GatewayError`s; an in-envelope failure returns as `RpcResult` so method
   * specific codes (e.g. `session/wait-timeout`) can be treated as outcomes.
   */
  async call<T>(endpoint: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<RpcResult<T>> {
    for (let attempt = 0; attempt <= UNARY_RETRY_AFTER_UNAUTHORIZED; attempt += 1) {
      const outcome = await this.attempt(endpoint, args, signal);
      if (outcome.kind === 'result') return outcome.result as RpcResult<T>;
      if (outcome.kind === 'status' && outcome.status === 401 && attempt < UNARY_RETRY_AFTER_UNAUTHORIZED) {
        this.invalidate();
        continue;
      }
      if (outcome.kind === 'status') throw gatewayErrorFromStatus(outcome.status as number, endpoint);
      throw gatewayErrorFromCause(endpoint, outcome.cause);
    }
    throw new GatewayError('gateway_unauthorized', `unreachable retry state for ${endpoint}`, { endpoint });
  }

  private async attempt(endpoint: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<AttemptOutcome> {
    try {
      await this.connect();
      const message = {
        type: 'client-request',
        rpcId: randomUUID(),
        method: endpoint,
        payload: { args },
      };
      const response = await this.fetchImpl(`${this.origin()}/api/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.cookie === undefined ? {} : { cookie: this.cookie }) },
        body: JSON.stringify(message),
        redirect: 'manual',
        ...(signal === undefined ? {} : { signal }),
      });
      if (response.status !== 200) return { kind: 'status', status: response.status };
      let envelope: unknown;
      try {
        envelope = await response.json();
      } catch (cause) {
        throw new GatewayError('gateway/protocol-invalid', `gateway reply for ${endpoint} is not JSON`, { endpoint }, { cause });
      }
      return { kind: 'result', result: parseServerResponse(envelope, endpoint, message.rpcId) };
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      if (signal?.aborted) throw error;
      return { kind: 'network', cause: error };
    }
  }

  private async resolveToken(): Promise<string> {
    if (this.options.tokenProvider !== undefined) return this.options.tokenProvider();
    return resolveLaunchToken({ hostFile: this.options.hostFile, tokenFile: this.options.tokenFile }).token;
  }

  private origin(): string {
    return this.options.baseUrl.replace(/\/+$/, '');
  }

  // Typed unary wrappers; arg wrappers follow the generated descriptors exactly
  // (`{request: …}` for single-parameter methods, `{}` for parameterless reads).

  async createSession(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.value('session/create', { request }, 'session/create');
  }

  async selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.value('session/selectModel', { request }, 'session/selectModel');
  }

  async prompt(request: SessionPromptRequest): Promise<SessionPromptValue> {
    return this.value('session/prompt', { request }, 'session/prompt');
  }

  async state(request: SessionStateRequest): Promise<SessionState> {
    return this.value('session/state', { request }, 'session/state');
  }

  async wait(request: SessionWaitRequest): Promise<WaitResult> {
    const result = await this.call<SessionWaitValue>('session/wait', { request });
    if (result.ok) {
      const { output } = result.value;
      return { kind: 'value', value: {
        ...result.value,
        output: { ...output, records: historyRecords(output.records).reverse() },
      } };
    }
    if (result.error.code === 'session/wait-timeout') return { kind: 'wire-timeout' };
    throw gatewayErrorFromRemote(result.error);
  }

  /** Wait for a durable event after the last history read, without activating the session. */
  async waitForEvent(sessionId: string, afterSeq: number, timeoutMs: number): Promise<boolean> {
    // DSH binds the authenticated peer to the WebSocket lifetime. Keep the
    // unary client's cookie independent so fresh subscriptions can reconnect.
    const peer = new GatewayClient(this.options);
    await peer.connect();
    const signal = AbortSignal.timeout(timeoutMs);
    const url = new URL(this.origin() + '/api/remote.mux');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const NodeWebSocket = WebSocket as typeof import('undici-types').WebSocket;
    const socket = new NodeWebSocket(url.href, { headers: { cookie: peer.cookie! } });
    const streamId = randomUUID();
    return new Promise<boolean>((done, fail) => {
      const timeout = () => { done(false); socket.close(); };
      const reject = (error: Error) => { fail(error); socket.close(); };
      signal.addEventListener('abort', timeout, { once: true });
      socket.addEventListener('error', () => reject(new GatewayError('gateway_unreachable', 'Session event stream failed', { sessionId })), { once: true });
      socket.addEventListener('close', () => {
        signal.removeEventListener('abort', timeout);
        fail(new GatewayError('gateway_unreachable', 'Session event stream closed', { sessionId }));
      }, { once: true });
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        type: 'open', streamId, endpoint: 'session/follow',
        payload: { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 1 } } },
      })));
      socket.addEventListener('message', event => {
        try {
          const frame = JSON.parse(String(event.data));
          if (frame.streamId !== streamId) return;
          if (frame.type === 'error') throw gatewayErrorFromRemote(frame.error);
          if (frame.type === 'end') throw new Error('Session event stream ended');
          if (frame.type !== 'item') return;
          const item = frame.value;
          const cursor = item.type === 'snapshot' ? item.cursor : item.type === 'event' ? item.event.seq : undefined;
          if (typeof cursor === 'number' && cursor > afterSeq) {
            done(true);
            socket.close();
          }
        } catch (error) { reject(error as Error); }
      });
    });
  }

  async events(request: SessionEventsRequest): Promise<SessionEventsPage> {
    const page = await this.value<SessionEventsPage>('session/events', { request }, 'session/events');
    return { ...page, records: historyRecords(page.records) };
  }

  async cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    return this.value('session/cancel', { request }, 'session/cancel');
  }

  async renameSession(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.value('session/rename', { request }, 'session/rename');
  }

  async listSessions(): Promise<SessionListValue> {
    return this.value('session/list', { _request: {} }, 'session/list');
  }

  async createWorkspace(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    return this.value('workspace/create', { request }, 'workspace/create');
  }

  async setPermissionPreset(request: PermissionPresetSetRequest): Promise<PermissionSelection> {
    return this.value('permissionPresets/set', { request }, 'permissionPresets/set');
  }

  private async value<T>(endpoint: string, args: Record<string, unknown>, label: string): Promise<T> {
    const result = await this.call<T>(endpoint, args);
    if (result.ok) return result.value;
    throw gatewayErrorFromRemote(result.error);
  }
}

/** Validate and narrow one reply envelope; a mismatch is a protocol failure. */
function parseServerResponse(envelope: unknown, endpoint: string, rpcId: string): RpcResult<unknown> {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new GatewayError('gateway/protocol-invalid', `gateway reply for ${endpoint} is not an envelope`, { endpoint });
  }
  const record = envelope as Record<string, unknown>;
  if (record.type !== 'server-response' || typeof record.rpcId !== 'string') {
    throw new GatewayError('gateway/protocol-invalid', `gateway reply for ${endpoint} is not a server-response`, { endpoint });
  }
  if (record.rpcId !== rpcId) {
    throw new GatewayError('gateway/protocol-invalid', `rpcId mismatch for ${endpoint}`, { endpoint, sent: rpcId, received: record.rpcId });
  }
  const result = record.result;
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new GatewayError('gateway/protocol-invalid', `gateway reply for ${endpoint} has no result`, { endpoint });
  }
  const shaped = result as Record<string, unknown>;
  if (shaped.ok === true) return { ok: true, value: shaped.value };
  if (shaped.ok === false && typeof shaped.error === 'object' && shaped.error !== null && !Array.isArray(shaped.error)) {
    const failure = shaped.error as Record<string, unknown>;
    if (typeof failure.code === 'string' && typeof failure.message === 'string' && typeof failure.details === 'object' && failure.details !== null) {
      return { ok: false, error: { code: failure.code, message: failure.message, details: failure.details as Record<string, unknown> } };
    }
  }
  throw new GatewayError('gateway/protocol-invalid', `gateway result for ${endpoint} is neither success nor failure`, { endpoint });
}

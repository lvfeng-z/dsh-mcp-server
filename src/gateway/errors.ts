/** Error vocabulary shared by the HTTP gateway client and the tool layer. */

/** Carrier-neutral failure exactly as the gateway returns it inside one envelope. */
export interface RemoteFailure {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

/** Tool-level code produced for a remote failure the caller must treat specially. */
export type MappedToolCode = 'second_dsh_instance' | 'session_missing' | 'model_unavailable';

const REMOTE_TOOL_MAP: Record<string, MappedToolCode> = {
  'session/writer-held': 'second_dsh_instance',
  'session/not-found': 'session_missing',
  'session/model-unavailable': 'model_unavailable',
};

/** Normalized gateway failure: tool-level codes or a passthrough remote code. */
export class GatewayError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GatewayError';
    this.code = code;
    this.details = details;
  }
}

export function isGatewayError(value: unknown): value is GatewayError {
  return value instanceof GatewayError;
}

/** Map one envelope failure to its tool-level code; everything else passes through. */
export function gatewayErrorFromRemote(failure: RemoteFailure): GatewayError {
  const mapped = REMOTE_TOOL_MAP[failure.code];
  return new GatewayError(mapped ?? failure.code, failure.message, failure.details);
}

/** Map one HTTP status that carried no usable envelope. */
export function gatewayErrorFromStatus(status: number, endpoint: string): GatewayError {
  if (status === 401) return new GatewayError('gateway_unauthorized', `gateway rejected credentials for ${endpoint} (HTTP 401)`, { status, endpoint });
  if (status === 403) return new GatewayError('gateway_forbidden', `gateway refused the origin for ${endpoint} (HTTP 403); base_url host must be a loopback address`, { status, endpoint });
  return new GatewayError('gateway_unreachable', `unexpected HTTP ${status} for ${endpoint}`, { status, endpoint });
}

/** Map one transport-level rejection (fetch threw before any status existed). */
export function gatewayErrorFromCause(endpoint: string, cause: unknown): GatewayError {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (causeChainContains(cause, 'ECONNREFUSED')) {
    return new GatewayError('gateway_unreachable', `gateway is not reachable at ${endpoint}: ${message}`, { endpoint, cause_code: 'ECONNREFUSED' }, { cause });
  }
  return new GatewayError('gateway_unreachable', `gateway call failed for ${endpoint}: ${message}`, { endpoint }, { cause });
}

/** undici wraps the socket error, so the code may sit a few `cause` links deep. */
function causeChainContains(cause: unknown, wanted: string): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === wanted) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

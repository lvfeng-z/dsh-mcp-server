import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { TaskManager } from './task/manager.js';
import { AttachTaskManager, hintForCode } from './task/attach-manager.js';
import { isGatewayError } from './gateway/errors.js';
import type { AttachRunState } from './store/attach-store.js';

const id = z.string().min(1);
const text = z.string().min(1).refine(value => value.trim().length > 0, 'Cannot be blank');
const state = z.enum(['queued', 'starting', 'running', 'awaiting_user', 'cancelling', 'completed', 'failed', 'cancelled', 'interrupted']);

function result(value: Record<string, unknown>): CallToolResult {
  // JSON round-trip removes undefined properties for clients which validate structured output.
  const data = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function createMcpServer(tasks: TaskManager) {
  const server = new McpServer({ name: 'dsh-mcp-server', version: '0.1.0' });
  const readOnly = { readOnlyHint: true };

  server.registerTool('dsh_runtime_info', { description: 'Get the active DSH runtime and configured execution profiles.', annotations: readOnly, inputSchema: { workspace: text.optional(), execution_profile: id.optional() } },
    async args => result(tasks.runtimeInfo(args.workspace, args.execution_profile)));
  server.registerTool('dsh_start', { description: 'Delegate an implementation task to DSH in an authorized local workspace. Returns a session_id and run_id immediately; use dsh_status or dsh_wait to monitor.', inputSchema: { workspace: text, task: text, execution_profile: id.optional(), request_id: id.optional() } },
    async args => result(tasks.start(args.workspace, args.task, args.execution_profile, args.request_id)));
  server.registerTool('dsh_send', { description: 'Send a follow-up task to an existing idle DSH session, preserving its original conversation. Monitor the returned run_id.', inputSchema: { session_id: id, message: text, request_id: id.optional() } },
    async args => result(tasks.send(args.session_id, args.message, args.request_id)));
  server.registerTool('dsh_status', { description: 'Query current task status, Web workspace attachment status, final answer if available, and outstanding questions or approvals.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional() } },
    async args => result(tasks.status(args.session_id, args.run_id)));
  server.registerTool('dsh_events', { description: 'Read a bounded page of DSH notifications and task events after a cursor. Use next_cursor to read subsequent events.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional(), cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional() } },
    async args => result(tasks.events(args.session_id, args.run_id, args.cursor, args.limit)));
  server.registerTool('dsh_list', { description: 'List durable sessions managed by the local DSH task service, optionally filtered by workspace or last run state.', annotations: readOnly, inputSchema: { workspace: text.optional(), status: state.optional(), cursor: z.number().int().min(0).optional() } },
    async args => result(tasks.list(args.workspace, args.status, args.cursor)));
  server.registerTool('dsh_wait', { description: 'Wait for completion or a pending user interaction, for at most timeout_ms (default 5000). Timeout does not cancel execution.', annotations: readOnly, inputSchema: { run_id: id, timeout_ms: z.number().int().min(0).max(25_000).optional() } },
    async args => result(await tasks.wait(args.run_id, args.timeout_ms)));
  server.registerTool('dsh_respond', { description: 'Answer a pending question or respond to a DSH approval. Only send allowed-once when that specific operation has actually been authorized.', inputSchema: { session_id: id, interaction_id: id, response: z.union([z.object({ outcome: z.enum(['allowed-once', 'rejected', 'cancelled']) }), z.object({ cancelled: z.literal(true) }), z.object({ answers: z.array(z.object({ id, selected: z.array(z.string()), custom: z.string().optional() })) })]) } },
    async args => result(tasks.respond(args.session_id, args.interaction_id, args.response)));
  server.registerTool('dsh_cancel', { description: 'Cancel a running task and stop its DSH runtime. Partial workspace edits may remain.', inputSchema: { session_id: id, run_id: id.optional() } },
    async args => result(await tasks.cancel(args.session_id, args.run_id)));
  server.registerTool('dsh_close', { description: 'Close an idle session runtime, preserving native DSH history and the MCP session identity.', inputSchema: { session_id: id } },
    async args => result(await tasks.close(args.session_id)));
  server.registerTool('dsh_resume', { description: 'Reopen an idle previously closed session through DSH native session recovery, without submitting a new task.', inputSchema: { session_id: id } },
    async args => result(await tasks.resume(args.session_id)));
  return server;
}

/** One structured tool-level failure: code, message, details, and the pinned hint when one exists. */
function gatewayErrorResult(error: unknown): CallToolResult | undefined {
  if (!isGatewayError(error)) return undefined;
  const hint = hintForCode(error.code);
  const data = JSON.parse(JSON.stringify({ error: error.code, message: error.message, ...error.details, ...(hint !== undefined ? { hint } : {}) })) as Record<string, unknown>;
  return { isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

/**
 * Attach-mode tool surface: same 11 tool names, gateway-backed semantics
 * (plan §6). `dsh_start` / `dsh_send` gain optional `provider` / `model`;
 * `dsh_respond` is the retired stub.
 */
export function createAttachMcpServer(tasks: AttachTaskManager) {
  const server = new McpServer({ name: 'dsh-mcp-server', version: '0.1.0' });
  const readOnly = { readOnlyHint: true };
  const call = (handler: (args: Record<string, unknown>, origin?: string) => Record<string, unknown> | Promise<Record<string, unknown>>) =>
    async (args: Record<string, unknown>, extra?: { _meta?: Record<string, unknown> }): Promise<CallToolResult> => {
      const thread = extra?._meta?.threadId;
      const origin = tasks.config.codex_wake_url && typeof thread === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(thread) ? thread : undefined;
      try { return result(await handler(args, origin)); }
      catch (error) {
        const mapped = gatewayErrorResult(error);
        if (mapped !== undefined) return mapped;
        throw error;
      }
    };
  const modelArgs = (args: Record<string, unknown>) =>
    args.provider === undefined && args.model === undefined
      ? undefined
      : { provider: args.provider as string | undefined, model: args.model as string | undefined };

  server.registerTool('dsh_runtime_info', { description: 'Report attach-mode facts: Web gateway connectivity, host pid, available models and configured execution profiles.', annotations: readOnly, inputSchema: { workspace: text.optional(), execution_profile: id.optional() } },
    call(args => tasks.runtimeInfo(args.workspace as string | undefined, args.execution_profile as string | undefined)));
  server.registerTool('dsh_start', { description: 'Delegate a task to the Web DSH instance in an authorized workspace; optionally pin provider/model for this task (the Web default is restored afterwards). Returns session_id and run_id with state queued.', inputSchema: { workspace: text, task: text, execution_profile: id.optional(), request_id: id.optional(), provider: id.optional(), model: id.optional() } },
    call((args, origin) => tasks.start(args.workspace as string, args.task as string, args.execution_profile as string | undefined, args.request_id as string | undefined, modelArgs(args), origin)));
  server.registerTool('dsh_send', { description: 'Send a follow-up task to an existing attach session; optionally pin provider/model for this turn (the Web default is restored afterwards). Monitor the returned run_id.', inputSchema: { session_id: id, message: text, request_id: id.optional(), provider: id.optional(), model: id.optional() } },
    call((args, origin) => tasks.send(args.session_id as string, args.message as string, args.request_id as string | undefined, modelArgs(args), origin)));
  server.registerTool('dsh_resolve_delivery',{description:'Only after explicit operator confirmation. Retry can duplicate a missing receipt.',inputSchema:{event_id:id,action:z.enum(['confirm','retry']),reason:text}},
    call((a,thread)=>tasks.resolveDelivery(String(a.event_id),a.action as 'confirm'|'retry',String(a.reason),thread)));
  server.registerTool('dsh_continue',{description:'Resume the bound open run. Use wait_id for a registered callback.',inputSchema:{run_id:id,request_id:id,message:text,wait_id:id.optional()}},
    call((a,thread)=>tasks.continueRun(String(a.run_id),String(a.request_id),String(a.message),thread,a.wait_id as string|undefined)));
  server.registerTool('dsh_status', { description: 'Query task status against the gateway, including pending questions (answer them in the Web GUI), the actual model, and the final answer.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional() } },
    call(args => tasks.status(args.session_id as string, args.run_id as string | undefined)));
  server.registerTool('dsh_events', { description: 'Read a page of gateway session events after a cursor (DSH seq). Use next_cursor to continue.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional(), cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional() } },
    call(args => tasks.events(args.session_id as string, args.run_id as string | undefined, args.cursor as number | undefined, args.limit as number | undefined)));
  server.registerTool('dsh_list', { description: 'List explicit-report sessions, optionally filtered by workspace or last run state.', annotations: readOnly, inputSchema: { workspace: text.optional(), status: state.optional(), cursor: z.number().int().min(0).optional() } },
    call(args => tasks.list(args.workspace as string | undefined, args.status as AttachRunState | undefined, args.cursor as number | undefined)));
  server.registerTool('dsh_wait', { description: 'Wait via session/wait for completion or a pending user interaction, for at most timeout_ms (default 5000). Timeout does not cancel execution.', annotations: readOnly, inputSchema: { run_id: id, timeout_ms: z.number().int().min(0).max(25_000).optional() } },
    call(args => tasks.wait(args.run_id as string, args.timeout_ms as number | undefined)));
  server.registerTool('dsh_respond', { description: 'Retired: DSH questions and approvals appear directly in the Web GUI. This stub only returns the retirement notice and never touches the gateway.', inputSchema: { session_id: id, interaction_id: id, response: z.union([z.object({ outcome: z.enum(['allowed-once', 'rejected', 'cancelled']) }), z.object({ cancelled: z.literal(true) }), z.object({ answers: z.array(z.object({ id, selected: z.array(z.string()), custom: z.string().optional() })) })]) } },
    call(() => tasks.respond()));
  server.registerTool('dsh_cancel', { description: 'Cancel the current turn. If cancelled with cancel_receipt, immediately call dsh_cancel again with the returned session_id, run_id and ack_receipt=cancel_receipt to confirm receipt without cancelling again.', inputSchema: { session_id: id, run_id: id.optional(), ack_receipt: z.string().uuid().optional() } },
    call((args, origin) => tasks.cancel(args.session_id as string, args.run_id as string | undefined, origin, args.ack_receipt as string | undefined)));
  server.registerTool('dsh_close', { description: 'Mark an attach session closed locally; no gateway call is made and the session stays in the Web instance. Idempotent.', inputSchema: { session_id: id } },
    call(args => tasks.close(args.session_id as string)));
  server.registerTool('dsh_resume', { description: 'Compatibility alias of dsh_status: DSH restores sessions implicitly, so resuming equals reading the status.', annotations: readOnly, inputSchema: { session_id: id } },
    call(args => tasks.resume(args.session_id as string)));
  return server;
}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { loadConfig } from './config.js';
import { TaskManager } from './task/manager.js';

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
  server.registerTool('dsh_status', { description: 'Query current task status, final answer if available, and outstanding questions or approvals.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional() } },
    async args => result(tasks.status(args.session_id, args.run_id)));
  server.registerTool('dsh_events', { description: 'Read a bounded page of DSH notifications and task events after a cursor. Use next_cursor to read subsequent events.', annotations: readOnly, inputSchema: { session_id: id, run_id: id.optional(), cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional() } },
    async args => result(tasks.events(args.session_id, args.run_id, args.cursor, args.limit)));
  server.registerTool('dsh_list', { description: 'List sessions owned by this MCP connection, optionally filtered by workspace or last run state.', annotations: readOnly, inputSchema: { workspace: text.optional(), status: state.optional(), cursor: z.number().int().min(0).optional() } },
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

export async function serveStdio(configPath: string) {
  const tasks = new TaskManager(loadConfig(configPath));
  const server = createMcpServer(tasks);
  let shutdown: Promise<void> | undefined;
  const stop = () => shutdown ??= tasks.shutdown();
  server.server.onclose = () => { void stop().catch(error => console.error(error)); };
  process.stdin.once('end', () => { void stop().catch(error => console.error(error)); });
  const onSignal = () => { void stop().then(() => server.close(), error => { console.error(error); process.exitCode = 1; }); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  await server.connect(new StdioServerTransport());
}

/**
 * Stage-4 static no-spawn gate (plan §5.7 item 2, transitional form).
 *
 * Attach is the default mode and spawn stays reachable only through an
 * explicitly configured `mode: "spawn"`. The CLI entry therefore keeps its
 * top-level static imports to the attach chain and loads every spawn-only
 * branch (doctor, smoke, the spawn serve bridge, the daemon subcommand)
 * lazily. This test pins that invariant on the compiled module graph that
 * `npm test` itself produces (.test-dist/src/cli.js, same compiler options as
 * the shipped dist build):
 *
 * 1. the static import closure of the entry (import/export-from, resolved
 *    transitively) contains none of the spawn-capable modules scheduled for
 *    deletion in stage 6 — src/runtime.ts, src/dsh-client.ts,
 *    src/task/manager.ts, src/task/run-session-tree.ts — and none of the
 *    spawn transport modules src/smoke.ts, src/ipc/connection.ts,
 *    src/ipc/daemon.ts;
 * 2. no module of that closure references `@deepseek-ai/dsh-sdk-client` or
 *    `child_process` in any form;
 * 3. `loadConfig` resolves a config without a `mode` field to attach (so a
 *    gateway section becomes mandatory), while an explicit `mode: "spawn"`
 *    still parses without one.
 *
 * `dsh_runtime_info` reporting `spawn_capable: false` under attach is asserted
 * at runtime by test/attach-manager.test.ts which runs in the same `npm test`
 * pass.
 *
 * The graph analysis intentionally reads files and parses import statements
 * with plain regexes (no AST dependency). Dynamic `import()` expressions are
 * deliberately NOT edges: that laziness is exactly what keeps the explicit
 * spawn branches off the attach graph, and the post-stage-6 gate (string scan
 * over dist, plan §5.7 item 2) will close the remaining gap once those
 * branches no longer exist.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distRoot = join(repoRoot, '.test-dist', 'src');
const label = (file: string) => relative(repoRoot, file).replaceAll('\\', '/');
const modulePath = (name: string) => join(distRoot, ...name.split('/'));

/** Static import specifiers of one compiled ESM module; dynamic `import()` is not an edge. */
function staticImports(source: string): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /(?<![\w.$])import\s+[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /(?<![\w.$])export\s+[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /(?<![\w.$])import\s*['"]([^'"]+)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      // Type-only statements (import type/export type) never load at runtime.
      if (/^(import|export)\s+type\s/.test(match[0])) continue;
      specifiers.add(match[1]!);
    }
  }
  return [...specifiers];
}

/** Transitive static-import closure of the compiled CLI entry, with the external specifiers each file reaches. */
function attachClosure(): Map<string, { source: string; externals: string[] }> {
  const entry = modulePath('cli.js');
  assert.ok(existsSync(entry), `missing compiled entry ${label(entry)}; run npm test so tsc -p tsconfig.test.json emits .test-dist first`);
  const files = new Map<string, { source: string; externals: string[] }>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (files.has(file)) continue;
    let source: string;
    try { source = readFileSync(file, 'utf8'); }
    catch (cause) { throw new Error(`Module of the attach graph is missing on disk: ${label(file)}`, { cause }); }
    const externals: string[] = [];
    for (const specifier of staticImports(source)) {
      const target = specifier.startsWith('.') ? resolve(dirname(file), specifier) : undefined;
      if (target === undefined) externals.push(specifier);
      else queue.push(target);
    }
    files.set(file, { source, externals });
  }
  return files;
}

test('attach entry module graph excludes the spawn-capable modules (plan §5.7 stage-4 gate)', () => {
  const files = attachClosure();
  const reached = [...files.keys()].map(label).sort();
  // Positive anchors: the walk must cover the attach chain, otherwise the
  // exclusion assertions below would pass vacuously on a broken parser.
  for (const name of ['cli.js', 'config.js', 'gateway/client.js', 'gateway/token-file.js', 'store/attach-store.js', 'task/attach-manager.js', 'task/model-switch.js', 'mcp-server.js']) {
    assert.ok(files.has(modulePath(name)), `expected ${name} in the attach module graph, got: ${reached.join(', ')}`);
  }
  // Spawn-capable modules (deleted in stage 6) plus the spawn transport
  // (smoke/bridge/daemon) must not be statically reachable from the entry.
  for (const name of ['runtime.js', 'dsh-client.js', 'task/manager.js', 'task/run-session-tree.js', 'smoke.js', 'ipc/connection.js', 'ipc/daemon.js']) {
    assert.ok(!files.has(modulePath(name)), `attach entry must not load ${name}; attach graph: ${reached.join(', ')}`);
  }
  // No DSH SDK client and no child_process in any form inside the attach graph.
  for (const [file, { source, externals }] of files) {
    assert.ok(!externals.some(specifier => specifier.startsWith('@deepseek-ai/')), `${label(file)} must not import the DSH SDK client (${externals.join(', ')})`);
    assert.ok(!source.includes('dsh-sdk-client'), `${label(file)} must not reference dsh-sdk-client`);
    assert.ok(!source.includes('child_process'), `${label(file)} must not reference child_process`);
  }
});

test('a config without mode resolves to attach and requires the gateway section', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mcp-mode-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const base = { dsh_home: join(root, 'dsh-home'), state_dir: join(root, 'state'), allowed_workspaces: [workspace], profiles: { default: { permission_mode: 'workspace-write' } } };
    const config = loadConfig(writeConfig(root, 'attach-default.json', { ...base, gateway: { base_url: 'http://127.0.0.1:3080' } }));
    assert.equal(config.mode, 'attach');
    assert.deepEqual(config.profiles, {});
    assert.equal(config.attach_profiles.default?.permission_mode, 'workspace-write');
    assert.equal(config.gateway?.base_url, 'http://127.0.0.1:3080');
    // The gateway-mandatory error is the default-flip proof: under the
    // previous spawn default this gateway-less config parsed without it.
    const gatewayless = writeConfig(root, 'no-gateway.json', base);
    assert.throws(() => loadConfig(gatewayless), /Attach mode requires the gateway section/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an explicit mode "spawn" stays parseable without any gateway', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mcp-mode-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const config = loadConfig(writeConfig(root, 'spawn-explicit.json', {
      dsh_home: join(root, 'dsh-home'), state_dir: join(root, 'state'), mode: 'spawn',
      allowed_workspaces: [workspace],
      profiles: { default: { provider: 'deepseek-official', model: 'deepseek-v4-flash', permission_mode: 'workspace-write', patches: [] } },
    }));
    assert.equal(config.mode, 'spawn');
    assert.equal(config.gateway, undefined);
    assert.equal(config.profiles.default?.model, 'deepseek-v4-flash');
    assert.deepEqual(config.attach_profiles, {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function writeConfig(root: string, name: string, value: unknown): string {
  const path = join(root, name);
  writeFileSync(path, JSON.stringify(value), 'utf8');
  return path;
}

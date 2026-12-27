import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { z } from 'zod';

/** Spawn-mode execution profile (unchanged spawn contract). */
const spawnProfileSchema = z.object({
  dsh_profile: z.string().min(1).default('sdk'),
  provider: z.string().min(1),
  model: z.string().min(1),
  permission_mode: z.string().min(1).default('workspace-write'),
  patches: z.array(z.string()).default([]),
  max_tokens: z.number().int().positive().optional(),
}).strict();

/** Attach-mode execution profile: optional model fallback plus preset fields. */
const attachProfileSchema = z.object({
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  permission_mode: z.string().min(1).default('workspace-write'),
  agent_preset: z.string().min(1).optional(),
}).strict();

/** Shape-agnostic first pass so both modes can be parsed from one file. */
const rawProfileSchema = z.object({
  dsh_profile: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  permission_mode: z.string().min(1).optional(),
  patches: z.array(z.string()).optional(),
  max_tokens: z.number().int().positive().optional(),
  agent_preset: z.string().min(1).optional(),
}).strict();

export type ExecutionProfile = z.infer<typeof spawnProfileSchema>;
export type AttachProfile = z.infer<typeof attachProfileSchema>;
export type ServiceMode = 'spawn' | 'attach';
export type GatewayConfig = { base_url: string; host_file?: string; token_file?: string };

const configSchema = z.object({
  dsh_home: z.string().min(1),
  state_dir: z.string().min(1).optional(),
  // A callback can start a privileged desktop turn. Never send it to a remote host.
  codex_wake_url: z.string().regex(/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/).refine(s => Number(s.split(':').at(-1)) <= 65535).optional(),
  /** Defaults to "attach": spawn stays reachable only when a config explicitly sets mode (plan §5.8). */
  mode: z.enum(['spawn', 'attach']).default('attach'),
  gateway: z.object({
    base_url: z.string().min(1),
    host_file: z.string().min(1).optional(),
    token_file: z.string().min(1).optional(),
  }).strict().optional(),
  allowed_workspaces: z.array(z.string().min(1)).min(1),
  profiles: z.record(z.string(), rawProfileSchema),
  interaction_timeout_ms: z.number().int().positive().default(300_000),
  idle_runtime_timeout_ms: z.number().int().nonnegative().max(2_147_483_647).default(300_000),
  max_events_per_session: z.number().int().positive().default(10_000),
  event_retention_days: z.number().int().positive().default(30),
}).strict();

export type ServiceConfig = Omit<z.infer<typeof configSchema>, 'state_dir' | 'profiles' | 'gateway'> & {
  state_dir: string;
  config_path: string;
  /** Spawn profiles (spawn mode) or an empty record (attach mode). */
  profiles: Record<string, ExecutionProfile>;
  /** Attach profiles (attach mode) or an empty record (spawn mode). */
  attach_profiles: Record<string, AttachProfile>;
  /** Present only in attach mode. */
  gateway?: GatewayConfig;
};

export function directory(path: string) {
  const physical = realpathSync(resolve(path));
  if (!statSync(physical).isDirectory()) throw new Error(`Not a directory: ${path}`);
  return physical;
}

export function containsPath(root: string, target: string) {
  const child = relative(root, target);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
}

export function loadConfig(path: string): ServiceConfig {
  const configPath = realpathSync(resolve(path));
  const base = dirname(configPath);
  const config = configSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
  if (!Object.hasOwn(config.profiles, 'default')) throw new Error('Missing execution profile: default');
  const profiles: Record<string, ExecutionProfile> = {};
  const attachProfiles: Record<string, AttachProfile> = {};
  if (config.mode === 'spawn') {
    for (const [name, raw] of Object.entries(config.profiles)) {
      const profile = spawnProfileSchema.parse(raw);
      profiles[name] = { ...profile, patches: profile.patches.map(patch => realpathSync(resolve(base, patch))) };
    }
  } else {
    if (!config.gateway) throw new Error('Attach mode requires the gateway section (base_url at minimum)');
    for (const [name, raw] of Object.entries(config.profiles)) {
      const profile = attachProfileSchema.parse(raw);
      if ((profile.provider === undefined) !== (profile.model === undefined)) {
        throw new Error(`Execution profile "${name}" must set provider and model together (both optional)`);
      }
      attachProfiles[name] = profile;
    }
  }
  const gateway = config.gateway === undefined ? undefined : {
    ...config.gateway,
    ...(config.gateway.host_file ? { host_file: resolve(base, config.gateway.host_file) } : {}),
    ...(config.gateway.token_file ? { token_file: resolve(base, config.gateway.token_file) } : {}),
  };
  return {
    ...config,
    config_path: configPath,
    dsh_home: resolve(base, config.dsh_home),
    state_dir: config.state_dir ? resolve(base, config.state_dir) : resolve(homedir(), '.dsh-mcp-server', createHash('sha256').update(process.platform === 'win32' ? configPath.toLowerCase() : configPath).digest('hex').slice(0, 24)),
    allowed_workspaces: config.allowed_workspaces.map(root => directory(resolve(base, root))),
    profiles,
    attach_profiles: attachProfiles,
    gateway,
  };
}

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const profileSchema = z.object({
  dsh_profile: z.string().min(1).default('sdk'),
  provider: z.string().min(1),
  model: z.string().min(1),
  permission_mode: z.string().min(1).default('workspace-write'),
  patches: z.array(z.string()).default([]),
  max_tokens: z.number().int().positive().optional(),
}).strict();

const configSchema = z.object({
  dsh_home: z.string().min(1),
  allowed_workspaces: z.array(z.string().min(1)).min(1),
  profiles: z.record(z.string(), profileSchema),
  interaction_timeout_ms: z.number().int().positive().default(300_000),
}).strict();

export type ExecutionProfile = z.infer<typeof profileSchema>;
export type ServiceConfig = z.infer<typeof configSchema>;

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
  const base = dirname(resolve(path));
  const config = configSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (!Object.hasOwn(config.profiles, 'default')) throw new Error('Missing execution profile: default');
  return {
    ...config,
    dsh_home: resolve(base, config.dsh_home),
    allowed_workspaces: config.allowed_workspaces.map(root => directory(resolve(base, root))),
    profiles: Object.fromEntries(Object.entries(config.profiles).map(([name, profile]) => [name, {
      ...profile, patches: profile.patches.map(patch => realpathSync(resolve(base, patch))),
    }])),
  };
}

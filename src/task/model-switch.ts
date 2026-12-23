/**
 * Per-task model switching with Web-default restore (plan §5.4, 决策2).
 *
 * `session/selectModel` saves its choice as the deployment default (声明7),
 * so every switch runs as one serialized block:
 * 1. write the restore log (previous, target, time) into attach.sqlite,
 * 2. apply — typically `session/selectModel` on the task session,
 * 3. poll `models/catalog` until the default equals the task model (the save
 *    commits in submission order, 声明13), write `previous` back through
 *    `settings/update`, confirm by re-reading, drop the log entry.
 *
 * Serialization: an in-process promise chain plus a lease row in
 * attach.sqlite, so two MCP processes cannot restore each other's task model
 * (标准14). A crashed process leaves its log entry behind; the next serve
 * startup and every `dsh_start`/`dsh_send` complete the restore first
 * (补恢复, 风险7 兜底).
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { GatewayClient } from '../gateway/client.js';
import { GatewayError } from '../gateway/errors.js';
import {
  describeSettings, locateDefaultModelNamespace, readModelCatalog, restoreDefaultModel,
  type ModelCatalog, type ModelSelection, type SettingsNamespaceView,
} from '../gateway/models.js';
import { pidAlive } from '../gateway/token-file.js';
import type { AttachStore } from '../store/attach-store.js';
import type { AttachProfile } from '../config.js';

export interface SwitchOutcome<T> {
  readonly value: T;
  readonly restore: 'done' | 'pending';
}

function selectionEquals(a: ModelSelection, b: ModelSelection): boolean {
  return a.provider === b.provider && a.model === b.model;
}

function catalogContains(catalog: ModelCatalog, target: ModelSelection): boolean {
  return catalog.groups.some(group => group.models.some(model => model.id === target.model)) &&
    catalog.routableProviders.includes(target.provider);
}

function carriesSelection(value: unknown, selection: ModelSelection): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.provider === selection.provider && record.model === selection.model;
}

/** Resolve the per-call model: tool args → execution profile → none. */
export function resolveTargetModel(profile: AttachProfile | undefined, provider?: string, model?: string): ModelSelection | undefined {
  const resolvedProvider = provider ?? profile?.provider;
  const resolvedModel = model ?? profile?.model;
  if (resolvedProvider === undefined && resolvedModel === undefined) return undefined;
  if (resolvedProvider === undefined || resolvedModel === undefined) {
    throw new GatewayError('model_incomplete', 'provider and model must be given together', { provider: resolvedProvider, model: resolvedModel });
  }
  return { provider: resolvedProvider, model: resolvedModel };
}

export class ModelSwitchCoordinator {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly instance = randomUUID();

  constructor(private readonly client: GatewayClient, private readonly store: AttachStore) {}

  /** In-process mutual exclusion; failures of one waiter do not break the chain. */
  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Hold the cross-instance lease for the whole switch (plan §5.4 step 6). */
  private async withLease<T>(work: () => Promise<T>): Promise<T> {
    return this.serialized(async () => {
      const deadline = Date.now() + 15_000;
      while (!this.store.tryAcquireLease(this.instance, pidAlive, 60_000)) {
        if (Date.now() >= deadline) {
          throw new GatewayError('model_switch_busy', 'another MCP process holds the model-switch lease; retry later', {});
        }
        await delay(25);
      }
      try { return await work(); }
      finally { this.store.releaseLease(this.instance); }
    });
  }

  /** Check the target against `models/catalog` before any session exists (§5.4 step 2). */
  async checkTarget(target: ModelSelection): Promise<void> {
    const catalog = await readModelCatalog(this.client);
    if (!catalogContains(catalog, target)) {
      throw new GatewayError('model_unavailable', `model ${target.provider}/${target.model} is not in the routable model catalog`, { provider: target.provider, model: target.model });
    }
  }

  /**
   * One serialized switch around the caller's `apply` (usually selectModel).
   * `previous` is read inside the lease so a parallel switcher can never
   * capture a transient default and restore the wrong baseline (标准14).
   */
  async switchForTask<T>(target: ModelSelection, apply: () => Promise<T>): Promise<SwitchOutcome<T>> {
    return this.withLease(async () => {
      const previous = (await readModelCatalog(this.client)).default;
      // Step 3 first: the log must exist before the default can move.
      const entry = this.store.addRestoreLog({ previous, target, taken_at: new Date().toISOString() });
      const value = await apply();
      const restore = await this.restoreDefault(previous, target);
      if (restore === 'done') this.store.removeRestoreLog(entry.key);
      return { value, restore };
    });
  }

  /** 补恢复: resolve leftover restore-log entries before new work (§5.4 step 5). */
  async recoverPending(): Promise<number> {
    return this.withLease(async () => {
      const entries = this.store.loadRestoreLog();
      let restored = 0;
      for (const entry of entries) {
        const catalog = await readModelCatalog(this.client);
        if (selectionEquals(catalog.default, entry.target)) {
          // A process died between selectModel and the restore: finish it.
          await this.writeBackDefault(entry.previous, entry.target);
          restored += 1;
        }
        // default !== target means selectModel never took effect: stale entry.
        this.store.removeRestoreLog(entry.key);
      }
      return restored;
    });
  }

  /** Poll until the saved default equals the task model, then write `previous` back. */
  private async restoreDefault(previous: ModelSelection, target: ModelSelection): Promise<'done' | 'pending'> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const catalog = await readModelCatalog(this.client);
      if (!selectionEquals(catalog.default, target)) {
        await delay(25);
        continue;
      }
      await this.writeBackDefault(previous, target);
      return 'done';
    }
    // Bounded wait exhausted: keep the log; a later call completes the restore.
    return 'pending';
  }

  private async writeBackDefault(previous: ModelSelection, target: ModelSelection): Promise<void> {
    const handle = await locateDefaultModelNamespace(this.client, target);
    await restoreDefaultModel(this.client, handle, previous);
    const describe = await describeSettings(this.client);
    const view = describe.namespaces.find((candidate): candidate is SettingsNamespaceView => candidate.ns === handle.ns);
    if (view === undefined || !carriesSelection(view.value, previous)) {
      throw new GatewayError('default_restore_unverified', `default model restore for "${handle.ns}" could not be confirmed by re-reading settings`, { ns: handle.ns, expected: previous });
    }
  }
}

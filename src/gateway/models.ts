/**
 * Default-model read/restore over `models/catalog` and the settings seam.
 *
 * Verified against DSH 0.3.0-rc.4 (plan 声明13 / A.1):
 * - `models/catalog` returns `{default, routableProviders, groups, failures}`.
 * - Settings namespaces are profile plugin entries (`ns` = entry id) with a
 *   monotonic `revision`; `settings/update(ns, patch, expectedRevision)` merges
 *   the patch into the entry's user layer through the same `configEditor.edit`
 *   seam the default-model plugin's own save uses, so writing
 *   `{provider, model, reasoningEffort?}` into the located namespace restores
 *   the Web default exactly like a GUI save would.
 * - A stale `expectedRevision` fails with `settings/conflict`
 *   `{ns, expected, actual}`: re-read and re-apply, never blind-overwrite.
 */

import { GatewayError, gatewayErrorFromRemote } from './errors.js';
import type { GatewayClient, RpcResult } from './client.js';

/** One exact model route saved as the deployment default. */
export interface ModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface ModelCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoning?: { readonly efforts: readonly { id: string; name: string; description?: string }[]; readonly defaultEffort?: string };
  readonly badge?: string;
}

export interface ModelCatalog {
  readonly default: ModelSelection;
  readonly routableProviders: readonly string[];
  readonly groups: readonly { readonly id: string; readonly name: string; readonly models: readonly ModelCatalogModel[] }[];
  readonly failures: readonly { readonly id: string; readonly name: string; readonly message: string }[];
}

/** Redacted view of one settings namespace (profile plugin entry). */
export interface SettingsNamespaceView {
  readonly ns: string;
  readonly revision: number;
  readonly value: unknown;
  readonly autoGenerate?: boolean;
}

export interface SettingsDescribeValue {
  readonly writable: boolean;
  readonly hasDocument: boolean;
  readonly namespaces: readonly SettingsNamespaceView[];
}

/** Settings entry that carries the Web default model, pinned at read time. */
export interface DefaultModelHandle {
  readonly ns: string;
  readonly revisionAtRead: number;
}

export interface RestoreOutcome {
  readonly ns: string;
  readonly revisionAfterWrite: number;
  readonly conflictedOnce: boolean;
}

/** Read the model catalog: the deployment default plus every routable group. */
export async function readModelCatalog(client: GatewayClient): Promise<ModelCatalog> {
  const result = await client.call<ModelCatalog>('models/catalog', {});
  if (!result.ok) throw gatewayErrorFromRemote(result.error);
  return result.value;
}

/** Describe every settings namespace (redacted, with revisions). */
export async function describeSettings(client: GatewayClient): Promise<SettingsDescribeValue> {
  const result = await client.call<SettingsDescribeValue>('settings/describe', {});
  if (!result.ok) throw gatewayErrorFromRemote(result.error);
  return result.value;
}

function carriesModelSelection(value: unknown, selection: ModelSelection): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.provider === selection.provider && record.model === selection.model;
}

/**
 * Locate the settings namespace that carries the given default selection.
 * Runs BEFORE a `session/selectModel` overwrite; the handle stays valid for the
 * restore even though the entry's value and revision move in between.
 */
export async function locateDefaultModelNamespace(client: GatewayClient, selection: ModelSelection): Promise<DefaultModelHandle> {
  const describe = await describeSettings(client);
  const matches = describe.namespaces.filter(namespace => carriesModelSelection(namespace.value, selection));
  if (matches.length === 0) {
    throw new GatewayError('default_model_namespace_unfound', `no settings namespace carries the default model ${selection.provider}/${selection.model}`, { selection });
  }
  if (matches.length > 1) {
    throw new GatewayError('default_model_namespace_ambiguous', `default model ${selection.provider}/${selection.model} matches ${matches.length} settings namespaces`, { namespaces: matches.map(match => match.ns) });
  }
  return { ns: matches[0].ns, revisionAtRead: matches[0].revision };
}

function restorePatch(selection: ModelSelection): Record<string, string> {
  return selection.reasoningEffort === undefined
    ? { provider: selection.provider, model: selection.model }
    : { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort };
}

/**
 * Write one default selection back into a previously located namespace.
 * Reads a fresh revision first; on `settings/conflict` re-reads and retries
 * exactly once before surfacing the conflict to the caller.
 */
export async function restoreDefaultModel(client: GatewayClient, handle: DefaultModelHandle, selection: ModelSelection): Promise<RestoreOutcome> {
  const patch = restorePatch(selection);
  let conflictedOnce = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const view = await revisionOf(client, handle.ns);
    const result = await client.call<SettingsNamespaceView>('settings/update', { ns: handle.ns, patch, expectedRevision: view.revision });
    if (result.ok) return { ns: handle.ns, revisionAfterWrite: result.value.revision, conflictedOnce };
    const error = result.error;
    if (error.code === 'settings/conflict' && attempt === 0) {
      conflictedOnce = true;
      continue;
    }
    throw gatewayErrorFromRemote(error);
  }
  throw new GatewayError('settings/conflict', `default model restore for "${handle.ns}" kept conflicting`, { ns: handle.ns });
}

async function revisionOf(client: GatewayClient, ns: string): Promise<SettingsNamespaceView> {
  const describe = await describeSettings(client);
  const view = describe.namespaces.find(namespace => namespace.ns === ns);
  if (view === undefined) {
    throw new GatewayError('default_model_namespace_unfound', `settings namespace "${ns}" disappeared before the default model restore`, { ns });
  }
  return view;
}

/** Envelope-level re-export so callers can treat wire outcomes without the client import. */
export type { RpcResult };

import { DeepSeekHarness, type DeepSeekHarnessOptions } from '@deepseek-ai/dsh-sdk-client';
import { inspectRuntime } from './runtime.js';

export function createHarness(options: Omit<DeepSeekHarnessOptions, 'dshBin'>, runtime = inspectRuntime()) {
  return new DeepSeekHarness({
    profile: 'sdk',
    initializeTimeoutMs: 45_000,
    requestTimeoutMs: 90_000,
    ...options,
    dshBin: runtime.dshBin,
  });
}

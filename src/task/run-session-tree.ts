import type { DeepSeekHarness, HarnessNotification } from '@deepseek-ai/dsh-sdk-client';

/** Observe the entire delegated run, including follow-up turns caused by asynchronous children. */
export async function runSessionTree(harness: DeepSeekHarness, sessionId: string, text: string,
  notify: (notification: HarnessNotification) => void) {
  const subscription = harness.client.subscribeSessionTree(sessionId);
  const children = new Set<string>();
  let rootIdle = false;
  let finishReason: string | null = null;
  let finalResponse = '';

  function observe(notification: HarnessNotification) {
    const params = notification.params;
    if (notification.method === 'subagent.started' && typeof params.childSessionId === 'string') {
      children.add(params.childSessionId);
    } else if (notification.method === 'subagent.finished' && typeof params.childSessionId === 'string') {
      children.delete(params.childSessionId);
    } else if (notification.method === 'session.status') {
      if (params.sessionId === sessionId) rootIdle = params.status === 'idle';
      else if (typeof params.sessionId === 'string' && params.status === 'running') children.add(params.sessionId);
    } else if (notification.method === 'session.event' && params.sessionId === sessionId) {
      const event = params.event as { type: string; data?: { inserted?: unknown[]; reason?: { kind?: string }; message?: { content?: { type: string; text?: string }[] } } };
      if (event.type === 'turn/start' || (event.type === 'agent/inbox/spliced' && event.data?.inserted?.length)) rootIdle = false;
      if (event.type === 'turn/end') finishReason = event.data?.reason?.kind ?? null;
      if (event.type === 'assistant/message') finalResponse = (event.data?.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('');
    }
    notify(notification);
  }

  try {
    // The SDK correlates the input and returns on the root's first idle status.
    // The second subscription is opened before submission and preserves later
    // notifications, including a child finishing in the return-to-caller gap.
    const first = await harness.run(text, { sessionId, onNotification: notification => {
      // Both SDK subscriptions receive the same notification object. Drain the
      // duplicate prefix incrementally, preserving only events after the SDK's
      // last observed notification for the continuation below.
      for (;;) {
        const queued = subscription.tryNext();
        if (!queued) throw new Error('DSH session-tree subscription missed an observed notification');
        if (queued === notification) break;
      }
      observe(notification);
    } });
    finishReason = first.finishReason;
    finalResponse = first.finalResponse;
    // Settlement notices are enqueued into the parent before the child-finished
    // notification. The inbox event marks the root active until the next idle.
    // A child idle event alone cannot certify disposal and ownership release.
    while (true) {
      const queued = subscription.tryNext();
      if (queued) { observe(queued); continue; }
      if (rootIdle && children.size === 0) return { finishReason, finalResponse };
      observe(await subscription.next());
    }
  } finally { subscription.close(); }
}

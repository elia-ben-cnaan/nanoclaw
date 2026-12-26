/**
 * Test-only helper: run `runPollLoop` so that NO loop outlives its test.
 *
 * `runPollLoop`'s `signal` is only checked at the top of the outer loop. A loop
 * that is mid-query when its test finishes keeps its follow-up poller
 * (`setInterval` in processQuery) alive and keeps reading whichever session DB
 * is current — so in a later test (possibly in another file; bun runs all
 * files in one process) it steals pending rows and pushes them into its own
 * mock query. Call `stopTrackedLoops()` in `afterEach`, BEFORE
 * `closeSessionDb()`.
 */
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery } from './providers/types.js';

interface Tracked {
  controller: AbortController;
  queries: AgentQuery[];
  loop: Promise<void>;
}

const tracked: Tracked[] = [];

export function startTrackedLoop(
  provider: { query: (input: never) => AgentQuery },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const queries: AgentQuery[] = [];
  const origQuery = provider.query.bind(provider);
  provider.query = (input) => {
    const q = origQuery(input);
    queries.push(q);
    return q;
  };
  const forward = () => controller.abort();
  if (signal.aborted) forward();
  else signal.addEventListener('abort', forward, { once: true });

  const loop = runPollLoop({
    provider: provider as never,
    providerName: 'mock',
    cwd: '/tmp',
    signal: controller.signal,
  });
  // Surface nothing from the raw promise here; the race below reports.
  const raw = loop.catch(() => {});
  tracked.push({ controller, queries, loop: raw });

  return Promise.race([
    loop,
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);
}

/** Abort every loop started by startTrackedLoop and wait (bounded) for it to exit. */
export async function stopTrackedLoops(): Promise<void> {
  const all = tracked.splice(0);
  for (const t of all) {
    t.controller.abort();
    for (const q of t.queries) {
      try {
        q.abort();
      } catch {
        /* already finished */
      }
    }
  }
  await Promise.all(all.map((t) => Promise.race([t.loop, new Promise<void>((resolve) => setTimeout(resolve, 2000))])));
}

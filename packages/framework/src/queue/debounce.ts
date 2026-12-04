/**
 * `queue/debounce.rs`. Of the dispatches that share a debounce id, only the latest runs. The id is
 * recorded in the default cache. A dispatch that can't write the cache fails; a worker that can't
 * read it runs the job (`job.rs:51`). Sync, `dispatchSync`, and test attempts clear the id and
 * don't debounce (`job.rs:64`).
 */

import * as cache from "../cache/index.ts";
import { unixNow } from "./clock.ts";
import { findRegistration } from "./job.ts";
import type { Payload } from "./payload.ts";
import { report } from "./events.ts";

const MIN_TTL_MS = 5 * 60 * 1000;

interface Keys {
  latest: string;
  waitingSince: string;
}

function keys(job: string, id: string): Keys {
  return {
    latest: `laravel:debounce:${job}:${id}`,
    waitingSince: `laravel:debounce-wait:${job}:${id}`,
  };
}

export interface Claim {
  release(): Promise<void>;
}

/** `debounce.rs:49`. Returns the delay to store and a claim to drop if the push fails. */
export async function claim(payload: Payload, delayMs: number | undefined): Promise<{ delayMs: number; claim?: Claim }> {
  let options;
  try {
    options = findRegistration(payload.job).options();
  } catch {
    options = {};
  }
  if (payload.debounceId === undefined || options.debounceForMs === undefined) {
    return { delayMs: delayMs ?? 0 };
  }
  const pair = keys(payload.job, payload.debounceId);
  const debounceFor = options.debounceForMs;
  const ttl = Math.max(debounceFor * 10, MIN_TTL_MS);
  const store = cache.cacheManager().defaultStore();
  await store.put(pair.latest, payload.id, ttl);
  let waited = false;
  if (options.maxWaitMs !== undefined) {
    waited = await waitedLong(pair, options.maxWaitMs, Math.max(ttl, options.maxWaitMs + debounceFor));
  }
  if (waited) payload.debounceId = undefined;
  const id = payload.id;
  const latest = pair.latest;
  return {
    delayMs: delayMs ?? (waited ? 0 : debounceFor),
    claim: {
      async release() {
        try {
          if ((await cache.get<string>(latest)) === id) await cache.forget(latest);
        } catch (error) {
          cacheFailed(error);
        }
      },
    },
  };
}

async function waitedLong(pair: Keys, maxWaitMs: number, ttl: number): Promise<boolean> {
  const store = cache.cacheManager().defaultStore();
  const now = unixNow();
  // `debounce.rs:78` stores unix seconds and compares them to `max_wait` in seconds.
  if (await store.add(pair.waitingSince, now, ttl)) return false;
  const since = await store.get<number>(pair.waitingSince);
  if (since === undefined) return false;
  const maxWaitSeconds = Math.floor(maxWaitMs / 1000);
  if (now - since < maxWaitSeconds) return false;
  await store.forget(pair.waitingSince);
  return true;
}

/** `debounce.rs:94`. A cache error means the job is not superseded, so it still runs. */
export async function superseded(payload: Payload): Promise<boolean> {
  if (payload.debounceId === undefined) return false;
  const pair = keys(payload.job, payload.debounceId);
  try {
    const latest = await cache.get<string>(pair.latest);
    return latest !== undefined && latest !== payload.id;
  } catch (error) {
    cacheFailed(error);
    return false;
  }
}

/** `debounce.rs:107`. A job that starts `handle` ends the wait. */
export async function markRunning(job: string, id: string): Promise<void> {
  try {
    await cache.forget(keys(job, id).waitingSince);
  } catch (error) {
    cacheFailed(error);
  }
}

function cacheFailed(error: unknown): void {
  report(error instanceof Error ? error : new Error(String(error)));
}

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

// As Git's ref snapshot: the picker's searches, its pages and the diff panel's base share one read.
export const REF_LIST_TTL = Duration.minutes(2);
// The picker's lists all ask for a refresh at once when it opens.
export const REF_LIST_REFRESH_COALESCE = Duration.seconds(5);
const CAPACITY = 16;

/**
 * Atelier fork: a VCS plugin's list, read once per checkout and shared until it expires or `drop`
 * runs after a command that changes it. A refresh reads again, unless a read started within the
 * coalescing window, which it joins. Failures are not kept.
 */
export const makePluginRefList = Effect.fnUntraced(function* <A, E>(
  read: (cwd: string) => Effect.Effect<A, E>,
  timeToLive: Duration.Duration = REF_LIST_TTL,
) {
  // Each read has a key of its own, so one that is replaced never answers for the next.
  let sequence = 0;
  const reads = new Map<string, { readonly key: string; readonly startedAt: number }>();
  const latest = yield* Cache.makeWith((key: string) => read(key.slice(0, key.lastIndexOf("\0"))), {
    capacity: CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? timeToLive : Duration.zero),
  });
  // Picked in one step, so overlapping requests agree on which read they share.
  const pick = (cwd: string, refresh: boolean, now: number) => {
    const current = reads.get(cwd);
    const window = refresh ? REF_LIST_REFRESH_COALESCE : timeToLive;
    if (current !== undefined && now - current.startedAt < Duration.toMillis(window))
      return { key: current.key, replaced: undefined };
    const started = { key: `${cwd}\0${sequence++}`, startedAt: now };
    reads.delete(cwd);
    reads.set(cwd, started);
    for (const [oldest] of reads) {
      if (reads.size <= CAPACITY) break;
      reads.delete(oldest);
    }
    return { key: started.key, replaced: current?.key };
  };
  return {
    get: Effect.fnUntraced(function* (cwd: string, refresh = false) {
      const now = yield* Clock.currentTimeMillis;
      const { key, replaced } = pick(cwd, refresh, now);
      if (replaced !== undefined) yield* Cache.invalidate(latest, replaced);
      return yield* Cache.get(latest, key);
    }),
    // A read still running is dropped too, so what it saw before the change is never kept.
    drop: Effect.andThen(
      Effect.sync(() => reads.clear()),
      Cache.invalidateAll(latest),
    ),
  };
});

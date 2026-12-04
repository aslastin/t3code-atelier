import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";

import * as VcsProcess from "../vcs/VcsProcess.ts";

// As Git's background fetch: a status read waits a little for it, and failures back off so an
// unreachable server does not start a process every poll.
const STATUS_WAIT = Duration.seconds(5);
const FAILURE_BASE_COOLDOWN_MS = 30_000;
const FAILURE_MAX_COOLDOWN_MS = 15 * 60_000;
// As Git's status fetch cache: repositories polled once each over a long run stay bounded.
const MAX_REPOSITORIES = 2_048;
// With the background flag, hung fetches leave process slots for status reads and user actions,
// also when a plugin's command is `git` itself, which the flag does not cover. A repository that
// finds both taken waits for the next poll rather than queueing, so nothing stale runs later.
const CONCURRENT_FETCHES = 2;

// Monotonic, so a wall-clock change neither stretches a status read's wait nor skips an interval.
const nowMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000);

interface RepositoryFetch {
  /** Set before the fetch is forked and cleared after its end is recorded, so no poll races it. */
  running: Deferred.Deferred<void> | null;
  /** Until when status reads wait for the running fetch, however many join it. */
  waitUntil: number;
  endedAt: number;
  retryAt: number;
  failures: number;
  /** Fetches by prefix and forgets, one at a time; the background fetch skips while one runs. */
  readonly exclusive: Semaphore.Semaphore;
  held: number;
}

/**
 * Atelier fork: runs a VCS plugin's `fetchRemote` at most once per interval per repository, in the
 * background, so the remote status poll that asks for it never waits on the network for long.
 */
export const makePluginBackgroundFetch = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const repositories = new Map<string, RepositoryFetch>();
  const starting = yield* Semaphore.make(1);
  const fetching = yield* Semaphore.make(CONCURRENT_FETCHES);

  const remember = (root: string) => {
    const state = repositories.get(root) ?? {
      running: null,
      waitUntil: 0,
      endedAt: Number.NEGATIVE_INFINITY,
      retryAt: Number.NEGATIVE_INFINITY,
      failures: 0,
      exclusive: Semaphore.makeUnsafe(1),
      held: 0,
    };
    repositories.delete(root);
    repositories.set(root, state);
    for (const [key, entry] of repositories) {
      if (repositories.size <= MAX_REPOSITORIES) break;
      if (entry.running === null && entry.held === 0 && key !== root) repositories.delete(key);
    }
    return state;
  };

  const start = Effect.fnUntraced(function* <E>(
    root: string,
    interval: Duration.Duration,
    fetch: Effect.Effect<void, E>,
  ) {
    const state = remember(root);
    if (state.running !== null) return state;
    // Its branches would count as the prefix fetch's, which the next poll runs after.
    if (state.held > 0) return null;
    const now = yield* nowMillis;
    // From when the last one ended, and the interval in effect now, so a shorter setting applies
    // at once.
    if (now < state.endedAt + Duration.toMillis(interval) || now < state.retryAt) return null;
    if (!(yield* fetching.takeIfAvailable(1))) return null;
    const done = Deferred.makeUnsafe<void>();
    state.running = done;
    state.waitUntil = now + Duration.toMillis(STATUS_WAIT);
    yield* fetch.pipe(
      Effect.provideService(VcsProcess.Background, true),
      // A finalizer, so an interrupted fetch still frees its permit and its repository.
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const ended = yield* nowMillis;
          state.endedAt = ended;
          if (Exit.isSuccess(exit)) {
            state.failures = 0;
            state.retryAt = Number.NEGATIVE_INFINITY;
          } else {
            state.failures += 1;
            state.retryAt =
              ended +
              Math.min(
                FAILURE_BASE_COOLDOWN_MS * 2 ** (state.failures - 1),
                FAILURE_MAX_COOLDOWN_MS,
              );
          }
          state.running = null;
          yield* fetching.release(1);
          Deferred.doneUnsafe(done, Exit.void);
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
            yield* Effect.logWarning("Background VCS plugin fetch failed", exit.cause);
        }),
      ),
      Effect.forkIn(scope),
    );
    return state;
  });

  const run = Effect.fn("PluginBackgroundFetch.run")(function* <E>(
    root: string,
    interval: Duration.Duration,
    fetch: Effect.Effect<void, E>,
  ) {
    if (Duration.isZero(interval)) return;
    // Uninterruptible: an interrupted poll must not keep a fetch permit no fiber will release.
    const state = yield* starting.withPermits(1)(
      Effect.uninterruptible(start(root, interval, fetch)),
    );
    const done = state?.running ?? null;
    if (state === null || done === null) return;
    const wait = state.waitUntil - (yield* nowMillis);
    if (wait > 0) yield* Deferred.await(done).pipe(Effect.timeoutOption(Duration.millis(wait)));
  });

  /**
   * Runs `effect` alone in the repository: after the background fetch running there ends, before
   * the next one, and apart from other exclusive work, so a fetch by prefix knows what it brought.
   */
  const exclusive = <A, E, R>(root: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      starting.withPermits(1)(
        Effect.sync(() => {
          const state = remember(root);
          state.held += 1;
          return state;
        }),
      ),
      (state) =>
        state.exclusive.withPermits(1)(
          Effect.suspend(() =>
            state.running === null ? effect : Effect.andThen(Deferred.await(state.running), effect),
          ),
        ),
      (state) =>
        Effect.sync(() => {
          state.held -= 1;
        }),
    );

  return { run, exclusive };
});

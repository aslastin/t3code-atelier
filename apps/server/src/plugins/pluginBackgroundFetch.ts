import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
// also when a plugin's command is `git` itself, which the flag does not cover.
const CONCURRENT_FETCHES = 2;

interface RepositoryFetch {
  running: Fiber.Fiber<void> | null;
  endedAt: number;
  retryAt: number;
  failures: number;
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
      endedAt: Number.NEGATIVE_INFINITY,
      retryAt: 0,
      failures: 0,
    };
    repositories.delete(root);
    repositories.set(root, state);
    for (const [key, entry] of repositories) {
      if (repositories.size <= MAX_REPOSITORIES) break;
      if (entry.running === null && key !== root) repositories.delete(key);
    }
    return state;
  };

  const start = Effect.fnUntraced(function* <E>(
    root: string,
    interval: Duration.Duration,
    readInterval: Effect.Effect<Duration.Duration>,
    fetch: Effect.Effect<void, E>,
  ) {
    const state = remember(root);
    if (state.running !== null) return state.running;
    const now = yield* Clock.currentTimeMillis;
    // From when the last one ended, so time queued for a process slot never shortens it; and the
    // interval in effect now, so a shorter setting applies at once.
    if (now < state.endedAt + Duration.toMillis(interval) || now < state.retryAt) return null;
    const fiber = yield* Effect.gen(function* () {
      // Turned off while this one queued.
      if (Duration.isZero(yield* readInterval)) return null;
      return yield* Effect.exit(fetch.pipe(Effect.provideService(VcsProcess.Background, true)));
    }).pipe(
      fetching.withPermits(1),
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          state.running = null;
          if (exit === null) return;
          const ended = yield* Clock.currentTimeMillis;
          state.endedAt = ended;
          if (Exit.isSuccess(exit)) {
            state.failures = 0;
            state.retryAt = 0;
            return;
          }
          state.failures += 1;
          state.retryAt =
            ended +
            Math.min(FAILURE_BASE_COOLDOWN_MS * 2 ** (state.failures - 1), FAILURE_MAX_COOLDOWN_MS);
          yield* Effect.logWarning("Background VCS plugin fetch failed", exit.cause);
        }),
      ),
      // Not started until it is recorded, so a fetch that ends at once still clears its slot.
      Effect.forkIn(scope, { startImmediately: false }),
    );
    state.running = fiber;
    return fiber;
  });

  return Effect.fn("PluginBackgroundFetch.run")(function* <E>(
    root: string,
    readInterval: Effect.Effect<Duration.Duration>,
    fetch: Effect.Effect<void, E>,
  ) {
    const interval = yield* readInterval;
    if (Duration.isZero(interval)) return;
    const fiber = yield* starting.withPermits(1)(start(root, interval, readInterval, fetch));
    if (fiber !== null) yield* Fiber.await(fiber).pipe(Effect.timeoutOption(STATUS_WAIT));
  });
});

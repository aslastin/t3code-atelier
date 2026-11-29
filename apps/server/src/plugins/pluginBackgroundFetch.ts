import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

// As Git's background fetch: a status read waits a little for it, a hung transport is stopped,
// and failures back off so an unreachable server does not start a process every poll.
const STATUS_WAIT = Duration.seconds(5);
const FETCH_TIMEOUT = Duration.minutes(5);
const FAILURE_BASE_COOLDOWN_MS = 30_000;
const FAILURE_MAX_COOLDOWN_MS = 15 * 60_000;

interface RepositoryFetch {
  running: Fiber.Fiber<void> | null;
  nextAt: number;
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

  const start = Effect.fnUntraced(function* <E>(
    root: string,
    interval: Duration.Duration,
    fetch: Effect.Effect<void, E>,
  ) {
    const state = repositories.get(root) ?? { running: null, nextAt: 0, failures: 0 };
    repositories.set(root, state);
    if (state.running !== null) return state.running;
    const startedAt = yield* Clock.currentTimeMillis;
    if (startedAt < state.nextAt) return null;
    const fiber = yield* fetch.pipe(
      Effect.timeout(FETCH_TIMEOUT),
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          state.running = null;
          if (Exit.isSuccess(exit)) {
            state.failures = 0;
            state.nextAt = startedAt + Duration.toMillis(interval);
            return;
          }
          state.failures += 1;
          state.nextAt =
            (yield* Clock.currentTimeMillis) +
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
    interval: Duration.Duration,
    fetch: Effect.Effect<void, E>,
  ) {
    if (Duration.isZero(interval)) return;
    const fiber = yield* starting.withPermits(1)(start(root, interval, fetch));
    if (fiber !== null) yield* Fiber.await(fiber).pipe(Effect.timeoutOption(STATUS_WAIT));
  });
});

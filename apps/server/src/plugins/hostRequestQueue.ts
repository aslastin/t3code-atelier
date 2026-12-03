import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * Atelier fork: when a host plugin's index commands start. One queue per environment, so a
 * host's limit holds across projects, entry points and clients.
 */

export interface HostRequest<A, E> {
  /** The plugin asked: its commands start at least `intervalMs` apart. */
  readonly host: string;
  readonly intervalMs: number;
  /** Requests with one key share the call already running for it. */
  readonly key: string;
  /**
   * The input field asking, for a search: its newer request replaces this one. A read names
   * none, and always runs.
   */
  readonly field?: string;
  readonly run: Effect.Effect<A, E>;
}

export type HostRequestOutcome<A> =
  | { readonly _tag: "Done"; readonly value: A }
  /** The field asked again before this answer could be shown. */
  | { readonly _tag: "Superseded" };

const SUPERSEDED = { _tag: "Superseded" } as const;

export const makeHostRequestQueue = Effect.fn("hostRequestQueue.make")(function* (options: {
  /** How long a field's request waits for a newer one, as someone still typing sends. */
  readonly pauseMs: number;
}) {
  const scope = yield* Effect.scope;
  const latestByField = new Map<string, number>();
  const hosts = new Map<string, { readonly gate: Semaphore.Semaphore; nextStartAt: number }>();
  const running = new Map<string, Deferred.Deferred<unknown, unknown>>();
  let requests = 0;

  const submit = <A, E>(request: HostRequest<A, E>): Effect.Effect<HostRequestOutcome<A>, E> =>
    Effect.suspend(() => {
      const id = ++requests;
      const { field } = request;
      if (field !== undefined) latestByField.set(field, id);
      const current = () => field === undefined || latestByField.get(field) === id;
      let host = hosts.get(request.host);
      if (host === undefined) {
        host = { gate: Semaphore.makeUnsafe(1), nextStartAt: 0 };
        hosts.set(request.host, host);
      }
      const limited = host;
      // One request at a time waits for the host's next start, in the order they came; one its
      // field replaced meanwhile leaves the line without taking a start.
      const start = limited.gate.withPermits(1)(
        Effect.gen(function* () {
          if (!current()) return undefined;
          const shared = running.get(request.key) as Deferred.Deferred<A, E> | undefined;
          if (shared !== undefined) return shared;
          const wait = limited.nextStartAt - (yield* Clock.currentTimeMillis);
          if (wait > 0) yield* Effect.sleep(wait);
          if (!current()) return undefined;
          limited.nextStartAt = (yield* Clock.currentTimeMillis) + request.intervalMs;
          const done = Deferred.makeUnsafe<A, E>();
          // Outside the asking fiber: a client that stops waiting leaves the call to the others.
          // Recorded and started in one step, so an interrupt cannot leave a call nobody ends.
          yield* Effect.uninterruptible(
            Effect.suspend(() => {
              running.set(request.key, done as Deferred.Deferred<unknown, unknown>);
              return request.run.pipe(
                Effect.interruptible,
                Effect.onExit((exit) =>
                  Effect.sync(() => running.delete(request.key)).pipe(
                    Effect.andThen(Deferred.done(done, exit)),
                  ),
                ),
                Effect.forkIn(scope),
              );
            }),
          );
          return done;
        }),
      );
      return Effect.gen(function* () {
        if (field !== undefined) {
          yield* Effect.sleep(options.pauseMs);
          if (!current()) return SUPERSEDED;
        }
        const call = yield* start;
        if (call === undefined) return SUPERSEDED;
        const value = yield* Deferred.await(call);
        return current() ? { _tag: "Done" as const, value } : SUPERSEDED;
      }).pipe(
        // The field's newest request takes its record along; an older one finds none and stops.
        Effect.ensuring(
          Effect.sync(() => {
            if (field !== undefined && latestByField.get(field) === id) latestByField.delete(field);
          }),
        ),
      );
    });

  return { submit };
});

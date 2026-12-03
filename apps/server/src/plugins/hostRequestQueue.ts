import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * Atelier fork: when a host plugin's index commands start. One queue per environment, so a
 * host's limit holds across projects, entry points and clients.
 */

/** A field's place in line, taken the moment its request arrives. */
export interface HostRequestTicket {
  readonly field: string;
  readonly id: number;
}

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
  readonly ticket?: HostRequestTicket;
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
  let tickets = 0;

  /**
   * Marks a field's request as its newest. Taken before anything is awaited for the request, so
   * the order is the order requests arrived in, whatever each then waits for.
   */
  const enter = (field: string): HostRequestTicket => {
    const ticket = { field, id: ++tickets };
    latestByField.set(field, ticket.id);
    return ticket;
  };
  /** Ends a request: the field's newest takes its record along. */
  const leave = (ticket: HostRequestTicket) => {
    if (latestByField.get(ticket.field) === ticket.id) latestByField.delete(ticket.field);
  };

  const submit = <A, E>(request: HostRequest<A, E>): Effect.Effect<HostRequestOutcome<A>, E> =>
    Effect.suspend(() => {
      const { ticket } = request;
      const current = () => ticket === undefined || latestByField.get(ticket.field) === ticket.id;
      const shared = () => running.get(request.key) as Deferred.Deferred<A, E> | undefined;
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
          const wait = limited.nextStartAt - (yield* Clock.currentTimeMillis);
          if (wait > 0 && shared() === undefined) yield* Effect.sleep(wait);
          if (!current()) return undefined;
          // Started by another request while this one stood in line.
          const joined = shared();
          if (joined !== undefined) return joined;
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
        if (ticket !== undefined) {
          yield* Effect.sleep(options.pauseMs);
          if (!current()) return SUPERSEDED;
        }
        // A call already running for the same request is joined without waiting for a start.
        const call = shared() ?? (yield* start);
        if (call === undefined) return SUPERSEDED;
        const exit = yield* Effect.exit(Deferred.await(call));
        // Replaced while the host ran it: neither its answer nor its failure is the field's.
        if (!current()) return SUPERSEDED;
        return { _tag: "Done" as const, value: yield* exit };
      });
    });

  return { enter, leave, submit };
});

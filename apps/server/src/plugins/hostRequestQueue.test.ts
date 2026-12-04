import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeHostRequestQueue } from "./hostRequestQueue.ts";

const PAUSE_MS = 100;

/** A queue, and a host call that records when it started and what it asked. */
const setup = Effect.gen(function* () {
  const queue = yield* makeHostRequestQueue({ pauseMs: PAUSE_MS });
  const started: Array<{ readonly query: string; readonly at: number }> = [];
  const search = (field: string | undefined, query: string, intervalMs = 1_000) =>
    Effect.suspend(() =>
      queue.submit({
        host: "perch",
        intervalMs,
        key: query,
        ...(field === undefined ? {} : { ticket: queue.enter(field) }),
        run: Effect.gen(function* () {
          started.push({ query, at: yield* Clock.currentTimeMillis });
          return query;
        }),
      }),
    );
  return { queue, started, search };
});

describe("host request queue", () => {
  it.effect("starts a host's requests at least its interval apart, across fields", () =>
    Effect.gen(function* () {
      const { started, search } = yield* setup;
      // Two clients, each typing in `@` and in text search.
      const fibers = yield* Effect.forEach(
        ["a:mention", "a:text", "b:mention", "b:text"],
        (field) => Effect.forkChild(search(field, `query from ${field}`)),
      );
      yield* TestClock.adjust(PAUSE_MS + 3_000);
      const outcomes = yield* Effect.forEach(fibers, Fiber.join);
      assert.deepStrictEqual(
        outcomes.map((outcome) => outcome._tag),
        ["Done", "Done", "Done", "Done"],
      );
      assert.deepStrictEqual(
        started.map((call) => call.at),
        [PAUSE_MS, PAUSE_MS + 1_000, PAUSE_MS + 2_000, PAUSE_MS + 3_000],
      );
    }),
  );

  it.effect("runs only a field's newest query once the limit is used up", () =>
    Effect.gen(function* () {
      const { started, search } = yield* setup;
      const first = yield* Effect.forkChild(search("a:text", "r"));
      yield* TestClock.adjust(PAUSE_MS);
      // The host's next start is a second away; the field asks three more times meanwhile.
      const replaced = yield* Effect.forkChild(search("a:text", "re"));
      yield* TestClock.adjust(300);
      const replacedAgain = yield* Effect.forkChild(search("a:text", "ref"));
      yield* TestClock.adjust(300);
      const newest = yield* Effect.forkChild(search("a:text", "refresh"));
      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(yield* Fiber.join(first), { _tag: "Done", value: "r" });
      assert.strictEqual((yield* Fiber.join(replaced))._tag, "Superseded");
      assert.strictEqual((yield* Fiber.join(replacedAgain))._tag, "Superseded");
      assert.deepStrictEqual(yield* Fiber.join(newest), { _tag: "Done", value: "refresh" });
      assert.deepStrictEqual(started, [
        { query: "r", at: PAUSE_MS },
        { query: "refresh", at: PAUSE_MS + 1_000 },
      ]);
    }),
  );

  it.effect("drops a query typed over within the pause without asking the host", () =>
    Effect.gen(function* () {
      const { started, search } = yield* setup;
      const typedOver = yield* Effect.forkChild(search("a:mention", "s"));
      yield* TestClock.adjust(PAUSE_MS / 2);
      const kept = yield* Effect.forkChild(search("a:mention", "se"));
      yield* TestClock.adjust(PAUSE_MS);
      assert.strictEqual((yield* Fiber.join(typedOver))._tag, "Superseded");
      assert.strictEqual((yield* Fiber.join(kept))._tag, "Done");
      assert.deepStrictEqual(
        started.map((call) => call.query),
        ["se"],
      );
    }),
  );

  it.effect("drops the answer to a query its field has replaced while the host ran it", () =>
    Effect.gen(function* () {
      const queue = yield* makeHostRequestQueue({ pauseMs: PAUSE_MS });
      const answer = yield* Deferred.make<string, string>();
      const ask = (key: string, run: Effect.Effect<string, string>) =>
        Effect.suspend(() =>
          queue.submit({ host: "perch", intervalMs: 0, key, ticket: queue.enter("a:text"), run }),
        );
      const slow = yield* Effect.forkChild(ask("old", Deferred.await(answer)));
      yield* TestClock.adjust(PAUSE_MS);
      const newer = yield* Effect.forkChild(ask("new", Effect.succeed("new")));
      yield* TestClock.adjust(PAUSE_MS);
      yield* Deferred.succeed(answer, "old");
      assert.strictEqual((yield* Fiber.join(slow))._tag, "Superseded");
      assert.deepStrictEqual(yield* Fiber.join(newer), { _tag: "Done", value: "new" });
      // The host failing for the replaced query is not the field's failure either.
      const failing = yield* Deferred.make<string, string>();
      const failed = yield* Effect.forkChild(ask("down", Deferred.await(failing)));
      yield* TestClock.adjust(PAUSE_MS);
      const after = yield* Effect.forkChild(ask("after", Effect.succeed("after")));
      yield* TestClock.adjust(PAUSE_MS);
      yield* Deferred.fail(failing, "perch: the index did not answer");
      assert.strictEqual((yield* Fiber.join(failed))._tag, "Superseded");
      assert.strictEqual((yield* Fiber.join(after))._tag, "Done");
    }),
  );

  it.effect("answers a replaced query at once, however long the line for the host is", () =>
    Effect.gen(function* () {
      const { started, search } = yield* setup;
      yield* Effect.forkChild(search(undefined, "read"));
      yield* TestClock.adjust(0);
      // The host's next start is a second away; each query typed meanwhile replaces the last.
      const typed = [];
      for (const query of ["a", "ab", "abc"]) {
        typed.push(yield* Effect.forkChild(search("a:mention", query)));
        yield* TestClock.adjust(120);
      }
      assert.deepStrictEqual(
        typed.map((fiber) => fiber.pollUnsafe()?._tag),
        ["Success", "Success", undefined],
      );
      assert.strictEqual((yield* Fiber.join(typed[0]!))._tag, "Superseded");
      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(yield* Fiber.join(typed[2]!), { _tag: "Done", value: "abc" });
      assert.deepStrictEqual(
        started.map((call) => call.query),
        ["read", "abc"],
      );
    }),
  );

  it.effect("keeps the order requests arrived in, whatever each waited for before the line", () =>
    Effect.gen(function* () {
      const queue = yield* makeHostRequestQueue({ pauseMs: PAUSE_MS });
      // As a search finds its repository before it is submitted: the older one takes longer.
      const search = (query: string, discoveryMs: number) =>
        Effect.suspend(() => {
          const ticket = queue.enter("a:mention");
          return Effect.sleep(discoveryMs).pipe(
            Effect.andThen(
              queue.submit({
                host: "perch",
                intervalMs: 0,
                key: query,
                ticket,
                run: Effect.succeed(query),
              }),
            ),
            Effect.ensuring(Effect.sync(() => queue.leave(ticket))),
          );
        });
      const older = yield* Effect.forkChild(search("ses", 300));
      const newer = yield* Effect.forkChild(search("session", 0));
      yield* TestClock.adjust(300 + PAUSE_MS);
      assert.strictEqual((yield* Fiber.join(older))._tag, "Superseded");
      assert.deepStrictEqual(yield* Fiber.join(newer), { _tag: "Done", value: "session" });
    }),
  );

  it.effect("shares one call between identical requests, and never drops a read", () =>
    Effect.gen(function* () {
      const queue = yield* makeHostRequestQueue({ pauseMs: PAUSE_MS });
      const answer = yield* Deferred.make<string>();
      let calls = 0;
      const ask = (field: string | undefined) =>
        Effect.suspend(() =>
          queue.submit({
            host: "perch",
            intervalMs: 1_000,
            key: "same",
            ...(field === undefined ? {} : { ticket: queue.enter(field) }),
            run: Effect.suspend(() => {
              calls += 1;
              return Deferred.await(answer);
            }),
          }),
        );
      const fibers = yield* Effect.forEach([undefined, "a:text", "b:text", undefined], (field) =>
        Effect.forkChild(ask(field)),
      );
      yield* TestClock.adjust(PAUSE_MS);
      // Another request holds the line for the host's next start, a second away; one more
      // asking for the running call joins it without standing behind that request.
      const other = yield* Effect.forkChild(
        queue.submit({ host: "perch", intervalMs: 1_000, key: "other", run: Effect.succeed("") }),
      );
      const late = yield* Effect.forkChild(ask(undefined));
      yield* TestClock.adjust(500);
      // A field asking while the call runs gets its answer, though the call ends within the
      // field's typing pause.
      const typing = yield* Effect.forkChild(ask("c:text"));
      yield* TestClock.adjust(1);
      yield* Deferred.succeed(answer, "text");
      assert.deepStrictEqual(yield* Fiber.join(late), { _tag: "Done", value: "text" });
      yield* TestClock.adjust(500);
      yield* Fiber.join(other);
      assert.deepStrictEqual(yield* Fiber.join(typing), { _tag: "Done", value: "text" });
      const outcomes = yield* Effect.forEach(fibers, Fiber.join);
      assert.strictEqual(calls, 1);
      assert.deepStrictEqual(
        outcomes,
        outcomes.map(() => ({ _tag: "Done", value: "text" })),
      );
    }),
  );
});

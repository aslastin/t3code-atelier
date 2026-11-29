import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makePluginBackgroundFetch } from "./pluginBackgroundFetch.ts";

const interval = Duration.seconds(30);

it.effect("fetches a repository once per interval and backs off after a failure", () =>
  Effect.gen(function* () {
    const run = yield* makePluginBackgroundFetch;
    let calls = 0;
    let fail = false;
    const fetch = Effect.suspend(() => {
      calls++;
      return fail ? Effect.fail("offline") : Effect.void;
    });
    yield* run("/repo", interval, fetch);
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 1);
    // Another repository has its own interval; a zero interval turns fetching off.
    yield* run("/other", interval, fetch);
    yield* run("/third", Duration.zero, fetch);
    assert.equal(calls, 2);

    yield* TestClock.adjust(interval);
    fail = true;
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 3);
    // A failure waits 30 seconds, then twice as long after each further one.
    yield* TestClock.adjust(Duration.seconds(29));
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 3);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 4);
    yield* TestClock.adjust(Duration.seconds(59));
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 4);
    fail = false;
    yield* TestClock.adjust(Duration.seconds(1));
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 5);
  }),
);

it.effect("keeps to the interval in effect, through failures and setting changes", () =>
  Effect.gen(function* () {
    const run = yield* makePluginBackgroundFetch;
    const long = Duration.minutes(10);
    let calls = 0;
    let fail = true;
    const fetch = Effect.suspend(() => {
      calls++;
      return fail ? Effect.fail("offline") : Effect.void;
    });
    yield* run("/repo", long, fetch);
    // The failure's 30-second pause is shorter than the interval, which still holds.
    yield* TestClock.adjust(Duration.seconds(31));
    yield* run("/repo", long, fetch);
    assert.equal(calls, 1);
    fail = false;
    yield* TestClock.adjust(long);
    yield* run("/repo", long, fetch);
    assert.equal(calls, 2);
    // A shorter interval applies at once, not after the longer one runs out.
    yield* TestClock.adjust(Duration.minutes(1));
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 3);
  }),
);

it.effect(
  "lets a status read wait five seconds for a running fetch, and starts no second one",
  () =>
    Effect.gen(function* () {
      const run = yield* makePluginBackgroundFetch;
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const fetch = Effect.suspend(() => {
        calls++;
        return Deferred.await(release);
      });
      const first = yield* Effect.forkChild(run("/repo", interval, fetch));
      const second = yield* Effect.forkChild(run("/repo", interval, fetch));
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(calls, 1);
      // Still running past the interval: the next read joins it instead of starting another.
      yield* TestClock.adjust(interval);
      const third = yield* Effect.forkChild(run("/repo", interval, fetch));
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Fiber.join(third);
      assert.equal(calls, 1);
      yield* Deferred.succeed(release, undefined);
    }),
);

it.effect(
  "runs two fetches at a time across repositories, counting the interval from the start",
  () =>
    Effect.gen(function* () {
      const run = yield* makePluginBackgroundFetch;
      const release = yield* Deferred.make<void>();
      const started: string[] = [];
      const fetch = (root: string) =>
        Effect.suspend(() => {
          started.push(root);
          return root === "/c" ? Effect.void : Deferred.await(release);
        });
      const waits = yield* Effect.forEach(["/a", "/b", "/c"], (root) =>
        Effect.forkChild(run(root, interval, fetch(root))),
      );
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Effect.forEach(waits, Fiber.join);
      assert.deepEqual(started, ["/a", "/b"]);
      // The queued fetch starts when a slot frees, and its interval counts from then.
      yield* TestClock.adjust(Duration.seconds(40));
      yield* Deferred.succeed(release, undefined);
      yield* run("/c", interval, fetch("/c"));
      assert.deepEqual(started, ["/a", "/b", "/c"]);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* run("/c", interval, fetch("/c"));
      assert.deepEqual(started, ["/a", "/b", "/c"]);
    }),
);

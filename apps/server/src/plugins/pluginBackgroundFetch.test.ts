import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as VcsProcess from "../vcs/VcsProcess.ts";

import { makePluginBackgroundFetch } from "./pluginBackgroundFetch.ts";

const interval = Duration.seconds(30);

it.effect("fetches a repository once per interval and backs off after a failure", () =>
  Effect.gen(function* () {
    const { run } = yield* makePluginBackgroundFetch;
    let calls = 0;
    let fail = false;
    let background = false;
    const fetch = Effect.gen(function* () {
      calls++;
      // Leaves a process slot to status reads while fetches hang.
      background = yield* VcsProcess.Background;
      if (fail) return yield* Effect.fail("offline");
    });
    yield* run("/repo", interval, fetch);
    yield* run("/repo", interval, fetch);
    assert.equal(calls, 1);
    assert.isTrue(background);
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
    const { run } = yield* makePluginBackgroundFetch;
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
  "lets status reads wait five seconds from a fetch's start, and starts no second one",
  () =>
    Effect.gen(function* () {
      const { run } = yield* makePluginBackgroundFetch;
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const fetch = Effect.suspend(() => {
        calls++;
        return Deferred.await(release);
      });
      const first = yield* Effect.forkChild(run("/repo", interval, fetch));
      yield* TestClock.adjust(Duration.seconds(3));
      // A read that joins later waits only what is left, so serialized reads stay within five.
      const second = yield* Effect.forkChild(run("/repo", interval, fetch));
      yield* TestClock.adjust(Duration.seconds(2));
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(calls, 1);
      // Still running past the interval: the next read neither waits nor starts another.
      yield* TestClock.adjust(interval);
      yield* run("/repo", interval, fetch);
      assert.equal(calls, 1);
      yield* Deferred.succeed(release, undefined);
    }),
);

it.effect("keeps a status read's five seconds when the wall clock goes back", () =>
  Effect.gen(function* () {
    const { run } = yield* makePluginBackgroundFetch;
    const release = yield* Deferred.make<void>();
    yield* Effect.forkChild(run("/repo", interval, Deferred.await(release)));
    yield* TestClock.adjust(Duration.seconds(3));
    yield* TestClock.setTime(Duration.toMillis(Duration.seconds(3)) - Duration.toMillis(interval));
    const second = yield* Effect.forkChild(run("/repo", interval, Deferred.await(release)));
    yield* TestClock.adjust(Duration.seconds(2));
    assert.isDefined(second.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
  }),
);

it.effect("starts no second fetch while the first one records its end, and frees it after", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let fetchFiber: Fiber.Fiber<unknown, unknown> | undefined;
    // The fetch's own fiber reading the clock after it ran is it recording its end; it waits there.
    const gated = new Proxy(clock, {
      get: (target, key) =>
        key === "monotonicTimeNanos"
          ? Effect.suspend(() =>
              fetchFiber !== undefined && Fiber.getCurrent() === fetchFiber
                ? Deferred.succeed(paused, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(target.monotonicTimeNanos),
                  )
                : target.monotonicTimeNanos,
            )
          : Reflect.get(target, key, target),
    });
    const { run } = yield* makePluginBackgroundFetch;
    let calls = 0;
    const fetch = Effect.sync(() => {
      calls++;
      fetchFiber = Fiber.getCurrent();
    });
    const poll = run("/repo", interval, fetch).pipe(Effect.provideService(Clock.Clock, gated));
    const first = yield* Effect.forkChild(poll);
    yield* Deferred.await(paused);
    const second = yield* Effect.forkChild(poll);
    // Lets the second poll run its start before the first fetch goes on.
    yield* TestClock.adjust(Duration.zero);
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    assert.equal(calls, 1);
    // Once it has ended, the next interval fetches again: the finished fetch is not left running.
    yield* TestClock.adjust(interval);
    yield* poll;
    assert.equal(calls, 2);
  }),
);

it.effect("frees a repository whose fetch was interrupted", () =>
  Effect.gen(function* () {
    const { run } = yield* makePluginBackgroundFetch;
    let calls = 0;
    let fetchFiber: Fiber.Fiber<unknown, unknown> | undefined;
    const fetch = Effect.suspend(() => {
      calls++;
      fetchFiber = Fiber.getCurrent();
      return Effect.never;
    });
    yield* Effect.forkChild(run("/repo", interval, fetch));
    yield* TestClock.adjust(Duration.zero);
    assert.isDefined(fetchFiber);
    yield* Fiber.interrupt(fetchFiber!);
    yield* TestClock.adjust(interval);
    yield* Effect.forkChild(run("/repo", interval, fetch));
    yield* TestClock.adjust(Duration.zero);
    assert.equal(calls, 2);
  }),
);

it.effect(
  "runs two fetches at a time, leaving the rest to the next poll, and counts from the end",
  () =>
    Effect.gen(function* () {
      const { run } = yield* makePluginBackgroundFetch;
      const release = yield* Deferred.make<void>();
      const started: string[] = [];
      const fetch = (root: string) =>
        Effect.suspend(() => {
          started.push(root);
          return root === "/c" ? Effect.void : Deferred.await(release);
        });
      const waits = yield* Effect.forEach(["/a", "/b"], (root) =>
        Effect.forkChild(run(root, interval, fetch(root))),
      );
      yield* TestClock.adjust(Duration.seconds(1));
      // Both taken: nothing queues, so no stale setting, driver or command runs later.
      yield* run("/c", interval, fetch("/c"));
      yield* TestClock.adjust(Duration.seconds(4));
      yield* Effect.forEach(waits, Fiber.join);
      yield* TestClock.adjust(Duration.seconds(40));
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(started, ["/a", "/b"]);
      // The next poll runs it; /a started at 0 but ended at 45 seconds, and counts from then.
      yield* run("/c", interval, fetch("/c"));
      yield* run("/a", interval, fetch("/a"));
      assert.deepEqual(started, ["/a", "/b", "/c"]);
      yield* TestClock.adjust(Duration.seconds(29));
      yield* run("/c", interval, fetch("/c"));
      assert.deepEqual(started, ["/a", "/b", "/c"]);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* run("/c", interval, fetch("/c"));
      assert.deepEqual(started, ["/a", "/b", "/c", "/c"]);
    }),
);

it.effect("runs exclusive work after the running fetch, alone, and skips polls meanwhile", () =>
  Effect.gen(function* () {
    const { run, exclusive } = yield* makePluginBackgroundFetch;
    const started = yield* Deferred.make<void>();
    const fetched = yield* Deferred.make<void>();
    const order: string[] = [];
    const reader = yield* Effect.forkChild(
      run(
        "/repo",
        interval,
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(fetched)),
          Effect.andThen(Effect.sync(() => order.push("background"))),
        ),
      ),
    );
    yield* Deferred.await(started);
    const firstRuns = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const first = yield* Effect.forkChild(
      exclusive(
        "/repo",
        Effect.sync(() => order.push("first")).pipe(
          Effect.andThen(Deferred.succeed(firstRuns, undefined)),
          Effect.andThen(Deferred.await(finish)),
        ),
      ),
    );
    const second = yield* Effect.forkChild(
      exclusive(
        "/repo",
        Effect.sync(() => order.push("second")),
      ),
    );
    yield* Deferred.succeed(fetched, undefined);
    yield* Fiber.join(reader);
    yield* Deferred.await(firstRuns);
    assert.deepEqual(order, ["background", "first"]);
    // A poll past the interval while exclusive work runs fetches nothing.
    yield* TestClock.adjust(interval);
    yield* run(
      "/repo",
      interval,
      Effect.sync(() => order.push("skipped")),
    );
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    yield* run(
      "/repo",
      interval,
      Effect.sync(() => order.push("next")),
    );
    assert.deepEqual(order, ["background", "first", "second", "next"]);
  }),
);

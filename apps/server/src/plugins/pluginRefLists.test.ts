import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makePluginRefList, REF_LIST_REFRESH_COALESCE, REF_LIST_TTL } from "./pluginRefLists.ts";

/** A list whose reads are counted; with `hold` set, the next read waits for `release`. */
const counted = Effect.fn("counted")(function* () {
  const state = { reads: 0, fail: false, hold: false };
  const asked = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const list = yield* makePluginRefList((cwd: string) =>
    Effect.suspend(() => {
      const read = ++state.reads;
      if (state.fail) return Effect.fail(`${cwd} failed`);
      const result = Effect.succeed(`${cwd}#${read}`);
      if (!state.hold) return result;
      state.hold = false;
      return Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(result),
      );
    }),
  );
  return { list, state, asked, release };
});

it.effect("shares a read until it expires, and with refreshes started within the window", () =>
  Effect.gen(function* () {
    const { list, state, asked, release } = yield* counted();
    const both = (refresh: boolean) =>
      Effect.all([list.get("/repo", refresh), list.get("/repo", refresh)], {
        concurrency: "unbounded",
      });
    assert.deepStrictEqual(yield* both(false), ["/repo#1", "/repo#1"]);
    assert.strictEqual(yield* list.get("/other"), "/other#2");
    // A refresh joins a read that started within the window, whoever started it.
    assert.strictEqual(yield* list.get("/repo", true), "/repo#1");

    yield* TestClock.adjust(REF_LIST_REFRESH_COALESCE);
    assert.deepStrictEqual(yield* both(true), ["/repo#3", "/repo#3"]);
    assert.strictEqual(yield* list.get("/repo"), "/repo#3");

    // The window runs from when a read started, however long it takes.
    yield* TestClock.adjust(REF_LIST_REFRESH_COALESCE);
    state.hold = true;
    const slow = yield* Effect.forkChild(list.get("/repo", true), { startImmediately: true });
    yield* Deferred.await(asked);
    yield* TestClock.adjust(Duration.seconds(4));
    const joining = yield* Effect.forkChild(list.get("/repo", true), { startImmediately: true });
    yield* Deferred.succeed(release, undefined);
    assert.strictEqual(yield* Fiber.join(slow), "/repo#4");
    assert.strictEqual(yield* Fiber.join(joining), "/repo#4");
    yield* TestClock.adjust(Duration.seconds(1));
    assert.strictEqual(yield* list.get("/repo", true), "/repo#5");

    yield* TestClock.adjust(REF_LIST_TTL);
    assert.strictEqual(yield* list.get("/repo"), "/repo#6");
    assert.strictEqual(state.reads, 6);
  }),
);

it.effect("keeps no read that a change overtook, and no failure", () =>
  Effect.gen(function* () {
    const { list, state, asked, release } = yield* counted();
    state.hold = true;
    // Started at once, so the read is the cache's before the drop below.
    const before = yield* Effect.forkChild(list.get("/repo"), { startImmediately: true });
    yield* Deferred.await(asked);
    yield* list.drop;
    yield* Deferred.succeed(release, undefined);
    // Its caller still gets it; the next read does not.
    assert.strictEqual(yield* Fiber.join(before), "/repo#1");
    assert.strictEqual(yield* list.get("/repo"), "/repo#2");
    yield* list.drop;

    state.fail = true;
    assert.strictEqual(yield* Effect.flip(list.get("/repo")), "/repo failed");
    state.fail = false;
    assert.strictEqual(yield* list.get("/repo"), "/repo#4");
  }),
);

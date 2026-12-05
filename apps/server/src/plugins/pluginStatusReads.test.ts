import { assert, it } from "@effect/vitest";
import type { VcsStatusResult } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { makePluginStatusReads } from "./pluginStatusReads.ts";

interface Plugin {
  branch: string;
  reads: number;
  running: number;
  maxRunning: number;
  fail: boolean;
  gate: Deferred.Deferred<void> | null;
  started: Deferred.Deferred<void> | null;
}

/** A plugin's status, reporting `branch` as it was when the read started. */
const statusOf = (plugin: Plugin): Effect.Effect<VcsStatusResult, string> =>
  Effect.suspend(() => {
    plugin.reads++;
    plugin.maxRunning = Math.max(plugin.maxRunning, ++plugin.running);
    const refName = plugin.branch;
    const { gate, started, fail } = plugin;
    return Effect.gen(function* () {
      if (started) yield* Deferred.succeed(started, undefined);
      if (gate) yield* Deferred.await(gate);
      if (fail) return yield* Effect.fail("unreadable");
      return { isRepo: true, refName } as VcsStatusResult;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          plugin.running--;
        }),
      ),
    );
  });

const makePlugin = (): Plugin => ({
  branch: "main",
  reads: 0,
  running: 0,
  maxRunning: 0,
  fail: false,
  gate: null,
  started: null,
});

it.effect("a read serves requests marked before it started, and a fetch ends that", () =>
  Effect.gen(function* () {
    const reads = yield* makePluginStatusReads<string>();
    const plugin = makePlugin();
    const read = (requestedAt?: number, root = "/repo") =>
      reads
        .read(root, root, requestedAt, statusOf(plugin))
        .pipe(Effect.map(({ status }) => status.refName));

    const refresh = yield* reads.markStatusRequest;
    assert.equal(yield* read(refresh), "main");
    assert.equal(yield* read(refresh), "main");
    assert.equal(plugin.reads, 1);

    // Unmarked, a call needs a read that starts after it, and a refresh's mark takes the newest.
    plugin.branch = "topic";
    assert.equal(yield* read(), "topic");
    assert.equal(yield* read(refresh), "topic");
    assert.equal(plugin.reads, 2);

    // A fetch elsewhere leaves this checkout's reads; one here ends them.
    yield* reads.fetched("/other");
    assert.equal(yield* read(refresh), "topic");
    assert.equal(plugin.reads, 2);
    yield* reads.fetched("/repo");
    assert.equal(yield* read(refresh), "topic");
    assert.equal(plugin.reads, 3);

    // A failure serves no later call.
    plugin.fail = true;
    const failed = yield* Effect.exit(read());
    assert.isTrue(Exit.isFailure(failed));
    plugin.fail = false;
    assert.equal(yield* read(refresh), "topic");
    assert.equal(plugin.reads, 5);
  }),
);

it.effect("calls during a read share the next one, which sees what changed meanwhile", () =>
  Effect.gen(function* () {
    const reads = yield* makePluginStatusReads<string>();
    const plugin = makePlugin();
    const read = (requestedAt?: number) =>
      reads
        .read("/repo", "/repo", requestedAt, statusOf(plugin))
        .pipe(Effect.map(({ status }) => status.refName));

    const refresh = yield* reads.markStatusRequest;
    const firstGate = yield* Deferred.make<void>();
    const firstStarted = yield* Deferred.make<void>();
    plugin.gate = firstGate;
    plugin.started = firstStarted;
    // Its caller asks again the moment it has the answer, as a refresh's next part does.
    const first = yield* Effect.forkChild(
      Effect.all([read(refresh), Effect.suspend(() => read())]),
    );
    yield* Deferred.await(firstStarted);

    // The checkout changes after the running read started: later calls must not get its answer.
    plugin.branch = "topic";
    const secondGate = yield* Deferred.make<void>();
    plugin.gate = secondGate;
    plugin.started = null;
    const joined = yield* Effect.forkChild(read(refresh), { startImmediately: true });
    const later = yield* Effect.forkChild(read(), { startImmediately: true });
    const latest = yield* Effect.forkChild(read(), { startImmediately: true });
    assert.equal(plugin.reads, 1);

    yield* Deferred.succeed(firstGate, undefined);
    assert.equal(yield* Fiber.join(joined), "main");
    yield* Deferred.succeed(secondGate, undefined);
    assert.equal(yield* Fiber.join(later), "topic");
    assert.equal(yield* Fiber.join(latest), "topic");
    assert.deepEqual(yield* Fiber.join(first), ["main", "topic"]);
    // The caller that asked again started after the queued read, so it waits for its own.
    assert.deepEqual(
      { reads: plugin.reads, maxRunning: plugin.maxRunning },
      { reads: 3, maxRunning: 1 },
    );
  }),
);
